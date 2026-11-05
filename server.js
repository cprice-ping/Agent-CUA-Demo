'use strict';
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const { Issuer, generators } = require('openid-client');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('node:stream');

const app = express();
const PORT = process.env.PORT || 3000;

const {
  PINGONE_CLIENT_ID,
  PINGONE_CLIENT_SECRET,
  PINGONE_ENVIRONMENT_ID,
  PINGONE_REGION = 'com',       // 'com' | 'eu' | 'asia' | 'ca'
  PINGONE_BOOKING_CLIENT_ID,
  PINGONE_BOOKING_CLIENT_SECRET,
  SESSION_SECRET,
  APP_BASE_URL,
  // Optional PingOne custom domain (e.g. https://auth.ping-demos.com).
  // Environment-dropped: PingOne binds the host to one environment, so the
  // issuer is the bare host + /as with NO environment id in the path.
  PINGONE_CUSTOM_DOMAIN,
  // Embedded agent (Vertex AI Agent Engine) — see skypath-agent/.
  AGENT_RESOURCE,                // projects/{p}/locations/{l}/reasoningEngines/{id}
  AGENT_REGION = 'us-west1',
  EXCHANGE_CLIENT_ID,
  EXCHANGE_CLIENT_SECRET,
  // Hop 1 (this BFF, at PingOne): person access token → agent_token. NOT an
  // OBO exchange — the person stays the sub, no act claim. The point is
  // downscoping: aud=skypath-agent restricts where this token is acceptable,
  // so the agent can't present it directly to any API — only the hop-2
  // exchange (which mints the aud=skypath-mcp-server OBO token) will take it.
  AGENT_TOKEN_AUDIENCE = 'skypath-agent',
  AGENT_SCOPE = 'skypath:agent',
  // The booking capability consented through the OAuth popup (DaVinci policy
  // keyed on purpose: 'agent-booking-consent'). Scopes are never granted by
  // this code: both exchanges request what they hold and PingOne clamps the
  // mint to the person's consented scopes (PEL) — this var only names which
  // scope the consent UX is for.
  AGENT_MCP_BOOKING_SCOPE = 'skypath:mcp:book_flight',
  // Dedicated MCP-scopes OIDC app. PingOne can't mint one token carrying both
  // P1 API scopes (p1:*) and custom-resource scopes — so the booking
  // capability (AGENT_MCP_BOOKING_SCOPE) is consented and held on THIS app's
  // token, never on the person sign-in token. Its token set is the chain's
  // TE1 subject post-consent (session.mcpTokens); pre-consent the chain runs
  // off the person token with no MCP scopes to relay.
  PINGONE_MCP_CLIENT_ID,
  PINGONE_MCP_CLIENT_SECRET,
  // acr_values for the OAuth consent popup; empty = no acr_values param.
  CONSENT_ACR_VALUES = '',
  GOOGLE_APPLICATION_CREDENTIALS_JSON, // GCP SA key (JSON) for the Agent Engine API
} = process.env;

// PingOne MyAccount lives under the custom domain (env ID is dropped for
// apps.pingone.com mappings); land on the profile view. Fall back to the
// stock apps host.
const myAccountUrl = PINGONE_CUSTOM_DOMAIN
  ? `${PINGONE_CUSTOM_DOMAIN.replace(/\/+$/, '')}/myaccount/#profile`
  : `https://apps.pingone.${PINGONE_REGION}/${PINGONE_ENVIRONMENT_ID}/myaccount/#profile`;

// Custom domains map the auth and apps hosts but NOT api.pingone.com.
const PINGONE_API_BASE = 'https://api.pingone.com/v1';

// ─── Embedded agent (Vertex AI Agent Engine BFF) ─────────────────────────────
// The browser never talks to Google. The app holds the person token in
// session, exchanges it for an agent token (RFC 8693, aud=skypath-agent,
// act.sub = this app's exchange identity), creates the Vertex session with
// that token in state, and pipes streamQuery NDJSON to the browser as AG-UI
// SSE. Pattern: NotFlux notflux-app/backend/src/server.ts.

const AGENT_ENABLED = Boolean(AGENT_RESOURCE && EXCHANGE_CLIENT_ID && EXCHANGE_CLIENT_SECRET);
const AGENT_API_BASE = AGENT_RESOURCE
  ? `https://${AGENT_REGION}-aiplatform.googleapis.com/v1/${AGENT_RESOURCE}`
  : null;

// GCP credential for the Agent Engine API. A service-account key from the
// k8s secret (GOOGLE_APPLICATION_CREDENTIALS_JSON) — the demo-simple path;
// WIF via a projected SA token is the production upgrade.
let _googleAuthClient = null;
async function getGoogleAuthClient() {
  if (_googleAuthClient) return _googleAuthClient;
  if (!GOOGLE_APPLICATION_CREDENTIALS_JSON) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS_JSON is not configured');
  }
  const credentials = JSON.parse(
    Buffer.from(GOOGLE_APPLICATION_CREDENTIALS_JSON, 'base64').toString('utf8'),
  );
  const { GoogleAuth } = await import('google-auth-library');
  _googleAuthClient = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  return _googleAuthClient;
}

async function getGoogleBearer() {
  const auth = await getGoogleAuthClient();
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  if (!token) throw new Error('could not obtain a Google access token');
  return token;
}

// RFC 8693: person/consent access token → agent token for the chain.
// aud = skypath-agent (SCALAR); the agent re-exchanges it for the gateway
// token, whose act.sub the chain attests.
//
// Scope model (scalar-aud everywhere): each hop requests ONLY its own
// aud-driving scope — TE1 skypath:agent, TE2 skypath:agent:gw, TE3 the MCP
// scopes. A cross-resource request makes PingOne mint aud as an ARRAY,
// eroding next-hop separation, so no hop relays the subject's scopes. The
// booking scope enters at TE3, PEL-clamped on the user's consent grant —
// the AS remains the only place a scope enters the chain.
let _agentTokenCache = { key: null, token: null, expires: 0 };
async function exchangeForAgentToken(subjectToken, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && _agentTokenCache.key === subjectToken && _agentTokenCache.token && now < _agentTokenCache.expires) {
    return _agentTokenCache.token;
  }
  const issuerBase = issuerUrl();
  // TE1 requests ONLY this hop's scope: aud stays SCALAR (skypath-agent). A relayed
  // cross-resource request (adding skypath:mcp:book_flight) makes PingOne mint aud as
  // an ARRAY — eroding next-hop separation (the agent token would be acceptable beyond
  // hop-2). The booking scope enters the chain at TE3 instead, PEL-clamped on the
  // user's consent grant.
  const doExchange = async (scope) => {
    const res = await fetch(`${issuerBase}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${EXCHANGE_CLIENT_ID}:${EXCHANGE_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: subjectToken,
        // Hop 1 is 1st-party: the person token is PingOne-issued (DaVinci-minted
        // access token), typed as access_token. PingOne stamps act.sub from this
        // client's own identity — the BFF as acting intermediary.
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        audience: AGENT_TOKEN_AUDIENCE,
        scope,
      }),
      signal: AbortSignal.timeout(10000),
    });
    return res;
  };
  let res = await doExchange(AGENT_SCOPE);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`agent token exchange failed: ${res.status} ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  // Ground-truth for the relay chain: log the MINTED scope set (claims only, never the
  // token) — shows whether the AS's PEL included the relayed MCP scopes or narrowed.
  const mintedScope = String(decodeJwtPayload(data.access_token).scope ?? '(opaque)');
  // The JWT typ header — PingOne's TE validates subject_token_type against it; a
  // multi-resource mint may carry a different typ than a single-resource one, which
  // would explain hop-2's "Token does not match the provided token type".
  let mintedTyp = '(not-a-jwt)';
  try {
    const h = data.access_token.split('.');
    mintedTyp = JSON.parse(Buffer.from(h[0], 'base64url').toString('utf8')).typ ?? '(no typ)';
  } catch { /* opaque */ }
  console.log('[Exchange] minted agent token scope:', mintedScope, '· typ:', mintedTyp,
    '· claims:', JSON.stringify(decodeJwtPayload(data.access_token)));
  // The SUBJECT's act claim is the other half of the type-mismatch triage: if the
  // person/consent token itself carries a broken act (e.g. DaVinci minting
  // act={sub:"unknown"}), the Agent resource's passthrough copies it onto the agent
  // token and hop-2's jwt-typed subject validation rejects the whole token.
  console.log('[Exchange] TE1 subject claims:', JSON.stringify(decodeJwtPayload(subjectToken)));
  _agentTokenCache = {
    key: subjectToken,
    token: data.access_token,
    expires: now + (data.expires_in ?? 3600) * 1000 - 30_000,
  };
  return _agentTokenCache.token;
}

// TE1 subject selection: the chain's subject token is the MCP app's token
// once consent exists (it holds skypath:mcp:book_flight for the relay);
// pre-consent it falls back to the person sign-in token (no MCP scopes to
// relay — searches still work, booking hits the 403 → consent flow). Both
// carry the same person sub, so hops 2/3 are identical either way.
function agentChainSubjectToken(req) {
  return req.session.mcpTokens?.access_token ?? req.session.tokens?.access_token ?? null;
}

const isProduction = process.env.NODE_ENV === 'production';
let publicOrigin = APP_BASE_URL || (!isProduction ? `http://localhost:${PORT}` : null);
try {
  if (publicOrigin) {
    const parsedOrigin = new URL(publicOrigin);
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash) {
      publicOrigin = null;
    } else {
      publicOrigin = parsedOrigin.origin;
    }
  }
} catch {
  publicOrigin = null;
}

