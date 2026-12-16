import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import { Webhook } from 'standardwebhooks';
import { createApp } from '../src/bridge.js';
import type { Config, Dependencies, Message, Store, Subscription } from '../src/model.js';

// Transactional durable-store stand-in shared by independently created app instances.
class TestStore implements Store {
  values = new Map<string, unknown>();
  async get<T>(key: string) { return structuredClone(this.values.get(key)) as T | undefined; }
  async change<T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }) {
    const changed = fn(structuredClone(this.values.get(key)) as T | undefined);
    if (changed.value !== undefined) this.values.set(key, structuredClone(changed.value));
    return changed.result;
  }
}
const config: Config = {
  publicUrl: 'https://bridge.example', allowedUser: '123', allowedChat: '123',
  allowedSubject: 'owner', telegramSecret: 'test-telegram-secret',
  identityProject: 'test-bridge', identityApiKey: 'test-key', oauthClients: [],
  callbackHosts: ['callback.example'], origins: ['https://chatgpt.com'],
};
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  })));
});
async function listen(handler: ReturnType<typeof createApp>) {
  const server = createServer(handler); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture() {
  const store = new TestStore();
  const signingKey = `whsec_${randomBytes(32).toString('base64')}`;
  const queue = new Set<string>();
  const replies: { chat: string; message: number; text: string }[] = [];
  const deliveries: { body: string; headers: Record<string, string> }[] = [];
  let autoReply = false;
  let failNext = false;
  let now = Date.now();
  let base = '';
  const deps: Dependencies = {
    store,
    async authenticate(token) { if (token !== 'owner-token') throw new Error('Bad token'); return { sub: 'owner', expiresAt: now + 3_600_000 }; },
    async checkSubscription() { return true; },
    async authenticateTask(token) { if (token !== 'task-token') throw new Error('Bad token'); },
    async enqueue(eventId) { queue.add(eventId); },
    async sendTelegram(chat, message, text) { replies.push({ chat, message, text }); return 900; },
    async postCallback(_url, body, headers) {
      // Act as the Dot receiver: reject tampered signatures before processing.
      new Webhook(signingKey).verify(body, headers);
      const event = JSON.parse(body);
      if (event.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
      if (failNext) {
        failNext = false;
        return { status: 503, body: '' };
      }
      deliveries.push({ body, headers });
      if (autoReply) {
        const reply = await rpc('tools/call', { name: 'send_reply', arguments: { event_id: event.eventId, text: `понг ${event.data.text.slice(5)}` } });
        assert.equal(reply.result.structuredContent.state, 'sent');
      }
      return { status: 202, body: '' };
    },
    now: () => now,
  };
  base = await listen(createApp(config, deps));
  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  }
  async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
    const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, { authorization: 'Bearer owner-token', ...headers });
    return response.json() as Promise<any>;
  }
  const subscribe = () => rpc('events/subscribe', { name: 'telegram.message.received', arguments: { chat_id: '123' }, delivery: {
    mode: 'webhook', url: 'https://callback.example/dot', secret: signingKey,
  } });
  const update = (id = 42) => ({ update_id: id, message: {
    message_id: 7, date: Math.floor(now / 1000), text: 'пинг marker',
    chat: { id: 123, type: 'private' }, from: { id: 123, is_bot: false },
  } });
  const telegram = (body: unknown = update(), secret = config.telegramSecret) => post('/telegram/webhook', body, { 'X-Telegram-Bot-Api-Secret-Token': secret });
  const deliver = (id = 'tg_42', token = 'task-token') => post('/tasks/deliver', { event_id: id }, { authorization: `Bearer ${token}` });
  return { deps, store, signingKey, queue, replies, deliveries, post, rpc, subscribe, update, telegram, deliver,
    async restart() { base = await listen(createApp(config, deps)); },
    advance(ms: number) { now += ms; }, enableAutoReply() { autoReply = true; },
    failNextDelivery() { failNext = true; },
  };
}

