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

  // ── Icons (drawn, one stroke family — no glyph stand-ins) ────────────────
  const ICONS = {
    plane: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M21.5 15.2v-1.9l-8.1-4.9V3.1a1.4 1.4 0 0 0-2.8 0v5.3L2.5 13.3v1.9l8.1-2.5v5.2l-2.1 1.5v1.5l3.5-1 3.5 1v-1.5l-2.1-1.5v-5.2l8.1 2.5z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 12.5 9.5 18 20 6.5"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5 2.8 20.2h18.4L12 5z"/><path d="M12 10.2v4.3"/><path d="M12 17.3h.01"/></svg>',
  };

  // ── State ────────────────────────────────────────────────────────────────
  let sessionId = null;          // Vertex session (reused across turns)
  let sessionPromise = null;     // in-flight create/reuse
  let streaming = false;         // a run is in flight
  let pendingInterrupt = null;   // { transactionId, eventType, approvalUrl, bookingContext }
  let pendingConsent = null;     // { scope }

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
          addSystemMessage(`Agent unavailable: ${err.message}`, { error: true });
          throw err;
        });
    }
    return sessionPromise;
  }

  // ── Status badge ─────────────────────────────────────────────────────────
  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text;
    // data-kind drives the dot's color via `.agent-chat-status[data-kind=…]`
    // — that selector reads the CONTAINER, so the kind lands on the parent
    // (setting it on the inner label span never matched; the dot stayed gray
    // through online/busy/error).
    statusEl.closest('.agent-chat-status')?.setAttribute('data-kind', kind || '');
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
    const avatar = document.createElement('span');
    avatar.className = 'agent-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.innerHTML = ICONS.plane;
    row.appendChild(avatar);
    const bubble = document.createElement('div');
    bubble.className = 'agent-bubble agent-bubble-agent';
    row.appendChild(bubble);
    logEl.appendChild(row);
    scrollLog();
    return bubble; // text chunks append into this
  }

  function addSystemMessage(text, opts = {}) {
    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-system';
    if (opts.granted) {
      row.classList.add('agent-msg-system--granted');
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = ICONS.check;
      row.appendChild(icon);
    } else if (opts.error) {
      row.classList.add('agent-msg-system--error');
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = ICONS.alert;
      row.appendChild(icon);
    }
    row.appendChild(document.createTextNode(text));
    logEl.appendChild(row);
    scrollLog();
  }

  // The wait, made truthful: the agent's mark with pulsing dots. Inserted
  // when a run starts, removed the moment the stream produces anything —
  // no fake progress, no staged delay.
  let typingRow = null;
  function showTyping() {
    if (typingRow) return;
    const avatar = document.createElement('span');
    avatar.className = 'agent-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.innerHTML = ICONS.plane;
    const dots = document.createElement('span');
    dots.className = 'agent-typing-dots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i += 1) dots.appendChild(document.createElement('span'));
    typingRow = document.createElement('div');
    typingRow.className = 'agent-msg agent-msg-agent';
    typingRow.setAttribute('role', 'status');
    typingRow.appendChild(avatar);
    typingRow.appendChild(dots);
    logEl.appendChild(typingRow);
    scrollLog();
  }
  function hideTyping() {
    if (typingRow) { typingRow.remove(); typingRow = null; }
  }

  function setBusy(busy) {
    streaming = busy;
    inputEl.disabled = busy;
    formEl.querySelector('button[type="submit"]').disabled = busy;
    toggle.setAttribute('aria-busy', String(busy));
  }

  // Consent card (CoPilot one-time capability grant): the gateway rejected
  // book_flight for a missing scope — the person grants skypath:mcp:book_flight
  // through the DaVinci OAuth Consent policy. Distinct from the per-booking
  // HITL card above: this unlocks the CAPABILITY; every CoPilot booking still
  // goes through the approval card afterwards.
  function addConsentCard(interrupt) {
    const meta = interrupt.metadata || {};
    pendingConsent = {
      scope: meta.scope || 'skypath:mcp:book_flight',
      bookingContext: meta.booking_context || null,
    };

    const row = document.createElement('div');
    row.className = 'agent-msg agent-msg-agent';

    const card = document.createElement('div');
    card.className = 'agent-hitl-card';

    const title = document.createElement('div');
    title.className = 'agent-hitl-title';
    title.textContent = 'Grant booking permission';
    card.appendChild(title);

    const bc = meta.booking_context || null;
    if (bc) {
      const dl = document.createElement('dl');
      dl.className = 'agent-hitl-facts';
      const facts = [
        ['Flight', bc.flightNumber ? `${bc.flightNumber} (${bc.from} → ${bc.to})` : (bc.from ? `${bc.from} → ${bc.to}` : null)],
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
    note.textContent = 'Your agent needs permission to book flights (once). Granting opens PingOne — and every booking it makes still requires your approval in PingOne.';
    card.appendChild(note);

    const actions = document.createElement('div');
    actions.className = 'agent-hitl-actions';

    const grant = document.createElement('button');
    grant.type = 'button';
    grant.className = 'btn btn-primary';
    grant.textContent = 'Grant in PingOne';
    grant.addEventListener('click', () => {
      announce('Opening PingOne consent');
      startConsentFlow();
    });
    actions.appendChild(grant);

    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'btn btn-outline';
    deny.textContent = 'Not now';
    deny.addEventListener('click', () => {
      pendingConsent = null;
      addSystemMessage('Consent dismissed — the agent can search but not book. Ask the agent to book again when ready to grant.');
    });
    actions.appendChild(deny);

    card.appendChild(actions);
    row.appendChild(card);
    logEl.appendChild(row);
    scrollLog();
    announce('Booking permission consent required. Grant button available.');
  }

  // Route an interrupt to its card by event_type.
  function addInterruptCard(interrupt) {
    const meta = interrupt.metadata || {};
    if (meta.event_type === 'oauth-consent') return addConsentCard(interrupt);
    return addApprovalCard(interrupt);
  }

  // HITL card: who approves, what's booked, where the decision happens.
  function addApprovalCard(interrupt) {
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

  // ── Consent flow (user-gesture popup) ────────────────────────────────────
  // Opens the popup synchronously inside the click (popup blockers require
  // the user gesture), then POSTs /api/agent-consent/initiate and submits the
  // AZ params as a hidden form into that popup window — same shape as the
  // approval interstitial's form submit.
  async function startConsentFlow() {
    if (!pendingConsent) return;
    const win = window.open('', 'skypath-consent',
      'popup=yes,width=520,height=760,left=' + Math.max(40, (window.screen.width - 520) / 2) + ',top=80');
    if (!win) {
      // Popup blocked — same-tab fallback: initiate then navigate.
      try {
        const res = await fetch('/api/agent-consent/initiate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'initiate failed');
        submitConsentForm(data, null);
      } catch (err) {
        addSystemMessage(`Could not start the consent flow: ${err.message}`, { error: true });
      }
      return;
    }
    win.document.write('<p style="font-family:system-ui;padding:24px">Starting PingOne consent…</p>');
    try {
      const res = await fetch('/api/agent-consent/initiate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ booking_context: pendingConsentBookingContext() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'initiate failed');
      submitConsentForm(data, win);
    } catch (err) {
      win.close();
      addSystemMessage(`Could not start the consent flow: ${err.message}`, { error: true });
    }
  }

  // The consent is pinned to the booking context from the consent card (the
  // gateway 403 path has no context — the card renders generically then).
  function pendingConsentBookingContext() {
    return pendingConsent?.bookingContext ?? {};
  }

  function submitConsentForm({ authUrl, params }, win) {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = authUrl;
    if (win) form.target = 'skypath-consent';
    Object.entries(params).forEach(([k, v]) => {
      const input = document.createElement('input');
      input.type = 'hidden'; input.name = k; input.value = v;
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
    form.remove();
  }

  // ── SSE stream consumption (POST fetch, not EventSource) ─────────────────
  async function streamChat(body) {
    const res = await fetch('/api/agent/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      hideTyping();
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `chat failed (${res.status})`);
    }
    if (!res.body) throw new Error('streaming not supported by this browser');

    // The reply bubble is created lazily — only when text actually arrives.
    // Until then the typing indicator is the sole "agent at work" element
    // (an eager empty pill would sit under the dots as dead chrome).
    let bubble = null;
    const ensureBubble = () => { if (!bubble) bubble = addAgentMessage(); return bubble; };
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
          if (!gotText) { gotText = true; hideTyping(); }
          ensureBubble().textContent += data.delta;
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
    hideTyping();

    if (runError) {
      if (bubble) bubble.remove();
      addSystemMessage(runError, { error: true });
      announce(runError);
      return;
    }

    if (outcome && outcome.type === 'interrupt' && Array.isArray(outcome.interrupts) && outcome.interrupts.length) {
      if (bubble) bubble.remove();
      for (const interrupt of outcome.interrupts) addInterruptCard(interrupt);
    } else if (!gotText) {
      ensureBubble().textContent = '(no response from the agent — check the engine logs)';
    }
  }

  // ── Send / resume ────────────────────────────────────────────────────────
  async function send(message, resume) {
    if (streaming) return;
    setBusy(true);
    setStatus('thinking…', 'busy');
    showTyping();
    try {
      await ensureSession();
      await streamChat(resume ? { resume } : { message });
      setStatus('online', 'online');
    } catch (err) {
      hideTyping();
      setStatus('offline', 'error');
      addSystemMessage(err.message, { error: true });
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

  // ── Resume after consent / approval redirects ────────────────────────────
  // Same-tab fallbacks: /agent-approval returns with ?agent_approval=<tx> /
  // ?agent_denied=<tx>; /agent-consent-callback returns with
  // ?agent_consent=granted|denied.
  const params = new URLSearchParams(window.location.search);
  const approvedTx = params.get('agent_approval');
  const deniedTx = params.get('agent_denied');
  const consentResult = params.get('agent_consent');
  if (approvedTx || deniedTx || consentResult) {
    params.delete('agent_approval');
    params.delete('agent_denied');
    params.delete('agent_consent');
    const qs = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
    openAgentPanel();
    if (approvedTx) {
      addSystemMessage('PingOne approval granted — resuming the booking…', { granted: true });
      send(null, [{ transaction_id: approvedTx, event_type: 'davinci-approval' }]);
    } else if (deniedTx) {
      addSystemMessage('PingOne approval declined. The booking was not made — the agent will report the refusal on its next retry.');
    } else if (consentResult === 'granted') {
      addSystemMessage('Booking permission granted — resuming the booking…', { granted: true });
      send(null, [{ event_type: 'oauth-consent', granted: true }]);
    } else if (consentResult === 'denied') {
      addSystemMessage('Booking permission declined — the agent can keep searching but will not book.');
    }
  }

  // ── Popup outcome (approval + consent) ───────────────────────────────────
  // Primary path: the popup page broadcasts its outcome here, so the chat
  // (and its transcript) never navigates away. Message shapes are
  // discriminated: { kind:'consent', granted } from the consent popup vs the
  // legacy { transactionId, approved } from the per-booking approval popup.
  if ('BroadcastChannel' in window) {
    const approvalChannel = new BroadcastChannel('skypath-agent-approval');
    approvalChannel.onmessage = (event) => {
      const d = event.data ?? {};
      if (d.kind === 'consent') {
        openAgentPanel();
        if (d.granted) {
          pendingConsent = null;
          addSystemMessage('Booking permission granted — resuming the booking…', { granted: true });
          send(null, [{ event_type: 'oauth-consent', granted: true }]);
        } else {
          pendingConsent = null;
          addSystemMessage('Booking permission declined — the agent can keep searching but will not book.');
        }
        return;
      }
      // Legacy per-booking approval message (CoPilot HITL leg).
      const { transactionId, approved } = d;
      if (!transactionId) return;
      openAgentPanel();
      if (approved) {
        addSystemMessage('PingOne approval granted — resuming the booking…', { granted: true });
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
