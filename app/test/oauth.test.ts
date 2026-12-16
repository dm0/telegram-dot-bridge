import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { createApp } from '../src/bridge.js';
import { oauthServer } from '../src/auth/server.js';
import { googleIdentity, type Identity } from '../src/auth/google.js';
import { clientResolver, registeredClients } from '../src/auth/clients.js';
import { digest } from '../src/auth/store.js';
import type { Config, Dependencies, Store } from '../src/model.js';

class TestStore implements Store {
  values = new Map<string, unknown>();
  async get<T>(key: string) { return structuredClone(this.values.get(key)) as T | undefined; }
  async change<T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }) {
    const changed = fn(structuredClone(this.values.get(key)) as T | undefined);
    if (changed.value !== undefined) this.values.set(key, structuredClone(changed.value));
    return changed.result;
  }
}
const CIMD = 'https://chatgpt.com/oauth/client.json';
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const cfg: Config = {
  telegramBotId: '9000', publicUrl: 'https://bridge.example', allowedUser: '123', allowedChat: '123',
  allowedSubject: 'identity-uid', identityProject: 'bridge-project', identityApiKey: 'test-key',
  telegramSecret: 'test-telegram-secret', callbackHosts: ['callback.example'],
  origins: ['https://chatgpt.com'], oauthClients: [],
};
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
  })));
});

async function fixture() {
  const store = new TestStore();
  let now = Date.now(); let state = 0; let uid = cfg.allowedSubject; let active = true;
  let base = ''; const messages: string[] = []; let deliveries = 0;
  const identity: Identity = {
    async start() { return { url: `https://accounts.google.com/o/oauth2/auth?state=google-${++state}`, state: `google-${state}`, sessionId: 'private-google-session' }; },
    async complete(query, sessionId) { assert.ok(query.includes('code=google-code')); assert.equal(sessionId, 'private-google-session'); return { uid, authenticatedAt: now }; },
    async active(subject) { return active && subject === cfg.allowedSubject; },
  };
  const deps: Dependencies = {
    store, now: () => now,
    async authenticate() { throw new Error('Not installed'); }, async checkSubscription() { return false; },
    async authenticateTask() {}, async enqueue() { return 'queued'; },
    async postCallback(_url, body) { const data = JSON.parse(body); if (data.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: data.challenge }) }; deliveries++; return { status: 202, body: '' }; },
    async privateTopicsEnabled() { return false; },
    async sendTelegram(_chat, _message, text) { messages.push(text); return 5; },
  };
  const fetchClient = async () => Response.json({ client_id: CIMD, token_endpoint_auth_method: 'none', redirect_uris: [CALLBACK] });
  const start = async () => {
    const oauth = oauthServer(cfg, { ...deps, identity, fetchClient });
    deps.authenticate = oauth.authenticate; deps.checkSubscription = oauth.checkSubscription; deps.mountOAuth = oauth.mount;
    const server = createServer(createApp(cfg, deps)); servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  await start();
  const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { redirect: 'manual', headers });
  const form = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body),
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const mcp = (token: string, method = 'tools/list', params: unknown = {}) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { Authorization: `Bearer ${token}` });
  const verifier = 'x'.repeat(43);
  const authorize = (override: Record<string, string> = {}) => get('/authorize?' + new URLSearchParams({
    client_id: CIMD, redirect_uri: CALLBACK, response_type: 'code', state: 'client-state',
    resource: cfg.publicUrl + '/mcp', scope: 'telegram:reply', code_challenge_method: 'S256',
    code_challenge: digest(verifier), ...override,
  }));
  const consent = async () => {
    const login = await authorize(); assert.equal(login.status, 303);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    assert.match(login.headers.get('set-cookie')!, /Secure/); assert.match(login.headers.get('set-cookie')!, /HttpOnly/);
    const googleState = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const callback = await get('/oauth/google/callback?' + new URLSearchParams({ code: 'google-code', state: googleState }), { Cookie: cookie });
    assert.equal(callback.status, 303);
    const page = await get('/oauth/consent', { Cookie: cookie });
    const html = await page.text(); assert.equal(page.status, 200);
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    assert.match(page.headers.get('content-security-policy')!, /form-action 'self' https:\/\/chatgpt\.com$/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    return { cookie, csrf, callback, googleState };
  };
  const code = async () => {
    const login = await consent();
    const approved = await form('/oauth/consent', { decision: 'allow', csrf: login.csrf }, { Cookie: login.cookie, Origin: cfg.publicUrl });
    assert.equal(approved.status, 303);
    const result = new URL(approved.headers.get('location')!);
    assert.equal(result.searchParams.get('state'), 'client-state'); assert.equal(result.searchParams.get('iss'), cfg.publicUrl);
    return result.searchParams.get('code')!;
  };
  const exchange = (code: string, overrides: Record<string, string> = {}) => form('/token', {
    grant_type: 'authorization_code', client_id: CIMD, redirect_uri: CALLBACK,
    resource: cfg.publicUrl + '/mcp', code, code_verifier: verifier, ...overrides,
  });
  const tokens = async () => { const result = await exchange(await code()); assert.equal(result.status, 200); return result.json() as Promise<any>; };
  const refresh = (token: string, overrides: Record<string, string> = {}) => form('/token', { grant_type: 'refresh_token', client_id: CIMD, refresh_token: token, resource: cfg.publicUrl + '/mcp', ...overrides });
  return { deps, store, identity, get, form, post, mcp, authorize, consent, code, exchange, tokens, refresh, restart: start,
    messages, get deliveries() { return deliveries; }, advance(ms: number) { now += ms; },
    disable() { active = false; }, wrongIdentity() { uid = 'stranger'; } };
}

