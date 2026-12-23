import { createHash } from 'node:crypto';
import { pageStyle } from '../../scripts/oauth-review.mjs';
import { describeScope, escapeHtml, machineDisplayName } from './constants.mjs';

const extraStyle = `
.meta{background:var(--tint);border:1px solid var(--rule);border-radius:12px;padding:12px 14px;margin:14px 0}
.meta-row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;font-size:14px;margin:4px 0}
.meta-label{color:var(--muted);flex:none}
.meta-value{font-weight:650;text-align:right;overflow-wrap:anywhere}
.badge{display:inline-block;font-size:12px;font-weight:600;color:var(--muted);border:1px solid var(--rule);border-radius:999px;padding:2px 8px;margin-left:6px;vertical-align:middle}
.stack{display:grid;gap:10px;margin-top:18px}
.secondary{background:var(--paper);color:var(--ink);border-color:var(--rule)}
.code-box{border:1px dashed var(--accent);background:var(--tint);border-radius:14px;padding:18px;text-align:center;margin:16px 0}
.code-value{font:700 clamp(24px,6vw,34px)/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;color:var(--ink);margin:8px 0}
.cmd{display:block;background:var(--paper);border:1px solid var(--rule);border-radius:8px;padding:8px 10px;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;margin-top:10px;user-select:all}
.status{min-height:1.5em;font-size:14px}
.status.error{color:#b42318}
@media(prefers-color-scheme:dark){.status.error{color:#ff9b93}}
.advanced{margin-top:18px;border-top:1px solid var(--rule);padding-top:10px}
.advanced form{margin-top:10px}
[hidden]{display:none!important}
`;

export const unifiedStyle = `${pageStyle}\n${extraStyle}`;
const unifiedStyleHash = createHash('sha256').update(unifiedStyle).digest('base64');

const WEBAUTHN_CLIENT_HELPERS = `
function b64urlToBytes(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function bytesToB64url(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}
function toRequestOptions(opts) {
  if (typeof PublicKeyCredential !== 'undefined' && typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseRequestOptionsFromJSON(opts);
  }
  return {
    ...opts,
    challenge: b64urlToBytes(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map(c => ({ ...c, id: b64urlToBytes(c.id) })),
  };
}
function toCreationOptions(opts) {
  if (typeof PublicKeyCredential !== 'undefined' && typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseCreationOptionsFromJSON(opts);
  }
  return {
    ...opts,
    challenge: b64urlToBytes(opts.challenge),
    user: { ...opts.user, id: b64urlToBytes(opts.user.id) },
    excludeCredentials: (opts.excludeCredentials || []).map(c => ({ ...c, id: b64urlToBytes(c.id) })),
  };
}
function serializeAssertion(cred) {
  return {
    id: cred.id,
    rawId: bytesToB64url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    response: {
      clientDataJSON: bytesToB64url(cred.response.clientDataJSON),
      authenticatorData: bytesToB64url(cred.response.authenticatorData),
      signature: bytesToB64url(cred.response.signature),
      userHandle: cred.response.userHandle ? bytesToB64url(cred.response.userHandle) : undefined,
    },
  };
}
function serializeAttestation(cred) {
  return {
    id: cred.id,
    rawId: bytesToB64url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
    response: {
      clientDataJSON: bytesToB64url(cred.response.clientDataJSON),
      attestationObject: bytesToB64url(cred.response.attestationObject),
      transports: typeof cred.response.getTransports === 'function' ? cred.response.getTransports() : [],
    },
  };
}
`;

