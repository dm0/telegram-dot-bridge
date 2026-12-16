import type { HttpFunction } from '@google-cloud/functions-framework';
import { createApp } from './bridge.js';
import { productionDependencies, readConfig, RuntimeConfigurationError } from './gcp.js';

let application: ReturnType<typeof createApp> | undefined;
export const bridge: HttpFunction = (req, res) => {
  // Liveness must work before PUBLIC_URL is known on the first private deploy.
  if (req.method === 'GET' && (req.path === '/health' || req.path === '/healthz')) { res.json({ ok: true }); return; }
  try {
    if (!application) {
      const config = readConfig();
      application = createApp(config, productionDependencies(config));
    }
  } catch (error) {
    // Only use our own classifications. SDK errors can include credentials.
    const details = error instanceof RuntimeConfigurationError
      ? { setting: error.setting, reason: error.reason }
      : { reason: 'initialization_failed' };
    console.error(JSON.stringify({ code: 'BRIDGE_CONFIGURATION_UNAVAILABLE', ...details }));
    res.sendStatus(503); return;
  }
  application(req, res);
};
