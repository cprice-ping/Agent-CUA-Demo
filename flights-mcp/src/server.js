// SkyPath Flights MCP server — the agent's front door to the flights-api.
//
// Wire: MCP Streamable HTTP at /mcp (2025-06-18 spec via @modelcontextprotocol/sdk).
// Auth: PingOne JWT bearer on every tool call — the SkyPath BFF exchanges the
// person's sign-in token (RFC 8693) for an agent token with
//   aud = skypath-agent (hop 1, BFF's exchange client)
// then the agent re-exchanges it (RFC 8693, 3rd-party: Google OIDC actor) for
//   aud = MCP_AUDIENCE (skypath-mcp-server)
//   act.sub = the agent's Google workload identity (must be in AUTHORIZED_ACTORS)
//   sub = the person (whose booking it is)
// Policy: the PingGateway (Agent Gateway) in front of this server owns edge
// scope enforcement and the per-tool-call PingOne Authorize decision (P1AZ
// sideband), then exchanges the gateway-facing token for an
// aud=skypath-mcp-server token before proxying (double-hop — NotFlux-MCP
// pattern). Booking shape — direct (AutoPilot) vs approval_required
// (CoPilot) — still comes from this server's own PDP call, whose statements
// payload carries { booking: ... }; the person's agentPreferences are
// evaluated inside that policy, not here.
//
// Identity seams visible here (demo thesis):
//   transport  = this server's edge (JWT validation)
//   delegation = act.sub allowlist (who may act for the person)
// Policy     = PingOne Authorize via the PDP (mode: direct vs approval_required);
//              edge scopes + per-tool policy live at the PingGateway in front

import express from 'express';
import cors from 'cors';
import { createRemoteJWKSet, jwtVerify, decodeJwt } from 'jose';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const PORT = parseInt(process.env.PORT ?? '8180', 10);
const PUBLIC_URL = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const FLIGHTS_API_URL = process.env.FLIGHTS_API_URL ?? 'http://localhost:8181';
const CORS_ORIGINS = (process.env.CORS_ORIGINS ?? 'https://skypath.ping-demos.com').split(',').map(s => s.trim());
const SKIP_AUTH = process.env.SKIP_AUTH === 'true';

// PingOne issuer/JWKS — the custom domain, environment-dropped
const ISSUER = process.env.PINGONE_ISSUER ?? 'https://auth.ping-demos.com/as';
// PingOne publishes jwks_uri as {issuer}/jwks (no .well-known segment) —
// confirmed against the custom domain's discovery document. Prefer fetching
// the discovery document at boot so the JWKS URI can never drift.
const JWKS_URI = process.env.PINGONE_JWKS_URI ?? `${ISSUER}/jwks`;
const MCP_AUDIENCE = process.env.MCP_AUDIENCE ?? 'skypath-mcp-server';
// PingOne Authorize decision endpoint dedicated to this MCP server (booking PDP)
const PDP_URL = process.env.PDP_URL ?? '';
// Comma-separated workload identities allowed to be act.sub (the SkyPath
// agent's Google workload identity, as mapped in by the exchange client's
// Trusted Issuers)
const AUTHORIZED_ACTORS = (process.env.AUTHORIZED_ACTORS ?? '').split(',').map(s => s.trim()).filter(Boolean);

// agentPreferences enforcement
const PINGONE_API_BASE = process.env.PINGONE_API_BASE ?? 'https://api.pingone.com/v1';
const PINGONE_ENV_ID = process.env.PINGONE_ENVIRONMENT_ID ?? '';
const PINGONE_WORKER_TOKEN_URL = process.env.PINGONE_WORKER_TOKEN_URL ?? `${ISSUER}/token`;
const PINGONE_WORKER_ID = process.env.PINGONE_WORKER_ID ?? '';
const PINGONE_WORKER_SECRET = process.env.PINGONE_WORKER_SECRET ?? '';

