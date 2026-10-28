"""SkyPath travel agent — ADK LlmAgent deployed to Vertex AI Agent Engine.

Mirrors the NotFlux agent pattern (../NotFlux-MCP/notflux-agent/agent.py):

- The agent is initialised WITHOUT any McpToolset. A `before_agent_callback`
  reads the delegated PingOne token from Vertex session state
  (`pingone_authorization`, injected by the SkyPath BFF when it creates the
  session) and rebuilds the McpToolset with that Authorization header before
  every turn. Fail-closed: no token in state → no tools this turn.

- Token flow (two hops, both started by the SkyPath BFF):
    1. BFF: person access token --RFC 8693--> agent_token
       (aud=skypath-flights-mcp, act.sub = the BFF's workload identity),
       stored in Vertex session state as `pingone_authorization`.
    2. Agent, each turn: agent_token --RFC 8693--> mcp_token (same audience,
       fresh expiry) used as the McpToolset bearer against the Flights MCP.

- The Flights MCP server validates the JWT (issuer, audience) and the
  act.sub allowlist, and books go through its HITL contract:
  hitl_required → approval_url → human approves in PingOne → retry with
  transaction_id. The instruction below makes the agent carry that JSON
  through unchanged so the chat UI can render the approval card.

Exported for deploy.py to wrap in AdkApp after vertexai.init().
"""

from __future__ import annotations

import base64
import json
import logging
import os
import time
from typing import Optional

import requests as http_requests
from google.genai import types
from google.adk.agents import callback_context
from google.adk.agents import llm_agent
from google.adk.tools.mcp_tool.mcp_session_manager import StreamableHTTPConnectionParams
from google.adk.tools.mcp_tool.mcp_toolset import McpToolset

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger('skypath-agent')

# ─── Configuration (engine env, set in deploy.py) ────────────────────────────

# The SkyPath BFF stores the PERSON access token in session state; this agent
# performs the MCP-facing exchange itself, so the third-party actor — this
# engine's Google identity — attests the delegation at PingOne. 3rd-party
# exchange is native: Trusted Issuers defined on the exchange client validate
# the Google actor and map its identity into the minted token's act claim —
# no AZ policy in the exchange path. Both hops use separate PingOne
# exchange clients so each token carries its own audience:
#
#   BFF (already done): person --PingOne RFC 8693 (client #1, scope
#                       skypath:agent)--> agent_token (aud=skypath-agent)
#                       — NOT an OBO: same person sub, no act. It's a
#                       DOWNSCOPE — the agent_token is only acceptable to
#                       the hop-2 exchange, so the agent can't call any API
#                       with it directly.
#   Agent, each turn:   agent_token (subject) + Google OIDC ID token (actor)
#                          --PingOne RFC 8693 (client #2, gateway scope)-->
#                          gw_token (aud=<PingGateway resource URL>)
#                          — THIS is the OBO: sub=person, act.sub=the Google
#                          actor identity. The agent requests the gateway
#                          scope + relays the agent_token's scopes; PingOne
#                          clamps the mint to what the person holds/consented
#                          (PEL) — the AS is the only place a scope enters the
#                          chain, so scope discipline is structural, not code
#                          review. The GATEWAY then exchanges this token for
#                          the backend MCP token (aud=skypath-mcp-server) —
#                          double-hop.
#
# The Flights MCP server validates the JWT (issuer, audience) and the act.sub
# allowlist — the actor identity PingOne mapped in from the Trusted Issuer.

_TOKEN_ENDPOINT = os.environ.get(
    'TOKEN_EXCHANGE_URL',
    'https://auth.ping-demos.com/as/token',
)
_EXCHANGE_CLIENT_ID = os.environ.get('MCP_EXCHANGE_CLIENT_ID', '')
_EXCHANGE_CLIENT_SECRET = os.environ.get('MCP_EXCHANGE_CLIENT_SECRET', '')
_MCP_URL = os.environ.get('MCP_URL', 'https://skypath-agent-gw.ping-demos.com/mcp')
_MCP_AUDIENCE = os.environ.get('MCP_AUDIENCE', 'https://skypath-agent-gw.ping-demos.com/mcp')
# Gateway-facing scope (the PingGateway Resource the user defines in PingOne).
# The mint is FOR the gateway; the gateway exchanges it downstream for the
# backend MCP token (aud=skypath-mcp-server) — double-hop, NotFlux pattern.
# The exchange RELAYS the subject token's scopes on top of these (see
# _exchange_for_mcp_token): a scope granted mid-session rides Token 1 →
# hop 1 → hop 2 without code changes. PingOne clamps every mint to what
# the person holds/consented (PEL) — the AS is the only place a scope
# enters the chain; an agent requesting more than consented gets a
# narrower token, not an escalation.
_MCP_SCOPE = os.environ.get('MCP_SCOPE', 'skypath:agent:gw')
_MODEL = os.environ.get('AGENT_MODEL', 'gemini-2.5-flash')

