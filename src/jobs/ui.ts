// Quick-and-dirty jobs dashboard. Polls /jobs-executor/state and renders jobs, interrupts,
// connector tokens, the fake inbox and the Drive digest.

export const JOBS_UI_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Jobs Executor</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --fg:#1b1f24; --muted:#6b7280; --line:#e3e6ea; --accent:#2f6feb;
          --ok:#1a7f37; --warn:#9a6700; --bad:#cf222e; --warnbg:#fff8e1; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0f1115; --card:#171a21; --fg:#e6e8eb; --muted:#9aa3ae; --line:#2a2f38; --accent:#5b8cff;
            --ok:#3fb950; --warn:#d29922; --bad:#f85149; --warnbg:#2a2210; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--fg); }
  main { max-width:1100px; margin:0 auto; padding:20px 16px 60px; }
  h1 { font-size:20px; margin:0 0 4px; } h2 { font-size:15px; margin:0 0 10px; }
  .sub { color:var(--muted); margin-bottom:18px; }
  .grid { display:grid; grid-template-columns: 2fr 1fr; gap:16px; }
  @media (max-width: 800px) { .grid { grid-template-columns: 1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; margin-bottom:16px; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  textarea, input[type=text] { width:100%; padding:8px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--fg); font:inherit; }
  textarea { min-height:60px; resize:vertical; }
  button { padding:6px 12px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); cursor:pointer; font:inherit; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button:disabled { opacity:.5; cursor:default; }
  .pill { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; font-weight:600; border:1px solid currentColor; }
  .Running, .Starting { color:var(--accent); } .Paused { color:var(--warn); } .Completed { color:var(--ok); } .Failed { color:var(--bad); } .Cancelled { color:var(--muted); }
  .bar { height:8px; background:var(--line); border-radius:4px; overflow:hidden; margin:8px 0; }
  .bar > div { height:100%; background:var(--accent); transition: width .4s; }
  .interrupt { background:var(--warnbg); border:1px solid var(--warn); border-radius:8px; padding:10px; margin:8px 0; }
  .muted { color:var(--muted); } .small { font-size:12px; }
  .events { max-height:180px; overflow:auto; font:12px/1.5 ui-monospace, monospace; border-top:1px solid var(--line); margin-top:8px; padding-top:6px; }
  .events div { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  ul { margin:0; padding-left:18px; } li { margin:2px 0; }
  .job-head { display:flex; justify-content:space-between; gap:8px; align-items:flex-start; }
  code { font-size:12px; }
</style>
</head>
<body>
<main>
  <h1>Jobs Executor</h1>
  <div class="sub">Long-running agent jobs with interrupts. Polls every 1.5s. Tenant: <code id="tenant"></code></div>
  <div class="grid">
    <div>
      <div class="card">
        <h2>New job</h2>
        <textarea id="prompt">Triage my inbox: archive newsletters, promotions and notifications; keep anything personal, work-related or needing action.</textarea>
        <div class="row" style="margin-top:8px"><button class="primary" id="create">Start job</button>
          <span class="muted small">Or ask the chat agent in Studio to create one.</span></div>
      </div>
      <div id="jobs"></div>
    </div>
    <div>
      <div class="card"><h2>Connectors (OAuth tokens)</h2><div id="connectors"></div>
        <div class="muted small" style="margin-top:6px">Revoke Gmail while a job runs to trigger a permission interrupt.</div></div>
      <div class="card"><h2>Interrupt feed (listener)</h2><div id="feed" class="small"></div></div>
      <div class="card"><h2>Fake inbox</h2><div id="inbox"></div>
        <div class="row" style="margin-top:8px"><button id="reset">Reset inbox, Drive &amp; tokens</button></div></div>
      <div class="card"><h2>Drive: Inbox digest</h2><div id="digest" class="small"></div></div>
    </div>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const time = (iso) => iso ? new Date(iso).toLocaleTimeString() : '';
const drafts = {};
let last = '';

async function post(path, body) {
  const r = await fetch(path, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) alert(j.error || r.statusText);
  refresh();
  return j;
}

function interruptBox(job) {
  const i = job.interrupt; if (!i) return '';
  if (i.kind === 'permission') {
    return '<div class="interrupt"><b>Permission needed</b> · tool <code>' + esc(i.tool) + '</code><br>' + esc(i.reason) +
      '<div class="row" style="margin-top:6px"><button class="primary" data-act="grant-resume" data-id="' + job.id + '" data-c="' + esc(i.connector) + '">Connect ' + esc(i.connector) + ' &amp; resume</button>' +
      '<button data-act="resume" data-id="' + job.id + '">Resume without connecting</button></div></div>';
  }
  if (i.kind === 'clarification') {
    return '<div class="interrupt"><b>Clarification needed</b> · ' + esc(i.scope) + '<br>' + esc(i.reason) +
      '<div class="row" style="margin-top:6px"><input type="text" id="ans-' + job.id + '" placeholder="Your answer" value="' + esc(drafts[job.id] || '') + '">' +
      '<button class="primary" data-act="answer" data-id="' + job.id + '">Answer &amp; resume</button></div></div>';
  }
  if (i.kind === 'overlap') {
    return '<div class="interrupt"><b>Possible duplicate — not started</b><br>' + esc(i.reason) + '<ul style="margin-top:6px">' +
      i.overlaps.map((o) => '<li><b>' + esc(o.jobId) + '</b> <span class="pill ' + o.state + '">' + o.state + '</span> ' + o.processed + '/' + o.total +
        '<br><span class="muted small">' + esc(o.prompt) + '</span><br><span class="small">Conflicts on: ' + esc(o.conflicts.join('; ')) + '</span>' +
        (o.pendingQuestion ? '<br><span class="small">Waiting on your answer: ' + esc(o.pendingQuestion) + '</span>' : '') +
        '<br><i class="small">' + esc(o.why) + '</i></li>').join('') + '</ul>' +
      '<div class="row" style="margin-top:6px"><button class="primary" data-act="overlap" data-choice="abort" data-id="' + job.id + '">Don&#39;t start this job</button>' +
      '<button data-act="overlap" data-choice="replace" data-id="' + job.id + '">Replace the active job' + (i.overlaps.length > 1 ? 's' : '') + '</button>' +
      '<button data-act="overlap" data-choice="run-both" data-id="' + job.id + '">Run both</button></div></div>';
  }
  return '<div class="interrupt"><b>Paused</b> · ' + esc(i.reason) +
    '<div class="row" style="margin-top:6px"><button class="primary" data-act="resume" data-id="' + job.id + '">Resume</button></div></div>';
}

function render(s) {
  $('tenant').textContent = s.tenantId;
  $('jobs').innerHTML = s.jobs.length ? s.jobs.map((j) =>
    '<div class="card"><div class="job-head"><div><b>' + esc(j.id) + '</b> <span class="pill ' + j.state + '">' + j.state + '</span>' +
    (j.pauseRequested && j.state === 'Running' ? ' <span class="muted small">pausing at next tool call…</span>' : '') +
    '<div class="muted small">' + esc(j.prompt) + '</div></div>' +
    '<div class="row">' + (j.state === 'Running' ? '<button data-act="pause" data-id="' + j.id + '"' + (j.pauseRequested ? ' disabled' : '') + '>Pause</button>' : '') +
    (j.state === 'Starting' || j.state === 'Running' || j.state === 'Paused' ? '<button data-act="cancel" data-id="' + j.id + '">Cancel</button>' : '') + '</div></div>' +
    '<div class="bar"><div style="width:' + Math.round(j.progress * 100) + '%"></div></div>' +
    '<div class="small muted">' + j.processed + ' / ' + j.total + ' emails · started ' + time(j.createdAt) + (j.completedAt ? ' · finished ' + time(j.completedAt) : '') + '</div>' +
    interruptBox(j) +
    (j.result ? '<div class="small" style="margin-top:6px"><b>Result:</b> ' + esc(j.result) + '</div>' : '') +
    (j.error ? '<div class="small Failed" style="margin-top:6px"><b>Error:</b> ' + esc(j.error) + '</div>' : '') +
    '<div class="events">' + j.events.slice().reverse().map((e) => '<div title="' + esc(e.message) + '">' + time(e.at) + ' ' + esc(e.type) + ' — ' + esc(e.message) + '</div>').join('') + '</div></div>'
  ).join('') : '<div class="card muted">No jobs yet.</div>';

  $('connectors').innerHTML = Object.entries(s.connectors).map(([name, ok]) =>
    '<div class="row" style="justify-content:space-between;margin:4px 0"><span><b>' + name + '</b> <span class="pill ' + (ok ? 'Completed' : 'Failed') + '">' + (ok ? 'connected' : 'not connected') + '</span></span>' +
    '<button data-act="' + (ok ? 'revoke' : 'grant') + '" data-c="' + name + '">' + (ok ? 'Revoke' : 'Connect') + '</button></div>').join('');

  $('feed').innerHTML = s.interrupts.length ? '<ul>' + s.interrupts.slice(0, 12).map((i) =>
    '<li>' + time(i.at) + ' <b>' + esc(i.jobId) + '</b> ' + esc(i.kind) + ': ' + esc(i.reason) + '</li>').join('') + '</ul>' : '<span class="muted">No interrupts yet.</span>';
  $('inbox').innerHTML = s.inbox.total + ' emails · ' + s.inbox.archived + ' archived · ' + (s.inbox.total - s.inbox.archived) + ' in inbox · each tool call sleeps ' + (s.inbox.toolLatencyMs / 1000) + 's';
  $('digest').innerHTML = s.digest.length ? '<ul>' + s.digest.map((l) => '<li>' + esc(l) + '</li>').join('') + '</ul>' : '<span class="muted">Empty.</span>';
}

async function refresh() {
  try {
    const s = await (await fetch('/jobs-executor/state')).json();
    const key = JSON.stringify(s);
    if (key === last) return;
    const focused = document.activeElement && document.activeElement.id;
    if (focused && focused.startsWith('ans-')) return; // don't clobber an answer being typed
    last = key; render(s);
  } catch (e) { console.error(e); }
}

document.addEventListener('input', (e) => { if (e.target.id && e.target.id.startsWith('ans-')) drafts[e.target.id.slice(4)] = e.target.value; });
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const { act, id, c } = b.dataset;
  if (act === 'pause') return post('/jobs-executor/jobs/' + id + '/pause');
  if (act === 'cancel') { if (!confirm('Cancel ' + id + '? It cannot be resumed.')) return; return post('/jobs-executor/jobs/' + id + '/cancel'); }
  if (act === 'overlap') {
    const choice = b.dataset.choice;
    if (choice === 'replace' && !confirm('Cancel the overlapping job(s) and start ' + id + '? Work they already did stays done.')) return;
    return post('/jobs-executor/jobs/' + id + '/resolve-overlap', { choice });
  }
  if (act === 'resume') return post('/jobs-executor/jobs/' + id + '/resume');
  if (act === 'grant' || act === 'revoke') return post('/jobs-executor/connectors/' + c + '/' + act);
  if (act === 'grant-resume') { await post('/jobs-executor/connectors/' + c + '/grant'); return post('/jobs-executor/jobs/' + id + '/resume'); }
  if (act === 'answer') {
    const answer = $('ans-' + id).value.trim(); if (!answer) return;
    delete drafts[id]; document.activeElement.blur();
    return post('/jobs-executor/jobs/' + id + '/resume', { answer });
  }
});
$('create').onclick = () => post('/jobs-executor/jobs', { prompt: $('prompt').value });
$('reset').onclick = () => post('/jobs-executor/reset');
refresh(); setInterval(refresh, 1500);
</script>
</body>
</html>`;
