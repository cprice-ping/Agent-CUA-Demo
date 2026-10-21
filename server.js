'use strict';
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const { Issuer, generators } = require('openid-client');
const crypto = require('crypto');
const path = require('path');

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
} = process.env;

// PingOne MyAccount lives under the custom domain (env ID is dropped for
// apps.pingone.com mappings); land on the profile view. Fall back to the
// stock apps host.
const myAccountUrl = PINGONE_CUSTOM_DOMAIN
  ? `${PINGONE_CUSTOM_DOMAIN.replace(/\/+$/, '')}/myaccount/#profile`
  : `https://apps.pingone.${PINGONE_REGION}/${PINGONE_ENVIRONMENT_ID}/myaccount/#profile`;

// Custom domains map the auth and apps hosts but NOT api.pingone.com.
const PINGONE_API_BASE = 'https://api.pingone.com/v1';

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

// Single source of truth for flight data — shared with the browser.
const { AIRPORTS, generateFlights } = require('./public/js/flight-engine.js');

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function canonicalBookingContext(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { from, to, date, passengers, flightId } = input;
  if (!Object.hasOwn(AIRPORTS, from) || !Object.hasOwn(AIRPORTS, to) || from === to) return null;
  if (!isValidDate(date) || Number.isNaN(Date.parse(`${date}T12:00:00`))) return null;
  const pax = Number(passengers);
  if (!Number.isInteger(pax) || pax < 1 || pax > 4) return null;
  if (typeof flightId !== 'string' || flightId.length > 80) return null;
  const flights = generateFlights(from, to, date, pax);
  // Primary: the exact id ("<flightNumber>-<date>"). Fallback: a bare flight
  // number ("SP785") — flight numbers are unique within a generated list, so
  // this still resolves to exactly one server-side flight. Clients that grab
  // the number from UI text instead of the card's data attribute keep working.
  const flight = flights.find(item => item.id === flightId)
    ?? (flightId.length <= 8 ? flights.find(item => item.flightNumber === flightId) : undefined);
  if (!flight) return null;
  return { ...flight };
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

// Diagnose why a booking payload failed validation. Logs only the reason and
// the request's route/date/pax/flightId fields — flight metadata the client
// itself chose, no tokens or PII. Used to pin the "Invalid flight selection"
// reports; keep while the demo is under active debugging.
function bookingRejectionReason(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'missing or malformed bookingContext body';
  const { from, to, date, passengers, flightId } = input;
  if (!Object.hasOwn(AIRPORTS, from)) return `unknown origin "${String(from).slice(0, 8)}"`;
  if (!Object.hasOwn(AIRPORTS, to)) return `unknown destination "${String(to).slice(0, 8)}"`;
  if (from === to) return 'origin equals destination';
  if (!isValidDate(date)) return `invalid date "${String(date).slice(0, 12)}"`;
  const pax = Number(passengers);
  if (!Number.isInteger(pax) || pax < 1 || pax > 4) return `invalid passengers ${String(passengers).slice(0, 6)}`;
  if (typeof flightId !== 'string' || !flightId || flightId.length > 80) return 'missing or malformed flightId';
  const flights = generateFlights(from, to, date, pax);
  if (flights.find(item => item.id === flightId)) return 'matched (should not have failed)';
  if (flights.find(item => item.flightNumber === flightId)) return `flightId "${flightId.slice(0, 12)}" is a bare flight number that exists — id/number mismatch path`;
  return `flightId "${flightId.slice(0, 16)}" not in regenerated list [${flights.map(f => f.id).join(', ')}]`;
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
    const state = generators.state();

    req.session.codeVerifier  = codeVerifier;
    req.session.state          = state;
    req.session.redirectUri    = `${baseUrl()}/callback`;

    const authUrl = client.authorizationUrl({
      redirect_uri: req.session.redirectUri,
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

    const { redirectUri, codeVerifier, state } = req.session;
    if (!redirectUri || !codeVerifier || !state || !params.state || params.state !== state) {
      // Diagnostics while the demo is under active debugging: distinguish a
      // lost session cookie (no stored transaction at all) from a state
      // mismatch. Logs absence/presence only — never values.
      console.warn('[Callback] tx check failed:',
        `hasSession=${Boolean(req.session)}`,
        `hasCookie=${Boolean(req.headers.cookie?.includes('connect.sid'))}`,
        `hasRedirectUri=${Boolean(redirectUri)}`,
        `hasVerifier=${Boolean(codeVerifier)}`,
        `hasStoredState=${Boolean(state)}`,
        `hasQueryState=${Boolean(params.state)}`,
        `stateMatch=${Boolean(params.state && state && params.state === state)}`);
      throw new Error('Invalid or expired sign-in transaction');
    }
    delete req.session.redirectUri;
    delete req.session.codeVerifier;
    delete req.session.state;

    const tokenSet = await client.callback(redirectUri, params, {
      code_verifier: codeVerifier,
      state,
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

    delete req.session.codeVerifier;
    delete req.session.state;
    delete req.session.redirectUri;

    res.redirect('/flights.html');
  } catch (err) {
    console.error('[Callback]', err.message);
    res.redirect('/?error=auth_failed');
  }
});

// Logout
app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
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

  const booking = canonicalBookingContext(req.body?.bookingContext);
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
