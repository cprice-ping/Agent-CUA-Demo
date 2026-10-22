// SkyPath Agent Chat — vanilla AG-UI island (P4).
//
// Speaks the BFF's AG-UI SSE dialect directly (no CopilotKit build step):
//   POST /api/agent/sessions  → { sessionId }   (hop 1: person → agent token)
//   POST /api/agent/chat      → SSE stream:
//        event: run_started       {}
//        event: text_message_chunk { delta }
//        event: run_finished      { outcome: { type: 'success' } }
//                                 | { outcome: { type: 'interrupt', interrupts: [...] } }
//        event: run_error         { message }
//
// The interrupt carries metadata { event_type, transaction_id, approval_url,
// booking_context } — the HITL card. "Approve in PingOne" navigates to the
// approval_url (same tab: the approval needs this session cookie); on return
// the page resumes the run with { resume: [{ transaction_id, event_type }] }.
//
// Identity seams surfaced in the UI (demo thesis): the header badge shows the
// agent token's audience hop; the interrupt card shows who must approve and
// where the decision happens.
(function () {
  'use strict';

  const panel = document.getElementById('agent-chat-panel');
  const toggle = document.getElementById('agent-chat-toggle');
  if (!panel || !toggle) return;

  const logEl = document.getElementById('agent-chat-log');
  const formEl = document.getElementById('agent-chat-form');
  const inputEl = document.getElementById('agent-chat-input');
  const statusEl = document.getElementById('agent-chat-status');
  const badgeEl = document.getElementById('agent-chat-badge');
  const srEl = document.getElementById('agent-chat-sr');

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ── State ────────────────────────────────────────────────────────────────
  let sessionId = null;          // Vertex session (reused across turns)
  let sessionPromise = null;     // in-flight create/reuse
  let streaming = false;         // a run is in flight
  let pendingInterrupt = null;   // { transactionId, eventType, approvalUrl, bookingContext }

  // ── Session bootstrap ────────────────────────────────────────────────────
  async function ensureSession() {
    if (sessionId) return sessionId;
    if (!sessionPromise) {
      sessionPromise = fetch('/api/agent/sessions', { method: 'POST' })
        .then(async (res) => {
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.error || `session failed (${res.status})`);
          }
          sessionId = data.sessionId;
          setStatus('online', 'online');
          return sessionId;
        })
        .catch((err) => {
          sessionPromise = null;
          setStatus('offline', 'error');
          addSystemMessage(`Agent unavailable: ${err.message}`);
          throw err;
        });
    }
    return sessionPromise;
  }

  // ── Status badge ─────────────────────────────────────────────────────────
  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.kind = kind || '';
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  function scrollLog() {
    logEl.scrollTop = logEl.scrollHeight;
  }

  function announce(text) {
    if (srEl) srEl.textContent = text;
  }

  function addUserMessage(text) {
    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'agent-bubble agent-bubble-user';
    bubble.textContent = text;
    row.appendChild(bubble);
    logEl.appendChild(row);
    scrollLog();
  }

  function addAgentMessage() {
    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-agent';
    const bubble = document.createElement('div');
    bubble.className = 'agent-bubble agent-bubble-agent';
    row.appendChild(bubble);
    logEl.appendChild(row);
    scrollLog();
    return bubble; // text chunks append into this
  }

  function addSystemMessage(text) {
    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-system';
    row.textContent = text;
    logEl.appendChild(row);
    scrollLog();
  }

  function setBusy(busy) {
    streaming = busy;
    inputEl.disabled = busy;
    formEl.querySelector('button[type="submit"]').disabled = busy;
    toggle.setAttribute('aria-busy', String(busy));
  }

  // HITL card: who approves, what's booked, where the decision happens.
  function addInterruptCard(interrupt) {
    const meta = interrupt.metadata || {};
    const tx = meta.transaction_id || interrupt.id || 'hitl';
    pendingInterrupt = {
      transactionId: tx,
      eventType: meta.event_type || 'davinci-approval',
      approvalUrl: meta.approval_url,
      bookingContext: meta.booking_context || null,
    };

    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-agent';

    const card = document.createElement('div');
    card.className = 'agent-hitl-card';

    const title = document.createElement('div');
    title.className = 'agent-hitl-title';
    title.textContent = 'Booking approval required';
    card.appendChild(title);

    const bc = pendingInterrupt.bookingContext;
    if (bc) {
      const dl = document.createElement('dl');
      dl.className = 'agent-hitl-facts';
      const facts = [
        ['Flight', bc.flightNumber ? `${bc.flightNumber} (${bc.from} → ${bc.to})` : `${bc.from} → ${bc.to}`],
        ['Date', bc.date],
        ['Passengers', String(bc.passengers ?? '1')],
        ['Total', bc.totalPrice != null ? `$${bc.totalPrice}` : null],
      ].filter(([, v]) => v);
      for (const [k, v] of facts) {
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        dl.appendChild(dt);
        dl.appendChild(dd);
      }
      card.appendChild(dl);
    }

    const note = document.createElement('div');
    note.className = 'agent-hitl-note';
    note.textContent = 'Approving opens the PingOne authorization flow — the agent cannot book until you decide.';
    card.appendChild(note);

    const actions = document.createElement('div');
    actions.className = 'agent-hitl-actions';

    if (pendingInterrupt.approvalUrl) {
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'btn btn-primary';
      approve.textContent = 'Approve in PingOne';
      approve.addEventListener('click', () => {
        announce('Opening PingOne approval');
        // Popup: the AZ flow runs in its own window, the chat stays intact,
        // and the approval page broadcasts the outcome back (listener below).
        // Same-tab fallback keeps the session-cookie path working when the
        // popup is blocked — the return redirect (?agent_approval=) resumes.
        const win = window.open(pendingInterrupt.approvalUrl, 'skypath-approval',
          'popup=yes,width=520,height=760,left=' + Math.max(40, (window.screen.width - 520) / 2) + ',top=80');
        if (!win) window.location.assign(pendingInterrupt.approvalUrl);
      });
      actions.appendChild(approve);
    } else {
      const missing = document.createElement('span');
      missing.className = 'agent-hitl-missing';
      missing.textContent = 'No approval URL in the challenge — check the MCP server config.';
      actions.appendChild(missing);
    }

    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'btn btn-outline';
    deny.textContent = 'Not now';
    deny.addEventListener('click', () => {
      pendingInterrupt = null;
      addSystemMessage('Approval dismissed — the pending booking stays unapproved. Ask the agent to book again when ready.');
    });
    actions.appendChild(deny);

    card.appendChild(actions);
    row.appendChild(card);
    logEl.appendChild(row);
    scrollLog();
    announce('Booking approval required. Approval button available.');
  }

  // ── SSE stream consumption (POST fetch, not EventSource) ─────────────────
  async function streamChat(body) {
    const res = await fetch('/api/agent/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `chat failed (${res.status})`);
    }
    if (!res.body) throw new Error('streaming not supported by this browser');

    const bubble = addAgentMessage();
    let gotText = false;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    // Manual SSE parse: the BFF writes `event: <name>\ndata: <json>\n\n`.
    const events = [];
    let runError = null;
    let outcome = null;

    function handleEvent(name, dataRaw) {
      let data;
      try { data = JSON.parse(dataRaw); } catch { return; }
      if (name === 'text_message_chunk') {
        if (data.delta) {
          gotText = true;
          bubble.textContent += data.delta;
          scrollLog();
        }
      } else if (name === 'run_finished') {
        outcome = data.outcome || { type: 'success' };
      } else if (name === 'run_error') {
        runError = data.message || 'The agent stream failed';
      }
      // run_started: nothing to render
      events.push(name);
    }

    // Read the whole stream; parse incrementally.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = sseBuffer.indexOf('\n\n')) >= 0) {
        const block = sseBuffer.slice(0, sep);
        sseBuffer = sseBuffer.slice(sep + 2);
        let name = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) handleEvent(name, dataLines.join('\n'));
      }
    }

    if (runError) {
      if (!gotText) bubble.remove();
      addSystemMessage(runError);
      announce(runError);
      return;
    }

    if (outcome && outcome.type === 'interrupt' && Array.isArray(outcome.interrupts) && outcome.interrupts.length) {
      if (!gotText) bubble.remove();
      for (const interrupt of outcome.interrupts) addInterruptCard(interrupt);
    } else if (!gotText) {
      bubble.textContent = '(no response from the agent — check the engine logs)';
    }
  }

  // ── Send / resume ────────────────────────────────────────────────────────
  async function send(message, resume) {
    if (streaming) return;
    setBusy(true);
    setStatus('thinking…', 'busy');
    try {
      await ensureSession();
      await streamChat(resume ? { resume } : { message });
      setStatus('online', 'online');
    } catch (err) {
      setStatus('offline', 'error');
      addSystemMessage(err.message);
    } finally {
      setBusy(false);
    }
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = '';
    addUserMessage(text);
    send(text);
  });

  // ── Resume after the PingOne approval redirect ───────────────────────────
  // Same-tab fallback: /agent-approval returns here with ?agent_approval=<tx>
  // when approved (or ?agent_denied=<tx> when the person declined in PingOne).
  const params = new URLSearchParams(window.location.search);
  const approvedTx = params.get('agent_approval');
  const deniedTx = params.get('agent_denied');
  if (approvedTx || deniedTx) {
    params.delete('agent_approval');
    params.delete('agent_denied');
    const qs = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
    openAgentPanel();
    if (approvedTx) {
      addSystemMessage('PingOne approval granted — resuming the booking…');
      send(null, [{ transaction_id: approvedTx, event_type: 'davinci-approval' }]);
    } else if (deniedTx) {
      addSystemMessage('PingOne approval declined. The booking was not made — the agent will report the refusal on its next retry.');
    }
  }

  // ── Popup approval outcome ───────────────────────────────────────────────
  // Primary path: the approval page broadcasts its outcome here, so the chat
  // (and its transcript) never navigates away.
  if ('BroadcastChannel' in window) {
    const approvalChannel = new BroadcastChannel('skypath-agent-approval');
    approvalChannel.onmessage = (event) => {
      const { transactionId, approved } = event.data ?? {};
      if (!transactionId) return;
      openAgentPanel();
      if (approved) {
        addSystemMessage('PingOne approval granted — resuming the booking…');
        send(null, [{ transaction_id: transactionId, event_type: 'davinci-approval' }]);
      } else {
        addSystemMessage('PingOne approval declined. The booking was not made — the agent will report the refusal on its next retry.');
      }
    };
  }

  // ── Open / close ─────────────────────────────────────────────────────────
  function openAgentPanel() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    if (!sessionId) setStatus('connecting…', 'busy');
    ensureSession().catch(() => { /* status already set */ });
    if (!reducedMotion) panel.classList.add('agent-chat-open');
    setTimeout(() => inputEl.focus(), reducedMotion ? 0 : 120);
  }

  function closeAgentPanel() {
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
  }

  toggle.addEventListener('click', () => {
    if (panel.hidden) openAgentPanel();
    else closeAgentPanel();
  });
  document.getElementById('agent-chat-close').addEventListener('click', closeAgentPanel);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) closeAgentPanel();
  });

  // Lazy-check the BFF status so the button can hide when the agent is off.
  fetch('/api/agent/status')
    .then((r) => (r.ok ? r.json() : { enabled: false }))
    .then((data) => {
      if (!data.enabled) {
        toggle.hidden = true;
        closeAgentPanel();
      }
    })
    .catch(() => { /* leave the button visible; chat will show an error */ });
})();
