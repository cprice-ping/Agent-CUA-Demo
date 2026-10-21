// SkyPath Flights MCP server — the agent's front door to the flights-api.
//
// Wire: MCP Streamable HTTP at /mcp (2025-06-18 spec via @modelcontextprotocol/sdk).
// Auth: PingOne JWT bearer on every tool call — the SkyPath BFF exchanges the
// person's sign-in token (RFC 8693) for an agent token with
//   aud = MCP_AUDIENCE (skypath-flights-mcp)
//   act.sub = the BFF's workload identity (must be in AUTHORIZED_ACTORS)
//   sub = the person (whose booking it is)
// Policy: per booking tool call, load the person's agentPreferences from the
// PingOne user record and enforce them server-side — the preferences edited
// through the approval-gated panel are the live gate for the agent path.
//
// Identity seams visible here (demo thesis):
//   transport  = this server's edge (JWT validation)
//   delegation = act.sub allowlist (who may act for the person)
//   policy     = agentPreferences (what the person permits)

import express from 'express';
import cors from 'cors';
import { createRemoteJWKSet, jwtVerify } from 'jose';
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
const JWKS_URI = process.env.PINGONE_JWKS_URI ?? `${ISSUER}/.well-known/jwks.json`;
const MCP_AUDIENCE = process.env.MCP_AUDIENCE ?? 'skypath-flights-mcp';
// Comma-separated workload identities allowed to be act.sub (the SkyPath BFF)
const AUTHORIZED_ACTORS = (process.env.AUTHORIZED_ACTORS ?? '').split(',').map(s => s.trim()).filter(Boolean);

// agentPreferences enforcement
const PINGONE_API_BASE = process.env.PINGONE_API_BASE ?? 'https://api.pingone.com/v1';
const PINGONE_ENV_ID = process.env.PINGONE_ENVIRONMENT_ID ?? '';
const PINGONE_WORKER_TOKEN_URL = process.env.PINGONE_WORKER_TOKEN_URL ?? `${ISSUER}/token`;
const PINGONE_WORKER_ID = process.env.PINGONE_WORKER_ID ?? '';
const PINGONE_WORKER_SECRET = process.env.PINGONE_WORKER_SECRET ?? '';

const jwks = createRemoteJWKSet(new URL(JWKS_URI));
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

const VALID_SCOPES = new Set(['skypath:flights', 'skypath:book', 'openid']);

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
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: ISSUER, audience: MCP_AUDIENCE });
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
    for (const s of scopes) if (!VALID_SCOPES.has(s)) scopes.splice(scopes.indexOf(s), 1);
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
    return unauthorized('Bearer error="invalid_token"', `Token validation failed: ${err.message}`);
  }
}

// ─── agentPreferences (per-call policy input) ────────────────────────────────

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

function parseStoredPreferences(raw) {
  const entry = Array.isArray(raw) ? raw[0] : raw;
  const skypath = entry && typeof entry === 'object' ? entry.skypath : null;
  return skypath && typeof skypath === 'object' ? skypath : null;
}

