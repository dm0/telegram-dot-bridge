import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

test('function allows OAuth discovery without a callback allowlist and logs safe configuration diagnostics', async () => {
  const script = `
    import express from 'express';
    import { bridge } from './dist/src/index.js';
    const app = express();
    app.all(/.*/, bridge);
    const server = app.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `;
  for (const [value, reason] of [
    [undefined, 'missing'],
    ['http://example.test/credential-marker', 'invalid'],
    ['https://bridge.example.test', undefined],
  ] as const) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PUBLIC_URL: value,
      ALLOWED_TELEGRAM_USER_ID: '123',
      ALLOWED_TELEGRAM_CHAT_ID: '123',
      TELEGRAM_WEBHOOK_SECRET: 'test-secret-placeholder-1234567890',
      TELEGRAM_BOT_TOKEN: '123:test-token',
      ALLOWED_IDENTITY_UID: 'test-user',
      IDENTITY_PLATFORM_PROJECT_ID: 'test-project',
      IDENTITY_PLATFORM_API_KEY: 'test-api-key',
      GCP_PROJECT_ID: 'test-project',
      TASKS_LOCATION: 'us-central1',
      TASKS_QUEUE: 'test-queue',
      TASK_CALLER_SERVICE_ACCOUNT: 'tasks@test-project.iam.gserviceaccount.com',
      SUBSCRIPTION_KMS_KEY: 'test-key',
      STATE_COLLECTION: 'test_collection',
      MCP_OAUTH_CLIENTS: '[]',
    };
    delete env.CALLBACK_ALLOWED_HOSTS;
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
      if (reason) {
        assert.equal(discovery.status, 503);
        assert.equal(await discovery.text(), 'Service Unavailable');
      } else {
        assert.equal(discovery.status, 200);
        assert.equal((await discovery.json()).issuer, value);
      }
    } finally {
      child.kill();
      await exited;
    }
    if (reason) {
      assert.deepEqual(JSON.parse(logs), {
        code: 'BRIDGE_CONFIGURATION_UNAVAILABLE', setting: 'PUBLIC_URL', reason,
      });
    } else {
      assert.doesNotMatch(logs, /BRIDGE_CONFIGURATION_UNAVAILABLE/);
    }
  }
});
