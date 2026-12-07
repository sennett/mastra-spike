// Quick-and-dirty page for the simulated connectors: OAuth tokens, the fake inbox and the Drive
// digest. Polls /connectors/state.
import { PAGE_AUTH_SCRIPT } from '../../shared';

export const CONNECTORS_UI_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connectors</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --fg:#1b1f24; --muted:#6b7280; --line:#e3e6ea; --accent:#2f6feb; --ok:#1a7f37; --bad:#cf222e; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#171a21; --fg:#e6e8eb; --muted:#9aa3ae; --line:#2a2f38; --accent:#5b8cff; --ok:#3fb950; --bad:#f85149; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--fg); }
  main { max-width:900px; margin:0 auto; padding:20px 16px 60px; }
  h1 { font-size:20px; margin:0 0 4px; } h2 { font-size:15px; margin:0 0 10px; }
  .sub { color:var(--muted); margin-bottom:18px; } a { color:var(--accent); }
  .grid { display:grid; grid-template-columns: 1fr 1fr; gap:16px; }
  @media (max-width: 700px) { .grid { grid-template-columns: 1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; margin-bottom:16px; }
  .row { display:flex; gap:8px; align-items:center; justify-content:space-between; margin:4px 0; }
  button { padding:6px 12px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); cursor:pointer; font:inherit; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600; border:1px solid currentColor; }
  .on { color:var(--ok); } .off { color:var(--bad); } .muted { color:var(--muted); } .small { font-size:12px; }
  ul { margin:0; padding-left:18px; } li { margin:2px 0; } code { font-size:12px; }
</style>
</head>
<body>
<main>
  <h1>Connectors</h1>
  <div class="sub">Simulated Gmail and Google Drive. Tenant: <code id="tenant"></code> · <a href="/jobs-ui">Jobs</a></div>
  <div class="grid">
    <div>
      <div class="card"><h2>OAuth tokens</h2><div id="tokens"></div>
        <div class="muted small" style="margin-top:6px">Revoke Gmail while a job runs to trigger a permission interrupt.</div></div>
      <div class="card"><h2>Fake inbox</h2><div id="inbox"></div>
        <div style="margin-top:8px"><button id="reset">Reset inbox, Drive &amp; tokens</button></div></div>
    </div>
    <div class="card"><h2>Drive: Inbox digest</h2><div id="digest" class="small"></div></div>
  </div>
</main>
<script>
${PAGE_AUTH_SCRIPT}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function post(path, body) {
  const r = await api(path, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body || {}) });
  if (!r.ok) alert((await r.json().catch(() => ({}))).error || r.statusText);
  refresh();
}
function render(s) {
  $('tenant').textContent = s.tenantId;
  $('tokens').innerHTML = Object.entries(s.tokens).map(([name, ok]) =>
    '<div class="row"><span><b>' + name + '</b> <span class="pill ' + (ok ? 'on' : 'off') + '">' + (ok ? 'connected' : 'not connected') + '</span></span>' +
    '<button data-c="' + name + '" data-act="' + (ok ? 'revoke' : 'grant') + '">' + (ok ? 'Revoke' : 'Connect') + '</button></div>').join('');
  const archived = s.emails.filter((e) => e.archived).length, kept = s.emails.filter((e) => e.kept && !e.archived).length;
  $('inbox').innerHTML = s.emails.length + ' emails · ' + archived + ' archived · ' + kept + ' kept · ' + (s.emails.length - archived - kept) + ' to do · each tool call sleeps ' + (s.toolLatencyMs / 1000) + 's';
  $('digest').innerHTML = s.digest.length ? '<ul>' + s.digest.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>' : '<span class="muted">Empty.</span>';
}
async function refresh() { try { render(await (await api('/connectors/state')).json()); } catch (e) { console.error(e); } }
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-c]'); if (b) return post('/connectors/' + b.dataset.c + '/' + b.dataset.act);
});
$('reset').onclick = () => post('/connectors/reset');
refresh(); setInterval(refresh, 1500);
</script>
</body>
</html>`;