let jwks = null;
async function getJwks() {
  if (jwks) return jwks;
  // Prefer the discovery document's jwks_uri; fall back to the derived one.
  let uri = JWKS_URI;
  try {
    const disc = await fetch(`${ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) });
    if (disc.ok) {
      const d = await disc.json();
      if (d.jwks_uri) uri = d.jwks_uri;
    }
  } catch { /* derived fallback stands */ }
  console.log(`jwks: ${uri}`);
  jwks = createRemoteJWKSet(new URL(uri));
  return jwks;
}
const ALLOWED_ORIGINS = SKIP_AUTH ? ['*'] : CORS_ORIGINS;

// Request-scoped identity for tool callbacks. The MCP SDK invokes tool
// handlers somewhere inside transport.handleRequest; AsyncLocalStorage is
// the idiomatic Express way to carry the validated bearer through that call
// (the Python demos use contextvars for the same purpose).
const identityAsync = new AsyncLocalStorage();

function currentIdentity() {
  return identityAsync.getStore()?.identity ?? null;
}

function currentToken() {
  return identityAsync.getStore()?.token ?? null;
}

// ─── Identity validation ─────────────────────────────────────────────────────
// This server verifies WHO the caller is (issuer, audience, actor allowlist).
// It does NOT enforce scopes: the PingGateway (Agent Gateway) in front of
// this server owns scope/policy enforcement with PingOne Authorize, and
// exchanges the gateway-facing token for an aud=skypath-mcp-server token
// before proxying — an OBO token arrives pre-validated and policy-controlled,
// so a PERMIT means the tool call is received here and a DENY means it never
// is.

function unauthorized(wwwAuthenticate, message) {
  return {
    status: 401,
    headers: { 'WWW-Authenticate': wwwAuthenticate },
    body: { error: 'unauthorized', message },
  };
}

async function validateBearer(req) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    const resource = `${PUBLIC_URL}/.well-known/oauth-protected-resource`;
    return unauthorized(
      `Bearer resource_metadata="${resource}"`,
      'A bearer token issued for this MCP resource is required.',
    );
  }
  const token = header.slice(7);
  // Demo visibility: log the token's CLAIMS (never the signature) so the OBO
  // chain — who the token is for, who acted, for which audience — is visible
  // in the server logs. jose rejects unknown/failed verification before we
  // get here, so on failure decode unverified claims for the same snapshot.
  const logClaims = (claims, note) => {
    console.log(`[Auth] token claims (${note}):`, JSON.stringify({
      iss: claims.iss,
      aud: claims.aud,
      sub: claims.sub,
      client_id: claims.client_id,
      azp: claims.azp,
      act: claims.act,
      scope: claims.scope,
      exp: claims.exp,
    }));
  };
  try {
    const { payload } = await jwtVerify(token, await getJwks(), { issuer: ISSUER, audience: MCP_AUDIENCE });
    logClaims(payload, 'verified');
    if (payload.act && typeof payload.act === 'object' && payload.act.sub) {
      if (!AUTHORIZED_ACTORS.includes(payload.act.sub)) {
        return unauthorized('Bearer error="insufficient_scope"', `Actor "${String(payload.act.sub).slice(0, 40)}" is not an authorized intermediary.`);
      }
    } else {
      // No actor claim: the delegation chain is missing — an agent token
      // without an attested actor is refused (fail-closed).
      return unauthorized('Bearer error="insufficient_scope"', 'Token carries no act (on-behalf-of) claim; delegation is unattested.');
    }
    const scopes = String(payload.scope ?? '').split(' ').filter(Boolean);
    return {
      identity: {
        sub: payload.sub,
        actSub: payload.act.sub,
        scopes,
        clientId: payload.client_id ?? payload.azp ?? null,
      },
      token,
    };
  } catch (err) {
    // Claims snapshot of the REJECTED token (unverified decode — diagnostic
    // only; the token was already refused).
    try { logClaims(decodeJwt(token), 'REJECTED — unverified'); } catch { /* malformed */ }
    return unauthorized('Bearer error="invalid_token"', `Token validation failed: ${err.message}`);
  }
}

// ─── PingOne Authorize PDP (the policy decision point) ──────────────────────
// The booking decision lives in PingOne Authorize, evaluated at a decision
// endpoint dedicated to this MCP server:
//   PDP_URL = https://api.pingone.com/v1/environments/{envId}/decisionEndpoints/{id}
// Request shape (operator-defined policy inputs):
//   { parameters: { "Request.Token": <person access token JSON>,
//                   "Request.Booking": <flight summary JSON> },
//     userContext: { user: { id: <person sub> } } }
// The policy fetches the person's agentPreferences itself from the user id —
// this server sends identity + flight facts only. Client-credentials worker
// auth (PINGONE_WORKER_ID/SECRET) calls the endpoint.
//
// Dev bypass: PREFS_DEV_ALLOW_ALL=true skips the PDP so local testing can
// exercise the HITL flow without a worker credential. NEVER set in prod.

let workerTokenCache = { token: null, expires: 0 };

async function getWorkerToken() {
  if (workerTokenCache.token && Date.now() < workerTokenCache.expires - 30_000) {
    return workerTokenCache.token;
  }
  const res = await fetch(PINGONE_WORKER_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${PINGONE_WORKER_ID}:${PINGONE_WORKER_SECRET}`).toString('base64')}` },
    body: new URLSearchParams({ grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`worker token request failed: ${res.status}`);
  const data = await res.json();
  workerTokenCache = { token: data.access_token, expires: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return workerTokenCache.token;
}

// Tool authorization. EVERY tool call goes through the policy decision point —
// the gateway (AAM) admits the call at the edge, the PDP authorizes the actual
// tool invocation with full context (person, tool name, and — for booking —
// the transaction details). Returns { allowed: true, mode? } or
// { allowed: false, reason }: mode is only meaningful for book_flight
// ('direct' | 'approval_required', from the policy's statements payload
// ({ booking: ... })). Every PERMIT without a payload defaults to
// approval_required for booking: safe and CoPilot-correct. DENY → the tool
// surfaces the policy's reason to the agent. Fail-closed on any PDP problem.
async function checkToolPolicy(identity, personToken, toolName, flight = null) {
  if (process.env.PREFS_DEV_ALLOW_ALL === 'true') {
    // Dev bypass mirrors an unconfigured policy: PERMIT with the fallback
    // mode. PREFS_DEV_MODE=direct flips it to exercise AutoPilot locally.
    return { allowed: true, mode: process.env.PREFS_DEV_MODE === 'direct' ? 'direct' : 'approval_required' };
  }
  if (!PDP_URL || !PINGONE_WORKER_ID || !PINGONE_WORKER_SECRET) {
    return { allowed: false, reason: 'The policy decision point is not configured for this server — tool calls are disabled (fail-closed).' };
  }
  try {
    const token = await getWorkerToken();
    const parameters = {
      'Request.Token': JSON.stringify(decodeJwt(personToken)),
      // Which MCP tool the agent invoked — lets the policy branch per tool
      // (e.g. read-only free, book_flight gated) without token-shape
      // heuristics.
      'Request.ToolName': toolName,
      ...(flight && {
        'Request.Booking': JSON.stringify({
          flightId: flight.id,
          flightNumber: flight.flightNumber,
          from: flight.from,
          to: flight.to,
          date: flight.date,
          stops: flight.stops,
          totalPrice: flight.totalPrice,
          passengers: flight.passengers,
        }),
      }),
    };
    const payload = {
      parameters,
      userContext: {
        // environment.id is optional per the decision-request doc, but P1AZ's
        // user resolution needs the right environment — omitting it risks the
        // policy's user lookup (agentPreferences) not resolving.
        environment: PINGONE_ENV_ID ? { id: PINGONE_ENV_ID } : undefined,
        user: { id: identity.sub },
      },
    };
    // Policy tuning: log the exact PDP request + response so the AZ policy
    // author can see the values arriving. The token payload includes the
    // person's claims — acceptable for the demo while the policy is being
    // authored; drop to payload-shape-only logging once the policy is final.
    console.log('[PDP] request:', JSON.stringify(payload, null, 2));
    const res = await fetch(PDP_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('[PDP] response:', res.status, body.slice(0, 500));
      return { allowed: false, reason: `The policy decision point returned ${res.status} — tool calls are disabled until it recovers (fail-closed).` };
    }
    const decision = await res.json();
    console.log('[PDP] response:', JSON.stringify(decision, null, 2));
    // PingOne Authorize decision endpoints return { decision: "Permit"|"Deny" } (or in a
    // `result`/`policy` wrapper depending on the policy tree). Normalize both.
    const outcome = (decision.decision ?? decision.result ?? decision.Decision ?? '').toString().toLowerCase();
    if (outcome === 'permit') {
      // The policy tags the booking shape in its statements payload
      // ({ booking: 'direct' | 'approval_required' }) — AutoPilot vs CoPilot.
      // Read-only tools don't get a payload; the mode is ignored for them.
      // P1AZ may serialize the payload as a JSON-encoded STRING depending on
      // how the statement is authored — accept both shapes.
      const statements = Array.isArray(decision.statements) ? decision.statements : [];
      const raw = statements.map(s => s?.payload).find(p => p && (typeof p === 'object' || typeof p === 'string'));
      let stmtPayload = null;
      if (typeof raw === 'string') {
        try { stmtPayload = JSON.parse(raw); } catch { /* malformed payload — fall through */ }
      } else {
        stmtPayload = raw ?? null;
      }
      const mode = stmtPayload?.booking === 'direct' ? 'direct' : 'approval_required';
      return { allowed: true, mode };
    }
    return { allowed: false, reason: decision.reason ?? decision.message ?? `The person's policy denied this tool call (${outcome || 'no decision'}).` };
  } catch (err) {
    return { allowed: false, reason: `The policy decision point is unreachable (${err.message}) — tool calls are disabled (fail-closed).` };
  }
}

