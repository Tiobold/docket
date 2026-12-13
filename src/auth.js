import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Identities the server issues. Agents and humans each get a named token; only its hash is stored. An agent token can be
// scoped to paths and a maximum change size, and is enforced when its work reaches the merge queue. Only humans approve
// and revert. No self-asserted git user.email anywhere.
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

export function addToken(dataDir, { name, kind, paths = null, maxLines = null, now = Date.now() }) {
  if (!NAME.test(name ?? '')) throw new Error(`"${name}" is not a usable name: letters, digits, dot, dash, underscore`);
  if (!['agent', 'human'].includes(kind)) throw new Error('kind is agent or human');
  if (paths && (!Array.isArray(paths) || !paths.length)) throw new Error('paths must be a non-empty list of globs');
  if (maxLines !== null && !(Number(maxLines) > 0)) throw new Error('maxLines must be a positive number');
  const token = `dk_${randomBytes(24).toString('base64url')}`;
  const tokens = listTokens(dataDir).filter((t) => t.name !== name);
  tokens.push({ name, kind, hash: hash(token), paths: paths ?? null, maxLines: maxLines === null ? null : Number(maxLines), createdAt: now });
  save(dataDir, tokens);
  return { name, kind, token };
}

export function removeToken(dataDir, name) {
  const tokens = listTokens(dataDir);
  const kept = tokens.filter((t) => t.name !== name);
  save(dataDir, kept);
  return tokens.length - kept.length;
}

/** The identity behind a token: { name, kind, paths, maxLines } or null. */
export function identify(dataDir, token) {
  if (!token || !String(token).startsWith('dk_')) return null;
  const h = Buffer.from(hash(token));
  const t = listTokens(dataDir).find((x) => timingSafeEqual(Buffer.from(x.hash), h));
  return t ? { name: t.name, kind: t.kind, paths: t.paths, maxLines: t.maxLines } : null;
}
