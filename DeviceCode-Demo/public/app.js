const state = { tools: [], selected: null, runs: [] };
const toolList = document.querySelector('#tool-list');
const formFields = document.querySelector('#form-fields');
const form = document.querySelector('#tool-form');
const result = document.querySelector('#result');
const resultStatus = document.querySelector('#result-status');
const databaseForm = document.querySelector('#database-form');

fetch('/api/tools').then((response) => response.json()).then(({ tools }) => {
  state.tools = tools;
  document.querySelector('#tool-count').textContent = String(tools.length).padStart(2, '0');
  selectTool(tools[0]);
  tools.forEach((tool, index) => {
    const button = document.createElement('button');
    button.className = 'tool-item';
    button.type = 'button';
    button.innerHTML = `<span class="tool-number">0${index + 1}</span><span class="tool-name">${tool.label}</span><span class="tool-description">${tool.description}</span>`;
    button.addEventListener('click', () => selectTool(tool));
    toolList.appendChild(button);
  });
  initAgentPanel(tools);
});

function selectTool(tool) {
  state.selected = tool;
  document.querySelector('#runner-title').textContent = tool.label;
  document.querySelector('#runner-description').textContent = tool.description;
  const index = state.tools.findIndex((entry) => entry.name === tool.name) + 1;
  document.querySelector('#runner-index').textContent = `${String(index).padStart(2, '0')} / ${String(state.tools.length).padStart(2, '0')}`;
  formFields.innerHTML = tool.fields.length ? tool.fields.map((field) => `<div class="field"><label for="${field.name}">${field.label}</label><input id="${field.name}" name="${field.name}" type="${field.type}" placeholder="${field.placeholder}" required></div>`).join('') : '<p class="empty-activity">This tool needs no input.</p>';
  [...toolList.children].forEach((button, buttonIndex) => button.classList.toggle('active', buttonIndex === index - 1));
  result.textContent = 'Select a tool and run it to see the result.';
  resultStatus.textContent = 'Waiting for input';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.selected) return;
  const arguments_ = Object.fromEntries(new FormData(form).entries());
  Object.keys(arguments_).forEach((key) => { if (state.selected.name === 'add_numbers') arguments_[key] = Number(arguments_[key]); });
  result.textContent = 'Running...';
  resultStatus.textContent = 'Executing';
  try {
    const response = await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: state.selected.name, arguments: arguments_ }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    result.textContent = payload.result;
    resultStatus.textContent = 'Completed';
    addActivity(state.selected.name, payload.result);
  } catch (error) {
    result.textContent = error.message;
    resultStatus.textContent = 'Error';
  }
});

databaseForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = document.querySelector('#database-prompt').value;
  const status = document.querySelector('#database-status');
  const output = document.querySelector('#database-results');
  status.textContent = 'Querying';
  output.innerHTML = '<p class="empty-activity">Reading ferndb...</p>';
  try {
    const response = await fetch('/api/database/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    document.querySelector('#database-result-title').textContent = payload.title.toUpperCase();
    status.textContent = `${payload.rows.length} rows`;
    output.innerHTML = `<table><thead><tr>${payload.columns.map((column) => `<th>${column}</th>`).join('')}</tr></thead><tbody>${payload.rows.map((row) => `<tr>${payload.columns.map((column) => `<td>${escapeHtml(row[column])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  } catch (error) {
    status.textContent = 'Error';
    output.innerHTML = `<p class="error-message">${escapeHtml(error.message)}</p>`;
  }
});

document.querySelectorAll('[data-prompt]').forEach((button) => button.addEventListener('click', () => {
  document.querySelector('#database-prompt').value = button.dataset.prompt;
  databaseForm.requestSubmit();
}));

document.querySelectorAll('[data-action]').forEach((actionForm) => actionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const action = actionForm.dataset.action;
  if (action === 'delete' && !window.confirm('Delete this row from ferndb? This cannot be undone.')) return;
  const status = document.querySelector('#action-status');
  const values = Object.fromEntries(new FormData(actionForm).entries());
  values.action = action;
  if (action === 'create_product') { values.price = Number(values.price); values.stock = Number(values.stock); }
  if (action === 'delete') values.id = Number(values.id);
  status.textContent = 'Saving change...';
  try {
    const response = await fetch('/api/database/write', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    status.textContent = payload.result;
    actionForm.reset();
  } catch (error) {
    status.textContent = error.message;
  }
}));

function addActivity(name, value) {
  state.runs.unshift({ name, value, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) });
  document.querySelector('#activity-count').textContent = `${state.runs.length} ${state.runs.length === 1 ? 'run' : 'runs'}`;
  document.querySelector('#activity-list').innerHTML = state.runs.slice(0, 5).map((run) => `<div class="activity-row"><span>${run.name}</span><span>${escapeHtml(run.value)}</span><span>${run.time}</span></div>`).join('');
}
function escapeHtml(value) { return String(value).replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]); }

function initAgentPanel(tools) {
  const select = document.querySelector('#agent-tool-select');
  const fieldsWrap = document.querySelector('#agent-tool-fields');
  const trace = document.querySelector('#agent-trace');
  const runButton = document.querySelector('#agent-run');
  const unauthorizedButton = document.querySelector('#agent-run-unauthorized');

  select.innerHTML = tools.map((tool) => `<option value="${tool.name}">${tool.label}</option>`).join('');

  const renderFields = () => {
    const tool = tools.find((entry) => entry.name === select.value);
    fieldsWrap.innerHTML = tool.fields.map((field) => `<input data-field="${field.name}" type="${field.type}" placeholder="${field.placeholder}">`).join('');
  };
  select.addEventListener('change', renderFields);
  renderFields();

  const collectArguments = () => {
    const tool = tools.find((entry) => entry.name === select.value);
    const values = {};
    [...fieldsWrap.querySelectorAll('[data-field]')].forEach((input) => {
      values[input.dataset.field] = input.type === 'number' ? Number(input.value) : input.value;
    });
    return { name: tool.name, arguments: values };
  };

  runButton.addEventListener('click', async () => {
    trace.innerHTML = '<p class="empty-activity">Requesting a token for P-Agent...</p>';
    try {
      const response = await fetch('/api/agent/demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(collectArguments()),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error);
      renderAgentTrace(payload);
    } catch (error) {
      trace.innerHTML = `<div class="trace-step"><h4>Error</h4><p class="trace-denied">${escapeHtml(error.message)}</p></div>`;
    }
  });

  unauthorizedButton.addEventListener('click', async () => {
    trace.innerHTML = '<p class="empty-activity">Calling the secured endpoint with no token...</p>';
    const response = await fetch('/api/secure/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(collectArguments()),
    });
    const payload = await response.json();
    trace.innerHTML = `<div class="trace-step"><h4>Request rejected</h4><dl class="trace-kv"><dt>Endpoint</dt><dd>POST /api/secure/run</dd><dt>Authorization header</dt><dd>(none sent)</dd><dt>Status</dt><dd class="trace-denied">${response.status}</dd><dt>Error</dt><dd class="trace-denied">${escapeHtml(payload.error)}</dd></dl></div>`;
  });
}

function renderAgentTrace(payload) {
  const trace = document.querySelector('#agent-trace');
  const { tokenRequest, token, verification, result } = payload;
  const verifiedClass = verification.verified ? 'trace-verified' : 'trace-denied';
  const verifiedLabel = verification.verified ? 'VERIFIED' : 'REJECTED';
  trace.innerHTML = `
    <div class="trace-step">
      <h4>1. Token request (P-Agent &rarr; PingOne)</h4>
      <dl class="trace-kv">
        <dt>Token endpoint</dt><dd>${escapeHtml(tokenRequest.tokenEndpoint)}</dd>
        <dt>Grant type</dt><dd>client_credentials</dd>
        <dt>Client ID</dt><dd>${escapeHtml(tokenRequest.clientId)}</dd>
        <dt>Requested scope</dt><dd>${escapeHtml(tokenRequest.scope ?? '(none)')}</dd>
        <dt>Token source</dt><dd>${tokenRequest.cached ? 'reused cached token' : 'freshly issued'}</dd>
        <dt>Expires in</dt><dd>${tokenRequest.expiresIn}s</dd>
      </dl>
    </div>
    <div class="trace-step">
      <h4>2. Decoded token claims</h4>
      <dl class="trace-kv">
        <dt>alg / kid</dt><dd>${escapeHtml(token.header.alg)} / ${escapeHtml(token.header.kid ?? 'n/a')}</dd>
        <dt>iss</dt><dd>${escapeHtml(token.claims.iss)}</dd>
        <dt>aud</dt><dd>${escapeHtml(String(token.claims.aud))}</dd>
        <dt>client_id</dt><dd>${escapeHtml(token.claims.client_id)}</dd>
        <dt>scope</dt><dd>${escapeHtml(token.claims.scope)}</dd>
        <dt>issued / expires</dt><dd>${escapeHtml(token.claims.iat)} &rarr; ${escapeHtml(token.claims.exp)}</dd>
      </dl>
    </div>
    <div class="trace-step">
      <h4>3. Server-side verification (local-basic-mcp-server)</h4>
      <dl class="trace-kv">
        <dt>Signature / issuer / audience</dt><dd class="${verifiedClass}">${verifiedLabel}</dd>
        <dt>Details</dt><dd>${escapeHtml(verification.error ?? 'Signature, issuer, audience, client_id, and scope all matched.')}</dd>
      </dl>
    </div>
    <div class="trace-step">
      <h4>4. Tool result</h4>
      <dl class="trace-kv"><dt>Output</dt><dd>${result !== undefined ? escapeHtml(result) : '(tool not run \u2014 verification failed)'}</dd></dl>
    </div>
  `;
}