function baseUrl() {
  return publicOrigin;
}

function isPlaceholderSecret(secret) {
  return !secret || secret === 'skypath-demo-secret-CHANGE-IN-PROD' || secret === 'change-me-to-a-long-random-secret';
}

// Flight data moved to the flights-api service (the agent's MCP path fronts
// the same API). The app calls it in-cluster; the browser keeps the same
// engine module for instant client-side rendering.
const FLIGHTS_API_URL = process.env.FLIGHTS_API_URL || 'http://localhost:8181';

// Canonical booking-context validation now delegates to the API, which
// re-resolves the selection server-side (same PRNG contract). Returns the
// canonical flight object or null — the same contract the local function
// used to have.
async function canonicalBookingContext(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try {
    const res = await fetch(`${FLIGHTS_API_URL}/api/bookings/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookingContext: input }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.booking ?? null;
  } catch {
    return null;
  }
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// ─── Token snapshot + agent-claim heuristics ─────────────────────────────────

// Snapshot the raw JWT strings the app received so the token inspector can
// decode them client-side. Tokens live in server-side session storage only.
function buildTokenSnapshot(tokenSet) {
  if (!tokenSet) return null;
  return {
    id_token: tokenSet.id_token ?? null,
    access_token: tokenSet.access_token ?? null,
    token_type: tokenSet.token_type ?? null,
    scope: tokenSet.scope ?? null,
    expires_at: tokenSet.expires_at ?? null,
    received_at: Math.floor(Date.now() / 1000),
  };
}

// On-behalf-of detection over a decoded token payload. The access token
// issued alongside the ID token is the on-behalf-of token minted at sign-in
// when agent detection fired. An agent OBO token carries the RFC 8693 actor
// claim `act: { sub: "<agent client>" }` — that is the sole marker.
function detectAgentClaims(claims) {
  const evidence = [];
  if (!claims || typeof claims !== 'object') return { isAgent: false, evidence };
  if (claims.act && typeof claims.act === 'object') {
    evidence.push({ claim: 'act', value: claims.act });
  }
  return { isAgent: evidence.length > 0, evidence };
}

// Decode a JWT payload segment (base64url) — returns {} for opaque tokens.
function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return {};
  const seg = jwt.split('.');
  if (seg.length < 2) return {};
  try {
    return JSON.parse(Buffer.from(seg[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

// Agent verdict for a token set: the sign-in access token is the on-behalf-of
// token when agent detection fired, so read its payload. An opaque access
// token leaves the status undetermined.
function agentVerdict(tokenSet) {
  const payload = decodeJwtPayload(tokenSet?.access_token);
  const verdict = detectAgentClaims(payload);
  if (tokenSet?.access_token && Object.keys(payload).length === 0) {
    return { ...verdict, opaque: true };
  }
  return verdict;
}

// Diagnose why a booking payload failed validation. The canonical check now
// runs in the flights-api, so the app only reports the failure plus the
// fields the client itself sent — no tokens or PII.
function bookingRejectionReason(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'missing or malformed bookingContext body';
  const { from, to, date, passengers, flightId } = input;
  if (from !== undefined && to !== undefined) {
    return `rejected by flights-api at ${FLIGHTS_API_URL} (from=${String(from).slice(0, 8)} to=${String(to).slice(0, 8)} date=${String(date).slice(0, 12)} pax=${String(passengers).slice(0, 6)} flightId="${String(flightId).slice(0, 16)}")`;
  }
  return 'malformed bookingContext';
}

// ─── Trust ingress proxy for TLS termination ────────────────────────────────
app.set('trust proxy', 1);

// ─── Session ─────────────────────────────────────────────────────────────────
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000, // 8 hours
    sameSite: 'lax',
  },
}));

// ─── Body parsing ─────────────────────────────────────────────────────────────
app.use(express.json({ limit: '32kb' }));

function requireApiAuth(req, res, next) {
  if (!req.session?.user) return res.status(401).json({ authenticated: false, error: 'Authentication required' });
  next();
}

// ─── OIDC issuer + clients (lazy init, cached) ───────────────────────────────

// Issuer URL: the custom domain when set (environment-dropped host — no env id
// in the path), otherwise the standard regional env-scoped endpoint.
function issuerUrl() {
  if (PINGONE_CUSTOM_DOMAIN) {
    try {
      const parsed = new URL(PINGONE_CUSTOM_DOMAIN);
      if (parsed.protocol === 'https:' && !parsed.pathname.replace(/\/+$/, '')) {
        return `${parsed.origin}/as`;
      }
    } catch { /* fall through to standard endpoint */ }
  }
  return `https://auth.pingone.${PINGONE_REGION}/${PINGONE_ENVIRONMENT_ID}/as`;
}

// Authorize endpoint for building redirect targets. The discovery document on
// a custom domain publishes the same host, but keeping this derived from the
// same switch avoids any drift between the client metadata and the hand-built
// authorize URL used for the request-object POST.
function authorizeEndpoint() {
  return `${issuerUrl()}/authorize`;
}

let _oidcClient = null;

async function getOidcClient() {
  if (_oidcClient) return _oidcClient;

  const issuer = await Issuer.discover(issuerUrl());

  _oidcClient = new issuer.Client({
    client_id: PINGONE_CLIENT_ID,
    ...(PINGONE_CLIENT_SECRET && { client_secret: PINGONE_CLIENT_SECRET }),
    response_types: ['code'],
    token_endpoint_auth_method: PINGONE_CLIENT_SECRET ? 'client_secret_basic' : 'none',
  });

  return _oidcClient;
}

let _bookingOidcClient = null;

// Shared by booking and preferences authorization: both are second
// OIDC transactions whose decision lives in the DaVinci flow's P1AZ
// policy call, keyed off the request object's claims (purpose,
// booking / preferences) — not off which client initiated them.
async function getBookingOidcClient() {
  if (_bookingOidcClient) return _bookingOidcClient;

  const issuer = await Issuer.discover(issuerUrl());

  _bookingOidcClient = new issuer.Client({
    client_id: PINGONE_BOOKING_CLIENT_ID,
    ...(PINGONE_BOOKING_CLIENT_SECRET && { client_secret: PINGONE_BOOKING_CLIENT_SECRET }),
    response_types: ['code'],
    token_endpoint_auth_method: PINGONE_BOOKING_CLIENT_SECRET ? 'client_secret_basic' : 'none',
  });

  return _bookingOidcClient;
}

// Dedicated MCP-scopes OIDC app (PINGONE_MCP_CLIENT_ID): the only place the
// booking capability (skypath:mcp:book_flight) is consented and held. Its
// tokens carry NO P1 API scopes, so nothing conflicts with the custom
// resource scopes — and post-consent its token set is the TE1 subject.
let _mcpOidcClient = null;
async function getMcpOidcClient() {
  if (_mcpOidcClient) return _mcpOidcClient;

  const issuer = await Issuer.discover(issuerUrl());

  _mcpOidcClient = new issuer.Client({
    client_id: PINGONE_MCP_CLIENT_ID,
    ...(PINGONE_MCP_CLIENT_SECRET && { client_secret: PINGONE_MCP_CLIENT_SECRET }),
    response_types: ['code'],
    token_endpoint_auth_method: PINGONE_MCP_CLIENT_SECRET ? 'client_secret_basic' : 'none',
  });

  return _mcpOidcClient;
}

// ─── Auth guard ───────────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session?.user) return res.redirect('/');
  next();
}

// ─── Config check ─────────────────────────────────────────────────────────────
function configMissing() {
  const missing = [];
  if (!PINGONE_CLIENT_ID) missing.push('PINGONE_CLIENT_ID');
  if (!PINGONE_ENVIRONMENT_ID) missing.push('PINGONE_ENVIRONMENT_ID');
  if (isProduction && !publicOrigin) missing.push('APP_BASE_URL');
  if (isProduction && isPlaceholderSecret(SESSION_SECRET)) missing.push('SESSION_SECRET');
  return missing;
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Protect the authenticated page before the public static middleware.
app.get('/flights.html', requireAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'flights.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

// Initiate login
app.get('/login', async (req, res) => {
  const missing = configMissing();
  if (missing.length) {
    return res.redirect(`/?error=config_missing&missing=${encodeURIComponent(missing.join(', '))}`);
  }

  try {
    const client = await getOidcClient();
    const codeVerifier = generators.codeVerifier();
    const codeChallenge = generators.codeChallenge(codeVerifier);

    const redirectUri = `${baseUrl()}/callback`;

    // STATELESS sign-in transaction: PKCE verifier + redirect URI are sealed
    // INTO the state parameter (AES-256-GCM, keyed by SESSION_SECRET) and
    // echoed back by the AS at /callback. The sign-in no longer depends on
    // the browser holding the session cookie across the whole DaVinci round
    // trip — registration-style flows that cross cookie boundaries (new
    // account setup, different completion contexts) used to come back
    // cookie-less ("hasCookie=false" in the old diagnostics) and fail the
    // session-stored transaction. The state stays single-use and bound to
    // this issuer/redirect; the session still receives the tokens after.
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(
      'aes-256-gcm',
      crypto.createHash('sha256').update(SESSION_SECRET).digest(),
      iv,
    );
    const sealed = Buffer.concat([
      cipher.update(JSON.stringify({ v: codeVerifier, r: redirectUri }), 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const state = `stx1.${iv.toString('base64url')}.${tag.toString('base64url')}.${sealed.toString('base64url')}`;

    const authUrl = client.authorizationUrl({
      redirect_uri: redirectUri,
      // Self-management scopes let the app read/update the signed-in user's
      // own record (agentPreferences) after the user grants them. PingOne
      // issues them only when granted to this app as a PingOne API resource.
      scope: 'openid profile email p1:read:user p1:update:user',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
    });

    res.redirect(authUrl);
  } catch (err) {
    console.error('[Login]', err.message);
    res.redirect('/?error=login_failed');
  }
});

// OIDC callback – exchange code for tokens
app.get('/callback', async (req, res) => {
  try {
    const client = await getOidcClient();
    const params = client.callbackParams(req);

    // Unseal the STATELESS transaction: the state parameter carries the
    // PKCE verifier + redirect URI (AES-256-GCM sealed at /login). The
    // auth tag proves integrity — any tampering or truncation fails the
    // unseal, and only transactions this app created can unseal.
    const unsealState = (raw) => {
      if (typeof raw !== 'string' || !raw.startsWith('stx1.')) return null;
      const [, ivB64, tagB64, dataB64] = raw.split('.');
      if (!ivB64 || !tagB64 || !dataB64) return null;
      try {
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          crypto.createHash('sha256').update(SESSION_SECRET).digest(),
          Buffer.from(ivB64, 'base64url'),
        );
        decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
        const plain = Buffer.concat([
          decipher.update(Buffer.from(dataB64, 'base64url')),
          decipher.final(),
        ]);
        const tx = JSON.parse(plain.toString('utf8'));
        return (tx.v && tx.r) ? tx : null;
      } catch {
        return null;
      }
    };
    const tx = unsealState(params.state);
    if (!tx) {
      // Diagnostics: distinguish a missing state from an unsealable one.
      // Logs absence/presence only — never values.
      console.warn('[Callback] stateless tx check failed:',
        `hasQueryState=${Boolean(params.state)}`,
        `isSealedTx=${typeof params.state === 'string' && params.state.startsWith('stx1.')}`);
      throw new Error('Invalid or expired sign-in transaction');
    }
    const { v: codeVerifier, r: redirectUri } = tx;

    const tokenSet = await client.callback(redirectUri, params, {
      code_verifier: codeVerifier,
      state: params.state,
    });

    // Persist the received token set for the token inspector. The access
    // token issued here is the on-behalf-of token minted by DaVinci when
    // agent detection fired — read its payload for the agent verdict.
    req.session.tokens = buildTokenSnapshot(tokenSet);
    req.session.agent = agentVerdict(tokenSet);

    // Try userinfo endpoint; fall back to ID token claims
    let claims = {};
    try {
      claims = await client.userinfo(tokenSet.access_token);
    } catch {
      claims = tokenSet.claims();
    }

    req.session.user = {
      sub: claims.sub,
      name: claims.name
        || [claims.given_name, claims.family_name].filter(Boolean).join(' ')
        || claims.email
        || 'Traveler',
      given_name: claims.given_name || claims.name?.split(' ')[0] || 'Traveler',
      email: claims.email,
    };

    res.redirect('/flights.html');
  } catch (err) {
    console.error('[Callback]', err.message);
    res.redirect('/?error=auth_failed');
  }
});

// Logout — RP-initiated signout: destroy the local session AND end the
// PingOne SSO session at the AS (otherwise the next /login silently
// re-authenticates off the surviving SSO cookie). Per OIDC Session
// Management, send id_token_hint to identify the session and
// post_logout_redirect_uri to come back here (registered on the OIDC app).
app.get('/logout', async (req, res) => {
  let signoutUrl = null;
  try {
    const client = await getOidcClient();
    const endSession = client.issuer.end_session_endpoint;
    const idToken = req.session?.tokens?.id_token;
    if (endSession) {
      const target = new URL(endSession);
      if (idToken) target.searchParams.set('id_token_hint', idToken);
      target.searchParams.set('post_logout_redirect_uri', `${baseUrl()}/signed-out`);
      signoutUrl = target.toString();
    }
  } catch (err) {
    console.error('[Logout] signout URL build failed:', err.message);
  }

  req.session.destroy(() => {
    // Fall back to a local-only signout when the AS advertises no
    // end_session_endpoint — better to sign out locally than not at all.
    res.redirect(signoutUrl || '/');
  });
});

// Landing page after the PingOne signoff redirect (no session — the point).
app.get('/signed-out', (_req, res) => {
  res.redirect('/?signed-out=1');
});

// Current user API (used by flights.html)
app.get('/api/user', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.session?.user) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true, user: req.session.user });
});

// Session token inspector data — the client decodes the raw JWTs itself.
app.get('/api/session', requireApiAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    authenticated: true,
    user: req.session.user,
    myAccountUrl,
    agent: req.session.agent ?? { isAgent: false, evidence: [] },
    bookingAgent: req.session.bookingAgent ?? null,
    tokens: {
      signIn: req.session.tokens ?? null,
      booking: req.session.bookingTokens ?? null,
    },
  });
});