test('HTTP ping → signed MCP event → tool reply; duplicates and restart yield one answer', async () => {
  const f = await fixture();
  assert.ok((await f.subscribe()).result.id);
  const persisted = await f.store.get<Subscription>('subscription');
  assert.equal(persisted?.secret, f.signingKey);
  f.enableAutoReply();
  assert.equal((await f.telegram()).status, 200);
  assert.equal(f.queue.size, 0);
  assert.deepEqual(f.replies, [{ chat: '123', message: 7, text: 'понг marker' }]);
  await f.restart();
  assert.equal((await f.deliver()).status, 204);
  assert.deepEqual(f.replies, [{ chat: '123', message: 7, text: 'понг marker' }]);
  await f.telegram(); await f.deliver();
  const call = () => f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'понг marker' } });
  const results = await Promise.all([call(), call()]);
  assert.equal(results[0].result.structuredContent.state, 'sent');
  assert.equal(f.replies.length, 1);
  assert.equal(f.deliveries.length, 1);
});

test('unauthorized webhook, user, chat, bot, group and stale updates produce no event', async () => {
  const f = await fixture(); await f.subscribe();
  assert.equal((await f.telegram(f.update(), 'wrong')).status, 403);
  const edits = [
    (u: any) => u.message.from.id = 456,
    (u: any) => u.message.chat.id = 456,
    (u: any) => u.message.chat.type = 'group',
    (u: any) => u.message.from.is_bot = true,
    (u: any) => u.message.date -= 90_000,
  ];
  for (const edit of edits) { const update = f.update(); edit(update); assert.equal((await f.telegram(update)).status, 200); }
  assert.equal(f.queue.size, 0);
  assert.equal(f.store.values.size, 1);
});

test('MCP authentication, origin, methods, notifications and discovery', async () => {
  const f = await fixture();
  assert.equal((await f.post('/mcp', {})).status, 401);
  assert.equal((await f.post('/mcp', {}, { authorization: 'Bearer owner-token', origin: 'https://evil.example' })).status, 403);
  assert.ok((await f.rpc('initialize', { protocolVersion: '2025-03-26' })).result.capabilities.events);
  assert.equal((await f.rpc('events/list')).result.events[0].name, 'telegram.message.received');
  assert.equal((await f.rpc('tools/list')).result.tools.length, 2);
  assert.equal((await f.post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: 'Bearer owner-token' })).status, 202);
  assert.equal((await f.rpc('no/such/method')).error.code, -32601);
  assert.equal((await f.deliver('tg_42', 'wrong')).status, 401);
});

test('callback challenge failure never activates subscription', async () => {
  const f = await fixture();
  f.deps.postCallback = async () => ({ status: 200, body: '{"challenge":"wrong"}' });
  assert.equal((await f.subscribe()).error.code, -32015);
  assert.equal(await f.store.get('subscription'), undefined);
});

test('MCP diagnostics distinguish event discovery and subscription failures without logging request data', async t => {
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  const f = await fixture();
  const delivery = {
    mode: 'webhook', url: 'https://callback.example/dot', secret: f.signingKey,
  };
  const params = { name: 'telegram.message.received', arguments: { chat_id: '123' }, delivery };
  const rejectedUrl = 'https://private-user:private-password@blocked.example:8443/private-path?key=private-query#private-fragment';
  const rejectedParams = { ...params, delivery: { ...delivery, url: rejectedUrl } };
  assert.equal((await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'events/subscribe', params: rejectedParams })).status, 401);
  assert.equal((await f.rpc('events/list')).result.events.length, 1);
  assert.equal((await f.rpc('events/subscribe', { ...params, name: 'private-event' })).error.code, -32602);
  assert.equal((await f.rpc('events/subscribe', rejectedParams)).error.code, -32602);
  assert.equal((await f.rpc('events/subscribe', { ...params, delivery: { ...delivery, url: 'private-malformed-url' } })).error.code, -32602);
  f.deps.postCallback = async () => { throw new Error('private-callback-error'); };
  assert.equal((await f.subscribe()).error.code, -32015);
  assert.equal((await f.rpc('private-method-name')).error.code, -32601);
  const logs = logger.mock.calls.map(call => JSON.parse(call.arguments[0]));
  const code = 'BRIDGE_MCP_RESULT';
  assert.deepEqual(logs, [
    { code, method: 'events/list', result: 'ok' },
    { code, method: 'events/subscribe', result: 'subscription_rejected', rpcCode: -32602 },
    { code, method: 'events/subscribe', result: 'callback_destination_rejected', rpcCode: -32602, callbackHost: 'blocked.example' },
    { code, method: 'events/subscribe', result: 'callback_destination_rejected', rpcCode: -32602 },
    { code, method: 'events/subscribe', result: 'callback_verification_failed', rpcCode: -32015 },
  ]);
});

