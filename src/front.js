import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocketError } from './engine.js';
import { makeAccounts } from './accounts.js';
import { ticketHookFromEnv } from './tickets.js';
import { oidcConfigFromEnv } from './oidc.js';
import { send } from './http.js';
import { repoKey, KEY } from './repokey.js';
import { readConfig, describe, keepAliveFromEnv, staticFile } from './server.js';
import { NAME } from './name.js';

// docket serve <git-url> <git-url>...: one server for several repositories.
//
// This process is the front: it answers on the public port, signs people in, holds the tokens, serves the page, and
// passes each request about a repository (/r/<owner>/<name>/v1/...) to that repository's worker. A worker is an
// ordinary `docket serve` for one repository, started here as a child process: its own mirror, queue and checks, its
// own GitHub App token limited to that repository, listening on this machine only and answering nobody but the front.
// So each repository still has exactly one process writing to it, a long check in one does not hold up another, and a
// worker that dies is started again without the others noticing.
//
//   <data>/tokens.json, people.json        shared: one sign-in and one set of tokens for the whole server
//   <data>/repos/<owner>__<name>/          one per repository: repo.git (the mirror) and server.json

const BIN = fileURLToPath(new URL('../bin/docket.js', import.meta.url));
const READY = '@@worker-ready ';

/** The repositories to serve, each with its key and its own data directory. */
export function planRepos({ dataDir, urls }) {
  const repos = urls.map((url) => {
    if (/^https?:\/\/[^/@]*:[^/@]*@/i.test(url)) throw new Error('put the token in DOCKET_GIT_TOKEN, not in the URL: URLs end up in config files and logs');
    const key = repoKey(url);
    if (!key || !KEY.test(key)) throw new Error(`cannot tell which repository ${url} is: its URL should end in <owner>/<name>`);
    return { url, key, dir: join(dataDir, 'repos', key.replace('/', '__')) };
  });
  for (const r of repos) {
    const twin = repos.find((x) => x !== r && x.key.toLowerCase() === r.key.toLowerCase());
    if (twin) throw new Error(`${r.url} and ${twin.url} are both ${r.key}: a server tells its repositories apart by owner/name`);
  }
  return repos;
}

