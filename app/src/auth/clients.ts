import type { OAuthClient } from '../model.js';

const CIMD = 'https://chatgpt.com/oauth/client.json';
const forbidden = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'];
export function validRedirect(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !raw.includes('#') &&
      !forbidden.some(key => url.searchParams.has(key));
  } catch { return false; }
}
export function registeredClients(value: unknown): OAuthClient[] {
  if (!Array.isArray(value) || value.length > 10) throw new Error('Invalid MCP_OAUTH_CLIENTS');
  const ids = new Set<string>();
  for (const client of value) {
    if (!client || typeof client.id !== 'string' || !/^[\w.-]{1,128}$/.test(client.id) ||
        ids.has(client.id) || typeof client.name !== 'string' || !client.name.trim() || client.name.length > 120 ||
        !Array.isArray(client.redirectUris) || !client.redirectUris.length || !client.redirectUris.every(validRedirect) ||
        Object.keys(client).some(key => !['id', 'name', 'redirectUris'].includes(key))) throw new Error('Invalid MCP_OAUTH_CLIENTS');
    ids.add(client.id);
  }
  return value;
}
export function clientResolver(registered: OAuthClient[], fetchDocument: typeof fetch = fetch) {
  let cached: { value: OAuthClient; expiresAt: number } | undefined;
  let pending: Promise<OAuthClient> | undefined;
  return async (id: unknown): Promise<OAuthClient | undefined> => {
    const predefined = registered.find(client => client.id === id);
    if (predefined) return predefined;
    // Never fetch arbitrary client_id URLs. Only this known OpenAI CIMD is trusted.
    if (id !== CIMD) return undefined;
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    pending ??= (async () => {
      const response = await fetchDocument(CIMD, { redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { Accept: 'application/json' } });
      if (!response.ok || response.redirected || !response.body) throw new Error('Client metadata unavailable');
      let size = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 16 * 1024) { await response.body.cancel().catch(() => undefined); throw new Error('Client metadata too large'); }
        chunks.push(chunk);
      }
      const document = JSON.parse(Buffer.concat(chunks).toString());
      const methods = document.token_endpoint_auth_methods_supported ?? [document.token_endpoint_auth_method];
      if (document.client_id !== CIMD || !Array.isArray(methods) || !methods.includes('none') ||
          !Array.isArray(document.redirect_uris) || !document.redirect_uris.length || !document.redirect_uris.every(validRedirect)) throw new Error('Invalid client metadata');
      const value = { id: CIMD, name: 'ChatGPT', redirectUris: document.redirect_uris };
      cached = { value, expiresAt: Date.now() + 300_000 };
      return value;
    })();
    try { return await pending; } finally { pending = undefined; }
  };
}
