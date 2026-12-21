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

// ---- the frame: repository heading and tabs, the side list, rows

const NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  inbox: 'M2.5 9.5 4 3.5h8l1.5 6v3h-11zM2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2',
  repo: 'M4 2.5h8.5v11H4a1.5 1.5 0 0 1 0-3h8.5M4 2.5A1.5 1.5 0 0 0 2.5 4v8',
  key: 'M10.5 2.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8.3 7.7 2.5 13.5M4.5 11.5l1.5 1.5',
  intent: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  merged: 'M4.5 2.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11.5 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 5.5v5M4.5 5.5c0 2 2 2.5 5.5 2.5',
  wait: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 4.5V8l2.5 1.5',
  run: 'M8 2a6 6 0 1 0 6 6M8 2v2.5',
  bad: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4',
  off: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM5 8h6',
  log: 'M3 4h10M3 8h10M3 12h6',
  plus: 'M8 3v10M3 8h10',
};
/** A small line icon. */
function icon(name, cls = '') {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', ICONS[name] ?? ICONS.off);
  svg.append(p);
  return svg;
}
const STATUS_ICON = { merged: 'merged', 'awaiting-approval': 'wait', queued: 'run', verifying: 'run', landing: 'run', working: 'run', failed: 'bad', rejected: 'bad', conflict: 'bad', open: 'intent' };
const statusIcon = (status) => icon(STATUS_ICON[status] ?? 'off', `s-${status}`);

/** One line of a list: an icon, a title, a line of detail under it, and something on the right. */
function row({ href, status, title, id, meta, right, note }) {
  return h(href ? 'a.item' : 'div.item', href ? { href } : {},
    statusIcon(status),
    h('div.item-main', {},
      h('div.item-title', {}, h('span.title', {}, title), id ? h('span.id', {}, id) : null),
      meta ? h('div.meta', {}, meta) : null,
      note ? h('div.item-note', {}, note) : null),
    right ? h('div.item-right', {}, right) : null);
}
/** A titled list in a box, with a count; says so when it is empty. */
function section(title, rows, empty, more) {
  return h('section.box', {},
    h('header.box-head', {}, h('h2', {}, title), h('span.count', {}, String(rows.length)), more ? h('span.box-more', {}, more) : null),
    rows.length ? h('div.list', {}, rows) : h('p.empty', {}, empty));
}
const stat = (n, label, cls = '') => h('div.stat', {}, h('div.stat-n' + (cls && n ? `.${cls}` : ''), {}, String(n)), h('div.stat-l', {}, label));
const repoTag = (at) => (multi() && at && !repo ? h('span.tag', {}, at.split('/').pop()) : null);

/** The repository's name and its tabs, on every page about it. */
function repoHead(active) {
  const at = repo ?? repos[0] ?? me.repo;
  const [owner, name] = String(at).includes('/') ? at.split('/') : ['', at];
  const tab = (key, label, path, ico) => h('a.tab' + (active === key ? '.on' : ''), { href: hp(path) }, icon(ico), label);
  return h('div.repo-head', {},
    h('div.crumbs', {}, icon('repo'), owner ? [h('span.owner', {}, owner), h('span.slash', {}, '/')] : null, h('a.name', { href: hp('/') }, name)),
    h('nav.tabs', {}, tab('overview', 'Overview', '/', 'inbox'), tab('intents', 'Intents', '/intents', 'intent'), tab('log', 'Activity', '/log', 'log'),
      multi() ? tab('tokens', 'Tokens', '/tokens', 'key') : null));
}

