import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

// A fake OpenID Connect provider: discovery, JWKS, an authorize endpoint that signs in whoever the test says, and a token
// endpoint that checks the PKCE verifier. tamper() lets a test spoil the next ID token.
export async function fakeIdp() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const codes = new Map();
  const idp = { user: { email: 'ana@ef.com', name: 'Ana' }, tamper: null, url: null };
  const jwt = (claims, key = privateKey, kid = 'k1') => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const body = `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc(claims)}`;
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
  };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: idp.url, authorization_endpoint: `${idp.url}/authorize`, token_endpoint: `${idp.url}/token`, jwks_uri: `${idp.url}/keys` });
    if (u.pathname === '/keys') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' }] });
    if (u.pathname === '/authorize') {
      const p = u.searchParams;
      assert.equal(p.get('code_challenge_method'), 'S256');
      const code = `c${Math.random().toString(36).slice(2)}`;
      codes.set(code, { challenge: p.get('code_challenge'), nonce: p.get('nonce'), client: p.get('client_id'), user: idp.user });
      res.writeHead(302, { Location: `${p.get('redirect_uri')}?code=${code}&state=${p.get('state')}` });
      return res.end();
    }
    if (u.pathname === '/token') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const c = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      if (!c) return json({ error: 'invalid_grant' }, 400);
      if (createHash('sha256').update(f.get('code_verifier')).digest('base64url') !== c.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
      const now = Math.floor(Date.now() / 1000);
      let claims = { iss: idp.url, aud: c.client, sub: c.user.email, exp: now + 600, iat: now, nonce: c.nonce, preferred_username: c.user.email, name: c.user.name, roles: c.user.roles ?? [] };
      let key = privateKey;
      if (idp.tamper === 'aud') claims.aud = 'someone-else';
      if (idp.tamper === 'nonce') claims.nonce = 'replayed';
      if (idp.tamper === 'exp') claims.exp = now - 3600;
      if (idp.tamper === 'iss') claims.iss = 'https://evil.example';
      if (idp.tamper === 'sig') key = other;
      idp.tamper = null;
      return json({ id_token: jwt(claims, key), access_token: 'x' });
    }
    res.writeHead(404); res.end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  idp.url = `http://127.0.0.1:${server.address().port}`;
  idp.stop = () => new Promise((ok) => { server.close(ok); server.closeAllConnections?.(); });
  return idp;
}