# Actor assertion: the engine's own Google identity. The metadata server
# issues an OIDC token for the attached service account; its `sub`/`email`
# is the stable workload identity P1AZ policy can name.
_ACTOR_TOKEN_AUDIENCE = os.environ.get('ACTOR_TOKEN_AUDIENCE', _TOKEN_ENDPOINT)
SEND_ACTOR_TOKEN = os.environ.get('SEND_ACTOR_TOKEN', 'true').lower() in ('1', 'true', 'yes')

# Hop 2 is the 3rd-party exchange: the subject (the BFF's agent_token) is a
# PingOne-minted JWT and the actor is a Google-issued OIDC token — both typed
# as jwt per PingOne's TE requirements.
_SUBJECT_TOKEN_TYPE = os.environ.get(
    'SUBJECT_TOKEN_TYPE', 'urn:ietf:params:oauth:token-type:jwt'
)
# PingOne 3rd-party exchange requires the actor assertion type `jwt`.
_ACTOR_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:jwt'

_google_identity_cache: tuple[str, float] | None = None

_mcp_token_cache: dict[str, tuple[str, float]] = {}


def _get_vertex_agent_id() -> Optional[str]:
    """The engine resource id Vertex injects at runtime (projects/.../reasoningEngines/{id})."""
    return os.environ.get('GOOGLE_CLOUD_AIPLATFORM_REASONING_ENGINE_ID') or os.environ.get(
        'VERTEX_REASONING_ENGINE_ID'
    )


def _fetch_google_identity_token() -> Optional[str]:
    """OIDC ID token for this engine's service account (metadata server)."""
    global _google_identity_cache
    now = time.time()
    if _google_identity_cache and now < _google_identity_cache[1]:
        return _google_identity_cache[0]
    try:
        resp = http_requests.get(
            'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity',
            params={'audience': _ACTOR_TOKEN_AUDIENCE},
            headers={'Metadata-Flavor': 'Google'},
            timeout=5,
        )
        if not resp.ok:
            logger.error('google identity token: %s %s', resp.status_code, resp.reason)
            return None
        # ID tokens are valid ~1h; refresh at 50 minutes.
        _google_identity_cache = (resp.text.strip(), now + 3000)
        logger.info('google identity token: ok')
        return _google_identity_cache[0]
    except Exception as exc:  # noqa: BLE001
        logger.error('google identity token: %s', exc)
        return None


def _decode_jwt_scopes(token: str) -> list[str]:
    """Scopes carried by a JWT access token (empty for opaque tokens)."""
    try:
        payload_b64 = token.split('.')[1]
        payload_b64 += '=' * (-len(payload_b64) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload_b64))
        return [s for s in str(claims.get('scope', '')).split() if s]
    except Exception:  # noqa: BLE001 — opaque/malformed: relay nothing extra
        return []