// ─── Booking authorization ────────────────────────────────────────────────────

// Step 1: client POSTs the flight selection; server returns an OIDC request
// object (RFC 9101) for the POST authorize form. The request object carries
// the booking context and the sign-in session's on-behalf-of token evidence.
app.post('/api/book-initiate', requireApiAuth, async (req, res) => {
  if (!PINGONE_BOOKING_CLIENT_ID) {
    return res.status(503).json({ error: 'Booking authorization is not configured' });
  }

  const booking = await canonicalBookingContext(req.body?.bookingContext);
  if (!booking) {
    console.warn('[Book Initiate] rejected:', bookingRejectionReason(req.body?.bookingContext));
    return res.status(400).json({ error: 'Invalid flight selection' });
  }

  try {
    const client = await getBookingOidcClient();
    const codeVerifier  = generators.codeVerifier();
    const codeChallenge = generators.codeChallenge(codeVerifier);
    const state         = generators.state();

    const bookRedirectUri = `${baseUrl()}/book-callback`;
    req.session.bookCodeVerifier = codeVerifier;
    req.session.bookState        = state;
    req.session.bookRedirectUri  = bookRedirectUri;
    req.session.pendingBooking   = booking;

    const authUrl = authorizeEndpoint();
    const nowSec = Math.floor(Date.now() / 1000);
    const requestObject = {
      response_type: 'code',
      client_id: PINGONE_BOOKING_CLIENT_ID,
      redirect_uri: bookRedirectUri,
      scope: 'openid profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      iat: nowSec,
      exp: nowSec + 600, // request objects default to +5m; allow a slower authorization page
      booking: booking,
      // The sign-in access token is the on-behalf-of token DaVinci mints
      // when agent detection fired — carry it for the Protect decision.
      ...(req.session.tokens?.access_token && {
        on_behalf_of_token: req.session.tokens.access_token,
      }),
    };

    // HS256 when the booking client has a secret; unsigned JWT otherwise
    // (spec-permitted alongside PKCE). PingOne must have the matching
    // request_object_signing_alg registered on the application.
    const requestJwt = await client.requestObject(requestObject, {
      sign: PINGONE_BOOKING_CLIENT_SECRET ? 'HS256' : 'none',
    });

    console.log('[Book Initiate] authorization started');
    res.set('Cache-Control', 'no-store');
    res.json({
      authUrl,
      params: {
        response_type: 'code', client_id: PINGONE_BOOKING_CLIENT_ID,
        redirect_uri: bookRedirectUri, scope: 'openid profile', state,
        code_challenge: codeChallenge, code_challenge_method: 'S256',
        request: requestJwt,
      },
    });
  } catch (err) {
    console.error('[Book Initiate]', err.message);
    res.status(500).json({ error: 'Could not start booking authorization' });
  }
});

