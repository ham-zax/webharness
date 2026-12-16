// Shared by the password, Cloudflare Access and one-time workstation flows.
export const pageStyle = `
*{box-sizing:border-box}
:root{color-scheme:light dark;--bg:#f0f4f3;--paper:white;--ink:#152e31;--muted:#465f61;--rule:#cfdbda;--tint:#edf8f4;--accent:#006958;--button:#006958;--focus:#2464db}
@media(prefers-color-scheme:dark){:root{--bg:#101819;--paper:#192526;--ink:#f2faf8;--muted:#b4c7c6;--rule:#425556;--tint:#153834;--accent:#82e3c6;--button:#007763;--focus:#99bbff}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif;display:grid;min-height:100svh;align-items:center;padding:clamp(12px,4vw,48px)}
main{width:min(100%,520px);min-width:0;margin:auto;background:var(--paper);padding:clamp(18px,5vw,34px);border:1px solid var(--rule);border-radius:20px;box-shadow:0 12px 32px #10282009;overflow-wrap:anywhere}
header{display:flex;align-items:center;gap:10px;color:var(--accent);font-weight:700}
header:before{content:"W";display:grid;place-items:center;background:var(--button);color:white;border-radius:9px;width:32px;height:32px}
h1{font-size:clamp(23px,5vw,29px);line-height:1.2;letter-spacing:-.025em;margin:22px 0 10px}
p,small,details{color:var(--muted);margin:10px 0;font-size:15px}
fieldset{padding:0;margin:22px 0 12px;border:0;min-width:0}
legend{font-weight:650;padding:0;margin-bottom:4px}
label{display:block;margin-top:12px;font-weight:600}
.choice{display:flex;align-items:center;gap:13px;border:1px solid var(--rule);border-radius:12px;padding:14px;cursor:pointer;margin-top:8px}
.choice:has(:checked){background:var(--tint);border-color:var(--accent)}
small{display:block;margin:3px 0 0;font-weight:400;font-size:14px}
input{font:inherit;accent-color:var(--button)}
input[type=checkbox]{width:22px;height:22px;flex:none;margin:0}
input:not([type=checkbox]){display:block;margin-top:6px;width:100%;padding:11px;border:1px solid var(--rule);border-radius:9px;background:var(--paper);color:inherit}
footer{display:grid;grid-template-columns:1fr 1.4fr;gap:12px;margin-top:22px}
button,summary{cursor:pointer;font:inherit;font-weight:600}
button{border:1px solid transparent;background:var(--button);color:white;min-height:48px;border-radius:10px;padding:10px 15px}
button[value=deny]{background:var(--paper);color:var(--ink);border-color:var(--rule)}
form>button{width:100%;margin:18px 0 8px}
summary{padding:10px 0;color:var(--accent)}
:focus-visible{outline:3px solid var(--focus);outline-offset:3px}
button:hover{filter:brightness(.93)}
form:has(fieldset):not(:has(:checked)) button[value=approve]{display:none}
`;

const escape = value => String(value).replace(/[&<>"]/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;'})[c]);
const groups = new Map([
  ['dev', ['Development tools', 'Run commands and read or change files.']],
  ['local', ['Local tools', 'Use configured tools such as the terminal and browser.']],
]);

export function renderReview({client, resource, callback, scopes, durable, action, fields}) {
  const choices = scopes.map(scope => {
    const tag = scope.replace(/^tag:/, '');
    const [title, description] = groups.get(tag) ?? [tag, 'Use tools in this server group.'];
    return `<label class="choice"><input type="checkbox" name="scopes" value="${escape(scope)}" checked>
      <span>${escape(title)} <small>${escape(description)}</small></span></label>`;
  }).join('');
  const renewal = durable ? 'as long as you leave it approved' : 'for up to 30 days';
  const target = new URL(callback);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="strict-origin"><title>Review access · WebHarness</title>
<style>${pageStyle}</style></head><body><main>
<header>WebHarness</header>
<h1>Allow ${escape(client.client_name || client.client_id)} to connect?</h1>
<p>Review access to <strong>${escape(new URL(resource).host)}</strong>. Only approve a connection you started.</p>
<form method="post" action="${escape(action)}">
${Object.entries(fields).map(([key,value]) => `<input type="hidden" name="${escape(key)}" value="${escape(value)}">`).join('')}
<fieldset><legend>Choose permissions</legend>${choices}</fieldset>
<p>Clear any group you don’t need. Select at least one to approve.</p>
${client.grant_types?.includes('refresh_token') ? `<p>This application can renew this access ${renewal}.</p>` : ''}
<p>Return to <strong>${escape(target.host || target.protocol)}</strong></p>
<details><summary>Connection details</summary>Client ID<br>${escape(client.client_id)}<br>Callback<br>${escape(callback)}</details>
<footer><button name="action" value="deny">Deny</button><button name="action" value="approve">Approve</button></footer>
</form></main></body></html>`;
}
