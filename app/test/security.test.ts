import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callbackUrl, equal, publicAddress } from '../src/security.js';

test('callback allowlist rejects URL credentials, redirects targets, IP literals and non-HTTPS', () => {
  for (const url of ['http://callback.example/x', 'https://other.example/x', 'https://user:pass@callback.example/x', 'https://callback.example:444/x', 'https://callback.example/x#fragment', 'https://127.0.0.1/x', 'https://[::1]/x']) {
    assert.throws(() => callbackUrl(url, ['callback.example']));
  }
  assert.equal(callbackUrl('https://callback.example/path', ['callback.example']).hostname, 'callback.example');
  assert.throws(() => callbackUrl('https://callback.example/path', []));
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(equal('secret', 'secret'), true);
  assert.equal(equal('secret', 'longer wrong value'), false);
});