test('Identity Platform → consent → PKCE → opaque MCP token → Telegram reply across restart', async () => {
  const f = await fixture();
  const metadata = await (await f.get('/.well-known/oauth-authorization-server')).json() as any;
  assert.equal(metadata.issuer, cfg.publicUrl); assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']); assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  const tokens = await f.tokens();
  assert.match(tokens.access_token, /^at\./); assert.match(tokens.refresh_token, /^rt\./);
  const persisted = JSON.stringify([...f.store.values.values()]);
  for (const secret of [tokens.access_token, tokens.refresh_token, 'private-google-session']) assert.ok(!persisted.includes(secret));
  await f.restart();
  assert.equal((await f.mcp(tokens.access_token)).status, 200);
  assert.equal((await f.mcp(tokens.refresh_token)).status, 401);
  const subscription = await f.mcp(tokens.access_token, 'events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: '123' },
    delivery: { mode: 'webhook', url: 'https://callback.example/dot', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
  });
  assert.ok(((await subscription.json()) as any).result.id);
  await f.post('/telegram/webhook', { update_id: 1, message: {
    message_id: 1, date: Math.floor(Date.now() / 1000), text: 'пинг marker', chat: { id: 123, type: 'private' }, from: { id: 123, is_bot: false },
  } }, { 'X-Telegram-Bot-Api-Secret-Token': cfg.telegramSecret });
  assert.equal(f.deliveries, 1);
  const reply = await f.mcp(tokens.access_token, 'tools/call', { name: 'send_reply', arguments: { event_id: 'tg_1', text: 'понг marker' } });
  assert.equal(((await reply.json()) as any).result.structuredContent.state, 'sent');
  assert.deepEqual(f.messages, ['понг marker']);
});

test('authorization rejects bad client, redirect, resource, scope and missing PKCE', async () => {
  const f = await fixture();
  assert.equal((await f.authorize({ client_id: 'https://evil.example/metadata' })).status, 400);
  assert.equal((await f.authorize({ redirect_uri: 'https://evil.example/callback' })).status, 400);
  const emptyState = await f.authorize({ resource: 'wrong', state: '' });
  assert.equal(new URL(emptyState.headers.get('location')!).searchParams.get('state'), '');
  const invalid: Record<string, string>[] = [{ resource: 'https://other.example/mcp' }, { scope: 'openid' }, { code_challenge_method: 'plain' }, { code_challenge: 'bad' }];
  for (const overrides of invalid) {
    const response = await f.authorize(overrides);
    assert.equal(response.status, 303);
    const result = new URL(response.headers.get('location')!);
    assert.ok(result.searchParams.get('error')); assert.equal(result.origin, 'https://chatgpt.com');
  }
});

test('Google callback requires cookie and state, is one use, and enforces the allowed UID', async t => {
  const warning = t.mock.method(console, 'warn', () => undefined);
  const f = await fixture();
  assert.equal((await f.get('/oauth/google/callback?state=wrong&code=google-code')).status, 400);
  const flow = await f.consent();
  assert.equal((await f.get(`/oauth/google/callback?state=${flow.googleState}&code=google-code`, { Cookie: flow.cookie })).status, 400);
  f.wrongIdentity();
  const login = await f.authorize();
  const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
  const denied = await f.get(`/oauth/google/callback?state=${state}&code=google-code`, { Cookie: login.headers.get('set-cookie')!.split(';')[0]! });
  assert.equal(new URL(denied.headers.get('location')!).searchParams.get('error'), 'access_denied');
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [[JSON.stringify({
    code: 'BRIDGE_GOOGLE_CALLBACK_REJECTED', reason: 'identity_uid_mismatch',
  })]]);
});