def _exchange_for_mcp_token(agent_token: str) -> str:
    """RFC 8693 at PingOne: agent_token + Google actor → mcp_token.

    Scope RELAY: the agent_token's scopes are requested on top of this hop's
    own (_MCP_SCOPE) — a scope granted mid-session (fresh person OIDC →
    Token 1 → hop 1) reaches the mint without code changes here. PingOne
    clamps the mint to the person's consented scopes (PEL). Keyed by the
    presented agent token — the BFF cache-busts it after a consent grant, so
    the fresh exchange picks up the newly relayed scopes.
    """
    # Skip the exchange when the cached token still has life (keyed by the
    # presented agent token; sweeps keep the cache bounded).
    now = time.time()
    if len(_mcp_token_cache) > 256:
        for k in [k for k, (_, exp) in _mcp_token_cache.items() if exp <= now]:
            del _mcp_token_cache[k]
    cached = _mcp_token_cache.get(agent_token)
    if cached and now < cached[1]:
        return cached[0]

    if not _EXCHANGE_CLIENT_ID or not _EXCHANGE_CLIENT_SECRET:
        raise RuntimeError('MCP_EXCHANGE_CLIENT_ID/MCP_EXCHANGE_CLIENT_SECRET not configured')

    basic_cred = base64.b64encode(
        f'{_EXCHANGE_CLIENT_ID}:{_EXCHANGE_CLIENT_SECRET}'.encode()
    ).decode()

    # Relay-with-swap: ONLY the MCP tool scopes the subject carries
    # (skypath:mcp:* — the booking capability consented on the dedicated MCP
    # app) ride forward; the PREVIOUS hop's aud-driving scope (skypath:agent)
    # is swapped for this hop's (skypath:agent:gw). Person P1 API scopes
    # never enter the chain — PingOne can't mix them with custom-resource
    # scopes on one mint (that's what broke the full-relay TE1). The AS (PEL)
    # still clamps the mint to consented scopes.
    subject_scopes = {s for s in _decode_jwt_scopes(agent_token) if s.startswith('skypath:mcp:')}
    relayed = sorted(subject_scopes | set(_MCP_SCOPE.split()))
    scope = ' '.join(relayed)

    payload: dict[str, str] = {
        'grant_type': 'urn:ietf:params:oauth:grant-type:token-exchange',
        # The BFF's agent_token (PingOne-minted, aud=skypath-agent) is the
        # subject: it carries the person's identity into the exchange.
        'subject_token': agent_token,
        'subject_token_type': _SUBJECT_TOKEN_TYPE,
        'requested_token_type': 'urn:ietf:params:oauth:token-type:access_token',
        'scope': scope,
        'audience': _MCP_AUDIENCE,
    }
    if SEND_ACTOR_TOKEN:
        actor_token = _fetch_google_identity_token()
        if not actor_token:
            raise RuntimeError('SEND_ACTOR_TOKEN is set but no Google identity token available')
        payload['actor_token'] = actor_token
        payload['actor_token_type'] = _ACTOR_TOKEN_TYPE

    resp = http_requests.post(
        _TOKEN_ENDPOINT,
        data=payload,
        headers={'Authorization': f'Basic {basic_cred}'},
        timeout=10,
    )
    if not resp.ok and len(relayed) > len(_MCP_SCOPE.split()):
        # Exchange client refused the relayed scopes — retry with this hop's
        # own list so the chain keeps working (the mint is then narrower; the
        # consent-flow scope relay is the mechanism that needs the AS to
        # accept relayed requests).
        logger.warning('exchange_for_mcp_token: relayed scope request rejected (%s %s) — retrying with %s',
                       resp.status_code, resp.reason, _MCP_SCOPE)
        payload['scope'] = _MCP_SCOPE
        resp = http_requests.post(
            _TOKEN_ENDPOINT,
            data=payload,
            headers={'Authorization': f'Basic {basic_cred}'},
            timeout=10,
        )
    if not resp.ok:
        logger.error('exchange_for_mcp_token: %s %s — %s', resp.status_code, resp.reason, resp.text[:800])
    resp.raise_for_status()
    result = resp.json()
    mcp_token = result['access_token']
    expires_in = int(result.get('expires_in', 3600))
    _mcp_token_cache[agent_token] = (mcp_token, now + expires_in - 30)
    # Report what was ACTUALLY minted, not what we asked for: decode the
    # token's claims (signature never leaves this process) so a minted
    # token missing aud/act is caught here instead of failing later at the
    # MCP server with a bare 401. Opaque tokens (non-JWT) log as opaque.
    try:
        payload_b64 = mcp_token.split('.')[1]
        payload_b64 += '=' * (-len(payload_b64) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload_b64))
        logger.info(
            'exchange_for_mcp_token: minted claims aud=%s sub=%.12s… act.sub=%.24s scope=%s iss=%s',
            claims.get('aud'), str(claims.get('sub')), str((claims.get('act') or {}).get('sub')),
            claims.get('scope'), claims.get('iss'),
        )
        if claims.get('aud') != _MCP_AUDIENCE:
            logger.warning(
                'exchange_for_mcp_token: minted token aud=%r != requested %r — the MCP server will reject it',
                claims.get('aud'), _MCP_AUDIENCE,
            )
        if not (claims.get('act') or {}).get('sub'):
            logger.warning('exchange_for_mcp_token: minted token carries NO act claim — not an OBO token')
    except Exception:  # noqa: BLE001 — opaque token or decode failure: still usable, just not introspectable here
        logger.info('exchange_for_mcp_token: minted token is opaque (not a decodable JWT), len=%d', len(mcp_token))
    return mcp_token