test('idempotent refresh, single callback and unsubscribe stop queued delivery', async () => {
  const f = await fixture();
  const first = (await f.subscribe()).result;
  const epoch = (await f.store.get<Subscription>('subscription'))!.epoch;
  assert.equal((await f.subscribe()).result.id, first.id);
  assert.equal((await f.store.get<Subscription>('subscription'))!.epoch, epoch);
  f.failNextDelivery(); await f.telegram();
  const unsubscribe = { name: 'telegram.message.received', arguments: { chat_id: '123' }, delivery: { mode: 'webhook', url: 'https://callback.example/dot' } };
  assert.deepEqual((await f.rpc('events/unsubscribe', unsubscribe)).result, {});
  assert.deepEqual((await f.rpc('events/unsubscribe', unsubscribe)).result, {});
  await f.deliver();
  assert.equal(f.deliveries.length, 0);
  assert.equal((await f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply' } })).error.code, -32602);
});

test('enqueue failure is retried using the durable inbound record', async () => {
  const f = await fixture(); await f.subscribe();
  f.failNextDelivery();
  const enqueue = f.deps.enqueue;
  f.deps.enqueue = async () => { throw new Error('Queue unavailable'); };
  assert.equal((await f.telegram()).status, 503);
  assert.ok(await f.store.get('event:tg_42'));
  f.deps.enqueue = enqueue;
  assert.equal((await f.telegram()).status, 200);
  assert.deepEqual([...f.queue], ['tg_42']);
  assert.equal(f.deliveries.length, 0);
  assert.equal((await f.deliver()).status, 204);
  assert.equal(f.deliveries.length, 1);
});

test('a concurrent Telegram retry leaves delivery with the first request', async () => {
  const f = await fixture(); await f.subscribe();
  const postCallback = f.deps.postCallback;
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  f.deps.postCallback = async (...args) => {
    markEntered();
    await resume;
    return postCallback(...args);
  };
  const first = f.telegram();
  await entered;
  try {
    assert.equal((await f.telegram()).status, 503);
    assert.equal((await f.deliver()).status, 503);
    assert.equal(f.queue.size, 0);
  } finally { release(); }
  assert.equal((await first).status, 200);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.queue.size, 0);
});

test('a direct callback timeout falls back to Cloud Tasks with the same signed event', async () => {
  const f = await fixture(); await f.subscribe();
  const bodies: string[] = [];
  f.deps.postCallback = async (_url, body, headers, signal) => {
    new Webhook(f.signingKey).verify(body, headers);
    assert.equal(headers['webhook-id'], 'tg_42');
    bodies.push(body);
    if (signal) {
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
    }
    return { status: 202, body: '' };
  };
  assert.equal((await f.telegram()).status, 200);
  assert.deepEqual([...f.queue], ['tg_42']);
  await f.restart();
  assert.equal((await f.deliver()).status, 204);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
});

test('Telegram retries recover an interrupted direct delivery after the lease expires', async () => {
  const f = await fixture(); await f.subscribe();
  const change = f.store.change.bind(f.store);
  let loseResult = true;
  f.store.change = async <T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }) => change<T, R>(key, current => {
    const changed = fn(current);
    if (loseResult && (changed.value as Message | undefined)?.delivery === 'delivered') {
      loseResult = false;
      throw new Error('Simulated storage outage after callback delivery');
    }
    return changed;
  });
  assert.equal((await f.telegram()).status, 503);
  assert.equal((await f.telegram()).status, 503);
  assert.equal(f.queue.size, 0);
  f.advance(30_001);
  assert.equal((await f.telegram()).status, 200);
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual([...f.queue], ['tg_42']);
  assert.equal((await f.deliver()).status, 204);
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[0]!.body, f.deliveries[1]!.body);
});

test('concurrent first reply calls atomically reserve a single Telegram send', async () => {
  const f = await fixture(); await f.subscribe(); await f.telegram();
  const call = () => f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'same reply' } });
  await Promise.all(Array.from({ length: 10 }, call));
  assert.equal(f.replies.length, 1);
  assert.equal((await f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'changed reply' } })).error.code, -32602);
});

test('ambiguous Telegram send is durable unknown and never automatically retried', async () => {
  const f = await fixture(); await f.subscribe(); await f.telegram();
  let attempts = 0;
  f.deps.sendTelegram = async () => { attempts++; throw new Error('Response lost after send'); };
  const call = () => f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply' } });
  assert.equal((await call()).result.structuredContent.state, 'unknown');
  await f.restart(); await call();
  assert.equal(attempts, 1);
});

