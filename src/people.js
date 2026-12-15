import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { listTokens } from './auth.js';

// The people this server has seen sign in with single sign-on, so an agent allowed to approve for people can name one
// who is not signed in right now. Only what sign-in proved is kept (name, email, roles, groups) with when it was proved;
// an entry older than the delegate window counts for nothing, so a person who lost a role or left stops being approvable
// once they no longer sign in.
const file = (dataDir) => join(dataDir, 'people.json');
const DAY = 86_400_000;

export function listPeople(dataDir) {
  try { return JSON.parse(readFileSync(file(dataDir), 'utf8')).people ?? []; } catch { return []; }
}

/** Remember a person's single sign-on, replacing what an earlier sign-in said. */
export function recordSignIn(dataDir, { name, email = null, roles = [], groups = [] }, now = Date.now()) {
  const people = listPeople(dataDir).filter((p) => p.name !== name);
  people.push({ name, email, roles, groups, signedInAt: now });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${file(dataDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ people }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file(dataDir));
}

/**
 * The person `who` names, as an approval would see them: a docket name or an email, matched exactly (an email without
 * case). From a sign-in within `maxAgeDays`, else a live human token of that name. Null when nobody fits. `owner` is
 * left to the caller, which knows the server's owner rules.
 */
export function findPerson(dataDir, who, { now = Date.now(), maxAgeDays = 30 } = {}) {
  const want = String(who ?? '').trim();
  if (!want) return null;
  const isEmail = want.includes('@');
  const same = (p) => (isEmail ? String(p.email ?? '').toLowerCase() === want.toLowerCase() : p.name === want);
  const signedIn = listPeople(dataDir).filter((p) => same(p) && now - p.signedInAt <= maxAgeDays * DAY).sort((a, b) => b.signedInAt - a.signedInAt)[0];
  if (signedIn) return { name: signedIn.name, kind: 'human', email: signedIn.email, roles: signedIn.roles ?? [], groups: signedIn.groups ?? [], paths: null, maxLines: null };
  const t = listTokens(dataDir).find((x) => x.kind === 'human' && same(x) && (!x.expiresAt || x.expiresAt > now));
  return t ? { name: t.name, kind: 'human', email: t.email ?? null, roles: t.roles ?? [], groups: t.groups ?? [], paths: null, maxLines: null } : null;
}
