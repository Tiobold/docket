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
  try { return JSON.parse(readFileSync(file(dataDir), 'utf8')).tokens; } catch { return []; }
}

function save(dataDir, tokens) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${file(dataDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ tokens }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file(dataDir));
}

export function addToken(dataDir, { name, kind, paths = null, maxLines = null, owner = false, now = Date.now() }) {
  if (!NAME.test(name ?? '')) throw new Error(`"${name}" is not a usable name: letters, digits, dot, dash, underscore`);
  if (!['agent', 'human'].includes(kind)) throw new Error('kind is agent or human');
  if (paths && (!Array.isArray(paths) || !paths.length)) throw new Error('paths must be a non-empty list of globs');
  if (maxLines !== null && !(Number(maxLines) > 0)) throw new Error('maxLines must be a positive number');
  if (owner && kind !== 'human') throw new Error('only a human can be an owner');
  const token = `dk_${randomBytes(24).toString('base64url')}`;
  const tokens = listTokens(dataDir).filter((t) => t.name !== name);
  tokens.push({ name, kind, owner: !!owner, hash: hash(token), paths: paths ?? null, maxLines: maxLines === null ? null : Number(maxLines), createdAt: now });
  save(dataDir, tokens);
  return { name, kind, owner: !!owner, token };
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

export function removeToken(dataDir, name) {
  const tokens = listTokens(dataDir);
  const kept = tokens.filter((t) => t.name !== name);
  save(dataDir, kept);
  return tokens.length - kept.length;
}

export const tokenHash = hash;

/** The identity whose token has this hash, if that token still exists (sessions die with their token). */
export function identifyHash(dataDir, h) {
  const t = listTokens(dataDir).find((x) => x.hash === h);
  return t ? { name: t.name, kind: t.kind, owner: !!t.owner, paths: t.paths, maxLines: t.maxLines } : null;
}

/** The identity behind a token: { name, kind, paths, maxLines } or null. */
export function identify(dataDir, token) {
  if (!token || !String(token).startsWith('dk_')) return null;
  const h = Buffer.from(hash(token));
  const t = listTokens(dataDir).find((x) => timingSafeEqual(Buffer.from(x.hash), h));
  return t ? { name: t.name, kind: t.kind, owner: !!t.owner, paths: t.paths, maxLines: t.maxLines } : null;
}
