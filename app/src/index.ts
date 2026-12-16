import type { HttpFunction } from '@google-cloud/functions-framework';
import { createApp } from './bridge.js';
import { productionDependencies, readConfig, RuntimeConfigurationError } from './gcp.js';

let application: Promise<ReturnType<typeof createApp>> | undefined;
export const bridge: HttpFunction = async (req, res) => {
  // Liveness must work before the runtime is configured.
  if (req.method === 'GET' && (req.path === '/health' || req.path === '/healthz')) { res.json({ ok: true }); return; }
  let app: ReturnType<typeof createApp>;
  try {
    application ??= readConfig().then(config => createApp(config, productionDependencies(config))).catch(error => {
      application = undefined;
      throw error;
    });
    app = await application;
  } catch (error) {
    // Only use our own classifications. SDK errors can include credentials.
    const details = error instanceof RuntimeConfigurationError
      ? { setting: error.setting, reason: error.reason }
      : { reason: 'initialization_failed' };
    console.error(JSON.stringify({ code: 'BRIDGE_CONFIGURATION_UNAVAILABLE', ...details }));
    res.sendStatus(503); return;
  }
  app(req, res);
};