/** Every repository this person can see, with what waits and what is queued in each. */
let seen = { at: 0, list: [] };
async function loadRepos(fresh = false) {
  if (!fresh && Date.now() - seen.at < 8000) return seen.list;
  let list = repos.map((key) => ({ key, up: true }));
  if (multi()) list = (await call('GET', '/v1/repos')).repos;
  list = await Promise.all(list.map(async (r) => {
    if (!r.up) return { ...r, waiting: [], queue: [], error: 'starting' };
    try { return { ...r, ...(await call('GET', '/v1/queue', undefined, r.key)) }; } catch (e) { return { ...r, waiting: [], queue: [], error: e.message }; }
  }));
  seen = { at: Date.now(), list };
  return list;
}
/** Is this waiting attempt one I can decide? Not my own agent's (unless I am an owner), and not one docket.json gives to others. */
const mineToDecide = (a) => me.kind === 'human' && a.mayApprove !== false && (a.agent !== me.name || me.owner);

function drawSide(list, where) {
  const link = (href, ico, label, n, on) => h('a.side-link' + (on ? '.on' : ''), { href }, icon(ico), h('span.side-label', {}, label), n ? h('span.badge', {}, String(n)) : null);
  const todo = list.reduce((n, r) => n + r.waiting.filter(mineToDecide).length, 0);
  $('#side').replaceChildren(
    link('#/mine', 'inbox', 'My work', todo, where === 'mine'),
    link('#/tokens', 'key', 'Tokens', 0, where === 'tokens'),
    h('div.side-title', {}, list.length === 1 ? 'Repository' : 'Repositories'),
    ...list.map((r) => h('a.side-link' + (where === `repo:${r.key}` ? '.on' : ''), { href: hp('/', r.key), title: r.key },
      icon('repo'), h('span.side-label', {}, r.key.split('/').pop()), r.error ? h('span.dot.warn', { title: r.error }) : r.waiting.length ? h('span.badge.quiet', {}, String(r.waiting.length)) : null)),
  );
}

const waitRow = (a, at = repo) => row({
  href: hp(`/attempt/${a.id}`, at), status: a.status, title: a.title ?? `intent ${a.intent}`, id: a.id,
  meta: [repoTag(at), `${a.agent}${a.model ? ` · ${a.model}` : ''}`, a.files != null ? ` · ${count(a.files, 'file')}, ${count(a.lines, 'line')}` : ''],
  note: a.because?.length ? `Needs a person: ${a.because.slice(0, 3).join(', ')}` : null,
  right: pill(a.status),
});
const intentRow = (i, at = repo) => row({
  href: hp(`/intent/${i.id}`, at), status: i.status, title: i.title, id: i.id,
  meta: [repoTag(at), `filed by ${i.by} ${ago(i.createdAt)}`, i.paths ? ` · ${i.paths.join(', ')}` : ''],
  right: i.attempts?.length ? i.attempts.slice(-3).map((a) => pill(a.status)) : h('span.meta', {}, 'no attempts'),
});

// ---- work started from a ticket: the server tells the service that writes the spec, which files the intent later

/** The form and what was started and is not an intent yet. Empty unless the server has a ticket service. */
async function ticketsPart(at, intents, again) {
  if (!me.tickets) return [];
  const { tickets } = await call('GET', '/v1/tickets').catch(() => ({ tickets: [] }));
  const err = h('p.error');
  const key = h('input', { name: 'ticket', required: true, placeholder: 'e.g. ABC-123', autocomplete: 'off', pattern: me.tickets.pattern.replace(/^\^|\$$/g, ''), size: 14 });
  const where = !at && multi() ? h('select', { name: 'repo', required: true }, h('option', { value: '' }, 'Repository…'), repos.map((r) => h('option', { value: r }, r))) : null;
  const go = h('button.primary', {}, 'Start');
  const submit = async (ev) => {
    ev.preventDefault();
    err.textContent = '';
    go.disabled = true;
    try { await call('POST', '/v1/tickets', { ticket: key.value.trim(), repo: where ? where.value : at ?? repos[0] }); await again(); }
    catch (e) { err.textContent = e.message; go.disabled = false; }
  };
  const filed = (t) => intents.find((i) => (i.at ?? at ?? repos[0]) === t.repo && i.title.toUpperCase().startsWith(t.ticket));
  const rows = tickets.filter((t) => (!at || t.repo === at) && Date.now() - Date.parse(t.at) < 30 * 86400_000).slice(0, 8).map((t) => {
    const i = filed(t);
    return row({
      href: i ? hp(`/intent/${i.id}`, t.repo) : t.url ?? t.link ?? undefined, status: i ? 'open' : 'working', title: t.ticket,
      meta: [repoTag(t.repo), `started by ${t.by} ${ago(Date.parse(t.at))}`], note: i ? null : t.message,
      right: h('span.meta', {}, i ? 'intent filed' : 'spec in progress'),
    });
  });
  return [
    h('section.box', {}, h('header.box-head', {}, h('h2', {}, 'Start from a ticket')),
      h('form.ticket-form', { onsubmit: submit }, key, where, go,
        h('p.note', {}, 'The ticket is handed to the spec service. Its intent shows up here once the spec is signed off.'), err)),
    rows.length ? section('Started from tickets', rows, '') : null,
  ];
}

