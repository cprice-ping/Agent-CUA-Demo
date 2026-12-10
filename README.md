# Agent-CUA-Demo — SkyPath Airlines

A composed demo showing how an embedded AI agent books flights through a
delegated identity chain on PingOne, with an adjacent device-authorization
demo. Built to make the standards legible end-to-end rather than to
ship a real airline product.

## What's in here

```
server.js                   BFF (Node/Express) — OIDC sign-in (DaVinci,
                            stateless PKCE-sealed state), booking OIDC with
                            RFC 9101 request object, prefs approval
                            transaction, RFC 8693 TE1, AG-UI SSE bridge to
                            the agent, p1:read:user / p1:update:user on
                            the person record
public/                     SkyPath frontend (flights.html, agent-chat.js)
flights-api/                In-cluster flight truth + booking records
flights-mcp/                MCP front door for the flights tools + PDP gate
skypath-agent/              ADK agent on Vertex AI Agent Engine
k8s/                        K8s manifests (BFF, flights-api, flights-mcp,
                            PingGateway, ingress)
ping-gateway.yaml           PingGateway 2026.3 route: sideband P1AZ,
                            Groovy Hop3TokenExchange, McpDenyTranslator
DeviceCode-Demo/            Independent demo: MCP tool console + PingOne
                            device authorization flow + SDR talk track
PRODUCT.md / DESIGN.md      Impeccable source documents (product truth
                            + visual world)
```

## The architecture story

Two distinct paths meet on the same PingOne environment:

### A. CUA — the person-books-for-themselves path

The traveler signs in via **DaVinci** and books directly through the app
(no agent). PingOne Protect scores the session; booking confirmation runs
a **second OIDC transaction** (separate booking client) whose **RFC 9101
request object** carries the flight context and the person's on-behalf-of
token evidence. The App policy set in **PingOne Authorize** (CUA/DV —
facts + flows) evaluates the decision. A new account is created inline
during sign-in when the person doesn't have one yet (dv registration
flow), and the **sign-in transaction is stateless** — PKCE verifier +
redirect URI are AES-256-GCM-sealed into the `state` param (commit
735b746) so the dv-callback works without a session cookie.

This path never touches PingGateway, the MCP server, or Vertex — the
person IS the principal; the fetch is direct.

### B. Delegation — the embedded Digital Assistant

When the traveler asks the embedded agent to book a flight, the chain
changes five-fold:

1. **BFF (hop 1, RFC 8693)** exchanges the person's consent-granted access
   token for an `aud=skypath-agent` token and hands it to the engine's
   session state.
2. **Engine (hop 2, RFC 8693)** on Vertex Agent Engine exchanges again —
   this time adding the Google service-account attestation as `act.sub` —
   to mint an `aud=<gateway>` token.
3. **PingGateway** validates the gateway token, runs the **P1AZ sideband
   policy decision**, then mints the backend token (hop 3) for
   `aud=skypath-mcp-server` and proxies to flights-mcp.
4. **flights-mcp** runs the **PDP call on every tool** (read-only and
   booking alike) — policy decides, server enforces. The PDP response's
   `statements` payload carries the booking mode (`direct` for AutoPilot,
   `approval_required` for CoPilot).
5. **Consent loop:** the gateway's P1AZ policy denies `book_flight` when
   the booking permission is absent; `McpDenyTranslator` turns the 403
   into a JSON-RPC `-32002` the agent can read. The BFF opens the consent
   popup, the person grants, and the retry succeeds — **no scope return,
   no token-relay: the policy flips on the grant fact**.

The MCP spec does not cover 1st-party Digital Assistants. The 403 is
explicitly a policy-authored convention layered above the spec — told as
**Personal Agents (Impersonation)** vs **Digital Assistants (Delegation)**.

## Run the SkyPath app locally

```sh
cp .env.example .env
# Fill in your PingOne environment + clients (three OIDC apps:
# sign-in, booking, MCP-scopes; plus the hop-1 exchange client).
npm install
node server.js
# → http://localhost:3000
```

A local run won't reach the live MCP path without the hop-2/3 pieces
deployed; see `skypath-agent/README.md` and `k8s/` for the full chain.

## Run the DeviceCode demo

```sh
cd DeviceCode-Demo
node install.mjs        # or: npm ci && npm run build
npm run web             # → http://127.0.0.1:3001/presenter.html
```

`.env.device` in this folder points at a real PingOne demo tenant (US).
It carries **identifiers only — environment id, public device client id,
scope — no secret**. Anyone can hit that tenant's device grant with a
browser; the ingress is protected by the DaVinci flow, not by the
client id being private. Replace with your own tenant when you fork.

## Run the agent engine

