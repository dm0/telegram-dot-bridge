import type { HttpFunction } from '@google-cloud/functions-framework';
import { createApp } from './bridge.js';
import { productionDependencies, readConfig } from './gcp.js';

let application: ReturnType<typeof createApp> | undefined;
export const bridge: HttpFunction = (req, res) => {
  // Liveness must work before PUBLIC_URL is known on the first private deploy.
  if (req.method === 'GET' && req.path === '/healthz') { res.json({ ok: true }); return; }
  try {
    if (!application) {
      const config = readConfig();
      application = createApp(config, productionDependencies(config));
    }
  } catch {
    // Error objects from SDKs may contain secret-bearing URLs. Log no values.
    console.error(JSON.stringify({ code: 'BRIDGE_CONFIGURATION_UNAVAILABLE' }));
    res.sendStatus(503); return;
  }
  application(req, res);
};