// ─── Tool implementations (flights-api HTTP) ────────────────────────────────

async function api(pathname, init = {}) {
  const res = await fetch(`${FLIGHTS_API_URL}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function toolError(message) {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true };
}

// ─── MCP server + tools ──────────────────────────────────────────────────────
// buildServer() creates a fresh McpServer per connection — the SDK binds one
// Protocol instance to one transport, so every MCP session gets its own
// server built from these same registrations.

function buildServer() {
  const mcp = new McpServer({ name: 'skypath-flights', version: '1.0.0' });

  // Date grounding: the model's sense of "today" drifts (training cutoff,
  // long sessions), and search/book reject past dates. This tool anchors
  // relative phrases — "tomorrow", "next Friday", "this year is 2026" — to
  // the service's actual clock. Deterministic, no tz database, and the LLM
  // does the arithmetic from the returned anchors.
  mcp.registerTool('get_current_time', {
    title: 'Get current time',
    description: 'Get the current date and time (UTC and demo-local). Call this whenever the person uses relative dates like "tomorrow", "next week", or "this weekend" — resolve them against this before searching. Dates are YYYY-MM-DD.',
    inputSchema: {},
  }, async () => {
    const identity = currentIdentity();
    if (!identity) return toolError('identity context missing');
    const policy = await checkToolPolicy(identity, currentToken(), 'get_current_time');
    if (!policy.allowed) return toolError(policy.reason);
    const now = new Date();
    const payload = {
      iso_now: now.toISOString(),
      utc_date: now.toISOString().slice(0, 10),
      utc_weekday: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][now.getUTCDay()],
      utc_year: now.getUTCFullYear(),
      tomorrow_utc: new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10),
      // Search/book treat a date as valid until end-of-day UTC, so state the
      // offset the model should apply to stay on the safe side.
      note: 'Booking dates are interpreted in UTC. For "tomorrow" use tomorrow_utc; add days to utc_date for other relative dates.',
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
  });

  mcp.registerTool('list_airports', {
  title: 'List airports',
  description: 'List airports SkyPath serves (code, city, name). Use this to resolve city names to codes.',
  inputSchema: {},
}, async () => {
  const identity = currentIdentity();
  if (!identity) return toolError('identity context missing');
  const policy = await checkToolPolicy(identity, currentToken(), 'list_airports');
  if (!policy.allowed) return toolError(policy.reason);
  const { ok, data } = await api('/api/airports');
  return ok
    ? { content: [{ type: 'text', text: JSON.stringify(data) }] }
    : toolError(`flights-api unreachable: ${data.error ?? 'unknown'}`);
});

mcp.registerTool('search_flights', {
  title: 'Search flights',
  description: 'Search flights between two airports on a date (YYYY-MM-DD, today or later). Returns the matching flights with ids, times, durations, stops, and total price.',
  inputSchema: {
    origin: z.string().describe('Origin airport code (e.g. JFK) — resolve city names with list_airports first'),
    destination: z.string().describe('Destination airport code (e.g. LHR)'),
    date: z.string().describe('Travel date, YYYY-MM-DD'),
    passengers: z.number().int().min(1).max(4).optional().describe('Passenger count, 1-4 (default 1)'),
    max_price: z.number().optional().describe('Optional maximum total price filter'),
  },
}, async ({ origin, destination, date, passengers, max_price }) => {
  const identity = currentIdentity();
  if (!identity) return toolError('identity context missing');
  const policy = await checkToolPolicy(identity, currentToken(), 'search_flights');
  if (!policy.allowed) return toolError(policy.reason);
  const { ok, status, data } = await api('/api/search', {
    method: 'POST',
    body: JSON.stringify({ from: origin, to: destination, date, passengers: passengers ?? 1, maxPrice: max_price }),
  });
  if (!ok) return toolError(data.error ?? `search failed (${status})`);
  return { content: [{ type: 'text', text: JSON.stringify({ count: data.count, flights: data.flights }) }] };
});

mcp.registerTool('get_flight', {
  title: 'Get flight',
  description: 'Get one flight by id (from a previous search) with full schedule details.',
  inputSchema: {
    flight_id: z.string().describe('Flight id like SP709-2026-10-21'),
    origin: z.string().describe('Origin airport code used in the search'),
    destination: z.string().describe('Destination airport code used in the search'),
    date: z.string().describe('Travel date used in the search (YYYY-MM-DD)'),
    passengers: z.number().int().min(1).max(4).optional().describe('Passenger count used in the search (default 1)'),
  },
}, async ({ flight_id, origin, destination, date, passengers }) => {
  const identity = currentIdentity();
  if (!identity) return toolError('identity context missing');
  const policy = await checkToolPolicy(identity, currentToken(), 'get_flight');
  if (!policy.allowed) return toolError(policy.reason);
  const qs = new URLSearchParams({ from: origin, to: destination, date, passengers: String(passengers ?? 1) });
  const { ok, status, data } = await api(`/api/flights/${encodeURIComponent(flight_id)}?${qs}`);
  if (!ok) return toolError(data.error ?? `lookup failed (${status})`);
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
});

mcp.registerTool('book_flight', {
  title: 'Book flight',
  description: 'Book a flight for the caller. The caller\'s policy decides the flow: some bookings confirm immediately; others return hitl_required with a transaction_id and approval_url — show that JSON to the person unchanged, and once they approve, call this tool again passing the same transaction_id to confirm. If the gateway rejects the call for a missing scope (insufficient_scope), do not treat it as an error: surface the consent request to the person (consent_required).',
  inputSchema: {
    flight_id: z.string().describe('Flight id from a previous search'),
    origin: z.string().describe('Origin airport code used in the search'),
    destination: z.string().describe('Destination airport code used in the search'),
    date: z.string().describe('Travel date used in the search (YYYY-MM-DD)'),
    passengers: z.number().int().min(1).max(4).optional().describe('Passenger count (default 1)'),
    transaction_id: z.string().optional().describe('HITL transaction id from a previous approval challenge — pass it after the person has approved'),
  },
}, async ({ flight_id, origin, destination, date, passengers, transaction_id }) => {
  const identity = currentIdentity();
  if (!identity) return toolError('identity context missing');

  // Resolve the flight first (also validates it exists for these coordinates)
  const qs = new URLSearchParams({ from: origin, to: destination, date, passengers: String(passengers ?? 1) });
  const lookup = await api(`/api/flights/${encodeURIComponent(flight_id)}?${qs}`);
  if (!lookup.ok) return toolError(lookup.data.error ?? `unknown flight ${flight_id}`);
  const flight = lookup.data.flight;

  // Confirm-path (retry after approval)
  if (transaction_id) {
    const policy = await checkToolPolicy(identity, currentToken(), 'book_flight');
    if (!policy.allowed) return toolError(policy.reason);
    const conf = await api(`/api/bookings/${encodeURIComponent(transaction_id)}/confirm`, { method: 'POST' });
    if (!conf.ok) {
      if (conf.status === 428) return toolError('The person has not approved this booking yet. Ask them to complete the approval in PingOne first.');
      return toolError(conf.data.error ?? `confirmation failed (${conf.status})`);
    }
    const b = conf.data.booking;
    return { content: [{ type: 'text', text: JSON.stringify({ booking: { id: b.id, status: b.status, flight: b.context.id, passengers: b.passengers, total: b.context.totalPrice } }) }] };
  }

  // First call: the PDP decides the booking shape. DENY → structured refusal.
  // PERMIT + booking:'direct' (AutoPilot) → confirmed in one call.
  // PERMIT + booking:'approval_required' (CoPilot, or a PERMIT with no
  // payload) → pending + HITL challenge.
  const policy = await checkToolPolicy(identity, currentToken(), 'book_flight', flight);
  if (!policy.allowed) return toolError(`Booking refused by the person's agent preferences: ${policy.reason}`);

  const direct = policy.mode === 'direct';
  const create = await api('/api/bookings', {
    method: 'POST',
    body: JSON.stringify({
      bookingContext: { from: flight.from, to: flight.to, date: flight.date, passengers: flight.passengers, flightId: flight.id },
      createdBy: 'agent',
      ...(direct ? { status: 'confirmed' } : {}),
    }),
  });
  if (!create.ok) return toolError(create.data.error ?? `booking creation failed (${create.status})`);
  const record = create.data.booking;

  if (direct) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          booking: { id: record.id, status: record.status, flight: record.context.id, passengers: record.passengers, total: record.context.totalPrice },
          message: `Booked ${flight.flightNumber} ${flight.from}→${flight.to} on ${flight.date} — $${flight.totalPrice}, confirmed. The person pre-authorized automated booking (AutoPilot).`,
        }),
      }],
    };
  }

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        hitl_required: true,
        event_type: 'davinci-approval',
        transaction_id: record.transactionId,
        message: `The booking (${flight.flightNumber} ${flight.from}→${flight.to} on ${flight.date}, $${flight.totalPrice}) needs the person's approval in PingOne. Tell the person to open the approval and, once approved, call this tool again with the transaction_id.`,
        approval_url: `${process.env.APPROVAL_APP_URL ?? 'https://skypath.ping-demos.com'}/agent-approval/${record.transactionId}`,
        booking_context: { flightNumber: flight.flightNumber, from: flight.from, to: flight.to, date: flight.date, totalPrice: flight.totalPrice, passengers: flight.passengers },
      }),
    }],
  };
});

  return mcp;
}

