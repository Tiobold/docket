import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { sh, POLICY } from './helpers.js';
import { startFront, planRepos } from '../src/front.js';
import { startServer } from '../src/server.js';
import { addToken } from '../src/auth.js';
import { Client } from '../src/client.js';
import { repoKey } from '../src/repokey.js';

/** A bare remote at <root>/<owner>/<name>.git whose main holds a policy and a check. */
function seedRemote(root, owner, name) {
  const remote = join(root, owner, `${name}.git`);
  mkdirSync(dirname(remote), { recursive: true });
  sh(['init', '-q', '--bare', '-b', 'main', remote], root);
  const seed = join(root, `seed-${owner}-${name}`);
  sh(['clone', '-q', remote, seed], root);
  const files = { 'docket.json': JSON.stringify(POLICY, null, 2), 'check.sh': 'if [ -f FAIL ]; then echo "boom"; exit 1; fi\necho ok\n', 'src/app.txt': `${name}\n`, 'secure/keys.txt': 'nothing here\n' };
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(seed, p)), { recursive: true }); writeFileSync(join(seed, p), c); }
  sh(['switch', '-q', '-c', 'main'], seed);
  sh(['add', '-A'], seed);
  sh(['commit', '-q', '-m', 'seed'], seed);
  sh(['push', '-q', 'origin', 'main'], seed);
  return remote;
}

async function setupMulti() {
  const root = mkdtempSync(join(tmpdir(), 'docket-multi-'));
  const alpha = seedRemote(root, 'acme', 'alpha');
  const beta = seedRemote(root, 'acme', 'beta');
  const dataDir = join(root, 'data');
  const front = await startFront({ dataDir, urls: [alpha, beta], port: 0, everyMs: 200 });
  const tokens = {
    bot: addToken(dataDir, { name: 'bot', kind: 'agent' }).token,
    alphabot: addToken(dataDir, { name: 'alphabot', kind: 'agent', repos: ['acme/alpha'] }).token,
    ana: addToken(dataDir, { name: 'ana', kind: 'human' }).token,
  };
  let n = 0;
  const clone = (remote) => { const dir = join(root, `clone-${++n}`); sh(['clone', '-q', remote, dir], root); return dir; };
  const work = (dir, attempt, changes) => {
    sh(['fetch', '-q', 'origin', attempt.branch], dir);
    sh(['switch', '-q', '-c', attempt.branch, `origin/${attempt.branch}`], dir);
    for (const [p, c] of Object.entries(changes)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); }
    sh(['add', '-A'], dir);
    sh(['commit', '-q', '-m', 'work'], dir);
    sh(['push', '-q', 'origin', attempt.branch], dir);
  };
  const as = (name, opts = {}) => new Client({ url: front.url, token: tokens[name], cwd: root, ...opts });
  const done = async () => { await front.stop(); rmSync(root, { recursive: true, force: true }); };
  return { root, alpha, beta, dataDir, front, tokens, clone, work, as, done };
}

test('keys: a repository is known by the last two parts of its URL', () => {
  assert.equal(repoKey('https://github.com/acme/alpha.git'), 'acme/alpha');
  assert.equal(repoKey('git@github.com:acme/alpha.git'), 'acme/alpha');
  assert.equal(repoKey('/srv/git/acme/alpha.git/'), 'acme/alpha');
  assert.throws(() => planRepos({ dataDir: '/x', urls: ['https://github.com/acme/alpha.git', 'git@github.com:Acme/Alpha.git'] }), /both acme\/alpha/);
  assert.throws(() => planRepos({ dataDir: '/x', urls: ['https://x:secret@github.com/acme/alpha.git', 'https://github.com/acme/beta'] }), /DOCKET_GIT_TOKEN/);
});