test('callback retries keep event ID; 410 and 413 stop; transient attempts are bounded', async () => {
  for (const status of [410, 413, 429, 503]) {
    const f = await fixture(); await f.subscribe();
    const bodies: string[] = [];
    f.deps.postCallback = async (_url, body, headers) => { bodies.push(body); assert.equal(headers['webhook-id'], 'tg_42'); return { status, body: '' }; };
    assert.equal((await f.telegram()).status, 200);
    assert.deepEqual([...f.queue], status < 429 ? [] : ['tg_42']);
    for (let count = 0; count < 10; count++) await f.deliver();
    const message = (await f.store.get<Message>('event:tg_42'))!;
    assert.equal(message.delivery, status < 429 ? 'stopped' : 'exhausted');
    assert.equal(bodies.length, status < 429 ? 1 : 8);
    assert.equal(new Set(bodies).size, 1);
  }
});

test('expired subscription prevents dispatch and late tool replies', async () => {
  const f = await fixture(); await f.subscribe(); f.failNextDelivery(); await f.telegram();
  f.advance(3_600_001);
  assert.equal((await f.deliver()).status, 204);
  assert.equal(f.deliveries.length, 0);
  assert.equal((await f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply' } })).error.code, -32602);
});

test('reply target cannot be supplied by the caller', async () => {
  const f = await fixture(); await f.subscribe(); await f.telegram();
  const result = await f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply', chat_id: '456' } });
  assert.equal(result.error.code, -32602);
  assert.equal(f.replies.length, 0);
});

test('secret rotation signs with both keys during the overlap window', async () => {
  const f = await fixture(); await f.subscribe();
  const old = (await f.store.get<Subscription>('subscription'))!;
  const newSecret = `whsec_${randomBytes(32).toString('base64')}`;
  assert.ok((await f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: '123' },
    delivery: { mode: 'webhook', url: old.url, secret: newSecret },
  })).result.id);
  await f.telegram(); await f.deliver();
  const delivered = f.deliveries[0]!;
  new Webhook(old.secret).verify(delivered.body, delivered.headers);
  new Webhook(newSecret).verify(delivered.body, delivered.headers);
});

test('another active callback is rejected and changing allowed owner revokes dispatch', async () => {
  const f = await fixture(); await f.subscribe();
  const old = (await f.store.get<Subscription>('subscription'))!;
  assert.equal((await f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: '123' },
    delivery: { mode: 'webhook', url: 'https://callback.example/other-dot', secret: old.secret },
  })).error.code, -32602);
  f.failNextDelivery();
  await f.telegram();
  await f.store.change<Subscription, void>('subscription', current => ({ value: { ...current!, owner: 'revoked-owner' }, result: undefined }));
  assert.equal((await f.deliver()).status, 204);
  assert.equal(f.deliveries.length, 0);
});

test('crash after Telegram send but before persisting receipt cannot send again', async () => {
  const f = await fixture(); await f.subscribe(); await f.telegram();
  const change = f.store.change.bind(f.store);
  let simulateFailure = true;
  f.store.change = async <T, R>(key: string, fn: (value: T | undefined) => { value: T | undefined; result: R }) => change<T, R>(key, current => {
    const changed = fn(current);
    if (simulateFailure && (changed.value as unknown as Message).reply?.state === 'sent') {
      simulateFailure = false;
      throw new Error('Simulated storage outage after Telegram accepted the reply');
    }
    return changed;
  });
  const call = () => f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply' } });
  assert.equal((await call()).error.code, -32603);
  f.advance(30_001); await f.restart();
  assert.equal((await call()).result.structuredContent.state, 'unknown');
  assert.equal(f.replies.length, 1);
});

test('persisted chat filter is checked on ingestion, dispatch and tools', async () => {
  const f = await fixture(); await f.subscribe(); f.failNextDelivery(); await f.telegram();
  await f.store.change<Subscription, void>('subscription', current => ({ value: { ...current!, chatId: '456' }, result: undefined }));
  await f.telegram(f.update(43));
  assert.deepEqual([...f.queue], ['tg_42']);
  assert.equal((await f.deliver()).status, 204);
  assert.equal(f.deliveries.length, 0);
  assert.equal((await f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_42', text: 'reply' } })).error.code, -32602);
});