// ---- my work: what waits for me and what my agents are doing, in every repository

async function mineView() {
  const [list, mine] = await Promise.all([loadRepos(true), me.kind === 'human' ? call('GET', '/v1/tokens').catch(() => ({ tokens: [] })) : { tokens: [] }]);
  const names = new Set([me.name, ...mine.tokens.filter((t) => t.issuedBy === me.name).map((t) => t.name)]);
  const open = await Promise.all(list.map(async (r) => (r.error ? [] : (await call('GET', '/v1/intents?status=open', undefined, r.key).catch(() => ({ intents: [] }))).intents.map((i) => ({ ...i, at: r.key })))));
  const intents = open.flat();
  const decide = list.flatMap((r) => r.waiting.filter(mineToDecide).map((a) => waitRow(a, r.key)));
  const LIVE = ['working', 'queued', 'verifying', 'landing', 'awaiting-approval', 'conflict', 'failed'];
  const agents = intents.flatMap((i) => i.attempts.filter((a) => names.has(a.agent) && a.agent !== me.name && LIVE.includes(a.status)).map((a) => row({
    href: hp(`/attempt/${a.id}`, i.at), status: a.status, title: i.title, id: a.id,
    meta: [repoTag(i.at), a.agent, a.model ? ` · ${a.model}` : ''], note: a.reason, right: pill(a.status),
  })));
  const filed = intents.filter((i) => names.has(i.by)).map((i) => intentRow(i, i.at));
  const fromTickets = await ticketsPart(null, intents, mineView);
  drawSide(list, 'mine');
  render(
    h('div.page-head', {}, h('h1', {}, 'My work'), h('p.sub', {}, list.length > 1 ? `Across ${list.length} repositories.` : `In ${list[0]?.key ?? me.repo}.`)),
    h('div.stats', {}, stat(decide.length, 'need your decision', 'hot'), stat(agents.length, 'by your agents, in progress'), stat(filed.length, 'open intents you filed'),
      stat(list.reduce((n, r) => n + r.queue.length, 0), 'in the queues')),
    section('Needs your decision', decide, 'Nothing is waiting for you.'),
    fromTickets,
    section('Your agents', agents, 'None of your agents has work in progress.'),
    section('Intents you filed', filed, 'You have no open intents.'),
    list.length > 1 ? section('Repositories', list.map((r) => row({
      href: hp('/', r.key), status: r.error ? 'conflict' : 'open', title: r.key,
      meta: r.error ? (r.error === 'starting' ? 'Its worker is starting.' : r.error) : `${r.waiting.length} waiting for a person · ${r.queue.length} in the queue`,
    })), 'No repositories.') : null,
  );
}

// ---- a repository: overview, intents, activity

