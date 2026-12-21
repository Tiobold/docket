import { run } from './git.js';

// A repository's key: the last two parts of its URL, owner/name, as GitHub writes them. A server that manages several
// repositories tells them apart by it (/r/<owner>/<name>/...), and a client finds its own from the clone's origin.

/** owner/name from a git URL or path: https://host/owner/name.git, git@host:owner/name.git, /srv/git/owner/name.git. */
export function repoKey(url) {
  const parts = String(url ?? '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:\\]+/).filter(Boolean);
  const clean = (s) => s.replace(/[^A-Za-z0-9._-]+/g, '-');
  if (parts.length < 2) return parts.length ? `local/${clean(parts[0])}` : null;
  return `${clean(parts.at(-2))}/${clean(parts.at(-1))}`;
}

/** The key of the clone we are in, from its origin, or null outside a clone. */
export function originKey(cwd = process.cwd()) {
  const r = run(['remote', 'get-url', 'origin'], { cwd });
  return r.ok && r.out.trim() ? repoKey(r.out.trim()) : null;
}

export const KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
