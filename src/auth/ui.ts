// Browser script for the server's HTML pages (/jobs-ui, /connectors-ui). The pages themselves are
// public: they hold no data. Every call they make needs a bearer token, which the page reads from its
// URL fragment (/jobs-ui#token=…), so it never reaches the server in a URL or its logs.
//
// It defines api(path, init): fetch() with the token. On a missing or refused token it shows how to
// get one. Links to the other pages keep the token. Paste it into the page's <script> first.
export const PAGE_AUTH_SCRIPT = String.raw`
const TOKEN = new URLSearchParams(location.hash.slice(1)).get('token') || '';
function showAuthHelp(why) {
  if (document.getElementById('auth-help')) return;
  const div = document.createElement('div');
  div.id = 'auth-help';
  div.style.cssText = 'background:#fee;color:#900;border:1px solid #c66;padding:10px 14px;margin:12px;border-radius:8px;font:14px system-ui,sans-serif';
  div.innerHTML = '<b>' + why + '</b> Open this page as <code>' + location.pathname + '#token=&lt;token&gt;</code>. ' +
    'Get a token with <code>npm run token -- &lt;user&gt;</code>, which prints the links.';
  document.body.prepend(div);
}
async function api(path, init) {
  init = init || {};
  const r = await fetch(path, Object.assign({}, init, { headers: Object.assign({}, init.headers, { authorization: 'Bearer ' + TOKEN }) }));
  if (r.status === 401) showAuthHelp(TOKEN ? 'Your token was refused (expired, or signed with another secret).' : 'No token.');
  return r;
}
if (!TOKEN) addEventListener('DOMContentLoaded', () => showAuthHelp('No token.'));
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="/"]');
  if (a && TOKEN && !a.getAttribute('href').includes('#')) a.setAttribute('href', a.getAttribute('href') + '#token=' + encodeURIComponent(TOKEN));
});
`;
