import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { callbackUrl, equal, oauthVerifier, publicAddress } from '../src/security.js';
import type { Config } from '../src/model.js';

test('callback allowlist rejects URL credentials, redirects targets, IP literals and non-HTTPS', () => {
  for (const url of ['http://callback.example/x', 'https://other.example/x', 'https://user:pass@callback.example/x', 'https://callback.example:444/x', 'https://callback.example/x#fragment', 'https://127.0.0.1/x', 'https://[::1]/x']) {
    assert.throws(() => callbackUrl(url, ['callback.example']));
  }
  assert.equal(callbackUrl('https://callback.example/path', ['callback.example']).hostname, 'callback.example');
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(equal('secret', 'secret'), true);
  assert.equal(equal('secret', 'longer wrong value'), false);
});

test('real signed OAuth JWT requires issuer, audience, expiration, scope and exact subject', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
  const config = { oauthIssuer: 'https://issuer.example/', oauthJwks: 'https://issuer.example/jwks', publicUrl: 'https://bridge.example', allowedSubject: 'owner' } as Config;
  const verify = oauthVerifier(config, createLocalJWKSet({ keys: [jwk] }));
  const claims = { sub: 'owner', iss: config.oauthIssuer, aud: `${config.publicUrl}/mcp`, scope: 'telegram:reply', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 };
  const sign = (override: object) => new SignJWT({ ...claims, ...override }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).sign(privateKey);
  assert.equal((await verify(await sign({}))).sub, 'owner');
  for (const change of [{ sub: 'stranger' }, { iss: 'https://evil.example/' }, { aud: 'https://other.example/mcp' }, { scope: 'read' }, { exp: 1 }]) await assert.rejects(verify(await sign(change)));
  await assert.rejects(verify('not.a.token'));
});