const transports = new Map(); // sessionId → { transport, server }

// ─── Express app ─────────────────────────────────────────────────────────────

const app = express();
app.set('trust proxy', 1);
app.use(cors({ origin: ALLOWED_ORIGINS.includes('*') ? true : ALLOWED_ORIGINS, credentials: false }));
app.use(express.json({ limit: '1mb' }));

// RFC 9728 protected-resource metadata (lets OAuth clients discover how to
// get a token for this resource)
app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  res.json({
    resource: PUBLIC_URL,
    authorization_servers: [ISSUER],
    scopes_supported: ['skypath:mcp:flights'],
    bearer_methods_supported: ['header'],
  });
});

app.get('/health', async (_req, res) => {
  let api = 'unknown';
  try { api = (await api_healthcheck()) ? 'ok' : 'degraded'; } catch { api = 'unreachable'; }
  res.json({ ok: true, service: 'skypath-flights-mcp', flightsApi: api, skipAuth: SKIP_AUTH });
});

async function api_healthcheck() {
  const res = await fetch(`${FLIGHTS_API_URL}/health`, { signal: AbortSignal.timeout(3000) });
  return res.ok;
}

const MCP_ENDPOINT = '/mcp';

app.all(MCP_ENDPOINT, async (req, res) => {
  const verdict = SKIP_AUTH
    ? { identity: { sub: 'dev-anonymous', actSub: 'dev-bypass', scopes: ['skypath:mcp:flights'], clientId: 'dev' }, token: null }
    : await validateBearer(req);
  if (verdict.status) {
    // Log why the bearer was rejected — silent 401s made the agent-path
    // failures undiagnosable (values only, never the token itself).
    console.warn(`[Auth] 401: ${verdict.body?.message ?? 'unknown'}`);
    res.status(verdict.status).set(verdict.headers).json(verdict.body);
    return;
  }

  const sessionId = req.headers['mcp-session-id'];
  let entry = sessionId ? transports.get(sessionId) : undefined;

  if (!entry) {
    // One McpServer per connection: the SDK binds a Protocol to exactly one
    // transport, so stateless/new sessions each get their own server built
    // from the same tool registrations. The transport's sessionId is only
    // assigned once it processes the initialize message, so index the entry
    // after handling and re-key on close.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), enableJsonResponse: false });
    const server = buildServer();
    await server.connect(transport);
    entry = { transport, server };
    transport.onclose = () => {
      if (transport.sessionId) transports.delete(transport.sessionId);
    };
    await identityAsync.run({ identity: verdict.identity, token: verdict.token }, () =>
      transport.handleRequest(req, res, req.body));
    if (transport.sessionId) transports.set(transport.sessionId, entry);
    return;
  }

  // Tool callbacks read the caller's identity through AsyncLocalStorage —
  // request-scoped by construction (mirrors the sibling demos' contextvars).
  await identityAsync.run({ identity: verdict.identity, token: verdict.token }, () =>
    entry.transport.handleRequest(req, res, req.body));
});

app.listen(PORT, () => {
  console.log(`\n🔌 SkyPath Flights MCP → http://localhost:${PORT}${MCP_ENDPOINT}`);
  console.log(`   issuer: ${ISSUER}`);
  console.log(`   audience: ${MCP_AUDIENCE}`);
  console.log(`   flights-api: ${FLIGHTS_API_URL}`);
  console.log(`   auth: ${SKIP_AUTH ? 'SKIP (dev)' : 'required'} · actors: ${AUTHORIZED_ACTORS.length || 'none configured'}\n`);
});