export function renderUnifiedApprovalPage({
  client,
  callback,
  scopes,
  externalUrl,
  hasPasskeys,
  hasAdminAccount = true,
  durable,
  query,
}) {
  const machine = machineDisplayName(externalUrl);
  const claimedName = client?.client_name || client?.client_id || 'Unknown application';
  const callbackHost = (() => {
    try {
      const parsed = new URL(callback);
      return parsed.host || parsed.protocol;
    } catch {
      return String(callback ?? '');
    }
  })();
  const choices = (scopes ?? []).map((scope) => {
    const info = describeScope(scope);
    return `<label class="choice"><input type="checkbox" name="scopes" value="${escapeHtml(info.scope)}" checked>
      <span>${escapeHtml(info.title)} <small>${escapeHtml(info.description)}</small></span></label>`;
  }).join('');

  const renewalNote = client?.grant_types?.includes('refresh_token')
    ? `<p>Approved connectors stay registered until you revoke them${durable ? ' and can renew access while approved' : ''}.</p>`
    : '';

  const scriptBody = `
${WEBAUTHN_CLIENT_HELPERS}
const oauthQuery = ${JSON.stringify(query || '')};
const statusEl = document.getElementById('status');
const passkeyBtn = document.getElementById('passkey-btn');
const terminalBtn = document.getElementById('terminal-btn');
const denyBtn = document.getElementById('deny-btn');
const pendingBox = document.getElementById('pending-box');
const pendingCodeEl = document.getElementById('pending-code');
const pendingCmdEl = document.getElementById('pending-cmd');
const pendingStatusEl = document.getElementById('pending-status');
const actionStack = document.getElementById('action-stack');
const adminForm = document.getElementById('admin-login-form');
let pollTimer = null;

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? 'status error' : 'status';
}

function selectedScopes() {
  return [...document.querySelectorAll('input[name="scopes"]:checked')].map(el => el.value);
}

function syncScopeButtons() {
  const hasScopes = selectedScopes().length > 0;
  if (passkeyBtn) passkeyBtn.disabled = !hasScopes;
  if (terminalBtn) terminalBtn.disabled = !hasScopes;
}
document.querySelectorAll('input[name="scopes"]').forEach(el => el.addEventListener('change', syncScopeButtons));

async function resumeAdminSession() {
  try {
    const response = await fetch('/admin/api/session', { cache: 'no-store' });
    if (!response.ok) return false;
    const session = await response.json();
    if (!session.authenticated) return false;
    if (location.hash === '#resume-consent') {
      setStatus('Your admin session could not be used for this request. Allow cookies for this site and restart.', true);
      return true;
    }
    location.replace('/authorize' + location.search + '#resume-consent');
    return true;
  } catch {
    return false;
  }
}

if (passkeyBtn) {
  passkeyBtn.addEventListener('click', async () => {
    const scopes = selectedScopes();
    if (!scopes.length) { setStatus('Select at least one permission to approve.', true); return; }
    if (typeof navigator.credentials === 'undefined' || typeof PublicKeyCredential === 'undefined') {
      setStatus('Passkeys are not supported in this browser. Use "Approve from terminal" instead.', true);
      return;
    }
    passkeyBtn.disabled = true;
    setStatus('Confirm with your passkey…');
    try {
      const optRes = await fetch('/admin/oauth/passkey/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: oauthQuery, scopes }),
      });
      const optData = await optRes.json().catch(() => ({}));
      if (!optRes.ok) throw new Error(optData.error || 'Could not start passkey sign-in.');
      const assertion = await navigator.credentials.get({ publicKey: toRequestOptions(optData.options) });
      if (!assertion) throw new Error('Passkey sign-in was cancelled.');
      const verifyRes = await fetch('/admin/oauth/passkey/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: optData.challengeId,
          action: 'approve',
          scopes,
          response: serializeAssertion(assertion),
        }),
      });
      const verifyData = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok || !verifyData.redirectUrl) {
        throw new Error(verifyData.error || 'Passkey verification failed.');
      }
      setStatus('Approved. Returning to connector…');
      location.assign(verifyData.redirectUrl);
    } catch (err) {
      setStatus(err && err.message ? err.message : 'Passkey authentication failed.', true);
      syncScopeButtons();
    }
  });
}

if (terminalBtn) {
  terminalBtn.addEventListener('click', async () => {
    const scopes = selectedScopes();
    if (!scopes.length) { setStatus('Select at least one permission to approve.', true); return; }
    terminalBtn.disabled = true;
    if (pollTimer) clearInterval(pollTimer);
    setStatus('Creating approval code…');
    try {
      const res = await fetch('/admin/oauth/pending', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: oauthQuery, scopes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.userCode) throw new Error(data.error || 'Could not create approval request.');
      pendingCodeEl.textContent = data.userCode;
      pendingCmdEl.textContent = 'webharness approve ' + data.userCode;
      pendingStatusEl.textContent = 'Waiting for approval on ' + ${JSON.stringify(machine)} + '…';
      pendingBox.hidden = false;
      setStatus('Confirm the code on your host to continue.');

      const pollOnce = async () => {
        try {
          const pollRes = await fetch('/admin/oauth/pending/poll', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: data.userCode }),
          });
          const pollData = await pollRes.json().catch(() => ({}));
          if (pollData.status === 'pending') return;
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if ((pollData.status === 'approved' || pollData.status === 'denied') && pollData.redirectUrl) {
            pendingStatusEl.textContent = pollData.status === 'approved' ? 'Approved. Returning to connector…' : 'Request denied. Returning…';
            location.assign(pollData.redirectUrl);
            return;
          }
          pendingStatusEl.textContent = pollData.error || 'Approval code expired. Start again.';
          syncScopeButtons();
        } catch {
          // Keep polling across transient network hiccups until expiry.
        }
      };
      pollTimer = setInterval(pollOnce, 1500);
    } catch (err) {
      setStatus(err && err.message ? err.message : 'Could not start terminal approval.', true);
      syncScopeButtons();
    }
  });
}

if (denyBtn) {
  denyBtn.addEventListener('click', () => {
    try {
      const target = new URL(${JSON.stringify(callback || '')});
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'User denied the request');
      const params = new URLSearchParams(oauthQuery);
      if (params.get('state')) target.searchParams.set('state', params.get('state'));
      location.assign(target.toString());
    } catch {
      setStatus('Request denied. You may close this tab.');
    }
  });
}

if (adminForm) {
  adminForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = adminForm.querySelector('button');
    button.disabled = true;
    if (actionStack) actionStack.hidden = true;
    try {
      const response = await fetch(adminForm.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(adminForm))),
      });
      adminForm.elements.password.value = '';
      if (response.ok && await resumeAdminSession()) return;
      if (actionStack) actionStack.hidden = false;
      setStatus(response.status === 429 ? 'Too many attempts. Try again later.'
        : response.ok ? 'Sign-in requires cookies for this site.' : 'Sign-in failed. Check your username and password.', true);
    } catch {
      if (actionStack) actionStack.hidden = false;
      setStatus('Could not reach the bridge. Try again.', true);
    } finally {
      button.disabled = false;
    }
  });
}

if (adminForm) resumeAdminSession();
`;

  const scriptHash = createHash('sha256').update(scriptBody).digest('base64');
  const csp = `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${unifiedStyleHash}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Connect to WebHarness</title>
<style>${unifiedStyle}</style>
</head>
<body>
<main>
  <header>WebHarness</header>
  <h1>${escapeHtml(claimedName)} wants to connect to ${escapeHtml(machine)}</h1>
  <p>Only approve a connection you just started. The application name is self-declared; verify the return address below.</p>
  <div class="meta">
    <div class="meta-row"><span class="meta-label">Machine</span><span class="meta-value">${escapeHtml(machine)}</span></div>
    <div class="meta-row"><span class="meta-label">Return address</span><span class="meta-value">${escapeHtml(callbackHost)}</span></div>
    <div class="meta-row"><span class="meta-label">Claimed app <span class="badge">unverified</span></span><span class="meta-value">${escapeHtml(claimedName)}</span></div>
  </div>
  ${choices ? `<fieldset><legend>Requested permissions</legend>${choices}</fieldset>` : ''}
  ${renewalNote}
  <p id="status" class="status" role="status"></p>
  <noscript>Enable JavaScript to continue with passkey or terminal approval.</noscript>
  <div id="action-stack" class="stack">
    ${hasPasskeys ? '<button type="button" id="passkey-btn">Continue with passkey</button>' : ''}
    <button type="button" id="terminal-btn"${hasPasskeys ? ' class="secondary"' : ''}>Approve from terminal</button>
    <button type="button" id="deny-btn" class="secondary" value="deny">Deny</button>
  </div>
  <section id="pending-box" class="code-box" hidden>
    <strong>Approve on ${escapeHtml(machine)}</strong>
    <div id="pending-code" class="code-value"></div>
    <small>Run on your workstation and confirm the matching details:</small>
    <code id="pending-cmd" class="cmd"></code>
    <p id="pending-status" class="status" role="status"></p>
  </section>
  <details><summary>Connection details</summary>
    <p>Client ID: <code>${escapeHtml(client?.client_id || '')}</code><br>
    Callback: <code>${escapeHtml(callback || '')}</code></p>
  </details>
  ${process.env.WEBHARNESS_OAUTH_LEGACY_APPROVAL === '1' ? `<details class="advanced"${hasPasskeys || !hasAdminAccount ? '' : ' open'}><summary>Advanced options</summary>
    ${hasAdminAccount ? `<p>Sign in with the 1MCP admin password to use the legacy consent flow.</p>
    <form id="admin-login-form" method="post" action="/admin/api/session/login">
      <label>Username <input name="username" autocomplete="username" required></label>
      <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
      <button type="submit">Sign in</button>
    </form>` : '<p>No 1MCP admin password is configured. Pair a passkey with <code>webharness pair</code> or use <strong>Approve from terminal</strong> above.</p>'}
    <p><small>Alternatively, run <code>webharness approval-link</code> on the host and paste this page’s full address.</small></p>
  </details>` : ''}
</main>
<script>${scriptBody}</script>
</body>
</html>`;

  return { html, csp };
}

