import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

test('function starts with Cloud Run defaults or explicit settings and logs safe configuration diagnostics', async () => {
  const script = `
    import assert from 'node:assert/strict';
    import express from 'express';
    import { readConfig } from './dist/src/gcp.js';
    import { bridge } from './dist/src/index.js';
    const metadata = new Map([
      ['project/project-id', 'deployment-project'],
      ['project/numeric-project-id', '123456789012'],
      ['instance/region', 'projects/123456789012/regions/us-central1'],
    ]);
    globalThis.fetch = async (url, options) => {
      assert.equal(process.env.TEST_RUNTIME_MODE, 'defaults');
      assert.equal(options.headers['Metadata-Flavor'], 'Google');
      const base = 'http://metadata.google.internal/computeMetadata/v1/';
      assert.ok(url.startsWith(base));
      const value = metadata.get(url.slice(base.length));
      assert.ok(value);
      return new Response(value, { headers: { 'Metadata-Flavor': 'Google' } });
    };
    if (process.env.TEST_RUNTIME_MODE) {
      const config = await readConfig();
      assert.deepEqual({
        project: config.project, region: config.region, identityProject: config.identityProject,
        queueId: config.queueId, taskCaller: config.taskCaller,
      }, process.env.TEST_RUNTIME_MODE === 'defaults' ? {
        project: 'deployment-project', region: 'us-central1', identityProject: 'deployment-project',
        queueId: 'bridge-delivery', taskCaller: 'bridge-task-caller@deployment-project.iam.gserviceaccount.com',
      } : {
        project: 'test-project', region: 'europe-west1', identityProject: 'test-identity-project',
        queueId: 'test-queue', taskCaller: 'tasks@test-project.iam.gserviceaccount.com',
      });
    }
    const app = express();
    app.all(/.*/, bridge);
    const server = app.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `;
  for (const { publicUrl, reason, mode, issuer, adminError = false, adminId = '123' } of [
    { reason: 'missing' },
    { publicUrl: 'http://example.test/credential-marker', reason: 'invalid' },
    { publicUrl: 'https://bridge.example.test', reason: 'missing', adminError: true, adminId: '' },
    { publicUrl: 'https://bridge.example.test', reason: 'invalid', adminError: true, adminId: '-123' },
    { publicUrl: 'https://bridge.example.test', reason: 'invalid', adminError: true, adminId: '4503599627370496' },
    { publicUrl: 'https://bridge.example.test', issuer: 'https://bridge.example.test', mode: 'overrides' },
    { issuer: 'https://telegram-dot-bridge-123456789012.us-central1.run.app', mode: 'defaults' },
  ]) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PUBLIC_URL: publicUrl,
      K_SERVICE: mode ? 'telegram-dot-bridge' : undefined,
      TEST_RUNTIME_MODE: mode,
      TELEGRAM_ADMIN_USER_ID: adminId,
      ALLOWED_TELEGRAM_USER_ID: '123', ALLOWED_TELEGRAM_CHAT_ID: '123',
      TELEGRAM_WEBHOOK_SECRET: 'test-secret-placeholder-1234567890',
      TELEGRAM_BOT_TOKEN: '123:test-token',
      ALLOWED_IDENTITY_UID: 'test-user',
      IDENTITY_PLATFORM_PROJECT_ID: 'test-identity-project',
      IDENTITY_PLATFORM_API_KEY: 'test-api-key',
      GCP_PROJECT_ID: 'test-project',
      TASKS_LOCATION: 'europe-west1',
      TASKS_QUEUE: 'test-queue',
      TASK_CALLER_SERVICE_ACCOUNT: 'tasks@test-project.iam.gserviceaccount.com',
      STATE_COLLECTION: 'test_collection',
      MCP_OAUTH_CLIENTS: '[]',
    };
    delete env.CALLBACK_ALLOWED_HOSTS;
    if (mode === 'defaults') {
      for (const name of ['GCP_PROJECT_ID', 'TASKS_LOCATION', 'IDENTITY_PLATFORM_PROJECT_ID',
        'TASKS_QUEUE', 'TASK_CALLER_SERVICE_ACCOUNT']) delete env[name];
    }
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
      const discovery = adminError
        ? await fetch(origin + '/telegram/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! },
          body: JSON.stringify({ update_id: 1, message: { text: '/access' } }),
        })
        : await fetch(origin + '/.well-known/oauth-authorization-server');
      if (reason) {
        assert.equal(discovery.status, 503);
        assert.equal(await discovery.text(), 'Service Unavailable');
      } else {
        assert.equal(discovery.status, 200);
        assert.equal((await discovery.json()).issuer, issuer);
      }
    } finally {
      child.kill();
      await exited;
    }
    if (reason) {
      assert.deepEqual(JSON.parse(logs), {
        code: 'BRIDGE_CONFIGURATION_UNAVAILABLE', setting: adminError ? 'TELEGRAM_ADMIN_USER_ID' : 'PUBLIC_URL', reason,
      });
    } else {
      assert.doesNotMatch(logs, /BRIDGE_CONFIGURATION_UNAVAILABLE/);
    }
  }
});
