import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Identities the server issues. Agents and humans each get a named token; only its hash is stored. An agent token can be
// scoped to paths and a maximum change size, and is enforced when its work reaches the merge queue. Only humans approve
// and revert. An owner is a human who may also approve their own work (recorded as such), so that a repository with a
// single maintainer can still change its protected paths through the queue. No self-asserted git user.email anywhere.
const file = (dataDir) => join(dataDir, 'tokens.json');
const hash = (t) => createHash('sha256').update(String(t)).digest('hex');
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function listTokens(dataDir) {
  let tokens;
  try { tokens = JSON.parse(readFileSync(file(dataDir), 'utf8')).tokens; } catch { return []; }
  return tokens.map((t) => ({ ...t, id: t.id ?? t.hash.slice(0, 8) }));
}

const live = (t, now = Date.now()) => !t.expiresAt || t.expiresAt > now;
const identityOf = (t) => ({ name: t.name, kind: t.kind, owner: !!t.owner, scopes: t.scopes ?? [], paths: t.paths, maxLines: t.maxLines, repos: t.repos ?? null, tokenId: t.id, issuedBy: t.issuedBy ?? null, email: t.email ?? null, roles: t.roles ?? [], groups: t.groups ?? [] });
const DAY = 86_400_000;
/** A token's repositories: null for every repository the server manages, else a non-empty list of owner/name keys. */
function checkRepos(repos) {
  if (repos === null || repos === undefined) return;
  if (!Array.isArray(repos) || !repos.length || repos.some((r) => typeof r !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(r))) throw new Error('repos must be a non-empty list of owner/name');
}

function save(dataDir, tokens) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${file(dataDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ tokens }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file(dataDir));
}

export function addToken(dataDir, { name, kind, paths = null, maxLines = null, repos = null, owner = false, now = Date.now() }) {
  if (!NAME.test(name ?? '')) throw new Error(`"${name}" is not a usable name: letters, digits, dot, dash, underscore`);
  if (!['agent', 'human'].includes(kind)) throw new Error('kind is agent or human');
  if (paths && (!Array.isArray(paths) || !paths.length)) throw new Error('paths must be a non-empty list of globs');
  if (maxLines !== null && !(Number(maxLines) > 0)) throw new Error('maxLines must be a positive number');
  if (owner && kind !== 'human') throw new Error('only a human can be an owner');
  checkRepos(repos);
  const token = `dk_${randomBytes(24).toString('base64url')}`;
  const tokens = listTokens(dataDir).filter((t) => t.name !== name);
  tokens.push({ id: randomBytes(4).toString('hex'), name, kind, owner: !!owner, hash: hash(token), paths: paths ?? null, maxLines: maxLines === null ? null : Number(maxLines), ...(repos ? { repos } : {}), createdAt: now, issuedBy: 'server' });
  save(dataDir, tokens);
  return { name, kind, owner: !!owner, token };
}

/**
 * Issue a token on someone's behalf, from the page or the CLI sign-in: never replaces another token, always expires,
 * and records who issued it. An agent name belongs to whoever first issued it (owners may issue for any agent).
 */
export function checkGrant(dataDir, { name, kind, paths = null, maxLines = null, repos = null, days = 30, issuedBy, issuerIsOwner = false, now = Date.now() }) {
  if (!NAME.test(name ?? '')) throw new Error(`"${name}" is not a usable name: letters, digits, dot, dash, underscore`);
  if (!['agent', 'human'].includes(kind)) throw new Error('kind is agent or human');
  if (paths && (!Array.isArray(paths) || !paths.length)) throw new Error('paths must be a non-empty list of globs');
  if (maxLines !== null && !(Number(maxLines) > 0)) throw new Error('maxLines must be a positive number');
  if (!(Number(days) > 0 && Number(days) <= 365)) throw new Error('a token lasts between 1 and 365 days');
  checkRepos(repos);
  const same = listTokens(dataDir).filter((t) => live(t, now)).filter((t) => t.name === name);
  if (same.some((t) => t.kind !== kind)) throw new Error(`${name} is already used by ${same[0].kind === 'agent' ? 'an agent' : 'a person'}`);
  if (kind === 'agent' && !issuerIsOwner && same.some((t) => t.issuedBy !== issuedBy)) throw new Error(`the agent ${name} belongs to ${same[0].issuedBy}: pick another name`);
}

