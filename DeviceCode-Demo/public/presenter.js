const scenarios = {
  ciam: {
    title: 'Customer access, beyond the browser',
    summary: 'A customer activates a TV or another input-constrained device using a phone, without entering their password on the original device.',
    signals: ['Customers type passwords with a TV remote or abandon device activation.', 'A connected product needs access tied to an existing customer account.', 'The product team wants consistent sign-in across web, mobile, and constrained devices.'],
    opening: 'Imagine a customer signing in to a TV app. Typing a password with a remote is awkward. Device Authorization lets that app display a code and QR link, while the customer signs in on their phone. The original device waits for the result.',
    question: 'Where do your customers have to sign in on a device with a limited keyboard or browser?',
    closing: 'If device activation is part of your customer journey, we can bring in an account executive and solutions engineer to map one device, one identity source, and one target API. The next step is a technical validation, not a promise that every device is supported out of the box.',
    closeQuestion: 'Which customer activation journey would be worth validating with your product and identity teams?',
  },
  workforce: {
    title: 'Employee access on browser-limited devices',
    summary: 'An employee connects a CLI or suitable browser-limited work device using an authentication-capable device. Workforce identity and policy must be configured for that journey.',
    signals: ['Employees move tokens or credentials manually into a CLI.', 'A work device cannot conveniently complete a browser-based sign-in.', 'Identity teams need defined scopes, token lifetimes, and shared-device sign-out requirements.'],
    opening: 'Imagine an employee connecting a command-line tool or a browser-limited work device. The device displays a code and verification link. The employee signs in on another device using the configured identity provider and policy. The tool then receives tokens for the approved access.',
    question: 'Do employees have a CLI or device workflow where normal browser sign-in is impractical?',
    closing: 'For a workforce opportunity, we would bring your application and identity owners into a technical validation. We need to confirm the employee identity source, authentication policy, target API, and how the device stores tokens and signs users out. This customer-tenant demo illustrates the protocol; it does not demonstrate a configured workforce integration.',
    closeQuestion: 'Which employee workflow and identity owner should join a technical discovery session?',
  },
};

const stages = [
  {
    title: 'Frame the need', short: 'The opportunity', time: '40 seconds',
    say: scenario => scenario.opening,
    show: ['Introduce the original device and a separate phone or private browser session.', 'Keep the live device at Ready before starting.'],
    ask: scenario => scenario.question,
    note: 'Use Device Authorization when a device cannot conveniently complete an interactive browser sign-in. For a normal web or mobile app, evaluate Authorization Code with PKCE instead. This is delegated user access, not machine-to-machine client credentials.',
  },
  {
    title: 'Enable the grant', short: 'Administrator setup', time: '45 seconds',
    say: () => 'An administrator registers the application and enables Device Authorization. For this public client, token endpoint authentication is None, so it does not depend on a stored client secret. The administrator also assigns scopes and an authentication policy.',
    show: ['Open PingOne admin console in the demo panel and select the configured environment and application.', 'Show Device Authorization enabled, a 600-second timeout, and a 5-second polling interval.', 'Show assigned scopes, the authentication policy, and application enablement. Save if you deliberately demonstrate enabling the grant.'],
    ask: () => 'Who owns application registration, access policy, and API permissions in your organization?',
    note: 'The local demo does not change PingOne settings. Do not disable a shared application during another presenter\'s session. Timeout, interval, scopes, and refresh-token availability are configuration choices, not universal defaults.',
  },
  {
    title: 'Start on the original device', short: 'Code + QR', time: '45 seconds',
    say: () => 'The device requests authorization and receives a verification URL, a short user code, and a private device code. The customer or employee can scan the QR code or type the URL and user code. The original device polls PingOne and receives authorization_pending while approval is outstanding.',
    show: ['Click Start authorization in the live device panel.', 'Point out the QR code, manual verification URL, user code, and countdown.', 'Pause on authorization_pending in the polling activity.'],
    ask: () => 'Would scanning a QR code or entering a short code best fit this device and its users?',
    note: 'The QR encodes the complete verification URL when available; otherwise the user enters the code. It does not contain tokens or the private device code. A scan is not an approval, and customers should only activate devices they are intentionally using.',
  },
  {
    title: 'Authenticate and approve', short: 'Separate device', time: '60 seconds',
    say: () => 'On the separate device, the user opens the trusted PingOne verification page, authenticates, and approves access as prompted. The original device never needs their password. Additional authentication, including MFA, depends on the assigned policy.',
    show: ['Scan the QR with a phone, or open Customer verification in a separate private browser window.', 'Complete sign-in and any configured MFA on the PingOne-hosted page.', 'Review the application and code where shown, then approve access if prompted.'],
    ask: () => 'Which authentication requirements should apply to this journey, and can these users use a separate device?',
    note: 'Use a test account. Never narrate or record passwords, recovery codes, or revealed tokens. Do not claim phishing resistance or passwordless authentication just because a QR is used. A Workforce scenario needs the appropriate employee identity integration and policies.',
  },
  {
    title: 'Explain the result', short: 'Tokens through polling', time: '60 seconds',
    say: () => 'After approval, the next successful poll returns tokens and the device stops polling. An access token is for authorized API calls. An ID token describes the authentication result for the client. A refresh token, when issued, can request new tokens subject to policy. These tokens serve different purposes.',
    show: ['Return to the live panel and show Authorized and the token receipt summary.', 'Expand a token to show its format, expiration, and decoded claims where available; leave raw-token reveal unchecked.', 'Describe only tokens actually received. Note that decoded claims are not signature verification.'],
    ask: () => 'Which APIs does the device need, and how long should access last after the user walks away?',
    note: 'The demo obtains tokens; it does not call a protected business API or prove device trust. Production APIs must validate tokens and enforce permissions. Do not use an ID token as an API access token. Opaque refresh tokens have no local claim view; storage, revocation, and shared-device cleanup require design.',
  },
  {
    title: 'Qualify and hand off', short: 'The next conversation', time: '45 seconds',
    say: scenario => scenario.closing,
    show: ['Recap: administrator enablement, device code or QR, authentication on another device, and token issuance through polling.', 'Capture the device, identity source, application owner, target API, and security requirements.', 'Arrange a discovery session with your AE and SE around one specific journey.'],
    ask: scenario => scenario.closeQuestion,
    note: 'Device Authorization is an OAuth grant, not device enrollment, MDM, or automatic CIAM-to-workforce conversion. Support, licensing, integration effort, policy behavior, and suitability should be confirmed for the prospect\'s environment.',
  },
];

