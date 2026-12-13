// The docket review page. Everything from the server is put in the page as text, never as HTML.
'use strict';

const $ = (sel) => document.querySelector(sel);
const main = $('#main');
let me = null;
let seq = 0;

/** h('div.card', { href }, ...children): build elements without innerHTML. */
function h(spec, attrs = {}, ...kids) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

/** Replace the page body; accepts nested lists and skips empty parts, like h(). */
const render = (...kids) => main.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

async function call(method, path, body) {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/v1/session') { me = null; route(); throw new Error('signed out'); }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const pill = (status) => h('span.pill.s-' + status, {}, status.replace('-', ' '));
const ago = (ms) => {
  if (!ms) return '';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
/** Text with its URLs made into links. */
function linkify(text) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(/https?:\/\/[^\s<>"')]+/g)) {
    out.push(text.slice(last, m.index), h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
    last = m.index + m[0].length;
  }
  out.push(String(text).slice(last));
  return out;
}

// ---- sign in

function loginView(error) {
  const input = h('input', { type: 'password', placeholder: 'dk_…', autocomplete: 'off', 'aria-label': 'Your docket token' });
  const err = h('p.error', {}, error ?? '');
  const go = async (ev) => {
    ev.preventDefault();
    try { me = await call('POST', '/v1/session', { token: input.value.trim() }); input.value = ''; start(); } catch (e) { err.textContent = e.message; }
  };
  render(h('form.login.card', { onsubmit: go },
    h('h1', {}, 'Sign in'),
    h('p.sub', {}, 'Paste your docket token. The page keeps a session, not the token.'),
    input, err,
    h('button.primary', { type: 'submit' }, 'Sign in'),
    h('p.note', {}, 'No token? Ask whoever runs the server: docket token add <you> --human'),
  ));
  input.focus();
}

// ---- inbox

async function inboxView() {
  const [q, intents, log] = await Promise.all([call('GET', '/v1/queue'), call('GET', '/v1/intents?status=open'), call('GET', '/v1/log?limit=12')]);
  const waitCard = (a) => {
    const own = a.agent === me.name;
    return h('a.card.link', { href: `#/attempt/${a.id}` },
      h('div.row', {}, h('span.title', {}, a.title ?? `intent ${a.intent}`), pill(a.status)),
      h('div.meta', {}, `${a.agent}${a.model ? ` · ${a.model}` : ''} · ${a.files ?? '?'} files, ${a.lines ?? '?'} lines · `, h('span.id', {}, a.id)),
      a.because?.length ? h('p.why', {}, 'Needs a person: ', a.because.slice(0, 3).join(', ')) : null,
      own ? h('p.note', {}, me.owner ? 'Yours: as owner you can approve it yourself.' : 'Yours: someone else has to approve it.') : null,
    );
  };
  const flight = (a) => h('a.card.link', { href: `#/attempt/${a.id}` },
    h('div.row', {}, h('span.title', {}, a.title ?? `intent ${a.intent}`), pill(a.status)),
    h('div.meta', {}, `${a.agent}${a.model ? ` · ${a.model}` : ''} · `, h('span.id', {}, a.id)));
  const intentCard = (i) => h('a.card.link', { href: `#/intent/${i.id}` },
    h('div.row', {}, h('span.title', {}, i.title), h('span.id', {}, i.id)),
    h('div.meta', {}, `filed by ${i.by} ${ago(i.createdAt)}${i.paths ? ` · ${i.paths.join(', ')}` : ''}`),
    i.attempts.length ? h('div.row', {}, i.attempts.map((a) => h('span', {}, h('span.id', {}, a.id), ' ', pill(a.status), ' '))) : h('p.note', {}, 'No attempts yet'));
  render(
    h('h1', {}, 'Inbox'),
    h('p.sub', {}, q.waiting.length ? `${q.waiting.length} waiting for a person.` : 'Nothing is waiting for a person.'),
    h('h2', {}, 'Waiting for a person'),
    q.waiting.length ? q.waiting.map(waitCard) : h('p.empty', {}, 'Nothing to review.'),
    h('h2', {}, 'In the queue'),
    q.queue.length ? q.queue.map(flight) : h('p.empty', {}, 'The queue is empty.'),
    h('h2', {}, 'Open intents'),
    intents.intents.length ? intents.intents.map(intentCard) : h('p.empty', {}, 'No open intents.'),
    h('h2', {}, 'Recent activity'),
    logList(log.log),
    h('p', {}, h('a', { href: '#/log' }, 'All activity →')),
  );
}

function logList(entries) {
  if (!entries.length) return h('p.empty', {}, 'Nothing yet.');
  return h('div.log', {}, entries.map((e) => h(e.attempt ? 'a.card.link' : 'div.card', e.attempt ? { href: `#/attempt/${e.attempt}` } : {},
    h('div.row', {}, h('span.when', {}, ago(e.at)), h('span', {}, e.text)))));
}

async function logView() {
  const { log } = await call('GET', '/v1/log?limit=200');
  render(h('h1', {}, 'Activity'), h('p.sub', {}, 'Every step, newest first. The same log is in the repository: git log refs/docket/log.'), logList(log));
}

// ---- an intent

async function intentView(id) {
  const i = await call('GET', `/v1/intents/${id}`);
  render(
    h('p', {}, h('a', { href: '#/' }, '← Inbox')),
    h('div.row', {}, h('h1', {}, i.title), pill(i.status)),
    h('p.sub', {}, `Intent `, h('span.id', {}, i.id), ` on ${i.base}, filed by ${i.by} ${ago(i.createdAt)}`),
    i.description ? h('div.card', {}, h('p.text', {}, i.description)) : null,
    h('h2', {}, 'Attempts'),
    i.attempts.length ? i.attempts.map((a) => h('a.card.link', { href: `#/attempt/${a.id}` },
      h('div.row', {}, h('span.id', {}, a.id), pill(a.status), h('span.meta', {}, `${a.agent}${a.model ? ` · ${a.model}` : ''}`)),
      a.reason ? h('p.why', {}, a.reason) : null)) : h('p.empty', {}, 'No attempts yet.'),
  );
}

// ---- an attempt: the review

async function attemptView(id) {
  const a = await call('GET', `/v1/attempts/${id}`);
  const [intent, diff] = await Promise.all([call('GET', `/v1/intents/${a.intent}`), call('GET', `/v1/attempts/${id}/diff`).catch((e) => ({ error: e.message }))]);
  const e = a.evidence;
  const checks = e?.checks?.length
    ? h('div.card', {}, e.checks.map((c) => h('div', {},
      h('div.check', {}, h('span', { class: c.code === 0 ? 'ok' : 'bad' }, c.code === 0 ? '✓' : c.timedOut ? '⏱' : '✗'), h('span.name', {}, c.name),
        h('span.meta', {}, c.ms ? `${(c.ms / 1000).toFixed(1)} s` : '')),
      c.output ? h('pre', {}, linkify(c.output)) : null)))
    : h('p.empty', {}, e ? 'No checks are configured: a person decides.' : 'Not checked yet.');

  const facts = h('dl.facts', {},
    h('dt', {}, 'Agent'), h('dd', {}, `${a.agent}${a.model ? ` (${a.model})` : ''}`),
    h('dt', {}, 'Branch'), h('dd', {}, h('span.id', {}, a.branch)),
    e ? [h('dt', {}, 'Change'), h('dd', {}, `${e.fileCount ?? e.files?.length} files, ${e.lines} lines`)] : null,
    e ? [h('dt', {}, 'Merges'), h('dd', {}, e.verdict === 'auto' ? 'on evidence alone' : 'only with a person\'s approval')] : null,
    a.pull ? [h('dt', {}, 'Pull request'), h('dd', {}, a.pull.url ? h('a', { href: a.pull.url, target: '_blank', rel: 'noopener noreferrer' }, `#${a.pull.number}`) : `#${a.pull.number}`)] : null,
    a.approval ? [h('dt', {}, 'Approved by'), h('dd', {}, `${a.approval.by}${a.approval.self ? ' (self, as owner)' : ''}`)] : null,
    a.mergeCommit ? [h('dt', {}, 'Merged as'), h('dd', {}, h('span.id', {}, a.mergeCommit.slice(0, 12)))] : null,
    a.reason ? [h('dt', {}, 'Reason'), h('dd', {}, a.reason)] : null,
  );

  render(
    h('p', {}, h('a', { href: '#/' }, '← Inbox'), ' · ', h('a', { href: `#/intent/${a.intent}` }, `intent ${a.intent}`)),
    h('div.row', {}, h('h1', {}, intent.title), pill(a.status)),
    h('p.sub', {}, 'Attempt ', h('span.id', {}, a.id), ` · started ${ago(a.createdAt)}`),
    intent.description ? h('div.card', {}, h('p.text', {}, intent.description)) : null,
    a.status === 'awaiting-approval' ? h('p.jump', {}, h('a', { href: '#decide', onclick: (ev) => { ev.preventDefault(); document.getElementById('decide')?.scrollIntoView({ behavior: 'smooth' }); } }, 'Waiting for a person: review below, then decide ↓')) : null,
    h('div.card', {}, facts),
    e?.because?.length ? [h('h2', {}, 'Why it needs a person'), h('div.card', {}, e.because.map((b) => h('div', {}, b)))] : null,
    h('h2', {}, 'Evidence'), checks,
    a.notes ? [h('h2', {}, 'What the agent says'), h('div.card', {}, h('p.text', {}, a.notes))] : null,
    h('h2', {}, 'Changes'), diffView(diff),
    actions(a),
  );
}

function diffView(d) {
  if (d.error) return h('p.error', {}, d.error);
  if (d.empty) return h('p.empty', {}, 'No commits yet.');
  const lines = d.patch.split('\n').map((l) => {
    const cls = l.startsWith('diff --git') ? 'file' : l.startsWith('@@') ? 'hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : null;
    if (/^(index |--- |\+\+\+ )/.test(l)) return null;
    return h(cls ? `span.${cls}` : 'span', {}, cls === 'file' ? l.replace(/^diff --git a\/(.*) b\/.*$/, '$1') : l || ' ');
  });
  return [h('pre', {}, d.stat), h('pre.diff', {}, lines), d.truncated ? h('p.note', {}, 'The diff is long and was cut here. The whole change is on the branch.') : null];
}

function actions(a) {
  if (a.status !== 'awaiting-approval' || me.kind !== 'human') return null;
  const own = a.agent === me.name;
  const reason = h('textarea', { placeholder: 'Reason (sent to the agent if you reject)', 'aria-label': 'Reason' });
  const err = h('span.error', {});
  const act = (what) => async (ev) => {
    ev.target.disabled = true;
    try {
      await call('POST', `/v1/attempts/${a.id}/${what}`, what === 'reject' ? { reason: reason.value } : {});
      route();
    } catch (e) { err.textContent = e.message; ev.target.disabled = false; }
  };
  const canApprove = !own || me.owner;
  return h('div.actions', { id: 'decide' },
    h('button.primary', { type: 'button', onclick: act('approve'), disabled: !canApprove }, own && me.owner ? 'Approve (self, as owner)' : 'Approve'),
    reason,
    h('button.danger', { type: 'button', onclick: act('reject') }, 'Reject'),
    !canApprove ? h('span.note', {}, 'Your own work: someone else approves it.') : h('span.note', {}, 'Approving puts it back in the queue; it merges if the checks still pass on the newest base.'),
    err,
  );
}

// ---- routing and live updates

async function route() {
  if (!me) return loginView();
  const hash = location.hash.replace(/^#/, '') || '/';
  let m;
  try {
    if ((m = hash.match(/^\/attempt\/([0-9a-f]{6})$/))) await attemptView(m[1]);
    else if ((m = hash.match(/^\/intent\/([0-9a-f]{6})$/))) await intentView(m[1]);
    else if (hash === '/log') await logView();
    else await inboxView();
  } catch (e) {
    if (me) render(h('p.error', {}, e.message), h('p', {}, h('a', { href: '#/' }, '← Inbox')));
  }
}

let listening = false;
async function listen() {
  if (listening) return;
  listening = true;
  while (me) {
    try {
      const r = await call('GET', `/v1/events?after=${seq}&wait=25`);
      const fresh = r.events.length > 0;
      seq = r.seq;
      // Don't redraw under someone typing a reason.
      if (fresh && !(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) route();
    } catch { await new Promise((ok) => setTimeout(ok, 5000)); }
  }
  listening = false;
}

async function start() {
  $('#nav').hidden = false;
  $('#me').textContent = `${me.name}${me.owner ? ' (owner)' : ''}`;
  $('#repo').textContent = me.repo ?? '';
  seq = (await call('GET', '/v1/events?wait=0')).seq;
  route();
  listen();
}

$('#logout').addEventListener('click', async () => {
  await call('POST', '/v1/session/end', {}).catch(() => {});
  me = null;
  $('#nav').hidden = true;
  loginView();
});
window.addEventListener('hashchange', route);

(async () => {
  try { me = await call('GET', '/v1/whoami'); start(); } catch { loginView(); }
})();