export function issueToken(dataDir, { name, kind, owner = false, paths = null, maxLines = null, repos = null, days = 30, issuedBy, issuerIsOwner = false, label = '', email = null, roles = [], groups = [], now = Date.now() }) {
  checkGrant(dataDir, { name, kind, paths, maxLines, repos, days, issuedBy, issuerIsOwner, now });
  const token = `dk_${randomBytes(24).toString('base64url')}`;
  const entry = {
    id: randomBytes(4).toString('hex'), name, kind, owner: !!owner && kind === 'human', hash: hash(token), paths: paths ?? null,
    maxLines: maxLines === null ? null : Number(maxLines), createdAt: now, expiresAt: now + Math.round(Number(days) * DAY), issuedBy, label: String(label).slice(0, 100), email,
    ...(kind === 'human' ? { roles, groups } : {}), ...(repos ? { repos } : {}),
  };
  save(dataDir, [...listTokens(dataDir), entry]);
  const { hash: _h, ...shown } = entry;
  return { ...shown, token };
}

/** Revoke one token by id. Returns the token's record (without its hash), or null. */
export function revokeToken(dataDir, id) {
  const tokens = listTokens(dataDir);
  const t = tokens.find((x) => x.id === id);
  if (!t) return null;
  save(dataDir, tokens.filter((x) => x.id !== id));
  const { hash: _h, ...shown } = t;
  return shown;
}

/** Drop expired tokens from the file (they are already refused). */
export function pruneTokens(dataDir, now = Date.now()) {
  const tokens = listTokens(dataDir);
  const kept = tokens.filter((t) => live(t, now));
  if (kept.length !== tokens.length) save(dataDir, kept);
  return tokens.length - kept.length;
}

/** Make a human an owner, or stop them being one, keeping their token. */
export function setOwner(dataDir, name, owner) {
  const tokens = listTokens(dataDir);
  const t = tokens.find((x) => x.name === name);
  if (!t) throw new Error(`no token called ${name}`);
  if (owner && t.kind !== 'human') throw new Error(`${name} is an ${t.kind}: only a human can be an owner`);
  t.owner = !!owner;
  save(dataDir, tokens);
  return { name, kind: t.kind, owner: t.owner };
}

/** What an agent's tokens may do beyond its own work. The one scope today: approve-for, approving on a person's behalf. */
export const SCOPES = ['approve-for'];

/** Grant or withdraw a scope on every token an agent holds now. A token issued later starts without it. */
export function setScope(dataDir, name, scope, on = true) {
  if (!SCOPES.includes(scope)) throw new Error(`no scope called ${scope}: ${SCOPES.join(', ')}`);
  const tokens = listTokens(dataDir);
  const mine = tokens.filter((x) => x.name === name);
  if (!mine.length) throw new Error(`no token called ${name}`);
  if (mine.some((t) => t.kind !== 'agent')) throw new Error(`${name} is a person: scopes are for agents, people approve as themselves`);
  for (const t of mine) t.scopes = on ? [...new Set([...(t.scopes ?? []), scope])] : (t.scopes ?? []).filter((x) => x !== scope);
  save(dataDir, tokens);
  return { name, scopes: mine[0].scopes };
}

export function removeToken(dataDir, name) {
  const tokens = listTokens(dataDir);
  const kept = tokens.filter((t) => t.name !== name);
  save(dataDir, kept);
  return tokens.length - kept.length;
}

export const tokenHash = hash;

/** The identity whose token has this hash, if that token still exists (sessions die with their token). */
export function identifyHash(dataDir, h) {
  const t = listTokens(dataDir).find((x) => x.hash === h && live(x));
  return t ? identityOf(t) : null;
}

/** The identity behind a token: { name, kind, paths, maxLines } or null. */
export function identify(dataDir, token) {
  if (!token || !String(token).startsWith('dk_')) return null;
  const h = Buffer.from(hash(token));
  const t = listTokens(dataDir).find((x) => timingSafeEqual(Buffer.from(x.hash), h));
  return t && live(t) ? identityOf(t) : null;
}