export function renderPairingPage({ ticket, record }) {
  const scriptBody = `
${WEBAUTHN_CLIENT_HELPERS}
const ticket = ${JSON.stringify(ticket)};
const btn = document.getElementById('pair-btn');
const labelInput = document.getElementById('device-label');
const statusEl = document.getElementById('status');
let pollTimer = null;

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? 'status error' : 'status';
}

async function pollConfirmation() {
  try {
    const res = await fetch('/admin/oauth/pair/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.status === 'confirmed') {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      setStatus('Passkey paired and active. You can close this tab and use passkeys to approve future connections.');
    } else if (data.status === 'denied' || data.status === 'expired') {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      setStatus(data.status === 'denied' ? 'Pairing was denied on the host.' : 'Pairing link expired.', true);
    }
  } catch {
    // Retry on next tick.
  }
}

btn.addEventListener('click', async () => {
  if (typeof navigator.credentials === 'undefined' || typeof PublicKeyCredential === 'undefined') {
    setStatus('Passkeys are not supported in this browser.', true);
    return;
  }
  btn.disabled = true;
  setStatus('Follow your device prompt to create a passkey…');
  try {
    const label = labelInput.value.trim();
    const optRes = await fetch('/admin/oauth/pair/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, label }),
    });
    const optData = await optRes.json().catch(() => ({}));
    if (!optRes.ok) throw new Error(optData.error || 'Could not start passkey enrollment.');
    const cred = await navigator.credentials.create({ publicKey: toCreationOptions(optData.options) });
    if (!cred) throw new Error('Passkey creation was cancelled.');
    const verifyRes = await fetch('/admin/oauth/pair/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket,
        challengeId: optData.challengeId,
        label,
        response: serializeAttestation(cred),
      }),
    });
    const verifyData = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok) throw new Error(verifyData.error || 'Passkey verification failed.');
    if (verifyData.status === 'confirmed') {
      setStatus('Passkey paired and active. You can close this tab.');
      return;
    }
    setStatus('Passkey registered. Confirm code ' + verifyData.confirmCode + ' on ' + ${JSON.stringify(record.machineName)} + ' to activate it…');
    pollTimer = setInterval(pollConfirmation, 1500);
  } catch (err) {
    setStatus(err && err.message ? err.message : 'Passkey pairing failed.', true);
    btn.disabled = false;
  }
});
`;
  const scriptHash = createHash('sha256').update(scriptBody).digest('base64');
  const csp = `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${unifiedStyleHash}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Pair Passkey · WebHarness</title>
<style>${unifiedStyle}</style>
</head>
<body>
<main>
  <header>WebHarness</header>
  <h1>Pair this device with ${escapeHtml(record.machineName)}</h1>
  <p>Confirm the matching pairing code in your terminal before registering a passkey for <strong>${escapeHtml(record.rpId)}</strong>.</p>
  <div class="code-box">
    <small>Pairing confirmation code</small>
    <div class="code-value">${escapeHtml(record.confirmCode)}</div>
  </div>
  <label>Device name (optional)
    <input id="device-label" name="label" value="${escapeHtml(record.label || '')}" placeholder="e.g. iPhone, Work Laptop" maxlength="80">
  </label>
  <p id="status" class="status" role="status"></p>
  <noscript>Enable JavaScript to register a passkey.</noscript>
  <div class="stack">
    <button type="button" id="pair-btn">Register passkey</button>
  </div>
</main>
<script>${scriptBody}</script>
</body>
</html>`;
  return { html, csp };
}