test('consent requires CSRF and same origin; denial returns no code', async () => {
  const f = await fixture(); const login = await f.consent();
  const styles = await f.get('/oauth/consent/consent.css');
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get('content-type')!, /^text\/css/);
  await styles.arrayBuffer();
  assert.equal((await f.form('/oauth/consent', { decision: 'allow', csrf: login.csrf }, { Cookie: login.cookie, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.form('/oauth/consent', { decision: 'allow', csrf: login.csrf }, { Cookie: login.cookie, Origin: 'null' })).status, 403);
  assert.equal((await f.form('/oauth/consent', { decision: 'allow', csrf: 'wrong' }, { Cookie: login.cookie, Origin: cfg.publicUrl })).status, 403);
  const denied = await f.form('/oauth/consent', { decision: 'deny', csrf: login.csrf }, { Cookie: login.cookie, Origin: cfg.publicUrl });
  const url = new URL(denied.headers.get('location')!);
  assert.equal(url.searchParams.get('error'), 'access_denied'); assert.equal(url.searchParams.get('code'), null);
  assert.equal((await f.get('/oauth/consent', { Cookie: login.cookie })).status, 400);
});

test('code redemption binds PKCE/resource/redirect/client and is atomic under concurrent requests', async () => {
  const f = await fixture(); const code = await f.code();
  const invalid: Record<string, string>[] = [{ code_verifier: 'y'.repeat(43) }, { resource: 'https://other.example/mcp' }, { redirect_uri: CALLBACK + '/wrong' }, { client_id: 'unknown' }];
  for (const change of invalid) assert.notEqual((await f.exchange(code, change)).status, 200);
  const results = await Promise.all([f.exchange(code), f.exchange(code), f.exchange(code)]);
  assert.equal(results.filter(response => response.status === 200).length, 1);
  assert.equal((await f.exchange(code)).status, 400);
});

test('refresh rotates; valid old-token replay revokes the family, including access tokens', async () => {
  const f = await fixture(); const first = await f.tokens();
  const rotated = await (await f.refresh(first.refresh_token)).json() as any;
  assert.notEqual(rotated.refresh_token, first.refresh_token);
  assert.equal((await f.mcp(rotated.access_token)).status, 200);
  assert.equal((await f.refresh(first.refresh_token)).status, 400);
  assert.equal((await f.refresh(rotated.refresh_token)).status, 400);
  assert.equal((await f.mcp(first.access_token)).status, 401);
  assert.equal((await f.mcp(rotated.access_token)).status, 401);
});

test('forged old-generation token cannot revoke a valid grant', async () => {
  const f = await fixture(); const first = await f.tokens();
  const forged = first.refresh_token.slice(0, first.refresh_token.lastIndexOf('.') + 1) + 'x'.repeat(43);
  assert.equal((await f.refresh(forged)).status, 400);
  assert.equal((await f.mcp(first.access_token)).status, 200);
});

test('revoked OAuth family stops a queued MCP event before delivery', async () => {
  const f = await fixture(); const tokens = await f.tokens();
  await f.mcp(tokens.access_token, 'events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: '123' },
    delivery: { mode: 'webhook', url: 'https://callback.example/dot', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') },
  });
  const postCallback = f.deps.postCallback;
  f.deps.postCallback = async () => ({ status: 503, body: '' });
  assert.equal((await f.post('/telegram/webhook', { update_id: 1, message: {
    message_id: 1, date: Math.floor(Date.now() / 1000), text: 'пинг marker', chat: { id: 123, type: 'private' }, from: { id: 123, is_bot: false },
  } }, { 'X-Telegram-Bot-Api-Secret-Token': cfg.telegramSecret })).status, 200);
  f.deps.postCallback = postCallback;
  assert.equal((await f.refresh(tokens.refresh_token)).status, 200);
  assert.equal((await f.refresh(tokens.refresh_token)).status, 400);
  assert.equal((await f.post('/tasks/deliver', { event_id: 'tg_1' }, { Authorization: 'Bearer test-task' })).status, 204);
  assert.equal(f.deliveries, 0);
  assert.equal((await f.store.get<{ delivery: string }>('event:tg_1'))!.delivery, 'stopped');
});

test('expired access can refresh, expired grant cannot; disabled user cannot refresh', async () => {
  const f = await fixture(); const first = await f.tokens();
  f.advance(600_001);
  assert.equal((await f.mcp(first.access_token)).status, 401);
  assert.equal((await f.refresh(first.refresh_token)).status, 200);
  const second = await f.tokens(); f.disable();
  assert.equal((await f.refresh(second.refresh_token)).status, 400);
  const other = await fixture(); const old = await other.tokens(); other.advance(31 * 86_400_000);
  assert.equal((await other.refresh(old.refresh_token)).status, 400);
});

test('only authenticated activity extends the OAuth grant across the original 30-day deadline', async () => {
  const day = 86_400_000;
  const minute = 60_000;
  const f = await fixture();
  const original = await f.tokens();
  f.advance(29 * day);
  const refreshed = await f.refresh(original.refresh_token);
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json() as typeof original;
  f.advance(5 * minute);
  await f.restart();
  assert.equal((await f.mcp(next.access_token)).status, 200);

  // The token refresh alone would already be 30 days old.
  f.advance(30 * day - 4 * minute);
  const stillActive = await f.refresh(next.refresh_token);
  assert.equal(stillActive.status, 200);
  const latest = await stillActive.json() as typeof original;

  f.advance(30 * day - 1);
  assert.equal((await f.mcp(latest.access_token)).status, 401);
  assert.equal((await f.refresh(latest.refresh_token, { resource: 'https://other.example/mcp' })).status, 400);
  f.advance(1);
  assert.equal((await f.refresh(latest.refresh_token)).status, 400);
});

test('Identity Toolkit adapter verifies project token signature/revocation/provider and user status via Admin SDK', async () => {
  const calls: { url: string; body: any }[] = [];
  let claims: any = { uid: cfg.allowedSubject, email_verified: true, auth_time: 100, firebase: { sign_in_provider: 'google.com' } };
  const admin = {
    async verifyIdToken(token: string, revoked: boolean) { assert.equal(token, 'platform-id-token'); assert.equal(revoked, true); return claims; },
    async getUser() { return { disabled: false, tokensValidAfterTime: new Date(90_000).toISOString() }; },
  };
  const fakeFetch: typeof fetch = async (input, options) => {
    calls.push({ url: String(input), body: JSON.parse(String(options?.body)) });
    return Response.json(String(input).includes('createAuthUri')
      ? { authUri: 'https://accounts.google.com/auth?state=google-state', sessionId: 'session' }
      : { idToken: 'platform-id-token' });
  };
  const identity = googleIdentity(cfg, admin, fakeFetch);
  assert.equal((await identity.start()).state, 'google-state');
  assert.deepEqual(await identity.complete('?code=test&state=google-state', 'session'), { uid: cfg.allowedSubject, authenticatedAt: 100_000 });
  assert.equal(calls[0]!.body.providerId, 'google.com'); assert.equal(calls[0]!.body.authFlowType, 'CODE_FLOW');
  assert.equal(calls[1]!.body.requestUri, cfg.publicUrl + '/oauth/google/callback?code=test&state=google-state');
  assert.equal(calls[1]!.body.autoCreate, false);
  assert.equal(calls[1]!.url, 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=test-key');
  assert.equal(await identity.active(cfg.allowedSubject, 100_000), true);
  assert.equal(await identity.active(cfg.allowedSubject, 80_000), false);
  for (const value of [{ ...claims, uid: 'other' }, { ...claims, email_verified: false }, { ...claims, firebase: { sign_in_provider: 'password' } }, { ...claims, firebase: { sign_in_provider: 'google.com', tenant: 'other' } }]) {
    claims = value; await assert.rejects(identity.complete('?code=test', 'session'));
  }
  const rejected = googleIdentity(cfg, admin, async () => Response.json({
    error: { message: 'INVALID_IDP_RESPONSE : sensitive upstream detail' },
  }, { status: 400 }));
  await assert.rejects(rejected.complete('?code=test', 'session'), {
    message: 'identity_toolkit_rejected', upstreamCode: 'INVALID_IDP_RESPONSE', upstreamStatus: 400,
  });
  const denied = googleIdentity(cfg, {
    ...admin,
    async verifyIdToken() { throw Object.assign(new Error('sensitive SDK detail'), { code: 'auth/insufficient-permission' }); },
  }, fakeFetch);
  await assert.rejects(denied.complete('?code=test', 'session'), { message: 'identity_permission_denied' });
});

test('CIMD is size-bounded, redirect-free and restricted to the known document', async () => {
  let calls = 0;
  const resolve = clientResolver([], async () => { calls++; return Response.json({ client_id: CIMD, token_endpoint_auth_method: 'none', redirect_uris: [CALLBACK] }); });
  assert.equal(await resolve('https://evil.example/client.json'), undefined); assert.equal(calls, 0);
  assert.ok(await resolve(CIMD)); assert.ok(await resolve(CIMD)); assert.equal(calls, 1);
  await assert.rejects(clientResolver([], async () => new Response('x'.repeat(17_000)))(CIMD));
  await assert.rejects(clientResolver([], async () => Response.redirect('https://evil.example'))(CIMD));
  assert.throws(() => registeredClients([{ id: 'public', name: 'Public', redirectUris: ['http://evil.example'] }]));
  assert.throws(() => registeredClients([{ id: 'public', name: 'Public', redirectUris: [CALLBACK], secret: 'unsupported' }]));
});
