import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

// Single sign-on with any OpenID Connect provider (Microsoft Entra ID, Okta, Google...): authorization code flow with
// PKCE, a nonce and a state cookie, and the ID token checked here with node:crypto (signature from the provider's JWKS,
// issuer, audience, expiry, nonce). No libraries.
//
// DOCKET_OIDC_ISSUER        e.g. https://login.microsoftonline.com/<tenant id>/v2.0
// DOCKET_OIDC_CLIENT_ID     the app registration's client id
// DOCKET_OIDC_CLIENT_SECRET its secret
// DOCKET_OIDC_ALLOW         who may sign in (default: anyone the provider signs in): rules, comma-separated
// DOCKET_OIDC_OWNERS        who is an owner: same rules
// Rules: an email (ana@ef.com), a domain (@ef.com), role:<app role>, group:<group object id>.

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest();

export function oidcConfigFromEnv(env = process.env) {
  if (!env.DOCKET_OIDC_ISSUER || !env.DOCKET_OIDC_CLIENT_ID) return null;
  return {
    issuer: env.DOCKET_OIDC_ISSUER.replace(/\/+$/, ''),
    clientId: env.DOCKET_OIDC_CLIENT_ID,
    clientSecret: env.DOCKET_OIDC_CLIENT_SECRET ?? '',
    allow: rules(env.DOCKET_OIDC_ALLOW),
    owners: rules(env.DOCKET_OIDC_OWNERS),
    label: env.DOCKET_OIDC_LABEL || (/microsoftonline|microsoft\.com/.test(env.DOCKET_OIDC_ISSUER) ? 'Microsoft' : 'single sign-on'),
  };
}

const rules = (s) => String(s ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

/** Does a person match any rule? Claims: email, roles, groups. */
export function matches(person, list) {
  return list.some((r) => {
    if (r.startsWith('role:')) return person.roles.includes(r.slice(5));
    if (r.startsWith('group:')) return person.groups.includes(r.slice(6));
    if (r.startsWith('@')) return person.email.endsWith(r);
    return person.email === r;
  });
}

export class Oidc {
  constructor(config, { redirectUri, now = () => Date.now() }) {
    this.c = config;
    this.redirectUri = redirectUri;
    this.now = now;
    this.meta = null;
    this.keys = new Map();
    this.pending = new Map(); // state -> { verifier, nonce, next, expires }
  }

  async discover() {
    if (this.meta) return this.meta;
    const r = await fetch(`${this.c.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`the sign-in provider's discovery document answered ${r.status}`);
    const meta = await r.json();
    if (meta.issuer.replace(/\/+$/, '') !== this.c.issuer) throw new Error(`the provider calls itself ${meta.issuer}, not ${this.c.issuer}`);
    this.meta = meta;
    return meta;
  }

  /** Where to send the browser, and the state to bind to it with a cookie. */
  async start(next = '/') {
    const meta = await this.discover();
    for (const [k, v] of this.pending) if (v.expires < this.now()) this.pending.delete(k);
    if (this.pending.size > 10_000) throw new Error('too many sign-ins in progress');
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    this.pending.set(state, { verifier, nonce, next: /^\/(?![\/\\])[^\s\\]*$/.test(String(next)) ? String(next) : '/', expires: this.now() + 10 * 60_000 });
    const u = new URL(meta.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: 'code', client_id: this.c.clientId, redirect_uri: this.redirectUri, scope: 'openid email profile',
      state, nonce, code_challenge: b64url(sha256(verifier)), code_challenge_method: 'S256', response_mode: 'query',
    })) u.searchParams.set(k, v);
    return { url: u.toString(), state };
  }

  /** The provider sent the browser back: check, exchange the code, verify the ID token. Resolves to the person. */
  async finish({ code, state, cookieState }) {
    const p = state && this.pending.get(state);
    this.pending.delete(state);
    if (!p || p.expires < this.now()) throw new Error('this sign-in expired or was already used: start again');
    if (!cookieState || cookieState !== state) throw new Error('this sign-in was not started in this browser');
    if (!code) throw new Error('the provider sent no code');
    const meta = await this.discover();
    const res = await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, client_id: this.c.clientId, client_secret: this.c.clientSecret, code_verifier: p.verifier }),
      signal: AbortSignal.timeout(10_000),
    });
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.id_token) throw new Error(`the provider refused the code: ${tok.error_description ?? tok.error ?? res.status}`);
    const claims = await this.verifyIdToken(tok.id_token, { nonce: p.nonce });
    return { person: personOf(claims), next: p.next };
  }

  async key(kid) {
    if (!this.keys.has(kid)) {
      const meta = await this.discover();
      const r = await fetch(meta.jwks_uri, { signal: AbortSignal.timeout(10_000) });
      const { keys } = await r.json();
      this.keys = new Map((keys ?? []).filter((k) => k.kty === 'RSA').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
    }
    const k = this.keys.get(kid);
    if (!k) throw new Error('the ID token is signed with a key the provider does not publish');
    return k;
  }

  async verifyIdToken(jwt, { nonce }) {
    const parts = String(jwt).split('.');
    if (parts.length !== 3) throw new Error('malformed ID token');
    const [h, b, s] = parts;
    const header = JSON.parse(Buffer.from(h, 'base64url'));
    if (header.alg !== 'RS256') throw new Error(`unexpected ID token algorithm ${header.alg}`);
    const ok = verify('RSA-SHA256', Buffer.from(`${h}.${b}`), await this.key(header.kid), Buffer.from(s, 'base64url'));
    if (!ok) throw new Error('the ID token signature does not verify');
    const c = JSON.parse(Buffer.from(b, 'base64url'));
    const t = Math.floor(this.now() / 1000);
    if (String(c.iss).replace(/\/+$/, '') !== this.c.issuer) throw new Error('the ID token is from another issuer');
    if (!(Array.isArray(c.aud) ? c.aud.includes(this.c.clientId) : c.aud === this.c.clientId)) throw new Error('the ID token is for another application');
    if (!(c.exp > t - 60)) throw new Error('the ID token has expired');
    if (c.nbf && c.nbf > t + 60) throw new Error('the ID token is not valid yet');
    if (c.nonce !== nonce) throw new Error('the ID token does not belong to this sign-in');
    return c;
  }
}

/** The person in an ID token: email from email, preferred_username or upn; a docket name from the email's local part. */
export function personOf(c) {
  const email = String(c.email ?? c.preferred_username ?? c.upn ?? '').toLowerCase();
  if (!email.includes('@')) throw new Error('the sign-in provider did not say who you are (no email claim)');
  const name = email.split('@')[0].replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64) || 'user';
  return { name, email, displayName: c.name ?? email, roles: (c.roles ?? []).map((r) => String(r).toLowerCase()), groups: (c.groups ?? []).map((g) => String(g).toLowerCase()) };
}
