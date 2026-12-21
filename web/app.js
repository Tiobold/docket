// The docket review page. Everything from the server is put in the page as text, never as HTML.
'use strict';

const $ = (sel) => document.querySelector(sel);
const main = $('#main');
let me = null;
// A server may manage several repositories. Then every page about work is a page of one of them (#/r/<owner>/<name>/...),
// and the front page lists them all. With one repository none of this shows.
let repos = [];
let repo = null;
const seqs = {};
const multi = () => repos.length > 1;
const ABOUT_A_REPO = /^\/v1\/(intents|attempts|events|log|queue)(\/|\?|$)/;
/** A link to a page of a repository: the one being looked at, unless another is named. */
const hp = (path, at = repo) => (multi() && at ? `#/r/${at}${path}` : `#${path}`);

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

async function call(method, path, body, at = repo) {
  const res = await fetch(multi() && at && ABOUT_A_REPO.test(path) ? `/r/${at}${path}` : path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/v1/session') { const was = me; me = null; if (was) route(); throw new Error('signed out'); }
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

/** Inline Markdown: `code`, **bold**, [text](url) and bare URLs. Anything else stays as written. */
function inline(text) {
  const out = [];
  let last = 0;
  const link = (href, ...kids) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, kids);
  for (const m of String(text).matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"')]+/g)) {
    out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) out.push(h('code', {}, m[1]));
    else if (m[2] !== undefined) out.push(h('strong', {}, inline(m[2])));
    else if (m[3] !== undefined) out.push(link(m[4], m[3]));
    else {
      // A full stop or comma after a URL belongs to the sentence, not the address.
      const url = m[0].replace(/[.,;:!?]+$/, '');
      out.push(link(url, url), m[0].slice(url.length));
    }
  }
  out.push(String(text).slice(last));
  return out;
}

/**
 * A description or an agent's notes, written as light Markdown: headings, paragraphs, bullet and
 * numbered lists (nested by indent) and fenced code. Built as elements, so nothing in it runs as HTML.
 */