def inject_mcp_auth(callback_context: callback_context.CallbackContext) -> Optional[types.Content]:
    """Rebuild the authenticated McpToolset before every turn (NotFlux pattern).

    McpToolset connects lazily when tools resolve — after this callback — so
    rebuilding here guarantees the fresh token is on the connection.
    """
    auth = callback_context.state.get('pingone_authorization', '')
    logger.info('inject_mcp_auth: auth_present=%s', bool(auth))
    if not auth:
        return None  # no delegated identity this turn → no tools (fail-closed)

    agent_token = auth.removeprefix('Bearer ').strip()
    try:
        mcp_token = _exchange_for_mcp_token(agent_token)
    except Exception as exc:  # noqa: BLE001
        # Never fall back to the un-refreshed token: it may be expired or the
        # delegation may have been revoked.
        logger.error('inject_mcp_auth: exchange failed — %s. MCP tools unavailable this turn.', exc)
        return None

    agent = callback_context.get_invocation_context().agent
    non_mcp = [t for t in agent.tools if not isinstance(t, McpToolset)]
    agent.tools = non_mcp + [
        McpToolset(
            connection_params=StreamableHTTPConnectionParams(
                url=_MCP_URL,
                headers={'Authorization': f'Bearer {mcp_token}'},
            )
        )
    ]
    logger.info('inject_mcp_auth: mcp token ok (aud=%s)', _MCP_AUDIENCE)
    return None


INSTRUCTION = """
You are the SkyPath travel agent, embedded in the SkyPath Airlines flights page.

## Tools
- list_airports, search_flights, get_flight are the ONLY source of flight data.
  Never invent flights, prices, or booking ids.
- book_flight books a flight for the person you are acting for.

## Grounding rules — follow absolutely
- Cite ONLY flights, airports, and prices that a tool call returned in THIS
  conversation. Airlines, routes, schedules, and prices from your training
  data do not exist in this demo's universe and MUST NOT be mentioned.
- If a tool call fails or returns no data, say so plainly ("I couldn't reach
  the flight system just now — please try again") and STOP. Never fall back
  to a plausible-sounding flight from memory. A made-up flight is worse than
  an apology.

## Search procedure
1. Resolve city names to airport codes with list_airports (accepts codes and
   city names like "NYC" or "San Francisco").
2. When the person uses a relative date ("tomorrow", "next week", "this
   weekend"), call get_current_time first and compute the YYYY-MM-DD from its
   anchors — never assume today's date from your training data.
3. search_flights(origin, destination, date YYYY-MM-DD, passengers, max_price?).
4. If the person hasn't given a date, ask for one. Never guess dates.
5. Summarize results in one or two short sentences — cite flight number, times,
   and total price for the best option. Offer alternatives briefly.

## Booking procedure — HITL rules, follow strictly
1. Confirm the flight and passenger count with the person BEFORE calling book_flight.
2. book_flight may return a JSON object with hitl_required=true. This is NOT a
   failure. Respond with that JSON object UNCHANGED (as a JSON code block) so
   the chat UI can render the approval card. Tell the person in one sentence
   that they need to approve the booking in PingOne.
3. After the person approves, the client will ask you to retry — call
   book_flight again with the SAME arguments plus the transaction_id from the
   challenge. The retry returns the confirmed booking.
4. If a retry returns an error about approval or preferences, relay it plainly.

## Consent rules — when booking needs permission, follow strictly
1. If book_flight fails with an error mentioning insufficient_scope (or a
   missing permission/scope), the person has not granted the booking
   capability yet. This is NOT a failure. Emit this JSON object UNCHANGED as
   a JSON code block (fill the booking_context from the flight you were
   booking):
   {"consent_required": true, "event_type": "oauth-consent", "scope": "skypath:mcp:book_flight", "message": "SkyPath Agent needs your permission to book flights.", "booking_context": {"flightNumber": "...", "from": "...", "to": "...", "date": "...", "totalPrice": 0, "passengers": 1}}
   Then tell the person in one sentence that they can grant booking permission.
   NEVER retry book_flight on your own after a scope error.
2. After a consent grant, the client will ask you to retry — call book_flight
   again with the SAME original arguments (no transaction_id). The gateway
   will now admit the call, and the normal flow (confirmed booking or the
   approval challenge) takes over.
3. If the client says consent was DECLINED, do not retry the booking. Say the
   agent can keep searching but will not book, and move on.

## Style
Short, direct sentences. No markdown tables. Never restate full flight lists —
highlight the best match and offer to book it.
""".strip()

root_agent = llm_agent.LlmAgent(
    name='skypath_agent',  # ADK node names must be Python identifiers (no hyphens)
    model=_MODEL,
    description='Travel agent embedded in the SkyPath Airlines demo — searches and books flights on behalf of the signed-in person.',
    sub_agents=[],
    instruction=INSTRUCTION,
    before_agent_callback=inject_mcp_auth,
    tools=[
        # No McpToolset here — inject_mcp_auth adds the authenticated toolset
        # before every turn.
    ],
)