test('several repositories: one server, one set of tokens, and work lands in the repository it was done in', async () => {
  const t = await setupMulti();
  try {
    assert.deepEqual(t.front.repos.map((r) => [r.key, r.up()]), [['acme/alpha', true], ['acme/beta', true]]);
    const me = await t.as('bot').whoami();
    assert.deepEqual(me.repos, ['acme/alpha', 'acme/beta']);

    // Inside a clone, the command line works out the repository from its origin.
    const dir = t.clone(t.beta);
    const bot = t.as('bot', { cwd: dir });
    const i = await bot.file({ title: 'Change beta' });
    const a = await bot.start(i.id);
    t.work(dir, a, { 'src/app.txt': 'beta, changed\n' });
    await bot.submit(a.id);
    const landed = await bot.waitFor(a.id, { timeoutSec: 60 });
    assert.equal(landed.status, 'merged', landed.reason);
    assert.match(sh(['show', 'main:src/app.txt'], t.beta), /beta, changed/);
    assert.equal(sh(['show', 'main:src/app.txt'], t.alpha), 'alpha', 'the other repository is untouched');
    assert.equal(bot.repo, 'acme/beta');

    // Each repository has its own intents, queue and log.
    assert.equal((await t.as('bot', { repo: 'acme/alpha' }).intents()).length, 0);
    assert.equal((await t.as('bot', { repo: 'acme/beta' }).intents()).length, 1);
    assert.ok((await t.as('bot', { repo: 'acme/beta' }).log()).some((e) => e.type === 'merged'));

    // Outside a clone the server asks which, and names them.
    await assert.rejects(t.as('bot').intents(), /several repositories \(acme\/alpha, acme\/beta\).*--repo/);
    await assert.rejects(t.as('bot', { repo: 'acme/gamma' }).intents(), /does not manage acme\/gamma/);

    // The page's list of repositories.
    const list = await t.as('ana').call('GET', '/v1/repos');
    assert.deepEqual(list.repos.map((r) => [r.key, r.up]), [['acme/alpha', true], ['acme/beta', true]]);
  } finally { await t.done(); }
});

test('several repositories: a token may be limited to some, and a person approves in any', async () => {
  const t = await setupMulti();
  try {
    const scoped = t.as('alphabot', { repo: 'acme/beta' });
    await assert.rejects(scoped.intents(), (e) => e.status === 403 && /not for acme\/beta/.test(e.message));
    assert.deepEqual((await t.as('alphabot').call('GET', '/v1/repos')).repos.map((r) => r.key), ['acme/alpha']);
    assert.throws(() => addToken(t.dataDir, { name: 'x', kind: 'agent', repos: ['nope'] }), /owner\/name/);

    const dir = t.clone(t.alpha);
    const bot = t.as('alphabot', { cwd: dir });
    const i = await bot.file({ title: 'Rotate alpha keys' });
    const a = await bot.start(i.id);
    t.work(dir, a, { 'secure/keys.txt': 'rotated\n' });
    await bot.submit(a.id);
    assert.equal((await bot.waitFor(a.id, { timeoutSec: 60 })).status, 'awaiting-approval');
    await assert.rejects(bot.approve(a.id), /human|person|people/i);
    await t.as('ana', { repo: 'acme/alpha' }).approve(a.id);
    assert.equal((await bot.waitFor(a.id, { timeoutSec: 60 })).status, 'merged');
    assert.match(sh(['log', '-1', '--format=%B', 'main'], t.alpha), /Docket-Approved-By: ana/);
  } finally { await t.done(); }
});

test('several repositories: a worker answers only the front, and is started again if it dies', async () => {
  const t = await setupMulti();
  try {
    const w = t.front.repos[0];
    const direct = await fetch(`${w.local()}/v1/queue`, { headers: { Authorization: `Bearer ${t.tokens.ana}`, 'x-docket-identity': Buffer.from(JSON.stringify({ name: 'ana', kind: 'human', owner: true })).toString('base64url') } });
    assert.equal(direct.status, 403, 'no way in past the front');

    const was = w.pid();
    process.kill(was, 'SIGKILL');
    const alpha = t.as('bot', { repo: 'acme/alpha' });
    let back = false;
    for (let k = 0; k < 100 && !back; k++) {
      await new Promise((r) => setTimeout(r, 200));
      back = w.up() && w.pid() !== was;
    }
    assert.ok(back, 'the worker came back');
    assert.deepEqual(await alpha.intents(), []);
    assert.equal((await t.as('bot', { repo: 'acme/beta' }).queue()).queue.length, 0, 'the other repository never noticed');
    const health = await (await fetch(`${t.front.url}/healthz`)).json();
    assert.deepEqual(health, { ok: true, repos: { 'acme/alpha': 'up', 'acme/beta': 'up' } });
  } finally { await t.done(); }
});