function prose(text) {
  const root = h('div.prose');
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let para = null;   // the open paragraph's lines
  let lists = [];    // open lists, outermost first: { indent, el, item }
  const flush = () => { if (para) root.append(h('p', {}, inline(para.join('\n')))); para = null; };
  const close = () => { flush(); lists = []; };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    let m;
    if ((m = line.match(/^\s*(```|~~~)/))) {
      close();
      const code = [];
      while (++n < lines.length && !lines[n].trimStart().startsWith(m[1])) code.push(lines[n]);
      root.append(h('pre', {}, code.join('\n')));
    } else if (!line.trim()) {
      close();
    } else if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*$/))) {
      close();
      root.append(h(m[1].length <= 2 ? 'h3' : 'h4', {}, inline(m[2])));
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      close();
      root.append(h('hr'));
    } else if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
      flush();
      const indent = m[1].length;
      const tag = /\d/.test(m[2]) ? 'ol' : 'ul';
      while (lists.length && lists.at(-1).indent > indent) lists.pop();
      let top = lists.at(-1);
      if (!top || top.indent < indent || top.el.localName !== tag) {
        if (top && top.indent === indent) { lists.pop(); top = lists.at(-1); }
        const el = h(tag, tag === 'ol' && parseInt(m[2], 10) !== 1 ? { start: parseInt(m[2], 10) } : {});
        (top ? top.item : root).append(el);
        lists.push(top = { indent, el, item: null });
      }
      const box = m[3].match(/^\[([ xX])\]\s+(.*)$/);
      top.item = h(box ? 'li.task' : 'li', {}, box ? [h('input', { type: 'checkbox', disabled: true, checked: box[1] !== ' ' }), ' '] : null, inline(box ? box[2] : m[3]));
      top.el.append(top.item);
    } else if (lists.length && !para) {
      // A wrapped line carries on the list item above it.
      lists.at(-1).item.append(' ', ...inline(line.trim()));
    } else {
      lists = [];
      (para ??= []).push(line);
    }
  }
  close();
  return root;
}

// ---- sign in

let methods = null;
async function loginView(error) {
  methods ??= await call('GET', '/v1/auth-methods').catch(() => ({ token: true, sso: null }));
  const route = location.hash.replace(/^#/, '') || '/';
  const back = route.startsWith('/signin-failed/') ? '/' : route;
  const input = h('input', { type: 'password', placeholder: 'dk_…', autocomplete: 'off', 'aria-label': 'Your docket token' });
  const err = h('p.error', {}, error ?? '');
  const go = async (ev) => {
    ev.preventDefault();
    try { me = await call('POST', '/v1/session', { token: input.value.trim() }); input.value = ''; if (location.hash.startsWith('#/signin-failed/')) location.hash = '#/'; start(); } catch (e) { err.textContent = e.message; }
  };
  const sso = methods.sso && h('a.button.primary', { href: `${methods.sso.url}?next=${encodeURIComponent(back)}` }, `Sign in with ${methods.sso.label}`);
  render(h('div.welcome', {}, about(methods.repo), h('form.login.card', { onsubmit: go },
    h('h1', {}, 'Sign in'),
    route.startsWith('/cli-auth') ? h('p.sub', {}, 'A docket command line on this computer is waiting for you to sign in.') : null,
    sso, err.textContent && sso ? err : null,
    h('details', { open: !sso }, h('summary', {}, sso ? 'Or use a token' : 'Use your token'),
      h('p.sub', {}, 'Paste your docket token. The page keeps a session, not the token.'),
      input, sso ? null : err,
      h('button' + (sso ? '' : '.primary'), { type: 'submit' }, 'Sign in'),
      sso ? null : h('p.note', {}, 'No token? Ask whoever runs the server: docket token add <you> --human')),
  )));
  if (!sso) input.focus();
}

/** What Docket is, for someone who lands on the sign-in page without knowing. */
const count = (n, word) => n == null ? `? ${word}s` : `${n} ${word}${n === 1 ? '' : 's'}`;

function about(repo) {
  const step = (title, text) => h('li', {}, h('strong', {}, title), ' ', text);
  return h('section.about', {},
    h('h1', {}, 'Docket'),
    h('p.lead', {}, 'Where AI agents land code', repo ? [' in ', h('code', {}, repo)] : null, ', with evidence, and with people deciding what needs them.'),
    h('ol.steps', {},
      step('Intent.', 'Someone, person or agent, files what should be true when the work is done.'),
      step('Attempt.', 'An agent takes it and works on its own branch, with a time-limited lease. Agents never push to the main branch or open pull requests themselves.'),
      step('Judgement.', 'Docket merges the attempt onto the newest main branch, checks it stays inside its allowed paths and size, and runs the tests on that merge result, not on the branch alone.'),
      step('Verdict.', 'Green and allowed by the rules: it merges. A conflict or a failing check: back to the agent with the output. Sensitive files, or no evidence at all: it waits here for a person to approve or reject.'),
    ),
    h('p', {}, 'Every step is recorded in an append-only log that lives in the repository itself, so who changed what, on whose approval and with which evidence, can always be traced.'),
    h('p.note', {}, 'People sign in here to review and approve, and to issue tokens for their agents. Agents connect through the docket command line or its MCP server. ',
      h('a', { href: 'https://github.com/Tiobold/docket', target: '_blank', rel: 'noopener noreferrer' }, 'How it works')),
  );
}

// ---- command-line sign-in: the docket CLI on this computer is listening on 127.0.0.1 for a one-time code

async function cliAuthView(query) {
  const p = new URLSearchParams(query);
  const ask = { port: p.get('port'), state: p.get('state'), challenge: p.get('challenge'), agent: p.get('agent') || null, session: p.get('session') === '1', paths: p.get('paths') || null, maxLines: p.get('maxLines') || null, days: p.get('days') || null, repos: p.get('repos') || null };
  const go = async () => {
    const r = await call('POST', '/v1/cli-auth', ask);
    render(h('div.card', {}, h('h1', {}, 'Signed in'), h('p', {}, `${r.kind === 'agent' ? `A token for ${r.name}` : 'Your token'} is on its way to the command line. You can close this tab.`)));
    location.replace(r.redirect);
  };
  // No question to answer: the code can only reach this computer, and only the program that asked can use it.
  return go();
}

// ---- tokens: agents' tokens you issued (paste one into a remote agent's secret settings), and your own

async function tokensView(fresh) {
  const { tokens } = await call('GET', '/v1/tokens');
  const err = h('p.error');
  const f = {
    name: h('input', { name: 'name', required: true, placeholder: 'e.g. claude-cloud', autocomplete: 'off' }),
    paths: h('input', { name: 'paths', placeholder: "optional, e.g. src/**, docs/**" }),
    maxLines: h('input', { name: 'maxLines', type: 'number', min: 1, placeholder: 'optional' }),
    days: h('input', { name: 'days', type: 'number', min: 1, max: 365, value: 30 }),
    repos: h('input', { name: 'repos', placeholder: 'optional, e.g. ' + (repos[0] ?? 'owner/name') }),
  };
  const issue = async (ev) => {
    ev.preventDefault();
    try {
      const t = await call('POST', '/v1/tokens', { name: f.name.value.trim(), paths: f.paths.value, maxLines: f.maxLines.value || null, days: Number(f.days.value), repos: f.repos.value });
      await tokensView(t);
    } catch (e) { err.textContent = e.message; }
  };
  const revoke = (t) => async (ev) => {
    if (!confirm(`Revoke ${t.name}'s token ${t.id}? Whatever uses it stops working at once.`)) return;
    ev.target.disabled = true;
    try { await call('POST', `/v1/tokens/${t.id}/revoke`, {}); await tokensView(); } catch (e) { err.textContent = e.message; ev.target.disabled = false; }
  };
  render(
    h('h1', {}, 'Tokens'),
    fresh ? h('div.card.fresh', {},
      h('h2', {}, `Token for ${fresh.name}`),
      h('p', {}, 'Shown once. Paste it into the remote agent\'s secret or credential form, with the server address:'),
      h('pre.secret', {}, `DOCKET_URL=${location.origin}\nDOCKET_TOKEN=${fresh.token}`),
      h('p.note', {}, `Expires ${new Date(fresh.expiresAt).toLocaleDateString()}. An agent on your own computer does not need this: run docket login ${location.origin} --agent <name> there.`)) : null,
    h('form.card', { onsubmit: issue },
      h('h2', {}, 'Issue a token for a remote agent'),
      h('label', {}, 'Agent name', f.name),
      h('label', {}, 'Paths it may change', f.paths),
      h('label', {}, 'Max lines per change', f.maxLines),
      multi() ? h('label', {}, 'Repositories it may work in', f.repos) : null,
      h('label', {}, 'Days until it expires', f.days),
      h('button.primary', { type: 'submit' }, 'Issue'), err),
    h('table.tokens', {},
      h('thead', {}, h('tr', {}, ['Name', 'Kind', 'Limits', 'Issued by', 'Expires', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, tokens.map((t) => h('tr', {},
        h('td', {}, t.name, t.label ? h('span.note', {}, ` ${t.label}`) : null),
        h('td', {}, t.owner ? 'owner' : t.kind),
        h('td', {}, [t.paths ? t.paths.join(', ') : 'all paths', t.maxLines ? `, ${t.maxLines} lines` : '', t.repos ? `, in ${t.repos.join(', ')}` : ''].join('')),
        h('td', {}, t.issuedBy ?? 'server'),
        h('td', {}, t.expiresAt ? new Date(t.expiresAt).toLocaleDateString() : 'never'),
        h('td', {}, h('button.danger.small', { type: 'button', onclick: revoke(t) }, 'Revoke')))))),
  );
}

// ---- inbox

/** An attempt that waits for a person, as a card. */
function waitCard(a, at = repo) {
  const own = a.agent === me.name;
  return h('a.card.link', { href: hp(`/attempt/${a.id}`, at) },
    h('div.row', {}, h('span.title', {}, a.title ?? `intent ${a.intent}`), pill(a.status)),
    h('div.meta', {}, multi() && at !== repo ? `${at} · ` : '', `${a.agent}${a.model ? ` · ${a.model}` : ''} · ${count(a.files, 'file')}, ${count(a.lines, 'line')} · `, h('span.id', {}, a.id)),
    a.because?.length ? h('p.why', {}, 'Needs a person: ', a.because.slice(0, 3).join(', ')) : null,
    own ? h('p.note', {}, me.owner ? 'Yours: as owner you can approve it yourself.' : 'Yours: someone else has to approve it.') : null,
  );
}

/** An attempt in the queue, as a card. */
const flight = (a, at = repo) => h('a.card.link', { href: hp(`/attempt/${a.id}`, at) },
  h('div.row', {}, h('span.title', {}, a.title ?? `intent ${a.intent}`), pill(a.status)),
  h('div.meta', {}, multi() && at !== repo ? `${at} · ` : '', `${a.agent}${a.model ? ` · ${a.model}` : ''} · `, h('span.id', {}, a.id)));

/** Several repositories: what waits for a person in any of them, and the way into each. */
async function overviewView() {
  const { repos: list } = await call('GET', '/v1/repos');
  const each = await Promise.all(list.map(async (r) => {
    if (!r.up) return { ...r, error: 'starting' };
    try { return { ...r, ...(await call('GET', '/v1/queue', undefined, r.key)) }; } catch (e) { return { ...r, error: e.message }; }
  }));
  const waiting = each.flatMap((r) => (r.waiting ?? []).map((a) => waitCard(a, r.key)));
  const queued = each.flatMap((r) => (r.queue ?? []).map((a) => flight(a, r.key)));
  render(
    h('h1', {}, 'Inbox'),
    h('p.sub', {}, waiting.length ? `${waiting.length} waiting for a person, across ${list.length} repositories.` : 'Nothing is waiting for a person.'),
    h('h2', {}, 'Waiting for a person'),
    waiting.length ? waiting : h('p.empty', {}, 'Nothing to review.'),
    h('h2', {}, 'In the queue'),
    queued.length ? queued : h('p.empty', {}, 'The queues are empty.'),
    h('h2', {}, 'Repositories'),
    each.map((r) => h('a.card.link', { href: hp('/', r.key) },
      h('div.row', {}, h('span.title', {}, r.key), r.error ? h('span.pill.s-conflict', {}, r.error === 'starting' ? 'starting' : 'not answering') : null),
      h('div.meta', {}, r.error && r.error !== 'starting' ? r.error : r.error ? 'Its worker is starting.' : `${r.waiting.length} waiting for a person · ${r.queue.length} in the queue`))),
  );
}

async function inboxView() {
  const [q, intents, log] = await Promise.all([call('GET', '/v1/queue'), call('GET', '/v1/intents?status=open'), call('GET', '/v1/log?limit=12')]);
  const intentCard = (i) => h('a.card.link', { href: hp(`/intent/${i.id}`) },
    h('div.row', {}, h('span.title', {}, i.title), h('span.id', {}, i.id)),
    h('div.meta', {}, `filed by ${i.by} ${ago(i.createdAt)}${i.paths ? ` · ${i.paths.join(', ')}` : ''}`),
    i.attempts.length ? h('div.row', {}, i.attempts.map((a) => h('span', {}, h('span.id', {}, a.id), ' ', pill(a.status), ' '))) : h('p.note', {}, 'No attempts yet'));
  render(
    multi() ? h('p', {}, h('a', { href: '#/' }, '← All repositories')) : null,
    h('h1', {}, multi() ? repo : 'Inbox'),
    h('p.sub', {}, q.waiting.length ? `${q.waiting.length} waiting for a person.` : 'Nothing is waiting for a person.'),
    h('h2', {}, 'Waiting for a person'),
    q.waiting.length ? q.waiting.map((a) => waitCard(a)) : h('p.empty', {}, 'Nothing to review.'),
    h('h2', {}, 'In the queue'),
    q.queue.length ? q.queue.map((a) => flight(a)) : h('p.empty', {}, 'The queue is empty.'),
    h('h2', {}, 'Open intents'),
    intents.intents.length ? intents.intents.map(intentCard) : h('p.empty', {}, 'No open intents.'),
    h('h2', {}, 'Recent activity'),
    logList(log.log),
    h('p', {}, h('a', { href: hp('/log') }, 'All activity →')),
  );
}

function logList(entries) {
  if (!entries.length) return h('p.empty', {}, 'Nothing yet.');
  return h('div.log', {}, entries.map((e) => h(e.attempt ? 'a.card.link' : 'div.card', e.attempt ? { href: hp(`/attempt/${e.attempt}`) } : {},
    h('div.row', {}, h('span.when', {}, ago(e.at)), h('span', {}, e.text)))));
}

async function logView() {
  const { log } = await call('GET', '/v1/log?limit=200');
  render(multi() ? h('p', {}, h('a', { href: hp('/') }, `← ${repo}`)) : null, h('h1', {}, 'Activity'), h('p.sub', {}, 'Every step, newest first. The same log is in the repository: git log refs/docket/log.'), logList(log));
}

// ---- an intent

async function intentView(id) {
  const i = await call('GET', `/v1/intents/${id}`);
  render(
    h('p', {}, h('a', { href: hp('/') }, multi() ? `← ${repo}` : '← Inbox')),
    h('div.row', {}, h('h1', {}, i.title), pill(i.status)),
    h('p.sub', {}, `Intent `, h('span.id', {}, i.id), ` on ${i.base}, filed by ${i.by} ${ago(i.createdAt)}`),
    i.description ? h('div.card', {}, prose(i.description)) : null,
    h('h2', {}, 'Attempts'),
    i.attempts.length ? i.attempts.map((a) => h('a.card.link', { href: hp(`/attempt/${a.id}`) },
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
      h('div.check', {}, c.skipped ? h('span.warn', { title: 'skipped: it did not run' }, '–') : h('span', { class: c.code === 0 ? 'ok' : 'bad' }, c.code === 0 ? '✓' : c.timedOut ? '⏱' : '✗'), h('span.name', {}, c.name), c.skipped ? h('span.meta', {}, 'skipped, did not run') : null,
        h('span.meta', {}, c.ms ? `${(c.ms / 1000).toFixed(1)} s` : '')),
      c.output ? h('pre', {}, linkify(c.output)) : null)))
    : h('p.empty', {}, e ? 'No checks are configured: a person decides.' : 'Not checked yet.');

  const facts = h('dl.facts', {},
    h('dt', {}, 'Agent'), h('dd', {}, `${a.agent}${a.model ? ` (${a.model})` : ''}`),
    h('dt', {}, 'Branch'), h('dd', {}, h('span.id', {}, a.branch)),
    e ? [h('dt', {}, 'Change'), h('dd', {}, `${count(e.fileCount ?? e.files?.length, 'file')}, ${count(e.lines, 'line')}`)] : null,
    e ? [h('dt', {}, 'Merges'), h('dd', {}, e.verdict === 'auto' ? 'on evidence alone' : 'only with a person\'s approval')] : null,
    a.pull ? [h('dt', {}, 'Pull request'), h('dd', {}, a.pull.url ? h('a', { href: a.pull.url, target: '_blank', rel: 'noopener noreferrer' }, `#${a.pull.number}`) : `#${a.pull.number}`)] : null,
    a.ciPull ? [h('dt', {}, 'CI pull request'), h('dd', {}, a.ciPull.url ? h('a', { href: a.ciPull.url, target: '_blank', rel: 'noopener noreferrer' }, `#${a.ciPull.number}`) : `#${a.ciPull.number}`, ' (open while it waits; never merge it on GitHub)')] : null,
    a.approval ? [h('dt', {}, 'Approved by'), h('dd', {}, `${a.approval.by}${a.approval.self ? ' (self, as owner)' : ''}${a.approval.via ? `, through ${a.approval.via}` : ''}`)] : null,
    a.mergeCommit ? [h('dt', {}, 'Merged as'), h('dd', {}, h('span.id', {}, a.mergeCommit.slice(0, 12)))] : null,
    a.reason ? [h('dt', {}, 'Reason'), h('dd', {}, a.reason)] : null,
  );

  render(
    h('p', {}, h('a', { href: hp('/') }, multi() ? `← ${repo}` : '← Inbox'), ' · ', h('a', { href: hp(`/intent/${a.intent}`) }, `intent ${a.intent}`)),
    h('div.row', {}, h('h1', {}, intent.title), pill(a.status)),
    h('p.sub', {}, 'Attempt ', h('span.id', {}, a.id), ` · started ${ago(a.createdAt)}`),
    intent.description ? h('div.card', {}, prose(intent.description)) : null,
    a.status === 'awaiting-approval' ? h('p.jump', {}, h('a', { href: '#decide', onclick: (ev) => { ev.preventDefault(); document.getElementById('decide')?.scrollIntoView({ behavior: 'smooth' }); } }, 'Waiting for a person: review below, then decide ↓')) : null,
    h('div.card', {}, facts),
    e?.because?.length ? [h('h2', {}, 'Why it needs a person'), h('div.card', {}, e.because.map((b) => h('div', {}, b)),
      (e.approvers ?? []).map((n) => h('div.note', {}, `${n.files.slice(0, 3).join(', ')}${n.fileCount > 3 ? ` and ${n.fileCount - 3} more` : ''}: approved by ${n.approvers.join(' or ')}`)))] : null,
    h('h2', {}, 'Evidence'), checks,
    a.notes ? [h('h2', {}, 'What the agent says'), h('div.card', {}, prose(a.notes))] : null,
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
  const notListed = a.mayApprove === false;
  const canApprove = (!own || me.owner) && !notListed;
  return h('div.actions', { id: 'decide' },
    h('button.primary', { type: 'button', onclick: act('approve'), disabled: !canApprove }, own && me.owner ? 'Approve (self, as owner)' : 'Approve'),
    reason,
    h('button.danger', { type: 'button', onclick: act('reject') }, 'Reject'),
    notListed ? h('span.note', {}, 'You are not among the approvers docket.json names for these files (listed above).') :
    !canApprove ? h('span.note', {}, 'Your own work: someone else approves it.') : h('span.note', {}, 'Approving puts it back in the queue; it merges if the checks still pass on the newest base.'),
    err,
  );
}

// ---- routing and live updates

async function route() {
  let hash = location.hash.replace(/^#/, '') || '/';
  let m;
  if ((m = hash.match(/^\/signin-failed\/(.*)$/))) { if (!me) return loginView(decodeURIComponent(m[1])); location.hash = '#/'; return; }
  if (!me) return loginView();
  // #/r/<owner>/<name>/... is a page of that repository.
  repo = null;
  if (multi() && (m = hash.match(/^\/r\/([^/]+\/[^/]+)(\/.*)?$/))) { repo = repos.find((r) => r.toLowerCase() === m[1].toLowerCase()) ?? m[1]; hash = m[2] || '/'; }
  $('#repo').textContent = multi() ? repo ?? me.repo : me.repo ?? '';
  $('#activity').hidden = multi() && !repo; // activity is one repository's
  $('#activity').setAttribute('href', hp('/log'));
  try {
    if ((m = hash.match(/^\/cli-auth\?(.*)$/))) return await cliAuthView(m[1]);
    if (hash === '/tokens') return await tokensView();
    if (multi() && !repo) return await overviewView();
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
  const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  // Don't redraw pages with forms or a token shown once, or under someone typing a reason.
  const still = () => /^#\/(tokens|cli-auth)/.test(location.hash) || (document.activeElement && document.activeElement.tagName === 'TEXTAREA');
  while (me) {
    try {
      if (multi() && !repo) {
        // The front page of several repositories: look again now and then, there is no one stream to wait on.
        await pause(15000);
        if (me && multi() && !repo && !still()) route();
        continue;
      }
      const at = repo;
      const k = at ?? '';
      if (seqs[k] === undefined) seqs[k] = (await call('GET', '/v1/events?wait=0', undefined, at)).seq;
      const r = await call('GET', `/v1/events?after=${seqs[k]}&wait=25`, undefined, at);
      seqs[k] = r.seq;
      if (r.events.length > 0 && at === repo && !still()) route();
    } catch { await pause(5000); }
  }
  listening = false;
}

async function start() {
  $('#nav').hidden = false;
  $('#me').textContent = `${me.name}${me.owner ? ' (owner)' : ''}`;
  repos = me.repos ?? [];
  await route();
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
  try { me = await call('GET', '/v1/whoami'); start(); } catch { if (!me) route(); }
})();