async function overviewView() {
  const [q, intents, log, list] = await Promise.all([call('GET', '/v1/queue'), call('GET', '/v1/intents?status=open'), call('GET', '/v1/log?limit=8'), loadRepos()]);
  const fromTickets = await ticketsPart(repo ?? repos[0], intents.intents, overviewView);
  drawSide(list, `repo:${repo ?? repos[0]}`);
  render(
    repoHead('overview'),
    h('div.stats', {}, stat(q.waiting.length, 'waiting for a person', 'hot'), stat(q.queue.length, 'in the queue'), stat(intents.intents.length, 'open intents')),
    section('Waiting for a person', q.waiting.map((a) => waitRow(a)), 'Nothing to review.'),
    section('In the queue', q.queue.map((a) => waitRow(a)), q.busy ? 'Working.' : 'The queue is empty.'),
    fromTickets,
    section('Open intents', intents.intents.slice(0, 8).map((i) => intentRow(i)), 'No open intents.', h('a', { href: hp('/intents') }, 'All intents')),
    section('Recent activity', log.log.map(logRow), 'Nothing yet.', h('a', { href: hp('/log') }, 'All activity')),
  );
}

let intentFilter = 'open';
async function intentsView() {
  const [{ intents }, list] = await Promise.all([call('GET', `/v1/intents${intentFilter === 'all' ? '' : `?status=${intentFilter}`}`), loadRepos()]);
  drawSide(list, `repo:${repo ?? repos[0]}`);
  const chip = (key, label) => h('button.chip' + (intentFilter === key ? '.on' : ''), { type: 'button', onclick: () => { intentFilter = key; route(); } }, label);
  render(
    repoHead('intents'),
    h('div.filters', {}, chip('open', 'Open'), chip('merged', 'Merged'), chip('abandoned', 'Abandoned'), chip('all', 'All')),
    section(intentFilter === 'all' ? 'Intents' : `${intentFilter[0].toUpperCase()}${intentFilter.slice(1)} intents`, intents.map((i) => intentRow(i)), 'None.'),
  );
}

const logRow = (e) => h(e.attempt ? 'a.item.slim' : 'div.item.slim', e.attempt ? { href: hp(`/attempt/${e.attempt}`) } : {},
  h('span.when', {}, ago(e.at)), h('div.item-main', {}, e.text));

async function logView() {
  const [{ log }, list] = await Promise.all([call('GET', '/v1/log?limit=200'), loadRepos()]);
  drawSide(list, `repo:${repo ?? repos[0]}`);
  render(repoHead('log'), section('Activity', log.map(logRow), 'Nothing yet.'));
}

// ---- tokens: agents' tokens you issued (paste one into a remote agent's secret settings), and your own.
// With several repositories a token is for all of them or for some: the list can be narrowed to one.

