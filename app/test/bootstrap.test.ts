import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

test('function starts without runtime settings and logs safe configuration diagnostics', async () => {
  const script = `
    import express from 'express';
    import { bridge } from './dist/src/index.js';
    const app = express();
    app.all(/.*/, bridge);
    const server = app.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `;
  for (const [value, reason] of [[undefined, 'missing'], ['http://example.test/credential-marker', 'invalid']] as const) {
    const env = { ...process.env };
    delete env.PUBLIC_URL;
    if (value) env.PUBLIC_URL = value;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(10_000),
    });
    let logs = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
    const exited = once(child, 'exit');
    try {
      const [address] = await once(child.stdout, 'data');
      const origin = 'http://127.0.0.1:' + String(address).trim();
      const health = await fetch(origin + '/health');
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });
      const discovery = await fetch(origin + '/.well-known/oauth-authorization-server');
      assert.equal(discovery.status, 503);
      assert.equal(await discovery.text(), 'Service Unavailable');
    } finally {
      child.kill();
      await exited;
    }
    assert.deepEqual(JSON.parse(logs), {
      code: 'BRIDGE_CONFIGURATION_UNAVAILABLE', setting: 'PUBLIC_URL', reason,
    });
  }
});