/** Create the shared data directory, and move a mirror from the days of one repository to where its worker looks. */
function initFront({ dataDir, repos, log }) {
  mkdirSync(join(dataDir, 'repos'), { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700); // a Docker volume starts out 755: checks (another user) must not get in
  const old = readConfig(dataDir);
  if (old?.url && existsSync(join(dataDir, 'repo.git'))) {
    const mine = repos.find((r) => r.key.toLowerCase() === (repoKey(old.url) ?? '').toLowerCase());
    if (mine && !existsSync(join(mine.dir, 'repo.git'))) {
      mkdirSync(mine.dir, { recursive: true, mode: 0o700 });
      renameSync(join(dataDir, 'repo.git'), join(mine.dir, 'repo.git'));
      log(`moved ${mine.key}'s mirror to ${mine.dir}`);
    } else if (!mine) {
      log(`${old.url} is no longer served: its mirror stays in ${join(dataDir, 'repo.git')} (docket's state is in the repository itself)`);
    }
  }
  writeFileSync(join(dataDir, 'server.json'), JSON.stringify({ repos: repos.map((r) => r.url) }, null, 2) + '\n', { mode: 0o600 });
}

/** Start serving several repositories. Resolves to { url, repos, stop } once every worker has started or failed once. */
export async function startFront({
  dataDir, urls, port = 8788, host = '127.0.0.1', everyMs = 5000, now = () => Date.now(), log = () => {},
  publicUrl = process.env.DOCKET_PUBLIC_URL ?? null, oidc = oidcConfigFromEnv(),
  delegateDays = Number(process.env.DOCKET_DELEGATE_MAX_AGE_DAYS ?? 30), keepAliveSeconds = keepAliveFromEnv(), ticketHook = ticketHookFromEnv(),
  workerEnv = {}, defaultRepo = process.env.DOCKET_DEFAULT_REPO ?? null,
}) {
  if (process.env.DOCKET_GITHUB_REPO) throw new Error('DOCKET_GITHUB_REPO names one repository: unset it when serving several (each is read from its URL)');
  const repos = planRepos({ dataDir, urls });
  initFront({ dataDir, repos, log });
  const secret = randomBytes(32).toString('base64url');
  let stopped = false;

  // ---- workers
  for (const r of repos) Object.assign(r, { child: null, local: null, backoff: 1000, timer: null, started: null });
  function start(r) {
    let up;
    r.started = new Promise((ok) => { up = ok; });
    const child = spawn(process.execPath, [BIN, 'serve', r.url, '--worker'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...workerEnv, DOCKET_DATA: r.dir, DOCKET_AUTH_DATA: dataDir, DOCKET_WORKER_SECRET: secret, DOCKET_WORKER_KEY: r.key, PORT: '0', DOCKET_HOST: '127.0.0.1', DOCKET_EVERY: String(everyMs / 1000) },
    });
    r.child = child;
    const lines = (stream, each) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => { const parts = (rest + d).split('\n'); rest = parts.pop(); for (const l of parts) if (l) each(l); });
      stream.on('end', () => { if (rest) each(rest); });
    };
    lines(child.stdout, (l) => {
      if (!l.startsWith(READY)) return log(`[${r.key}] ${l}`);
      r.local = new URL(l.slice(READY.length).trim());
      r.backoff = 1000;
      log(`[${r.key}] worker ready`);
      up();
    });
    lines(child.stderr, (l) => log(`[${r.key}] ${l}`));
    child.on('error', (e) => log(`[${r.key}] could not start its worker: ${e.message}`));
    child.on('exit', (code, signal) => {
      r.child = null;
      r.local = null;
      up();
      if (stopped) return;
      log(`[${r.key}] worker stopped (${signal ?? `exit ${code}`}): starting it again in ${Math.round(r.backoff / 1000)} s`);
      r.timer = setTimeout(() => start(r), r.backoff);
      r.timer.unref?.();
      r.backoff = Math.min(r.backoff * 2, 30_000);
    });
  }

  const label = `${repos.length} repositories`;
  const keys = repos.map((r) => r.key);
  // Clients from the days of one repository name none. With a default they keep reaching the repository they always did.
  const fallback = defaultRepo ? repos.find((r) => r.key.toLowerCase() === String(defaultRepo).toLowerCase()) : null;
  if (defaultRepo && !fallback) throw new Error(`DOCKET_DEFAULT_REPO is ${defaultRepo}, which is not one of ${keys.join(', ')}`);
  const accounts = makeAccounts({ ticketHook, dataDir, oidc, publicUrl, now, log, delegateDays, emit: (type, data) => log(describe({ type, ...data })), label, repos: keys });
  const mayUse = (by, r) => !by.repos || by.repos.includes(r.key);

  /** Pass a request to a repository's worker, with who is asking, and its answer back. */
  function forward(req, res, r, path, by) {
    return new Promise((done) => {
      const headers = { 'x-docket-internal': secret, 'x-docket-identity': Buffer.from(JSON.stringify(by)).toString('base64url') };
      for (const h of ['content-type', 'content-length']) if (req.headers[h]) headers[h] = req.headers[h];
      const out = request({ hostname: r.local.hostname, port: r.local.port, method: req.method, path, headers, agent: false }, (ans) => {
        const pass = {};
        for (const h of ['content-type', 'cache-control', 'x-content-type-options']) if (ans.headers[h]) pass[h] = ans.headers[h];
        res.writeHead(ans.statusCode, pass);
        ans.pipe(res);
        ans.on('end', done);
        ans.on('error', () => { res.destroy(); done(); });
      });
      out.on('error', (e) => {
        if (!res.headersSent) send(res, 502, { error: `${r.key}'s worker did not answer (${e.code ?? e.message}): try again in a moment` });
        else res.destroy();
        done();
      });
      res.on('close', () => { if (!res.writableEnded) out.destroy(); }); // the caller gave up on a long wait
      req.pipe(out);
    });
  }

  async function api(req, res, path, search) {
    if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new DocketError(415, 'send JSON');
    if ((await accounts.open(req, res, path)) !== false) return;
    const caller = accounts.who(req);
    const { by } = caller;
    if (!by) throw new DocketError(401, `send Authorization: Bearer <token> (${NAME} token add <name> on the server)`);
    // A cookie travels with any request the browser makes, so changes made with one must come from this page.
    if (caller.cookie && req.method !== 'GET' && !accounts.sameOrigin(req)) throw new DocketError(403, 'cross-site request refused');
    if ((await accounts.account(req, res, path, caller)) !== false) return;
    if (req.method === 'GET' && path === '/v1/repos') {
      return send(res, 200, { repos: repos.filter((r) => mayUse(by, r)).map((r) => ({ key: r.key, url: r.url.replace(/^[a-z+]+:\/\/([^@/]*@)?/i, '').replace(/\.git$/, ''), up: !!r.local })) });
    }
    let named = path.match(/^\/r\/([^/]+\/[^/]+)(\/v1\/.*)$/);
    if (!named && path.startsWith('/v1/')) {
      // No repository named: a token for exactly one means that one; else the server's default, if it has one.
      // Docket's own client says it will pick (x-docket-asks-repo): the default is only for callers that cannot.
      const implied = by.repos?.length === 1 ? by.repos[0] : fallback && mayUse(by, fallback) && !req.headers['x-docket-asks-repo'] ? fallback.key : null;
      if (implied) named = [null, implied, path];
    }
    if (!named) {
      if (!path.startsWith('/v1/')) throw new DocketError(404, 'no such endpoint');
      return send(res, 400, { error: `which repository? This ${NAME} manages ${keys.join(', ')}: ask under /r/<owner>/<name>${path} (the command line does, from the clone you are in, or with --repo)`, repos: keys });
    }
    const r = repos.find((x) => x.key.toLowerCase() === named[1].toLowerCase());
    if (!r) throw new DocketError(404, `this ${NAME} does not manage ${named[1]}: it manages ${keys.join(', ')}`);
    if (!mayUse(by, r)) throw new DocketError(403, `${by.name}'s token is not for ${r.key}: it is for ${by.repos.join(', ')}`);
    if (!r.local) throw new DocketError(503, `${r.key} is starting: try again in a moment`);
    return forward(req, res, r, named[2] + search, by);
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (u.pathname === '/healthz') return send(res, 200, { ok: true, repos: Object.fromEntries(repos.map((r) => [r.key, r.local ? 'up' : 'starting'])) });
      if (u.pathname.startsWith('/v1/') || u.pathname.startsWith('/r/')) return await api(req, res, u.pathname, u.search);
      if (u.pathname.startsWith('/auth/') && req.method === 'GET') return await accounts.auth(req, res, u.pathname, u.searchParams);
      if (req.method === 'GET' && staticFile(res, u.pathname)) return;
      return send(res, 404, { error: `${NAME} speaks JSON under /v1/` });
    } catch (e) {
      const status = e instanceof DocketError ? e.status : 500;
      if (status >= 500 && status !== 503) log(`error: ${req.method} ${u.pathname}: ${e.message}`);
      if (!res.headersSent) return send(res, status, { error: e.message });
      res.destroy();
    }
  });
  server.keepAliveTimeout = keepAliveSeconds * 1000;
  server.headersTimeout = server.keepAliveTimeout + 5000;
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, ok); });
  const addr = server.address();
  const local = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  accounts.setLocal(local);

  for (const r of repos) start(r);
  await Promise.all(repos.map((r) => r.started));

  return {
    url: local,
    repos: repos.map((r) => ({ key: r.key, url: r.url, dir: r.dir, up: () => !!r.local, local: () => r.local?.origin ?? null, pid: () => r.child?.pid ?? null })),
    stop: async () => {
      stopped = true;
      for (const r of repos) clearTimeout(r.timer);
      await Promise.all(repos.filter((r) => r.child).map((r) => new Promise((ok) => { r.child.once('exit', ok); r.child.kill('SIGTERM'); })));
      await new Promise((ok) => { server.close(ok); server.closeAllConnections?.(); });
    },
  };
}