async function tokensView(fresh) {
  const [{ tokens }, list] = await Promise.all([call('GET', '/v1/tokens'), loadRepos()]);
  const scope = multi() ? repo : null;
  drawSide(list, scope ? `repo:${scope}` : 'tokens');
  const err = h('p.error');
  const f = {
    name: h('input', { name: 'name', required: true, placeholder: 'e.g. claude-cloud', autocomplete: 'off' }),
    paths: h('input', { name: 'paths', placeholder: 'all paths, or e.g. src/**, docs/**' }),
    maxLines: h('input', { name: 'maxLines', type: 'number', min: 1, placeholder: 'no limit' }),
    days: h('input', { name: 'days', type: 'number', min: 1, max: 365, value: 30 }),
  };
  const boxes = repos.map((key) => h('input', { type: 'checkbox', value: key, checked: scope === key }));
  const issue = async (ev) => {
    ev.preventDefault();
    try {
      const only = boxes.filter((b) => b.checked).map((b) => b.value);
      const t = await call('POST', '/v1/tokens', { name: f.name.value.trim(), paths: f.paths.value, maxLines: f.maxLines.value || null, days: Number(f.days.value), repos: only.length && only.length < repos.length ? only : null });
      await tokensView(t);
    } catch (e) { err.textContent = e.message; }
  };
  const revoke = (t) => async (ev) => {
    if (!confirm(`Revoke ${t.name}'s token ${t.id}? Whatever uses it stops working at once.`)) return;
    ev.target.disabled = true;
    try { await call('POST', `/v1/tokens/${t.id}/revoke`, {}); await tokensView(); } catch (e) { err.textContent = e.message; ev.target.disabled = false; }
  };
  const shown = tokens.filter((t) => !scope || !t.repos || t.repos.includes(scope));
  const soon = (t) => t.expiresAt && t.expiresAt - Date.now() < 7 * 86400_000;
  const tokenRow = (t) => h('tr', {},
    h('td', {}, h('div.title', {}, t.name), t.label ? h('div.meta', {}, t.label) : null),
    h('td', {}, h('span.kind.k-' + (t.owner ? 'owner' : t.kind), {}, t.owner ? 'owner' : t.kind === 'human' ? 'person' : 'agent')),
    multi() ? h('td', {}, t.repos ? t.repos.map((r) => h('span.tag', { title: r }, r.split('/').pop())) : h('span.meta', {}, 'all')) : null,
    h('td', {}, h('span.meta', {}, [t.paths ? t.paths.join(', ') : 'all paths', t.maxLines ? ` · ${t.maxLines} lines` : '', t.scopes?.length ? ` · ${t.scopes.join(', ')}` : ''].join(''))),
    h('td', {}, h('span.meta', {}, t.issuedBy ?? 'server')),
    h('td', {}, h('span' + (soon(t) ? '.warn-text' : '.meta'), {}, t.expiresAt ? new Date(t.expiresAt).toLocaleDateString() : 'never')),
    h('td.end', {}, h('button.danger.small', { type: 'button', onclick: revoke(t) }, 'Revoke')));
  const form = h('details.box.new', { open: !!err.textContent },
    h('summary', {}, icon('plus'), 'New token for a remote agent'),
    h('form.form', { onsubmit: issue },
      h('label', {}, h('span', {}, 'Agent name'), f.name),
      h('label', {}, h('span', {}, 'Days until it expires'), f.days),
      h('label', {}, h('span', {}, 'Paths it may change'), f.paths),
      h('label', {}, h('span', {}, 'Max lines per change'), f.maxLines),
      multi() ? h('fieldset.wide', {}, h('legend', {}, 'Repositories it may work in'),
        h('div.checks', {}, repos.map((key, n) => h('label.check-label', {}, boxes[n], key))),
        h('p.note', {}, 'None ticked: every repository on this server, including ones added later.')) : null,
      h('div.wide.form-end', {}, h('button.primary', { type: 'submit' }, 'Issue token'), err)));
  render(
    scope ? repoHead('tokens') : h('div.page-head', {}, h('h1', {}, 'Tokens'),
      h('p.sub', {}, me.owner ? 'Every token on this server.' : 'Your own tokens and the ones you issued for your agents.')),
    multi() ? h('div.filters', {},
      h('a.chip' + (scope ? '' : '.on'), { href: '#/tokens' }, 'All repositories'),
      repos.map((key) => h('a.chip' + (scope === key ? '.on' : ''), { href: hp('/tokens', key) }, key.split('/').pop()))) : null,
    fresh ? h('div.box.fresh', {},
      h('h2', {}, `Token for ${fresh.name}`),
      h('p', {}, 'Shown once. Paste it into the remote agent\'s secret or credential form, with the server address:'),
      h('pre.secret', {}, `DOCKET_URL=${location.origin}\nDOCKET_TOKEN=${fresh.token}${fresh.repos?.length === 1 ? `\nDOCKET_REPOSITORY=${fresh.repos[0]}` : ''}`),
      h('p.note', {}, `Expires ${new Date(fresh.expiresAt).toLocaleDateString()}. An agent on your own computer does not need this: run docket login ${location.origin} --agent <name> there.`)) : null,
    form,
    h('section.box', {},
      h('header.box-head', {}, h('h2', {}, scope ? `Tokens that work in ${scope}` : 'Tokens'), h('span.count', {}, String(shown.length))),
      shown.length ? h('div.table-wrap', {}, h('table.tokens', {},
        h('thead', {}, h('tr', {}, ['Name', 'Kind', multi() ? 'Repositories' : null, 'Limits', 'Issued by', 'Expires', ''].filter((x) => x !== null).map((x) => h('th', {}, x)))),
        h('tbody', {}, shown.map(tokenRow)))) : h('p.empty', {}, 'No tokens.')),
  );
}