let scenarioKey = 'ciam';
let stageIndex = 0;
const chapters = document.querySelector('#chapters');

function appendList(container, items) {
  container.replaceChildren();
  for (const text of items) {
    const item = document.createElement('li');
    item.textContent = text;
    container.append(item);
  }
}

function renderPrint(scenario) {
  const output = document.querySelector('#print-script');
  output.replaceChildren();
  for (const [index, stage] of stages.entries()) {
    const article = document.createElement('article');
    const title = document.createElement('h2');
    title.textContent = `${index + 1}. ${stage.title} (${stage.time})`;
    article.append(title);
    for (const [label, text] of [['Say', stage.say(scenario)], ['Ask', stage.ask(scenario)], ['Presenter notes', stage.note]]) {
      const heading = document.createElement('h3');
      const paragraph = document.createElement('p');
      heading.textContent = label;
      paragraph.textContent = text;
      article.append(heading, paragraph);
    }
    const showHeading = document.createElement('h3');
    showHeading.textContent = 'Show';
    const list = document.createElement('ul');
    appendList(list, stage.show);
    article.append(showHeading, list);
    output.append(article);
  }
}

function render() {
  const scenario = scenarios[scenarioKey];
  const stage = stages[stageIndex];
  document.querySelector('#scenario-title').textContent = scenario.title;
  document.querySelector('#scenario-summary').textContent = scenario.summary;
  document.querySelector('#step-title').textContent = stage.title;
  document.querySelector('#step-number').textContent = `STAGE ${String(stageIndex + 1).padStart(2, '0')}`;
  document.querySelector('#step-time').textContent = stage.time;
  document.querySelector('#say').textContent = stage.say(scenario);
  document.querySelector('#ask').textContent = stage.ask(scenario);
  document.querySelector('#note').textContent = stage.note;
  document.querySelector('#position').textContent = `${stageIndex + 1} of ${stages.length}`;
  document.querySelector('#previous').disabled = stageIndex === 0;
  document.querySelector('#next').disabled = stageIndex === stages.length - 1;
  appendList(document.querySelector('#show'), stage.show);
  appendList(document.querySelector('#signals'), scenario.signals);
  document.querySelectorAll('[data-stage]').forEach(button => {
    if (Number(button.dataset.stage) === stageIndex) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-scenario]').forEach(tab => {
    const selected = tab.dataset.scenario === scenarioKey;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  document.querySelector('#scenario-panel').setAttribute('aria-labelledby', `${scenarioKey}-tab`);
  renderPrint(scenario);
}

function changeStage(index) {
  stageIndex = Math.max(0, Math.min(stages.length - 1, index));
  render();
  document.querySelector('#step-title').focus({ preventScroll: true });
}

for (const [index, stage] of stages.entries()) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.stage = String(index);
  const number = document.createElement('span');
  number.className = 'chapter-number';
  number.textContent = String(index + 1).padStart(2, '0');
  const name = document.createElement('span');
  name.textContent = stage.short;
  button.append(number, name);
  button.addEventListener('click', () => changeStage(index));
  item.append(button);
  chapters.append(item);
}

const tabs = [...document.querySelectorAll('[data-scenario]')];
for (const tab of tabs) {
  tab.addEventListener('click', () => {
    scenarioKey = tab.dataset.scenario;
    render();
  });
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    next.click();
    next.focus();
  });
}

document.querySelector('#previous').addEventListener('click', () => changeStage(stageIndex - 1));
document.querySelector('#next').addEventListener('click', () => changeStage(stageIndex + 1));
document.querySelector('#print').addEventListener('click', () => window.print());
render();