test('one repository becomes several: the data directory is taken over, tokens and work included', async () => {
  const root = mkdtempSync(join(tmpdir(), 'docket-grow-'));
  const alpha = seedRemote(root, 'acme', 'alpha');
  const beta = seedRemote(root, 'acme', 'beta');
  const dataDir = join(root, 'data');
  const one = await startServer({ dataDir, url: alpha, port: 0, everyMs: 3600_000 });
  const token = addToken(dataDir, { name: 'bot', kind: 'agent' }).token;
  // A server for one repository also answers to its name, and to no other.
  const named = new Client({ url: one.url, token, repo: 'acme/alpha', cwd: root });
  const i = await named.file({ title: 'Filed before the move' });
  await assert.rejects(new Client({ url: one.url, token, repo: 'acme/beta', cwd: root }).intents(), /manages acme\/alpha, not acme\/beta/);
  assert.deepEqual((await named.whoami()).repos, ['acme/alpha']);
  await one.stop();

  const front = await startFront({ dataDir, urls: [alpha, beta], port: 0, everyMs: 200 });
  try {
    assert.ok(existsSync(join(dataDir, 'repos', 'acme__alpha', 'repo.git')) && !existsSync(join(dataDir, 'repo.git')), 'the mirror moved to its worker');
    const c = new Client({ url: front.url, token, repo: 'acme/alpha', cwd: root });
    assert.equal((await c.intent(i.id)).title, 'Filed before the move', 'the same token, the same intent');
    assert.deepEqual(await new Client({ url: front.url, token, repo: 'acme/beta', cwd: root }).intents(), []);
  } finally { await front.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('several repositories: a call that names none goes to the token\'s one repository, else to the default, else is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'docket-multi-'));
  const alpha = seedRemote(root, 'acme', 'alpha');
  const beta = seedRemote(root, 'acme', 'beta');
  const dataDir = join(root, 'data');
  const get = (url, token, path) => fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const file = (url, token, title) => fetch(`${url}/v1/intents`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
  await assert.rejects(startFront({ dataDir: join(root, 'other'), urls: [alpha, beta], port: 0, everyMs: 200, defaultRepo: 'acme/gamma' }), /not one of acme\/alpha, acme\/beta/);

  const plain = await startFront({ dataDir, urls: [alpha, beta], port: 0, everyMs: 200, defaultRepo: null });
  const bot = addToken(dataDir, { name: 'bot', kind: 'agent' }).token;
  const betabot = addToken(dataDir, { name: 'betabot', kind: 'agent', repos: ['acme/beta'] }).token;
  try {
    assert.equal((await get(plain.url, bot, '/v1/queue')).status, 400, 'no default: which repository?');
    assert.equal((await file(plain.url, betabot, 'For beta, by its own token')).status, 201, 'a token for one repository means that one');
  } finally { await plain.stop(); }

  const front = await startFront({ dataDir, urls: [alpha, beta], port: 0, everyMs: 200, defaultRepo: 'Acme/Alpha' });
  try {
    assert.equal((await file(front.url, bot, 'For the default')).status, 201);
    const titles = async (key) => (await (await get(front.url, bot, `/r/${key}/v1/intents`)).json()).intents.map((i) => i.title);
    assert.deepEqual(await titles('acme/alpha'), ['For the default']);
    assert.deepEqual(await titles('acme/beta'), ['For beta, by its own token']);
    assert.deepEqual((await (await get(front.url, betabot, '/v1/intents')).json()).intents.map((i) => i.title), ['For beta, by its own token'], 'its own repository wins over the default');
    // Docket's own client is asked which, so a command run in a clone of beta never lands in the default.
    const dir = join(root, 'clone-beta');
    sh(['clone', '-q', beta, dir], root);
    assert.deepEqual((await new Client({ url: front.url, token: bot, cwd: dir }).intents()).map((i) => i.title), ['For beta, by its own token']);
    await assert.rejects(new Client({ url: front.url, token: bot, cwd: root }).intents(), /manages several repositories/);
  } finally { await front.stop(); rmSync(root, { recursive: true, force: true }); }
});