// Step 2: PingOne redirects back after authorization
app.get('/book-callback', async (req, res) => {
  const clearBookingTransaction = () => {
    delete req.session.bookCodeVerifier;
    delete req.session.bookState;
    delete req.session.bookRedirectUri;
    delete req.session.pendingBooking;
  };

  try {
    if (!req.session?.user) throw new Error('Booking callback requires an authenticated session');
    const { bookRedirectUri, bookCodeVerifier, bookState, pendingBooking } = req.session;
    const params = (() => {
      const client = _bookingOidcClient;
      return client ? client.callbackParams(req) : { state: req.query.state, code: req.query.code, error: req.query.error };
    })();
    if (!bookRedirectUri || !bookCodeVerifier || !bookState || !pendingBooking || !params.state || params.state !== bookState) {
      throw new Error('Invalid or expired booking transaction');
    }

    if (params.error) {
      clearBookingTransaction();
      const safeCode = params.error === 'access_denied' ? 'access_denied' : 'auth_failed';
      return res.redirect(`/flights.html?book_error=${safeCode}`);
    }

    const client = await getBookingOidcClient();
    const tokenSet = await client.callback(bookRedirectUri, params, {
      code_verifier: bookCodeVerifier, state: bookState,
    });

    req.session.bookingTokens = buildTokenSnapshot(tokenSet);
    req.session.bookingAgent = agentVerdict(tokenSet);

    clearBookingTransaction();
    const ref = `SKY${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    req.session.lastBooking = { ref, context: pendingBooking };
    res.redirect(`/flights.html?booking=${ref}`);
  } catch (err) {
    clearBookingTransaction();
    console.error('[Book Callback]', err.message);
    res.redirect('/flights.html?book_error=auth_failed');
  }
});

// Step 3: client reads confirmed booking for display
app.get('/api/booking', requireApiAuth, (req, res) => {
  const booking = req.session.lastBooking ?? null;
  delete req.session.lastBooking; // consume once
  res.set('Cache-Control', 'no-store');
  res.json({ booking });
});

// ─── Agent preferences (PingOne user attribute) ──────────────────────────────
// Stored on the user record as the custom JSON attribute `agentPreferences`
// with the shape [{ skypath: { … } }] (one-element array wrapper). Reads use
// the sign-in access token's p1:read:user scope; writes go through a separate
// approval (AZ) transaction so an agent session cannot silently change its
// own preferences, then PATCH with p1:update:user.

// Values mirror the MyAccount-style form: Operating Mode radios are
// CoPilot / AutoPilot / ReadOnly; Flight Options are Direct / Economy /
// Business. Display labels live in the UI; these are the stored values.
const PREFS_BOOKING_OPTIONS = ['Direct', 'Economy', 'Business'];
const PREFS_NOTIFY_OPTIONS = ['CoPilot', 'AutoPilot', 'ReadOnly'];
const PREFS_DEFAULTS = {
  'agent-allowed': false,
  'booking-options': [],
  'notify': 'CoPilot',
  'range-min': '0',
  'range-max': '1000',
};

// Canonicalize + validate a submitted preferences object. Returns the clean
// object or null when any field is out of contract.
function canonicalPreferences(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (typeof input['agent-allowed'] !== 'boolean') return null;
  if (!Array.isArray(input['booking-options'])) return null;
  const options = [...new Set(input['booking-options'])];
  if (!options.every(o => PREFS_BOOKING_OPTIONS.includes(o))) return null;
  if (!PREFS_NOTIFY_OPTIONS.includes(input.notify)) return null;
  const min = String(input['range-min']);
  const max = String(input['range-max']);
  if (!/^\d{1,4}$/.test(min) || !/^\d{1,4}$/.test(max)) return null;
  const minN = Number(min), maxN = Number(max);
  if (minN < 0 || minN > 1000 || maxN < 0 || maxN > 1000 || minN > maxN) return null;
  return {
    'agent-allowed': input['agent-allowed'],
    'booking-options': options,
    'notify': input.notify,
    'range-min': min,
    'range-max': max,
  };
}

// Extract the skypath object from the stored attribute value, tolerating the
// absent attribute, a bare object, or the one-element array wrapper.
function parseStoredPreferences(raw) {
  const entry = Array.isArray(raw) ? raw[0] : raw;
  const skypath = entry && typeof entry === 'object' ? entry.skypath : null;
  return skypath && typeof skypath === 'object' ? skypath : null;
}

// GET the current preferences from the user's PingOne record.
app.get('/api/preferences', requireApiAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const accessToken = req.session.tokens?.access_token;
  if (!accessToken) return res.json({ preferences: PREFS_DEFAULTS, raw: null, source: 'none' });
  try {
    const apiRes = await fetch(
      `${PINGONE_API_BASE}/environments/${PINGONE_ENVIRONMENT_ID}/users/${encodeURIComponent(req.session.user.sub)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (apiRes.status === 403) {
      return res.status(403).json({ error: 'not_granted', message: 'p1:read:user scope was not granted for this session' });
    }
    if (!apiRes.ok) {
      console.warn('[Preferences GET] pingone status', apiRes.status);
      return res.status(502).json({ error: 'pingone_error' });
    }
    const user = await apiRes.json();
    const stored = parseStoredPreferences(user.agentPreferences);
    res.json({
      preferences: stored ?? PREFS_DEFAULTS,
      raw: user.agentPreferences ?? null,
      source: stored ? 'pingone' : 'defaults',
    });
  } catch (err) {
    console.error('[Preferences GET]', err.message);
    res.status(502).json({ error: 'pingone_error' });
  }
});

// Step 1: validate the edit and start the approval (AZ) transaction.
app.post('/api/preferences/initiate', requireApiAuth, async (req, res) => {
  if (!PINGONE_BOOKING_CLIENT_ID) {
    return res.status(503).json({ error: 'Preferences authorization is not configured' });
  }

  const preferences = canonicalPreferences(req.body?.preferences);
  if (!preferences) {
    console.warn('[Prefs Initiate] rejected: invalid preferences payload');
    return res.status(400).json({ error: 'Invalid preferences' });
  }

  try {
    const client = await getBookingOidcClient();
    const codeVerifier = generators.codeVerifier();
    const codeChallenge = generators.codeChallenge(codeVerifier);
    const state = generators.state();

    const prefsRedirectUri = `${baseUrl()}/prefs-callback`;
    req.session.prefsCodeVerifier = codeVerifier;
    req.session.prefsState        = state;
    req.session.prefsRedirectUri  = prefsRedirectUri;
    req.session.pendingPrefs      = preferences;

    const nowSec = Math.floor(Date.now() / 1000);
    const requestObject = {
      response_type: 'code',
      client_id: PINGONE_BOOKING_CLIENT_ID,
      redirect_uri: prefsRedirectUri,
      scope: 'openid profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      iat: nowSec,
      exp: nowSec + 600,
      purpose: 'agent-preferences',
      preferences,
      // Same evidence the booking flow sends: the person's sign-in access
      // token, which carries the act (on-behalf-of) claim on agent sessions.
      ...(req.session.tokens?.access_token && {
        on_behalf_of_token: req.session.tokens.access_token,
      }),
    };

    const requestJwt = await client.requestObject(requestObject, {
      sign: PINGONE_BOOKING_CLIENT_SECRET ? 'HS256' : 'none',
    });

    console.log('[Prefs Initiate] approval started');
    res.set('Cache-Control', 'no-store');
    res.json({
      authUrl: authorizeEndpoint(),
      params: {
        response_type: 'code', client_id: PINGONE_BOOKING_CLIENT_ID,
        redirect_uri: prefsRedirectUri, scope: 'openid profile', state,
        code_challenge: codeChallenge, code_challenge_method: 'S256',
        request: requestJwt,
      },
    });
  } catch (err) {
    console.error('[Prefs Initiate]', err.message);
    res.status(500).json({ error: 'Could not start preferences approval' });
  }
});

// Step 2: PingOne redirects back after the approval decision; on approval,
// PATCH the attribute onto the user record with the sign-in access token.
app.get('/prefs-callback', async (req, res) => {
  const clearPrefsTransaction = () => {
    delete req.session.prefsCodeVerifier;
    delete req.session.prefsState;
    delete req.session.prefsRedirectUri;
    delete req.session.pendingPrefs;
  };

  try {
    if (!req.session?.user) throw new Error('Preferences callback requires an authenticated session');
    const { prefsRedirectUri, prefsCodeVerifier, prefsState, pendingPrefs } = req.session;
    const params = (() => {
      const client = _bookingOidcClient;
      return client ? client.callbackParams(req) : { state: req.query.state, code: req.query.code, error: req.query.error };
    })();
    if (!prefsRedirectUri || !prefsCodeVerifier || !prefsState || !pendingPrefs || !params.state || params.state !== prefsState) {
      throw new Error('Invalid or expired preferences transaction');
    }

    if (params.error) {
      clearPrefsTransaction();
      const safeCode = params.error === 'access_denied' ? 'denied' : 'failed';
      return res.redirect(`/flights.html?prefs=${safeCode}`);
    }

    const client = await getBookingOidcClient();
    await client.callback(prefsRedirectUri, params, {
      code_verifier: prefsCodeVerifier, state: prefsState,
    });

    // Approval granted — write the attribute. PATCH (JSON merge) updates only
    // agentPreferences; a PUT here would replace the whole user profile.
    const accessToken = req.session.tokens?.access_token;
    if (!accessToken) throw new Error('No sign-in access token for the preferences update');
    const patchRes = await fetch(
      `${PINGONE_API_BASE}/environments/${PINGONE_ENVIRONMENT_ID}/users/${encodeURIComponent(req.session.user.sub)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentPreferences: [{ skypath: pendingPrefs }] }),
      },
    );
    if (!patchRes.ok) {
      console.error('[Prefs Callback] patch failed with status', patchRes.status, await patchRes.text().catch(() => ''));
      throw new Error('Preferences update failed');
    }

    clearPrefsTransaction();
    req.session.lastPrefsUpdate = pendingPrefs;
    res.redirect('/flights.html?prefs=saved');
  } catch (err) {
    clearPrefsTransaction();
    console.error('[Prefs Callback]', err.message);
    res.redirect('/flights.html?prefs=failed');
  }
});

// Step 3: client reads the last saved preferences for display (consume-once).
app.get('/api/preferences/last', requireApiAuth, (req, res) => {
  const preferences = req.session.lastPrefsUpdate ?? null;
  delete req.session.lastPrefsUpdate; // consume once
  res.set('Cache-Control', 'no-store');
  res.json({ preferences });
});

// ─── Agent-booking approval (HITL leg) ───────────────────────────────────────
// The agent's book_flight creates a pending_approval record in flights-api and
// returns a challenge whose approval_url lands HERE. This page starts the same
// AZ machinery the human booking flow uses — request object with
// purpose: 'agent-booking' + the pending booking context — so the person
// authorizes the AGENT's booking in PingOne, then the callback marks the
// flights-api record approved and notifies the chat island (popup
// BroadcastChannel, or the ?agent_approval= redirect fallback).

// Look up a pending agent booking (the approval interstitial needs the flight
// facts to show what is being approved). The transaction id is unguessable
// (SKY<8 hex>) and the record only exists while pending, so this is safe to
// expose to any signed-in session of this app.
app.get('/api/agent-approval/:transactionId', requireApiAuth, async (req, res) => {
  try {
    const apiRes = await fetch(`${FLIGHTS_API_URL}/api/bookings/${encodeURIComponent(req.params.transactionId)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!apiRes.ok) return res.status(404).json({ error: 'Unknown or expired approval' });
    const { booking } = await apiRes.json();
    res.set('Cache-Control', 'no-store');
    res.json({
      booking: {
        transactionId: booking.transactionId,
        status: booking.status,
        createdBy: booking.createdBy,
        context: booking.context,
      },
    });
  } catch {
    res.status(502).json({ error: 'Could not reach the flights API' });
  }
});

// The interstitial: "your agent made this booking — approve it in PingOne".
// Server-rendered (no session API surface needed beyond the lookup above);
// auto-submits the AZ form once the person clicks Continue.
app.get('/agent-approval/:transactionId', requireApiAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let booking = null;
  let error = null;
  try {
    const apiRes = await fetch(`${FLIGHTS_API_URL}/api/bookings/${encodeURIComponent(req.params.transactionId)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (apiRes.ok) ({ booking } = await apiRes.json());
    else error = apiRes.status === 404 ? 'This approval link is unknown or has expired.' : 'The booking could not be loaded.';
  } catch {
    error = 'The booking could not be loaded.';
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ctx = booking?.context ?? {};
  const facts = booking && booking.status === 'pending_approval' ? `
    <dl class="facts">
      <dt>Flight</dt><dd>${esc(ctx.flightId ?? booking.transactionId)}</dd>
      <dt>Route</dt><dd>${esc(ctx.from ?? '?')} → ${esc(ctx.to ?? '?')}</dd>
      <dt>Date</dt><dd>${esc(ctx.date ?? '?')}</dd>
      <dt>Passengers</dt><dd>${esc(ctx.passengers ?? '1')}</dd>
      ${ctx.totalPrice != null ? `<dt>Total</dt><dd>$${esc(ctx.totalPrice)}</dd>` : ''}
    </dl>` : '';

  res.send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Agent booking approval</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
 body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#F9FAFB;color:#1B3A6B}
 .card{background:#fff;border:1.5px solid #E5E7EB;border-radius:12px;box-shadow:0 4px 14px rgba(27,58,107,.08);padding:28px;max-width:400px;margin:16px}
 h1{font-size:1.15rem;margin:0 0 6px} .sub{font-size:.85rem;color:#4B5563;margin:0 0 16px}
 .facts{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;font-size:.88rem;margin:0 0 18px}
 .facts dt{color:#4B5563}.facts dd{margin:0;font-weight:600}
 .err{color:#DC2626;font-size:.9rem}
 button{width:100%;padding:11px 16px;border:none;border-radius:8px;background:#3B82F6;color:#fff;font-size:.95rem;font-weight:600;cursor:pointer}
 button:hover{background:#2563EB} button:disabled{opacity:.6;cursor:wait}
 .note{font-size:.75rem;color:#4B5563;margin:12px 0 0}
</style></head>
<body><div class="card">
 <h1>Your agent made a booking</h1>
 <p class="sub">SkyPath Agent requested this flight on your behalf. Approving opens PingOne to authorize it.</p>
 ${error ? `<p class="err">${esc(error)}</p>` : ''}
 ${facts}
 ${booking && booking.status === 'pending_approval' ? `
   <button id="go" type="button">Continue to PingOne…</button>
   <p class="note">If nothing opens, allow popups for this site — the approval runs in a separate window.</p>
   <script>
     document.getElementById('go').addEventListener('click', async function () {
       const btn = this;
       btn.disabled = true; btn.textContent = 'Starting…';
       try {
         const resp = await fetch('/api/agent-approval/${esc(req.params.transactionId)}/initiate', { method: 'POST' });
         if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || 'initiate failed');
         const { authUrl, params } = await resp.json();
         const form = document.createElement('form');
         form.method = 'POST'; form.action = authUrl;
         Object.entries(params).forEach(([k, v]) => {
           const input = document.createElement('input');
           input.type = 'hidden'; input.name = k; input.value = v;
           form.appendChild(input);
         });
         document.body.appendChild(form);
         form.submit();
       } catch (err) {
         btn.disabled = false; btn.textContent = 'Continue to PingOne…';
         const p = document.createElement('p'); p.className = 'err'; p.textContent = 'Could not start the approval — try again.';
         btn.after(p);
       }
     });
   </script>` : ''}
</div></body></html>`);
});

// Start the AZ transaction for the agent's pending booking (mirrors
// /api/preferences/initiate: same booking client, purpose: 'agent-booking').
app.post('/api/agent-approval/:transactionId/initiate', requireApiAuth, async (req, res) => {
  if (!PINGONE_BOOKING_CLIENT_ID) {
    return res.status(503).json({ error: 'Booking authorization is not configured' });
  }

  let booking;
  try {
    const apiRes = await fetch(`${FLIGHTS_API_URL}/api/bookings/${encodeURIComponent(req.params.transactionId)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!apiRes.ok) return res.status(404).json({ error: 'Unknown or expired approval' });
    ({ booking } = await apiRes.json());
  } catch {
    return res.status(502).json({ error: 'Could not reach the flights API' });
  }
  if (booking.status !== 'pending_approval') {
    return res.status(409).json({ error: `booking is ${booking.status}, not pending approval` });
  }

  try {
    const client = await getBookingOidcClient();
    const codeVerifier  = generators.codeVerifier();
    const codeChallenge = generators.codeChallenge(codeVerifier);
    const state         = generators.state();

    const approvalRedirectUri = `${baseUrl()}/agent-approval-callback`;
    req.session.agentApprovalCodeVerifier = codeVerifier;
    req.session.agentApprovalState        = state;
    req.session.agentApprovalRedirectUri  = approvalRedirectUri;
    req.session.agentApprovalTx           = booking.transactionId;
    req.session.pendingAgentBooking       = booking.context;

    const nowSec = Math.floor(Date.now() / 1000);
    const requestObject = {
      response_type: 'code',
      client_id: PINGONE_BOOKING_CLIENT_ID,
      redirect_uri: approvalRedirectUri,
      scope: 'openid profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      iat: nowSec,
      exp: nowSec + 600,
      purpose: 'agent-booking',
      booking: booking.context,
      ...(req.session.tokens?.access_token && {
        on_behalf_of_token: req.session.tokens.access_token,
      }),
    };

    const requestJwt = await client.requestObject(requestObject, {
      sign: PINGONE_BOOKING_CLIENT_SECRET ? 'HS256' : 'none',
    });

    console.log('[Agent Approval] transaction started:', booking.transactionId);
    res.set('Cache-Control', 'no-store');
    res.json({
      authUrl: authorizeEndpoint(),
      params: {
        response_type: 'code', client_id: PINGONE_BOOKING_CLIENT_ID,
        redirect_uri: approvalRedirectUri, scope: 'openid profile', state,
        code_challenge: codeChallenge, code_challenge_method: 'S256',
        request: requestJwt,
      },
    });
  } catch (err) {
    console.error('[Agent Approval] initiate failed:', err.message);
    res.status(500).json({ error: 'Could not start the approval' });
  }
});

// Step 2: PingOne redirects back after the person's decision. Approve or deny
// the flights-api record, then close the popup (BroadcastChannel to the chat
// island) or redirect back to the flights page (same-tab fallback).
function agentApprovalClosePage(transactionId, approved, reason) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Approval ${approved ? 'granted' : 'declined'}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#F9FAFB;color:#1B3A6B}
.card{text-align:center;padding:32px;background:#fff;border:1.5px solid #E5E7EB;border-radius:12px;max-width:380px}
h1{font-size:1.2rem;margin:0 0 8px}p{color:#4B5563;font-size:.9rem;margin:0 0 16px}
a{color:#3B82F6}</style></head>
<body><div class="card"><h1>${approved ? '✓ Booking approved' : '✕ Booking declined'}</h1>
<p>${reason ?? (approved ? 'Your agent can now confirm this booking.' : 'The pending booking was not made.')}</p>
<p style="font-size:.8rem">You can close this window.</p>
<script>
(function(){
  try {
    const ch = new BroadcastChannel('skypath-agent-approval');
    ch.postMessage({ transactionId: ${JSON.stringify(transactionId)}, approved: ${approved ? 'true' : 'false'} });
    setTimeout(function(){ try { ch.close(); } catch {} }, 250);
  } catch {}
  setTimeout(function(){ try { window.close(); } catch {} }, 400);
  // Popup-close can be blocked; give an escape hatch back to the app.
  setTimeout(function(){ window.location.href = '/flights.html?' + ${approved ? `'agent_approval=' + ${JSON.stringify(transactionId)}` : `'agent_denied=' + ${JSON.stringify(transactionId)}`}; }, 1500);
})();
</script></div></body></html>`;
}

app.get('/agent-approval-callback', async (req, res) => {
  const clearAgentApprovalTransaction = () => {
    delete req.session.agentApprovalCodeVerifier;
    delete req.session.agentApprovalState;
    delete req.session.agentApprovalRedirectUri;
    delete req.session.agentApprovalTx;
    delete req.session.pendingAgentBooking;
  };

  let transactionId = req.session?.agentApprovalTx ?? null;
  try {
    if (!req.session?.user) throw new Error('Approval callback requires an authenticated session');
    const { agentApprovalRedirectUri, agentApprovalCodeVerifier, agentApprovalState } = req.session;
    const params = (() => {
      const client = _bookingOidcClient;
      return client ? client.callbackParams(req) : { state: req.query.state, code: req.query.code, error: req.query.error };
    })();
    if (!agentApprovalRedirectUri || !agentApprovalCodeVerifier || !agentApprovalState || !transactionId
      || !params.state || params.state !== agentApprovalState) {
      throw new Error('Invalid or expired approval transaction');
    }

    const denied = params.error === 'access_denied';
    if (params.error && !denied) throw new Error(`authorization failed: ${params.error}`);

    const client = await getBookingOidcClient();
    await client.callback(agentApprovalRedirectUri, params, {
      code_verifier: agentApprovalCodeVerifier, state: agentApprovalState,
    });

    // The person completed the AZ flow — mark the flights-api record.
    const action = denied ? 'deny' : 'approve';
    const apiRes = await fetch(`${FLIGHTS_API_URL}/api/bookings/${encodeURIComponent(transactionId)}/${action}`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
    if (!apiRes.ok) throw new Error(`flights-api ${action} failed (${apiRes.status})`);

    clearAgentApprovalTransaction();
    console.log(`[Agent Approval] ${transactionId} → ${action}d`);
    res.set('Cache-Control', 'no-store');
    res.send(agentApprovalClosePage(transactionId, !denied,
      denied ? 'The pending booking was declined and will not be made.' : undefined));
  } catch (err) {
    clearAgentApprovalTransaction();
    console.error('[Agent Approval Callback]', err.message);
    // Unknown/expired/broken transaction: close quietly with denied semantics
    // only when we know the transaction id; otherwise send the person home.
    if (transactionId) {
      res.status(400).set('Content-Type', 'text/html')
        .send(agentApprovalClosePage(transactionId, false, 'The approval could not be completed — the agent cannot confirm this booking.'));
    } else {
      res.redirect('/flights.html?book_error=auth_failed');
    }
  }
});

// ─── Agent booking consent (OAuth consent leg — the one-time capability) ─────
// CoPilot-mode persons grant (or decline) the skypath:mcp:book_flight scope
// once, through a DaVinci OAuth Consent policy (purpose:
// 'agent-booking-consent'). The consent runs on the DEDICATED MCP-scopes app
// (PINGONE_MCP_CLIENT_ID): PingOne can't mint one token holding both P1 API
// scopes (p1:*) and custom-resource scopes, so the booking capability lives
// on this app's token — which becomes the chain's TE1 subject (Token MCP).
// The person session's own token set (session.tokens, P1 scopes) is left
// untouched — it keeps driving MyAccount/preferences/profile. This is the
// CAPABILITY grant — distinct from the per-booking HITL approval above,
// which still runs for every CoPilot booking. AutoPilot persons never see
// this: P1AZ permits scope-less book_flight for them. ReadOnly persons are
// denied at the gateway, policy-side.

// Start the consent transaction. booking_context from the request body is
// accepted for forward-compat but intentionally unused on this leg: the
// grant is a plain OIDC authorize (no request object — see below), so no
// booking context rides the front channel. The chat card already showed it.
app.post('/api/agent-consent/initiate', requireApiAuth, async (req, res) => {
  if (!PINGONE_MCP_CLIENT_ID) {
    return res.status(503).json({ error: 'Agent booking consent is not configured (PINGONE_MCP_CLIENT_ID missing)' });
  }

  try {
    // The consent authorizes the DEDICATED MCP app for the booking scope
    // (only that scope — no P1 scopes to mix). The minted token set is stored
    // separately (session.mcpTokens) and becomes the TE1 subject: the relay
    // carries skypath:mcp:book_flight through TE1 → TE2 → TE3 to the tool.
    const codeVerifier  = generators.codeVerifier();
    const codeChallenge = generators.codeChallenge(codeVerifier);
    const state         = generators.state();

    const consentRedirectUri = `${baseUrl()}/agent-consent-callback`;
    req.session.agentConsentCodeVerifier = codeVerifier;
    req.session.agentConsentState        = state;
    req.session.agentConsentRedirectUri  = consentRedirectUri;

    const nowSec = Math.floor(Date.now() / 1000);
    // openid + the booking scope. openid is an authentication scope (not a
    // P1 API scope), and the chain's relay filter (skypath:mcp:* only) keeps
    // it out of every exchange mint. skypath:mcp:flights deliberately NOT
    // requested: it belongs to the gateway's TE3 mint alone (aud-correct
    // backend token).
    const scope = `openid ${AGENT_MCP_BOOKING_SCOPE}`;
    // NO request object on this leg: this is the SCOPE GRANT, not the booking
    // event — plain authorize params carry everything the AS needs. (The
    // booking/prefs legs keep their request objects: those flows key the
    // DaVinci decision policy off request-object claims like purpose and
    // booking context.) The consent UX context rides in the session, not
    // the front channel.
    // NO acr_values: the MCP app has a single sign-on policy, so the session
    // SSOs straight through. Whether the consent UX runs is decided by the
    // scope request alone (skypath:mcp:book_flight not pre-consented → P1
    // prompts; pre-consented → silent, the mint just carries the scope).
    const params = {
      response_type: 'code', client_id: PINGONE_MCP_CLIENT_ID,
      redirect_uri: consentRedirectUri, scope, state,
      code_challenge: codeChallenge, code_challenge_method: 'S256',
    };

    console.log('[Agent Consent] transaction started (MCP-scopes app)');
    res.set('Cache-Control', 'no-store');
    res.json({
      authUrl: authorizeEndpoint(),
      params,
    });
  } catch (err) {
    console.error('[Agent Consent] initiate failed:', err.message);
    res.status(500).json({ error: 'Could not start the consent flow' });
  }
});

// Close-page for the consent popup: notifies the chat island via
// BroadcastChannel ({kind:'consent', granted} — discriminated from the
// approval leg's legacy message shape), with the ?agent_consent= redirect
// fallback for same-tab flows.
function agentConsentClosePage(granted, reason) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Consent ${granted ? 'granted' : 'declined'}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#F9FAFB;color:#1B3A6B}
.card{text-align:center;padding:32px;background:#fff;border:1.5px solid #E5E7EB;border-radius:12px;max-width:380px}
h1{font-size:1.2rem;margin:0 0 8px}p{color:#4B5563;font-size:.9rem;margin:0 0 16px}
a{color:#3B82F6}</style></head>
<body><div class="card"><h1>${granted ? '✓ Booking permission granted' : '✕ Booking permission declined'}</h1>
<p>${reason ?? (granted ? 'Your agent can book flights again — every booking still shows up for your approval in PingOne.' : 'The agent will keep searching but will not book flights.')}</p>
<p style="font-size:.8rem">You can close this window.</p>
<script>
(function(){
  try {
    const ch = new BroadcastChannel('skypath-agent-approval');
    ch.postMessage({ kind: 'consent', granted: ${granted ? 'true' : 'false'} });
    setTimeout(function(){ try { ch.close(); } catch {} }, 250);
  } catch {}
  setTimeout(function(){ try { window.close(); } catch {} }, 400);
  setTimeout(function(){ window.location.href = '/flights.html?agent_consent=${granted ? 'granted' : 'denied'}'; }, 1500);
})();
</script></div></body></html>`;
}

app.get('/agent-consent-callback', async (req, res) => {
  const clearAgentConsentTransaction = () => {
    delete req.session.agentConsentCodeVerifier;
    delete req.session.agentConsentState;
    delete req.session.agentConsentRedirectUri;
  };

  try {
    if (!req.session?.user) throw new Error('Consent callback requires an authenticated session');
    const { agentConsentRedirectUri, agentConsentCodeVerifier, agentConsentState } = req.session;
    // Plain-query parse (this leg sends no request object; the redirect back
    // is a normal ?code=&state= GET).
    const params = {
      state: req.query.state,
      code: req.query.code,
      error: req.query.error,
    };
    if (!agentConsentRedirectUri || !agentConsentCodeVerifier || !agentConsentState
      || !params.state || params.state !== agentConsentState) {
      throw new Error('Invalid or expired consent transaction');
    }

    const denied = params.error === 'access_denied';
    if (params.error && !denied) throw new Error(`authorization failed: ${params.error}`);

    // Exchange with the MCP-scopes client — the consent authorized THAT app,
    // so the token set provably carries the booking scope (and only MCP
    // scopes: no P1/custom mixing). It is stored SEPARATELY from the person
    // session tokens and becomes the TE1 subject post-consent.
    const client = await getMcpOidcClient();
    const grant = await client.callback(agentConsentRedirectUri, params, {
      code_verifier: agentConsentCodeVerifier, state: agentConsentState,
    });
    // The person authorized the MCP app and came back with a token set whose
    // access token holds the consented booking scope — this is Token MCP for
    // the relay: TE1 filters for skypath:mcp:* and requests them forward, and
    // the chain carries the scope to the tool. The person's own token set
    // (session.tokens) is deliberately NOT replaced — the sign-in session
    // keeps its P1-scoped tokens; the MCP token set rides alongside.
    // Declined → no MCP token set; the chain keeps running off the person
    // token with no MCP scopes to relay.
    if (!denied && grant?.access_token) {
      req.session.mcpTokens = buildTokenSnapshot(grant);
      console.log('[Agent Consent] MCP token stored (scopes:',
        String(decodeJwtPayload(grant.access_token).scope ?? '(opaque)'), ')');
    }
    // NOTE: unlike the approval callback there is NO flights-api call here —
    // consent grants a capability, not a booking. The chat resume (granted →
    // fresh agent token off the new person token) does the rest.

    clearAgentConsentTransaction();
    console.log('[Agent Consent] →', denied ? 'declined' : 'granted');
    res.set('Cache-Control', 'no-store');
    res.send(agentConsentClosePage(!denied,
      denied ? 'The booking scope was not granted — the agent will keep searching but will not book.' : undefined));
  } catch (err) {
    clearAgentConsentTransaction();
    console.error('[Agent Consent Callback]', err.message);
    res.status(400).set('Content-Type', 'text/html')
      .send(agentConsentClosePage(false, 'The consent flow could not be completed — the booking scope was not granted.'));
  }
});

// ─── Agent BFF (Vertex AI Agent Engine) ──────────────────────────────────────

// Session status for the chat island: whether the agent path is configured.
app.get('/api/agent/status', requireApiAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    enabled: AGENT_ENABLED,
    agent: req.session.agent ?? { isAgent: false, evidence: [] },
  });
});

// Create (or reuse) the Vertex session with the delegated person identity.
app.post('/api/agent/sessions', requireApiAuth, async (req, res) => {
  if (!AGENT_ENABLED) return res.status(503).json({ error: 'Agent is not configured' });
  try {
    const personToken = agentChainSubjectToken(req);
    if (!personToken) return res.status(401).json({ error: 'No person token in session' });

    const agentToken = await exchangeForAgentToken(personToken);
    const bearer = await getGoogleBearer();

    // Reuse the session id stored in the express session when present.
    if (req.session.agentSessionId) {
      const check = await fetch(`${AGENT_API_BASE}/sessions/${encodeURIComponent(req.session.agentSessionId)}`, {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(8000),
      });
      if (check.ok) return res.json({ sessionId: req.session.agentSessionId, reused: true });
      // Stale (engine restart/session GC) — fall through and create a new one.
      delete req.session.agentSessionId;
    }

    const create = await fetch(`${AGENT_API_BASE}/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: req.session.user?.sub ?? 'anonymous',
        sessionState: {
          // Never the raw person token: the agent token is a downscoped
          // (aud=skypath-agent) version of the person's identity — useless
          // against any API except the hop-2 exchange.
          pingone_authorization: `Bearer ${agentToken}`,
          skypath_user: req.session.user?.sub ?? null,
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!create.ok) {
      const body = await create.text().catch(() => '');
      console.error('[Agent Sessions] create failed:', create.status, body.slice(0, 300));
      return res.status(502).json({ error: 'Could not create the agent session' });
    }
    const data = await create.json();
    // The create response's `name` is the wrapping OPERATION resource
    // (…/sessions/<sessionId>/operations/<opId>) — the session id is the
    // segment right after /sessions/, not the last path segment.
    const sessionMatch = data.name?.match(/\/sessions\/(\d+)/);
    req.session.agentSessionId = sessionMatch?.[1] ?? data.id ?? null;
    res.json({ sessionId: req.session.agentSessionId, reused: false });
  } catch (err) {
    console.error('[Agent Sessions]', err.message);
    res.status(502).json({ error: 'Agent session creation failed' });
  }
});

// Chat: streamQuery → AG-UI SSE. A `resume` array re-enters the turn after a
// HITL approval (plain-text instruction per the NotFlux interrupt pattern).
app.post('/api/agent/chat', requireApiAuth, async (req, res) => {
  if (!AGENT_ENABLED) return res.status(503).json({ error: 'Agent is not configured' });

  const sessionId = req.session.agentSessionId;
  if (!sessionId) return res.status(400).json({ error: 'No agent session — call /api/agent/sessions first' });

  const message = typeof req.body?.message === 'string' ? req.body.message.slice(0, 4000) : '';
  const resume = Array.isArray(req.body?.resume) ? req.body.resume.slice(0, 4) : [];
  if (!message && !resume.length) return res.status(400).json({ error: 'message or resume required' });

  let prompt = message;
  if (resume.length) {
    const r = resume[0];
    if (r.event_type === 'oauth-consent') {
      // The person just finished the OAuth consent popup for the booking
      // scope. Granted → mint a FRESH agent token (bypasses the cache so
      // both exchanges re-run with the new consent in place — the PEL grant
      // makes the booking scope appear on the mint; the AS decides, the
      // agents only relay), and tell the agent to retry the same book_flight
      // call. Declined → the agent must not retry.
      if (r.granted) {
        try {
          await exchangeForAgentToken(req.session.mcpTokens?.access_token, { bypassCache: true });
          // Record-keeping only: the AS already enforced the grant; this is
          // the session's note of the outcome.
          req.session.agentBookingConsent = { granted: true, at: Math.floor(Date.now() / 1000) };
          prompt = [
            'OAuth consent for the booking scope was GRANTED. The agent token has been refreshed.',
            'Retry the SAME book_flight call now with the original arguments (no transaction_id).',
            'It will now pass the gateway scope check and return either a confirmed booking or the normal approval challenge.',
          ].join('\n');
          console.log('[Agent Chat] consent granted — fresh agent token minted, resuming booking');
        } catch (err) {
          console.error('[Agent Chat] consent resume token refresh failed:', err.message);
          prompt = 'OAuth consent was granted but the session could not be refreshed. Apologize and ask the person to try the booking again.';
        }
      } else {
        req.session.agentBookingConsent = { granted: false, at: Math.floor(Date.now() / 1000) };
        prompt = [
          'OAuth consent for the booking scope was DECLINED by the person.',
          'Do NOT retry the booking. Acknowledge it briefly and offer to keep searching instead.',
        ].join('\n');
      }
    } else {
      // Legacy HITL approval resume (CoPilot per-booking approval) — unchanged.
      prompt = [
        'HITL approval complete. Retry the same tool call now.',
        `event_type: ${String(r.event_type ?? 'davinci-approval').slice(0, 64)}`,
        `transaction_id: ${String(r.transaction_id ?? '').slice(0, 64)}`,
        'Use transaction_id as the tool argument alongside the original tool inputs.',
      ].join('\n');
    }
  }

  try {
    const personToken = agentChainSubjectToken(req);
    const agentToken = await exchangeForAgentToken(personToken);
    const bearer = await getGoogleBearer();

    const upstream = await fetch(`${AGENT_API_BASE}:streamQuery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        class_method: 'async_stream_query',
        input: { message: prompt, user_id: req.session.user?.sub ?? 'anonymous', session_id: sessionId },
      }),
    });
    if (!upstream.ok || !upstream.body) {
      const body = await upstream.text().catch(() => '');
      console.error('[Agent Chat] streamQuery failed:', upstream.status, body.slice(0, 300));
      return res.status(502).json({ error: 'The agent could not be reached' });
    }

    // Pipe the NDJSON stream to the browser as AG-UI SSE.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    sse('run_started', { runId: sessionId, threadId: sessionId });

    // One emitter for both challenge shapes (HITL approval + OAuth consent):
    // the interrupt metadata carries event_type so the island can route the
    // card — 'davinci-approval' → approval card, 'oauth-consent' → consent card.
    const emitInterrupt = (challenge) => {
      sse('run_finished', {
        runId: sessionId,
        outcome: {
          type: 'interrupt',
          interrupts: [{
            id: challenge.transaction_id ?? challenge.transactionId ?? challenge.id ?? challenge.challengeKey,
            reason: 'input_required',
            message: challenge.message ?? 'Input required',
            responseSchema: challenge.event_type === 'oauth-consent'
              ? { granted: { type: 'boolean' } }
              : { transaction_id: { type: 'string' } },
            metadata: {
              event_type: challenge.event_type ?? 'davinci-approval',
              transaction_id: challenge.transaction_id ?? challenge.transactionId ?? null,
              scope: challenge.scope ?? null,
              approval_url: challenge.approval_url ?? null,
              booking_context: challenge.booking_context ?? null,
            },
          }],
        },
      });
    };

    let buffer = '';
    let turnText = '';               // accumulated assistant text this turn
    let rawLines = '';               // accumulated raw NDJSON lines (HITL scan)
    let toolCalled = false;          // a real tool call ran this turn (ADK functionCall event)
    const emittedInterrupts = new Set();
    // upstream.body is a web ReadableStream (undici fetch), not a Node
    // stream — consume it as an async iterable and use Readable.fromWeb to
    // bridge the few Node-stream behaviors we need (destroy on client close).
    const upstreamStream = Readable.fromWeb(upstream.body);
    upstreamStream.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line.replace(/^data:\s*/, '')); } catch { continue; }
        const text = evt?.content?.parts?.map(p => p.text).filter(Boolean).join('') ?? '';
        if (text) turnText += text;
        rawLines += line + '\n';
        // A real tool call marks the turn as tool-backed. The model can
        // ROLE-PLAY the consent protocol from its instruction even when the
        // MCP toolset is absent (e.g. exchange failure → no tools) — quoting
        // consent_required / insufficient_scope in plain text and making the
        // island render a consent card for a hallucinated failure. The
        // text-marker fallbacks below only fire when a tool actually ran.
        if (!toolCalled && line.includes('"functionCall"')) toolCalled = true;
        // Challenge detection: HITL approval (hitl_required JSON) or OAuth
        // consent (consent_required JSON, or Kong's insufficient_scope 403
        // body the agent may quote). Emit one interrupt per challenge.
        const challenge = findHitlChallenge(evt)
          ?? findConsentChallenge(evt)
          ?? detectInsufficientScope(evt)
          ?? (toolCalled && turnText.includes('hitl_required') ? findHitlChallenge(turnText) : null)
          ?? (toolCalled && turnText.includes('consent_required') ? findConsentChallenge(turnText) : null)
          ?? (toolCalled && turnText.includes('insufficient_scope') ? detectInsufficientScope(turnText) : null);
        if (challenge) {
          // Which detector fired — tool-response event (real wire challenge) or
          // the model's prose? Distinguishes a policy-authored 403 from a
          // text-marker false positive when the AZ decisions show PERMIT.
          const source = findHitlChallenge(evt) ? 'event:hitl'
            : findConsentChallenge(evt) ? 'event:consent'
            : detectInsufficientScope(evt) ? 'event:scope403'
            : 'text-scan';
          console.log('[Agent Chat] challenge fired:', source,
            'tid:', String(challenge.transaction_id ?? challenge.transactionId ?? challenge.id ?? challenge.challengeKey ?? '?').slice(0, 40));
          const tid = challenge.transaction_id ?? challenge.transactionId ?? challenge.id ?? challenge.challengeKey;
          if (!emittedInterrupts.has(tid)) {
            emittedInterrupts.add(tid);
            emitInterrupt(challenge);
          }
        } else if (text) {
          sse('text_message_chunk', { runId: sessionId, role: 'assistant', delta: text });
        }
      }
    });
    upstreamStream.on('end', () => {
      // Last-chance challenge scan: the model often streams the challenge
      // JSON in word-sized text chunks, so 'hitl_required' /
      // 'consent_required' can straddle chunk boundaries and no single event
      // contains them. Scan the full turn text and the raw event stream once
      // everything has arrived.
      if (!res.writableEnded && emittedInterrupts.size === 0) {
        const late = toolCalled ? (findHitlChallenge(turnText) ?? findHitlChallenge(rawLines)
          ?? findConsentChallenge(turnText) ?? findConsentChallenge(rawLines)
          ?? detectInsufficientScope(turnText) ?? detectInsufficientScope(rawLines)) : null;
        if (late) {
          const tid = late.transaction_id ?? late.transactionId ?? late.id ?? late.challengeKey;
          emittedInterrupts.add(tid);
          emitInterrupt(late);
        } else {
          sse('run_finished', { runId: sessionId, outcome: { type: 'success' } });
        }
      }
      res.end();
    });
    upstreamStream.on('error', (err) => {
      console.error('[Agent Chat] stream error:', err.message);
      if (!res.writableEnded) {
        sse('run_error', { runId: sessionId, message: 'The agent stream failed' });
        res.end();
      }
    });
    req.on('close', () => {
      try { upstreamStream.destroy(); } catch { /* already gone */ }
    });
  } catch (err) {
    console.error('[Agent Chat]', err.message);
    if (!res.headersSent) res.status(502).json({ error: 'Agent chat failed' });
    else if (!res.writableEnded) res.end();
  }
});

// Find a HITL challenge anywhere in a streamQuery event payload (NotFlux
// findHitlChallenge pattern): the MCP tool returns hitl_required=true and the
// agent may echo it in text or nest it in function_response structures.
function findHitlChallenge(value, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (typeof value === 'string') {
    if (!value.includes('hitl_required')) return null;
    // The model may wrap the challenge in a fenced code block with prose
    // around it — extract the fence, then the outermost braces, before
    // parsing (a bare JSON.parse on prose-prefixed text always fails).
    const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/);
    let candidate = fence ? fence[1] : value;
    const braceStart = candidate.indexOf('{');
    const braceEnd = candidate.lastIndexOf('}');
    if (braceStart >= 0 && braceEnd > braceStart) candidate = candidate.slice(braceStart, braceEnd + 1);
    try {
      return findHitlChallenge(JSON.parse(candidate), depth + 1);
    } catch { return null; }
  }
  if (typeof value !== 'object') return null;
  if (value.hitl_required === true) return value;
  for (const child of Object.values(value)) {
    const hit = findHitlChallenge(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

// Find an OAuth-consent challenge (same fenced-JSON pattern as
// findHitlChallenge): the agent emits consent_required=true with the scope
// and the booking context when the gateway rejects book_flight for a missing
// scope. The BFF turns it into an oauth-consent interrupt for the island.
function findConsentChallenge(value, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (typeof value === 'string') {
    if (!value.includes('consent_required')) return null;
    const fence = value.match(/```(?:json)?\s*([\s\S]*?)```/);
    let candidate = fence ? fence[1] : value;
    const braceStart = candidate.indexOf('{');
    const braceEnd = candidate.lastIndexOf('}');
    if (braceStart >= 0 && braceEnd > braceStart) candidate = candidate.slice(braceStart, braceEnd + 1);
    try {
      return findConsentChallenge(JSON.parse(candidate), depth + 1);
    } catch { return null; }
  }
  if (typeof value !== 'object') return null;
  if (value.consent_required === true) return value;
  for (const child of Object.values(value)) {
    const hit = findConsentChallenge(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

// Fallback when the agent quotes the gateway's raw 403 instead of emitting
// the consent marker: Kong's WWW-Authenticate header carries
// error="insufficient_scope" with the required scope. Build a consent
// challenge from it (booking_context unknown here — the island renders a
// generic card and the marker path is the primary contract).
function detectInsufficientScope(value, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (typeof value === 'string') {
    if (!value.includes('insufficient_scope')) return null;
    const m = value.match(/scope="([^"]+)"/) ?? value.match(/scope=([^\s,]+)/);
    return {
      consent_required: true,
      event_type: 'oauth-consent',
      scope: m ? m[1] : AGENT_MCP_BOOKING_SCOPE,
      message: 'SkyPath Agent needs your permission to book flights. Granting adds the booking capability to your agent session — your booking preferences still apply to every flight.',
      challengeKey: 'insufficient-scope',
    };
  }
  if (typeof value !== 'object') return null;
  for (const child of Object.values(value)) {
    const hit = detectInsufficientScope(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

// ─── Start ────────────────────────────────────────────────────────────────────
// Startup assertion: flight-data invariants must hold before serving traffic.
{
  const { validateFlights } = require('./scripts/validate-flights.js');
  const { count, problems } = validateFlights();
  if (problems.length) {
    console.error('✗ Flight data validation failed — refusing to start:');
    for (const p of problems.slice(0, 10)) console.error('  -', p);
    process.exit(1);
  }
  console.log(`✓ Flight data validated (${count} flights across test routes).`);
}

app.listen(PORT, () => {
  console.log(`\n✈  SkyPath Airlines  →  http://localhost:${PORT}\n`);
  const missing = configMissing();
  if (missing.length) {
    console.warn(`⚠  Missing env vars: ${missing.join(', ')}`);
    console.warn('   Copy .env.example → .env and fill in your PingOne values.\n');
  }
});
