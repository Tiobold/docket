import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Running as a GitHub App instead of with a personal token. The server signs a short JWT with the App's private key,
// asks GitHub for an installation token limited to the one repository it manages and to the permissions it needs, and
// renews it before it expires (installation tokens last an hour). Everything else keeps reading DOCKET_GIT_TOKEN: the
// server puts the current installation token there, so git's credential helper and the GitHub API calls use it, and
// checks still never see it (they run with an environment of their own).
//
// DOCKET_GITHUB_APP_ID              the App's ID or client ID
// DOCKET_GITHUB_APP_PRIVATE_KEY_FILE  path to the App's private key (PEM). Keep it readable by the server's user only.
// DOCKET_GITHUB_APP_PERMISSIONS     optional, e.g. "contents:write,pull_requests:write,checks:read,statuses:read"
//
// The server also commits as the App: see appIdentity. DOCKET_GIT_COMMITTER_NAME and DOCKET_GIT_COMMITTER_EMAIL, both
// set, override that identity, with or without an App.

export const DEFAULT_PERMISSIONS = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' };
const RENEW_BEFORE_MS = 15 * 60 * 1000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** A JWT GitHub accepts from the App: RS256, issued a minute ago against clock drift, valid nine minutes. */
export function appJwt({ appId, key, now = Date.now() }) {
  const iat = Math.floor(now / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 600, iss: String(appId) }));
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), key);
  return `${head}.${body}.${b64url(sig)}`;
}

export function parsePermissions(text) {
  if (!text) return { ...DEFAULT_PERMISSIONS };
  const out = {};
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, level] = part.split(':').map((s) => s.trim());
    if (!/^[a-z_]+$/.test(name ?? '') || !['read', 'write'].includes(level)) throw new Error(`DOCKET_GITHUB_APP_PERMISSIONS: "${part}" should look like contents:write`);
    out[name] = level;
  }
  return out;
}

/** The App settings from the environment, or null when the server runs with a plain token. */
export function appConfigFromEnv(env = process.env) {
  const appId = env.DOCKET_GITHUB_APP_ID;
  const keyFile = env.DOCKET_GITHUB_APP_PRIVATE_KEY_FILE;
  if (!appId && !keyFile) return null;
  if (!appId || !keyFile) throw new Error('a GitHub App needs both DOCKET_GITHUB_APP_ID and DOCKET_GITHUB_APP_PRIVATE_KEY_FILE');
  if (env.DOCKET_GIT_TOKEN) throw new Error('set either DOCKET_GIT_TOKEN or the GitHub App (DOCKET_GITHUB_APP_ID), not both');
  let key;
  try { key = createPrivateKey(readFileSync(keyFile, 'utf8')); } catch (e) {
    throw new Error(`cannot read the GitHub App private key at DOCKET_GITHUB_APP_PRIVATE_KEY_FILE: ${e.code ?? e.message}`);
  }
  return { appId, key, permissions: parsePermissions(env.DOCKET_GITHUB_APP_PERMISSIONS) };
}

async function call(path, { method = 'GET', jwt, body }) {
  const base = (process.env.DOCKET_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const res = await fetch(base + path, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'docket' },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = text.slice(0, 300);
    try { message = JSON.parse(text).message ?? message; } catch { /* not JSON */ }
    throw new Error(`GitHub answered ${res.status} on ${method} ${path}: ${message}`);
  }
  return res.json();
}

/**
 * Installation tokens for one repository. token() returns a token valid for at least 15 more minutes, asking GitHub for
 * a new one when needed; concurrent callers share one request.
 */
export function githubApp({ appId, key, permissions = DEFAULT_PERMISSIONS, repo, now = () => Date.now() }) {
  const [owner, name] = (repo ?? '').split('/');
  if (!owner || !name) throw new Error('a GitHub App needs the repository as owner/name (from the remote URL, or DOCKET_GITHUB_REPO)');
  let installation = null;
  let current = null; // { token, expiresAt }
  let pending = null;

  async function mint() {
    const jwt = appJwt({ appId, key, now: now() });
    if (!installation) {
      try { installation = (await call(`/repos/${owner}/${name}/installation`, { jwt })).id; } catch (e) {
        throw new Error(`the GitHub App is not installed on ${owner}/${name}, or cannot see it (${e.message})`);
      }
    }
    const t = await call(`/app/installations/${installation}/access_tokens`, { method: 'POST', jwt, body: { repositories: [name], permissions } });
    current = { token: t.token, expiresAt: Date.parse(t.expires_at) };
    return current.token;
  }

  return {
    async token() {
      if (current && current.expiresAt - now() > RENEW_BEFORE_MS) return current.token;
      pending ??= mint().finally(() => { pending = null; });
      return pending;
    },
    expiresAt: () => current?.expiresAt ?? null,
  };
}

/**
 * The git identity GitHub shows as the App itself: `<slug>[bot]` with the bot user's noreply address, so the commits the
 * server makes read "committed by <slug>[bot]" and link to the App rather than to an unknown "docket server".
 */
export async function appIdentity({ appId, key, now = Date.now() }) {
  const { slug } = await call('/app', { jwt: appJwt({ appId, key, now }) });
  const login = `${slug}[bot]`;
  const { id } = await call(`/users/${encodeURIComponent(login)}`, {});
  return { name: login, email: `${id}+${login}@users.noreply.github.com` };
}