async function getAgentPreferences(sub) {
  // Dev bypass: a permissive dev profile so local/P2 testing can exercise the
  // HITL flow without a worker credential. NEVER set in production deploys.
  if (process.env.PREFS_DEV_ALLOW_ALL === 'true') {
    return { 'agent-allowed': true, 'booking-options': ['Direct', 'Economy', 'Business'], notify: 'AutoPilot', 'range-min': '0', 'range-max': '1000' };
  }
  if (!PINGONE_WORKER_ID || !PINGONE_WORKER_SECRET || !PINGONE_ENV_ID) return null; // policy layer unconfigured
  try {
    const token = await getWorkerToken();
    const res = await fetch(`${PINGONE_API_BASE}/environments/${PINGONE_ENV_ID}/users/${encodeURIComponent(sub)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = await res.json();
    return parseStoredPreferences(user.agentPreferences);
  } catch {
    return null;
  }
}

// Enforce the person's preferences against a prospective booking. Returns
// null when allowed, or a structured refusal the agent can read.
async function checkBookingPolicy(identity, flight) {
  const prefs = await getAgentPreferences(identity.sub);
  if (!prefs) {
    return { allowed: false, reason: 'No agentPreferences found for the caller. Ask the person to save their Agent Preferences first.' };
  }
  if (prefs['agent-allowed'] !== true) {
    return { allowed: false, reason: 'The person has not allowed agents to book on their behalf (agent-allowed is false).' };
  }
  if (prefs.notify === 'ReadOnly') {
    return { allowed: false, reason: 'The person set Operating Mode to Read-only: search is allowed, bookings are not.' };
  }
  const options = Array.isArray(prefs['booking-options']) ? prefs['booking-options'] : [];
  if (options.length) {
    const wanted = [];
    if (flight.stops === 0) wanted.push('Direct');
    if ((flight.cabin ?? '').toLowerCase() === 'business') wanted.push('Business');
    else wanted.push('Economy');
    if (!wanted.some(w => options.includes(w))) {
      return { allowed: false, reason: `Flight options [${options.join(', ')}] do not cover this itinerary (needs one of ${wanted.join('/')}).` };
    }
  }
  const min = Number(prefs['range-min'] ?? 0);
  const max = Number(prefs['range-max'] ?? 1000);
  if (Number.isFinite(min) && Number.isFinite(max) && (flight.totalPrice < min || flight.totalPrice > max)) {
    return { allowed: false, reason: `Total price $${flight.totalPrice} is outside the person's range $${min}-$${max}.` };
  }
  return { allowed: true };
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

  mcp.registerTool('list_airports', {
  title: 'List airports',
  description: 'List airports SkyPath serves (code, city, name). Use this to resolve city names to codes.',
  inputSchema: {},
}, async () => {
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
  const qs = new URLSearchParams({ from: origin, to: destination, date, passengers: String(passengers ?? 1) });
  const { ok, status, data } = await api(`/api/flights/${encodeURIComponent(flight_id)}?${qs}`);
  if (!ok) return toolError(data.error ?? `lookup failed (${status})`);
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
});

mcp.registerTool('book_flight', {
  title: 'Book flight (needs human approval)',
  description: 'Book a flight for the caller. A booking always requires the person\'s approval in PingOne (DaVinci flow): the tool returns hitl_required with a transaction_id and approval_url. Show the approval message to the person, and once they approve, call this tool again passing the same transaction_id to confirm.',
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
    const conf = await api(`/api/bookings/${encodeURIComponent(transaction_id)}/confirm`, { method: 'POST' });
    if (!conf.ok) {
      if (conf.status === 428) return toolError('The person has not approved this booking yet. Ask them to complete the approval in PingOne first.');
      return toolError(conf.data.error ?? `confirmation failed (${conf.status})`);
    }
    const b = conf.data.booking;
    return { content: [{ type: 'text', text: JSON.stringify({ booking: { id: b.id, status: b.status, flight: b.context.id, passengers: b.passengers, total: b.context.totalPrice } }) }] };
  }

  // First call: policy gate (agentPreferences), then create pending booking
  const policy = await checkBookingPolicy(identity, flight);
  if (!policy.allowed) return toolError(`Booking refused by the person's agent preferences: ${policy.reason}`);

  const create = await api('/api/bookings', {
    method: 'POST',
    body: JSON.stringify({
      bookingContext: { from: flight.from, to: flight.to, date: flight.date, passengers: flight.passengers, flightId: flight.id },
      createdBy: 'agent',
    }),
  });
  if (!create.ok) return toolError(create.data.error ?? `booking creation failed (${create.status})`);
  const record = create.data.booking;

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        hitl_required: true,
        event_type: 'davinci-approval',
        transaction_id: record.transactionId,
        message: `The booking (${flight.flightNumber} ${flight.from}→${flight.to} on ${flight.date}, $${flight.totalPrice}) needs the person's approval in PingOne. Tell the person to open the approval and, once approved, call this tool again with the transaction_id.`,
        approval_url: `${process.env.APPROVAL_APP_URL ?? 'https://skypath.ping-demos.com'}/flights.html?agent_approval=${record.transactionId}`,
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
    scopes_supported: ['skypath:flights', 'skypath:book'],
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
    ? { identity: { sub: 'dev-anonymous', actSub: 'dev-bypass', scopes: ['skypath:flights', 'skypath:book'], clientId: 'dev' }, token: null }
    : await validateBearer(req);
  if (verdict.status) {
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