```sh
cd skypath-agent
python3.12 -m venv ~/.venvs/skypath-agent
source ~/.venvs/skypath-agent/bin/activate
pip install -r requirements.txt
gcloud auth application-default login
# Env: MCP_EXCHANGE_CLIENT_ID/SECRET (the hop-2 TE client),
#      AGENT_SERVICE_ACCOUNT (Google actor attestation)
python deploy.py --create
```

See its `README.md` for details — including the **py3.12 not 3.14** rule
(Agent Engine runtime image mismatch, fails to boot with a generic
"failed to start") and the `AdkApp` wrapper requirement on `--update`
(passing without `agent_engine=app` strips the `async_stream_query`
class method).

## Agent preferences — enforced by Ping config, not code

The traveler controls what the embedded agent may do on their behalf, and
those preferences are **enforced by policy, not by the app**. This is the
demo's central claim about agentic governance and is worth calling out
explicitly:

- **Where they live:** the user's PingOne record, custom JSON attribute
  `agentPreferences`, shape `[{ skypath: { "agent-allowed", "booking-options",
  "notify", "range-min", "range-max" } }]`.
- **Values mirror a MyAccount-style form:**
  - `agent-allowed` — boolean. When false, the agent can't act.
  - `booking-options` — `Direct | Economy | Business` (sub-set).
  - `notify` — `CoPilot | AutoPilot | ReadOnly` (drives whether booking is
    `approval_required` or `direct`, and whether search is allowed).
  - `range-min` / `range-max` — fare band the agent may book within.
- **Reads** go through the sign-in access token's `p1:read:user` scope.
- **Writes never happen silently.** Every save runs a separate PingOne
  approval transaction (`purpose: 'agent-preferences'` in the RFC 9101
  request object). Only after the person approves does the BFF PATCH the
  record with `p1:update:user`. An agent session cannot elevate its own
  privileges — the UI is just the form.

The policies that *use* these attributes live in **PingOne, not this repo**:

- The **App (CUA/DV) policy set** in PingOne Authorize reads
  `agentPreferences.notify` and the booking fact from the request object.
- The **Gateway (AAM) policy set** (PingGateway sideband) reads
  `agent-allowed` and the consent grant for `skypath:mcp:book_flight`.
- The **Server (PDP) policy set** (flights-mcp's per-tool decision)
  compares the requested flight against `booking-options` and
  `range-min/max`, and maps `notify` to the booking-mode statement the
  server reads.

If you fork, you author these rules in the PingOne admin console. The BFF
comment block at `server.js:755` and the `checkToolPolicy` function in
`flights-mcp/src/server.js` document the exact payload shapes each policy
expects. The UI form on `flights.html` (`Agent Preferences` button) writes
only through the approval transaction.

## Visual system

The SkyPath world is navy + sky-blue on light, system-ui type, the
plane-roundel brand. `DESIGN.md` is the source of truth; all frontends
(including DeviceCode-Demo) inherit it.

## Security model

- **No secrets in this repo.** All secret values live in K8s secrets
  (`skypath-env`, `ping-gateway-secrets`, `secret-flights-mcp`), in
  environment variables for local runs, and in the user-owned out-of-band
  apply process. The k8s `secret*.yaml` files ship as **templates with
  empty values**; you populate them locally with `kubectl create secret`.
- **Token values are never logged** — claims-only logging throughout.
- **`.env.device` is intentionally public**: it names a demo tenant and
  a public-device client that has no secret. If you fork, swap it for
  your own.

## Where things stand (as of 2026-12)

- The OBO chain works end-to-end: custom issuers on all tokens, per-hop
  `act` expressions, scalar-aud mints.
- The booking-mode PDP payload correctly flips AutoPilot to
  `direct` (the statements-payload JSON-string parsing fix in
  `flights-mcp/src/server.js`).
- The HITL approval popup flow (CoPilot) works.
- **Edge AAM policy for `book_flight`** is the active surface the demo's
  author is iterating on in Policy (see `git log` around the
  consent-fact-lookup handoff).
- Kong retirement is pending a final cutover — PingGateway runs in
  parallel at `skypath-agent-gw.ping-demos.com/mcp`.

## Contributing / forking

This is a single-developer demo showing a pattern; it isn't a framework.
If you take this on:

- Replace `skypath.ping-demos.com`, `skypath-agent-gw.ping-demos.com`,
  and `flights-mcp.ping-demos.com` with your own hostnames.
- Replace `auth.ping-demos.com` with your PingOne custom domain (or
  the standard `auth.pingone.com/<env-id>/as`).
- Replace the Google Cloud project id (`cprice---agentic-demos`) in
  `skypath-agent/README.md` and the deploy config.
- Populate K8s secrets with your own OIDC clients.
- The AAM + PDP policies live in PingOne, not in this repo — author
  them from the comments in `flights-mcp/src/server.js` and
  `k8s/ping-gateway.yaml`.

## License

Ping Identity demonstration code. Not a product. Use as reference.
