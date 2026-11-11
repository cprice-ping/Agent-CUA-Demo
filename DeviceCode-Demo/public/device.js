const start = document.querySelector('#start');
const stop = document.querySelector('#stop');
const status = document.querySelector('#status');
const errorOutput = document.querySelector('#error');
const log = document.querySelector('#poll-log');
let generation = 0;
let pollTimer;
let expiryTimer;
let controller;

async function request(path, body, signal) {
  const response = await fetch(`/api/pingone-device/${path}`, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.error_description ?? payload.error);
    error.code = payload.error;
    throw error;
  }
  return payload;
}

function record(message) {
  const entry = document.createElement('li');
  entry.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  log.prepend(entry);
  while (log.children.length > 20) log.lastElementChild.remove();
}

function finish(message) {
  generation += 1;
  clearTimeout(pollTimer);
  clearInterval(expiryTimer);
  controller?.abort();
  status.textContent = message;
  start.disabled = false;
  stop.disabled = true;
}

function verificationUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('PingOne returned an invalid verification URL.');
  return url.href;
}

function appendFields(container, fields) {
  for (const [label, value] of Object.entries(fields)) {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = String(value);
    container.append(term, description);
  }
}

function decodeToken(value) {
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  try {
    const decodePart = (part) => {
      const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (character) => character.charCodeAt(0));
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    };
    const header = decodePart(parts[0]);
    const claims = decodePart(parts[1]);
    if (!header || !claims || typeof header !== 'object' || typeof claims !== 'object' || Array.isArray(header) || Array.isArray(claims)) return null;
    return { header, claims };
  } catch {
    return null;
  }
}

function timestamp(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Not returned';
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? 'Invalid timestamp' : date.toISOString();
}

function tokenDetails(label, value, purpose) {
  const section = document.createElement('details');
  section.className = 'token-detail';
  const heading = document.createElement('summary');
  const decoded = decodeToken(value);
  heading.textContent = `${label} - ${decoded ? 'JWT' : 'Opaque or unreadable'}`;
  const metadata = document.createElement('dl');
  metadata.className = 'trace-kv';
  appendFields(metadata, {
    Purpose: purpose,
    Format: decoded ? 'JWT (decoded only; signature not verified)' : 'Opaque or unreadable; claims unavailable locally',
    Length: `${value.length} characters`,
    ...(decoded ? {
      'Issued at (UTC)': timestamp(decoded.claims.iat),
      'Expires at (UTC)': timestamp(decoded.claims.exp),
      'Not before (UTC)': timestamp(decoded.claims.nbf),
    } : {}),
  });
  section.append(heading, metadata);
  if (decoded) {
    const warning = document.createElement('p');
    warning.className = 'token-warning';
    warning.textContent = 'Decoded claims are unverified and may contain personal information.';
    section.append(warning);
    for (const [title, content] of [['JWT header', decoded.header], ['JWT claims', decoded.claims]]) {
      const heading = document.createElement('h4');
      heading.textContent = title;
      const output = document.createElement('pre');
      output.textContent = JSON.stringify(content, null, 2);
      section.append(heading, output);
    }
  }
  const revealLabel = document.createElement('label');
  revealLabel.className = 'token-reveal';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  revealLabel.append(checkbox, 'Reveal sensitive raw token (do not record or share)');
  const raw = document.createElement('pre');
  raw.className = 'raw-token';
  raw.hidden = true;
  checkbox.addEventListener('change', () => {
    raw.textContent = checkbox.checked ? value : '';
    raw.hidden = !checkbox.checked;
  });
  section.addEventListener('toggle', () => {
    if (!section.open) {
      checkbox.checked = false;
      raw.textContent = '';
      raw.hidden = true;
    }
  });
  section.append(revealLabel, raw);
  return section;
}

function showTokens(payload) {
  const summary = document.querySelector('#token-summary');
  summary.replaceChildren();
  const receivedAt = Date.now();
  const fields = {
    'Access token': typeof payload.access_token === 'string' ? 'Received (hidden)' : 'Not returned',
    'ID token': typeof payload.id_token === 'string' ? 'Received (hidden)' : 'Not returned',
    'Refresh token': typeof payload.refresh_token === 'string' ? 'Received (hidden)' : 'Not returned',
    'Token type': payload.token_type ?? 'Not returned',
    'Expires in': payload.expires_in === undefined ? 'Not returned' : `${payload.expires_in} seconds`,
    'Scope': payload.scope ?? 'Not returned',
    'Received at (UTC)': new Date(receivedAt).toISOString(),
    'Access expiry (UTC)': typeof payload.expires_in === 'number' ? timestamp(receivedAt / 1000 + payload.expires_in) : 'Not returned',
  };
  appendFields(summary, fields);
  const details = document.querySelector('#token-details');
  details.replaceChildren();
  for (const [key, label, purpose] of [
    ['access_token', 'Access token', 'Authorize API requests within the granted scopes'],
    ['id_token', 'ID token', 'Describe the authenticated customer and authentication event'],
    ['refresh_token', 'Refresh token', 'Request new tokens without repeating customer authentication, subject to policy'],
  ]) {
    if (typeof payload[key] === 'string' && payload[key]) details.append(tokenDetails(label, payload[key], purpose));
  }
  document.querySelector('#tokens').hidden = false;
}

