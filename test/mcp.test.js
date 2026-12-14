import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from './helpers.js';
import { main } from '../src/cli.js';

// fileURLToPath, not .pathname: a path with a space would stay percent-encoded and the child would not start.
const BIN = fileURLToPath(new URL('../bin/docket.js', import.meta.url));

/** Talk to `docket mcp` over stdio, the way an agent host does. */
function mcp(env) {
  const child = spawn(process.execPath, [BIN, 'mcp'], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, n));
      buf = buf.slice(n + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  // If the server dies, fail every pending call instead of waiting forever.
  let exited = null;
  child.on('exit', (code, signal) => {
    exited = new Error(`docket mcp exited (${signal ?? code}) before answering`);
    for (const done of waiting.values()) done(null);
  });
  let id = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    if (exited) return reject(exited);
    const k = ++id;
    waiting.set(k, (msg) => (msg ? resolve(msg) : reject(exited)));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: k, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const r = await call('tools/call', { name, arguments: args });
    const text = r.result.content[0].text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return { call, tool, notify: (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'), close: () => child.stdin.end() };
}

test('an agent lands a change through the MCP server alone', async () => {
  const t = await setup();
  const m = mcp({ DOCKET_URL: t.server.url, DOCKET_TOKEN: t.tokens.bot, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'cfg-')) });
  try {
    const init = await m.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.serverInfo.name, 'docket');
    assert.match(init.result.instructions, /docket_start_attempt/);
    m.notify('notifications/initialized');
    const { result } = await m.call('tools/list');
    assert.ok(result.tools.some((x) => x.name === 'docket_submit'));
    assert.equal((await m.call('nope/nope')).error.code, -32601);

    assert.equal((await m.tool('docket_whoami', {})).name, 'bot');
    const i = await m.tool('docket_file_intent', { title: 'Via MCP', paths: ['src/**'] });
    assert.equal((await m.tool('docket_list_intents', {}))[0].id, i.id);
    const a = await m.tool('docket_start_attempt', { intent: i.id, model: 'mcp-model' });
    t.work(a, { 'src/app.txt': 'from mcp\n' });
    const submitted = m.tool('docket_submit', { attempt: a.id, notes: 'done', timeoutSec: 60 });
    await new Promise((r) => setTimeout(r, 300));
    await t.server.drain();
    const s = await submitted;
    assert.equal(s.status, 'merged', s.reason);
    await assert.rejects(m.tool('docket_abandon', { id: a.id }), /merged/);
  } finally { m.close(); await t.done(); }
});

test('the CLI: tokens on the server side, login and the work loop on the client side', async () => {
  const t = await setup();
  const lines = [];
  const out = (s) => lines.push(s);
  const env = process.env;
  process.env = { ...env, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'cfg-')) };
  try {
    assert.equal(await main(['token', 'add', 'carla', '--human', '--data', t.dataDir, '--json'], { out }), 0);
    const { token } = JSON.parse(lines.pop());
    assert.match(token, /^dk_/);
    assert.equal(await main(['token', 'add', 'x', '--data', t.dataDir], { out, err: out }), 1, 'kind is required');
    assert.equal(await main(['login', t.server.url, token], { out }), 0);
    assert.match(lines.pop(), /as carla \(human\)/);
    assert.equal(await main(['file', 'From', 'the', 'CLI', '--json'], { out }), 0);
    const i = JSON.parse(lines.pop());
    assert.equal(i.title, 'From the CLI');
    assert.equal(await main(['start', i.id, '--json'], { out }), 0);
    const a = JSON.parse(lines.pop());
    t.work(a, { 'secure/keys.txt': 'cli\n' });
    assert.equal(await main(['submit', a.id], { out }), 0);
    await t.server.drain();
    lines.length = 0;
    assert.equal(await main(['show', a.id], { out }), 0);
    assert.match(lines.join('\n'), /awaiting-approval/);
    assert.equal(await main(['queue'], { out }), 0);
    assert.match(lines.join('\n'), /waiting for a person/);
    assert.equal(await main(['log'], { out }), 0);
    assert.match(lines.join('\n'), /passed its checks and needs a person/);
    assert.equal(await main(['token', 'owner', 'carla', '--data', t.dataDir], { out }), 0);
    assert.match(lines.pop(), /carla is an owner/);
    assert.equal(await main(['whoami'], { out }), 0);
    assert.match(lines.pop(), /carla \(owner\)/, 'the same token works, now as an owner');
    assert.equal(await main(['token', 'owner', 'x', '--data', t.dataDir], { out, err: out }), 1);
    assert.equal(await main(['token', 'ls', '--data', t.dataDir, '--json'], { out }), 0);
    assert.ok(!lines.pop().includes('hash'), 'token ls never prints hashes');
  } finally { process.env = env; await t.done(); }
});

test('the CLI switches to an attempt branch, and refuses to submit from the wrong branch or unpushed work', async () => {
  const t = await setup();
  const { setOwner } = await import('../src/auth.js');
  setOwner(t.dataDir, 'ana', true);
  const lines = [];
  const out = (s) => lines.push(s);
  const env = process.env;
  const cwd = process.cwd();
  process.env = { ...env, DOCKET_URL: t.server.url, DOCKET_TOKEN: t.tokens.ana, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  const { sh } = await import('./helpers.js');
  const { writeFileSync } = await import('node:fs');
  try {
    const clone = join(t.root, 'mine');
    sh(['clone', '-q', t.remote, clone], t.root);
    process.chdir(clone);
    const ana = t.as('ana');
    const old = await ana.start((await ana.file({ title: 'Old one' })).id);
    const i = await ana.file({ title: 'Touch secure' });
    assert.equal(await main(['start', i.id, '--switch', '--json'], { out }), 0);
    const a = JSON.parse(lines.pop());
    assert.equal(sh(['rev-parse', '--abbrev-ref', 'HEAD'], clone), a.branch);
    writeFileSync(join(clone, 'secure/keys.txt'), 'new\n');
    sh(['commit', '-qam', 'change'], clone);
    assert.equal(await main(['submit', a.id], { out, err: out }), 1);
    assert.match(lines.pop(), /not pushed/);
    sh(['push', '-q', 'origin', a.branch], clone);
    assert.equal(await main(['switch', old.id], { out }), 0);
    assert.equal(await main(['submit', a.id], { out, err: out }), 1);
    assert.match(lines.pop(), new RegExp(`you are on ${old.branch}`));
    assert.equal(await main(['switch', a.id], { out }), 0);
    assert.equal(await main(['submit', a.id], { out }), 0);
    await t.server.drain();
    const s = await ana.attempt(a.id);
    assert.equal(s.status, 'awaiting-approval');
    assert.match(s.next[0], /you are an owner: docket approve/);
    assert.match((await t.as('bot').attempt(a.id)).next[0], /a person has to approve/);
  } finally { process.chdir(cwd); process.env = env; await t.done(); }
});