// ---- an intent

async function intentView(id) {
  const i = await call('GET', `/v1/intents/${id}`);
  drawSide(await loadRepos(), `repo:${repo ?? repos[0]}`);
  render(
    repoHead('intents'),
    h('div.row.head', {}, h('h1', {}, i.title), pill(i.status)),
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
  drawSide(await loadRepos(), `repo:${repo ?? repos[0]}`);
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
    repoHead('intents'),
    h('div.row.head', {}, h('h1', {}, intent.title), pill(a.status)),
    h('p.sub', {}, 'Attempt ', h('span.id', {}, a.id), ` · started ${ago(a.createdAt)} · `, h('a', { href: hp(`/intent/${a.intent}`) }, `intent ${a.intent}`)),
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
  document.body.classList.toggle('signed-in', !!me);
  if (!me) return loginView();
  // #/r/<owner>/<name>/... is a page of that repository.
  repo = null;
  if (multi() && (m = hash.match(/^\/r\/([^/]+\/[^/]+)(\/.*)?$/))) { repo = repos.find((r) => r.toLowerCase() === m[1].toLowerCase()) ?? m[1]; hash = m[2] || '/'; }
  try {
    if ((m = hash.match(/^\/cli-auth\?(.*)$/))) return await cliAuthView(m[1]);
    if (hash === '/tokens') return await tokensView();
    if (hash === '/mine' || (multi() && !repo)) return await mineView();
    if ((m = hash.match(/^\/attempt\/([0-9a-f]{6})$/))) await attemptView(m[1]);
    else if ((m = hash.match(/^\/intent\/([0-9a-f]{6})$/))) await intentView(m[1]);
    else if (hash === '/intents') await intentsView();
    else if (hash === '/log') await logView();
    else await overviewView();
  } catch (e) {
    if (me) render(h('p.error', {}, e.message), h('p', {}, h('a', { href: '#/mine' }, '← My work')));
  }
}

let listening = false;
async function listen() {
  if (listening) return;
  listening = true;
  const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  // Don't redraw pages with forms or a token shown once, or under someone typing.
  const still = () => /^#\/(r\/[^/]+\/[^/]+\/)?(tokens|cli-auth)/.test(location.hash) || (document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName));
  // The page being looked at spans repositories: there is no one stream to wait on.
  const wide = () => multi() && !repo;
  while (me) {
    try {
      if (wide()) {
        await pause(15000);
        if (me && wide() && !still()) route();
        continue;
      }
      const at = repo;
      const k = at ?? '';
      if (seqs[k] === undefined) seqs[k] = (await call('GET', '/v1/events?wait=0', undefined, at)).seq;
      const r = await call('GET', `/v1/events?after=${seqs[k]}&wait=25`, undefined, at);
      seqs[k] = r.seq;
      if (r.events.length > 0) { seen.at = 0; if (at === repo && !still()) route(); }
    } catch { await pause(5000); }
  }
  listening = false;
}

async function start() {
  $('#nav').hidden = false;
  $('#me').textContent = me.name;
  $('#role').textContent = me.owner ? 'owner' : me.kind === 'human' ? '' : me.kind;
  $('#role').hidden = !$('#role').textContent;
  repos = me.repos ?? [];
  await route();
  listen();
}

$('#logout').addEventListener('click', async () => {
  await call('POST', '/v1/session/end', {}).catch(() => {});
  me = null;
  $('#nav').hidden = true;
  document.body.classList.remove('signed-in');
  loginView();
});
window.addEventListener('hashchange', route);

(async () => {
  try { me = await call('GET', '/v1/whoami'); start(); } catch { if (!me) route(); }
})();