start.addEventListener('click', async () => {
  finish('Requesting device code...');
  const current = generation;
  controller = new AbortController();
  const signal = controller.signal;
  start.disabled = true;
  stop.disabled = false;
  errorOutput.textContent = '';
  log.replaceChildren();
  document.querySelector('#verification').hidden = true;
  document.querySelector('#verification-qr').hidden = true;
  document.querySelector('#qr-image').removeAttribute('src');
  document.querySelector('#tokens').hidden = true;
  document.querySelector('#token-summary').replaceChildren();
  document.querySelector('#token-details').replaceChildren();
  try {
    const authorization = await request('authorize', {}, signal);
    if (current !== generation) return;
    const url = verificationUrl(authorization.verification_uri);
    const completeUrl = authorization.verification_uri_complete ? verificationUrl(authorization.verification_uri_complete) : url;
    const link = document.querySelector('#verification-url');
    link.href = url;
    link.textContent = url;
    document.querySelector('#approve-link').href = completeUrl;
    if (typeof authorization.verification_qr_code === 'string' && authorization.verification_qr_code.startsWith('data:image/png;base64,')) {
      const image = document.querySelector('#qr-image');
      image.onerror = () => { document.querySelector('#verification-qr').hidden = true; };
      image.src = authorization.verification_qr_code;
      document.querySelector('#verification-qr').hidden = false;
    }
    document.querySelector('#user-code').textContent = authorization.user_code;
    document.querySelector('#verification').hidden = false;
    const expiresAt = Date.now() + authorization.expires_in * 1000;
    let interval = authorization.interval ?? 5;
    let attempts = 0;
    status.textContent = 'Awaiting customer approval';
    record(`Device code issued by PingOne; polling interval ${interval}s.`);

    function updateExpiry() {
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      document.querySelector('#expiry').textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
      if (remaining === 0) {
        record('expired_token');
        finish('Code expired');
      }
    }
    updateExpiry();
    expiryTimer = setInterval(updateExpiry, 1000);

    async function poll() {
      if (current !== generation) return;
      updateExpiry();
      if (current !== generation) return;
      attempts += 1;
      try {
        const tokens = await request('token', { device_code: authorization.device_code }, signal);
        if (current !== generation) return;
        if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw new Error('PingOne did not return an access token.');
        showTokens(tokens);
        record(`Poll ${attempts}: tokens received from PingOne.`);
        finish('Authorized');
      } catch (error) {
        if (current !== generation) return;
        if (error.code === 'authorization_pending' || error.code === 'slow_down') {
          if (error.code === 'slow_down') interval += 5;
          record(`Poll ${attempts}: ${error.code}; next request in ${interval}s.`);
          pollTimer = setTimeout(poll, interval * 1000);
        } else {
          record(`Poll ${attempts}: ${error.code ?? 'request_failed'}`);
          errorOutput.textContent = error.message;
          finish(error.code === 'access_denied' ? 'Access denied' : error.code === 'expired_token' ? 'Code expired' : 'Polling stopped');
        }
      }
    }
    pollTimer = setTimeout(poll, interval * 1000);
  } catch (error) {
    if (current !== generation) return;
    errorOutput.textContent = `${error.code ?? 'request_failed'}: ${error.message}`;
    record(`Device authorization failed: ${error.code ?? 'request_failed'}`);
    finish('Authorization unavailable');
  }
});

stop.addEventListener('click', () => {
  record('Polling stopped locally. The code remains valid until it expires.');
  finish('Stopped');
});

try {
  const config = await request('config');
  document.querySelector('#environment').textContent = config.issuer.split('/').at(-2);
  document.querySelector('#client-id').textContent = config.client_id;
  document.querySelector('#scope').textContent = config.scope;
  status.textContent = 'Ready';
  start.disabled = false;
} catch (error) {
  status.textContent = 'Configuration required';
  errorOutput.textContent = error.message;
}