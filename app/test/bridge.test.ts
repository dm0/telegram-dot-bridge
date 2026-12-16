import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import { Webhook } from 'standardwebhooks';
import { createApp } from '../src/bridge.js';
import { familyGroups } from '../src/family.js';
import { hash } from '../src/security.js';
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
  async familyHistory(from: string, before: string, limit: number) {
    return [...this.values.values()].map(value => value as Message)
      .filter(value => value.family && value.family.timeline >= from && value.family.timeline < before)
      .sort((a, b) => b.family!.timeline.localeCompare(a.family!.timeline)).slice(0, limit);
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

async function fixture(appConfig: Config = config) {
  const store = new TestStore();
  const signingKey = `whsec_${randomBytes(32).toString('base64')}`;
  const queue = new Set<string>();
  const replies: { chat: string; message: number; text: string; threadId?: number }[] = [];
  const probeReplies: unknown[][] = [];
  const deliveries: { url: string; body: string; headers: Record<string, string> }[] = [];
  let autoReply = false;
  let failNext = false;
  let now = Date.now();
  let base = '';
  const deps: Dependencies = {
    store,
    async authenticate(token) { if (token !== 'owner-token') throw new Error('Bad token'); return { sub: 'owner', expiresAt: now + 3_600_000 }; },
    async checkSubscription() { return true; },
    async authenticateTask(token) { if (token !== 'task-token') throw new Error('Bad token'); },
    async enqueue(eventId) {
      if (queue.has(eventId)) return 'queue_already_exists';
      queue.add(eventId);
      return 'queued';
    },
    async privateTopicsEnabled() { return false; },
    async isPrivateFamilyChat(_chatId, threadId) { return threadId !== null; },
    async sendTelegram(chat, message, text, threadId) { replies.push({ chat, message, text, ...(threadId === undefined ? {} : { threadId }) }); return 900; },
    async answerGuestProbe(queryId) { probeReplies.push(['guest', queryId]); },
    async sendGroupProbe(chatId, messageId, threadId) { probeReplies.push(['regular', chatId, messageId, threadId]); },
    async postCallback(url, body, headers) {
      // Act as the Dot receiver: reject tampered signatures before processing.
      new Webhook(signingKey).verify(body, headers);
      const event = JSON.parse(body);
      if (event.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: event.challenge }) };
      if (failNext) {
        failNext = false;
        return { status: 503, body: '' };
      }
      deliveries.push({ url, body, headers });
      if (autoReply) {
        const reply = await rpc('tools/call', { name: 'send_reply', arguments: { event_id: event.eventId, text: `понг ${event.data.text.slice(5)}` } });
        assert.equal(reply.result.structuredContent.state, 'sent');
      }
      return { status: 202, body: '' };
    },
    now: () => now,
  };
  base = await listen(createApp(appConfig, deps));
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
  return { deps, store, signingKey, queue, replies, probeReplies, deliveries, post, rpc, subscribe, update, telegram, deliver,
    async restart() { base = await listen(createApp(appConfig, deps)); },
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

const family = { chatId: '-1001234567890123', userIds: ['456', '457'], botId: '9000', botUsername: 'family_test_bot' };
const familyConfig = { ...config, familyGroups: [family] };
const routeFor = (thread: number | 'group') => `regular:${family.chatId}:${thread}`;
const familyUpdate = (f: Awaited<ReturnType<typeof fixture>>, id: number, thread = 71) => ({
  update_id: id, message: { ...f.update(id).message, message_id: id, text: '@family_test_bot вопрос',
    chat: { id: Number(family.chatId), type: 'supergroup', is_forum: true }, from: { id: 456, is_bot: false },
    message_thread_id: thread, is_topic_message: true,
    entities: [{ type: 'mention', offset: 0, length: '@family_test_bot'.length }] },
});
const subscribeFamily = (f: Awaited<ReturnType<typeof fixture>>, thread: number | 'group' = 71, authorization = 'Bearer owner-token') => f.rpc('events/subscribe', {
  name: 'telegram.message.received', arguments: { chat_id: family.chatId, route_key: routeFor(thread) },
  delivery: { mode: 'webhook', url: `https://callback.example/family/${thread}`, secret: f.signingKey },
}, { authorization });

test('guest observation is disabled by default and guest updates remain inert', async t => {
  const f = await fixture({ ...familyConfig, allowedUser: '456' });
  assert.ok((await subscribeFamily(f)).result.id);
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  const testMessage = familyUpdate(f, 80).message;
  assert.equal((await f.telegram({ update_id: 80, guest_message: { ...testMessage, guest_query_id: 'private-query' } })).status, 200);
  assert.equal(logger.mock.callCount(), 0);
  assert.equal(await f.store.get('event:tg_80'), undefined);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.replies.length, 0);
  assert.equal(f.queue.size, 0);
});

test('the temporary webhook probe logs only owner metadata and correlates the observed chat/topic pair', async t => {
  const f = await fixture({ ...familyConfig, allowedUser: '456', guestDiagnostics: { mode: 'compare', botUsername: family.botUsername } });
  assert.ok((await subscribeFamily(f)).result.id);
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  const base = familyUpdate(f, 81).message;
  const message = { ...base, text: '@family_test_bot тест', from: { ...base.from, username: 'private-user' } };
  const guest = { ...message, guest_query_id: 'private-guest-query' };
  const probes = [
    { update_id: 81, guest_message: guest },
    { update_id: 82, message },
    { update_id: 83, guest_message: { ...guest, from: undefined } },
    { update_id: 84, guest_message: { ...guest, from: { id: 456, is_bot: true } } },
    { update_id: 85, guest_message: { ...guest, sender_chat: message.chat } },
    { update_id: 86, guest_message: { ...guest, from: { id: 457, is_bot: false } } },
    { update_id: 87, message: { ...message, from: { id: 457, is_bot: false } } },
    { update_id: 88, guest_message: { ...guest, message_thread_id: 'invalid-private-thread', guest_query_id: undefined } },
    { update_id: 89, guest_message: { ...guest, from: { id: 456 } } },
  ];
  assert.equal((await f.telegram(probes[0], 'bad-secret')).status, 403);
  for (const update of probes) {
    assert.equal((await f.telegram(update)).status, 200);
    assert.equal(await f.store.get(`event:tg_${update.update_id}`), undefined);
  }
  const logs = logger.mock.calls.map(call => JSON.parse(call.arguments[0]));
  const shared = {
    code: 'BRIDGE_TELEGRAM_GUEST_DIAGNOSTICS', chatType: 'supergroup', isForum: true, isTopicMessage: true,
    chatIdPresent: true, chatIdUsable: true, threadIdPresent: true, threadIdUsable: true,
  };
  assert.match(logs[0].fingerprint, /^[0-9a-f]{24}$/);
  assert.deepEqual(logs, [
    { ...shared, updateType: 'guest_message', guestQueryIdPresent: true, guestQueryIdUsable: true, fingerprint: logs[0].fingerprint },
    { ...shared, updateType: 'message', guestQueryIdPresent: false, guestQueryIdUsable: false, fingerprint: logs[0].fingerprint },
    { ...shared, updateType: 'guest_message', threadIdUsable: false, guestQueryIdPresent: false, guestQueryIdUsable: false },
  ]);
  assert.deepEqual(f.probeReplies, [['guest', 'private-guest-query'], ['regular', family.chatId, 81, 71]]);
  await Promise.all([f.telegram(probes[0]), f.telegram(probes[1]), f.telegram({ ...probes[0], update_id: 92 })]);
  assert.equal(f.probeReplies.length, 2);
  const markers = [...f.store.values].filter(([key]) => key.startsWith('telegram-probe:'));
  assert.equal(markers.length, 2);
  for (const [key, value] of markers) {
    assert.match(key, /^telegram-probe:[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(value as object), ['expiresAt']);
  }
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.replies.length, 0);
  assert.equal(f.queue.size, 0);
});

test('guest-only diagnostics do not intercept regular Telegram messages', async t => {
  const f = await fixture({ ...familyConfig, allowedUser: '456', guestDiagnostics: { mode: 'guest', botUsername: family.botUsername } });
  assert.ok((await subscribeFamily(f)).result.id);
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  const regular = familyUpdate(f, 90);
  regular.message.text = '@family_test_bot тест';
  assert.equal((await f.telegram(regular)).status, 200);
  assert.deepEqual(logger.mock.calls.map(call => JSON.parse(call.arguments[0]).code), ['BRIDGE_TELEGRAM_DELIVERY']);
  assert.equal(f.deliveries.length, 1);
});

test('guest probes require an exact mention and a guest query, and do not retry an ambiguous answer', async t => {
  const f = await fixture({ ...familyConfig, allowedUser: '456', guestDiagnostics: { mode: 'guest', botUsername: family.botUsername } });
  t.mock.method(console, 'info', (_line: string) => undefined);
  let attempts = 0;
  f.deps.answerGuestProbe = async () => { attempts++; throw new Error('Ambiguous diagnostic answer'); };
  const message = { ...familyUpdate(f, 95).message, guest_query_id: 'same-guest-query' };
  await f.telegram({ update_id: 95, guest_message: message });
  await f.telegram({ update_id: 96, guest_message: { ...message, text: '@other_bot тест' } });
  await f.telegram({ update_id: 97, guest_message: { ...message, text: '@family_test_bot тест', guest_query_id: '' } });
  assert.equal(attempts, 0);
  const matched = { ...message, text: '@family_test_bot тест' };
  await Promise.all([f.telegram({ update_id: 98, guest_message: matched }), f.telegram({ update_id: 99, guest_message: matched })]);
  assert.equal(attempts, 1);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.replies.length, 0);
});

test('family mentions and commands use their own subscription, topic context and reply destination', async () => {
  const f = await fixture(familyConfig);
  assert.ok((await f.subscribe()).result.id);
  const authenticate = f.deps.authenticate;
  f.deps.authenticate = async token => token === 'topic-72-token'
    ? { ...await authenticate('owner-token'), grantId: 'topic-72-grant' } : authenticate(token);
  assert.ok((await subscribeFamily(f)).result.id);
  assert.ok((await subscribeFamily(f, 72, 'Bearer topic-72-token')).result.id);
  assert.equal((await f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: family.chatId },
    delivery: { mode: 'webhook', url: 'https://callback.example/family', secret: f.signingKey },
  })).error.code, -32602);
  await f.telegram();
  const first = familyUpdate(f, 43);
  assert.equal((await f.telegram(first)).status, 200);
  const reply = () => f.rpc('tools/call', { name: 'send_reply', arguments: { event_id: 'tg_43', text: 'семейный ответ' } });
  await f.restart();
  await Promise.all([reply(), reply()]);
  await f.telegram(first);
  assert.deepEqual(f.replies, [{ chat: family.chatId, message: 43, text: 'семейный ответ', threadId: 71 }]);
  f.advance(1);
  await f.telegram(familyUpdate(f, 44, 72));
  const followup = familyUpdate(f, 45);
  Object.assign(followup.message, {
    text: '/ask@family_test_bot ещё вопрос',
    from: { id: 457, is_bot: false },
    entities: [{ type: 'bot_command', offset: 0, length: '/ask@family_test_bot'.length }],
    reply_to_message: { ...first.message, from: { id: 456, is_bot: false } },
    quote: { text: 'вопрос' },
  });
  await f.telegram(followup);
  const read = (id: number) => f.rpc('tools/call', { name: 'get_message', arguments: { event_id: `tg_${id}` } });
  const context = (await read(45)).result.structuredContent;
  assert.equal(context.thread_id, 71);
  assert.equal(context.user_id, '457');
  assert.deepEqual(context.reply_context, { message_id: 43, user_id: '456', text: first.message.text, quote: 'вопрос' });
  assert.deepEqual(context.history, [{
    event_id: 'tg_43', message_id: 43, user_id: '456', text: first.message.text,
    response: { message_id: 900, reply_to_message_id: 43, text: 'семейный ответ' },
  }]);
  assert.equal((await read(42)).result.structuredContent.history, undefined);
  assert.equal((await read(44)).error.code, -32602);
  const otherTopic = await f.rpc('tools/call', { name: 'get_message', arguments: { event_id: 'tg_44' } }, { authorization: 'Bearer topic-72-token' });
  assert.deepEqual(otherTopic.result.structuredContent.history, []);
  assert.equal(otherTopic.result.structuredContent.route_key, routeFor(72));
  const attemptedTargets: unknown[][] = [];
  const sendTelegram = f.deps.sendTelegram;
  f.deps.sendTelegram = async (...target) => {
    attemptedTargets.push(target);
    throw new Error('Ambiguous timeout in Telegram');
  };
  const replyOtherTopic = () => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: 'tg_44', text: 'ответ в другой теме' },
  }, { authorization: 'Bearer topic-72-token' });
  assert.equal((await replyOtherTopic()).result.structuredContent.state, 'unknown');
  await f.restart();
  assert.equal((await replyOtherTopic()).result.structuredContent.state, 'unknown');
  assert.deepEqual(attemptedTargets, [[family.chatId, 44, 'ответ в другой теме', 72]]);
  f.deps.sendTelegram = sendTelegram;
  assert.deepEqual(f.deliveries.map(row => JSON.parse(row.body).data.chat_id), ['123', family.chatId, family.chatId, family.chatId]);
  assert.deepEqual(f.deliveries.map(row => [row.url, JSON.parse(row.body).data.route_key]), [
    ['https://callback.example/dot', undefined], ['https://callback.example/family/71', routeFor(71)],
    ['https://callback.example/family/72', routeFor(72)], ['https://callback.example/family/71', routeFor(71)],
  ]);
  assert.deepEqual((await f.rpc('events/unsubscribe', {
    name: 'telegram.message.received', arguments: { chat_id: family.chatId, route_key: routeFor(71) },
    delivery: { mode: 'webhook', url: 'https://callback.example/family/71' },
  })).result, {});
  await f.telegram(familyUpdate(f, 46));
  await f.telegram(f.update(47));
  assert.equal((await read(46)).error.code, -32602);
  assert.equal((await read(45)).error.code, -32602);
  assert.equal((await read(47)).result.structuredContent.text, 'пинг marker');
  await f.telegram(familyUpdate(f, 48, 72));
  assert.equal(f.deliveries.at(-1)!.url, 'https://callback.example/family/72');
});

test('family groups have unique chats and one case-insensitive bot username', () => {
  const first = { chatId: family.chatId, userIds: family.userIds, botUsername: family.botUsername };
  const second = { chatId: '-555', userIds: ['789'], botUsername: first.botUsername.toUpperCase() };
  assert.deepEqual(familyGroups([first, second], family.botId), [
    family, { ...second, botId: family.botId, botUsername: family.botUsername },
  ]);
  assert.throws(() => familyGroups(first, family.botId));
  assert.throws(() => familyGroups([first, first], family.botId));
  assert.throws(() => familyGroups([first, { ...second, botUsername: 'other_bot' }], family.botId));
  assert.throws(() => familyGroups([{ ...first, threadIds: [71] }], family.botId));
});

test('topic changes leave event discovery unchanged and old subscription documents renew in place', async () => {
  const f = await fixture(familyConfig);
  const privateOnly = await fixture();
  const originalSchema = (await f.rpc('events/list')).result.events;
  assert.deepEqual(originalSchema, (await privateOnly.rpc('events/list')).result.events);
  assert.equal(originalSchema[0].inputSchema.properties.chat_id.enum, undefined);
  assert.equal(originalSchema[0].inputSchema.properties.route_key.enum, undefined);

  for (const { key, chat, url, route } of [
    { key: 'subscription', chat: config.allowedChat, url: 'https://callback.example/dot', route: undefined },
    { key: `subscription:${routeFor(71)}`, chat: family.chatId, url: 'https://callback.example/family/71', route: routeFor(71) },
  ]) {
    const id = `sub_${hash(JSON.stringify(['owner', url, 'telegram.message.received', { chat_id: chat, route_key: route }]))}`;
    await f.store.change<Subscription, void>(key, () => ({ result: undefined, value: {
      id, epoch: 'existing-epoch', owner: 'owner', chatId: chat, url, secret: f.signingKey,
      expiresAt: Date.now() + 10_000, verifiedUntil: Date.now() + 10_000, active: true,
      ...(route ? { routeKey: route } : {}),
    } }));
    const renewed = route ? await subscribeFamily(f, 71) : await f.subscribe();
    assert.equal(renewed.result.id, id);
    assert.equal((await f.store.get<Subscription>(key))!.epoch, 'existing-epoch');
  }

  await f.telegram(familyUpdate(f, 65, 900));
  assert.equal(await f.store.get('event:tg_65'), undefined);
  assert.ok((await subscribeFamily(f, 900)).result.id);
  await f.telegram(familyUpdate(f, 66, 900));
  assert.equal(f.deliveries[0]?.url, 'https://callback.example/family/900');
  assert.deepEqual((await f.rpc('events/list')).result.events, originalSchema);
});

test('subscription route must match the authorized chat, canonical syntax and actual group mode', async () => {
  const f = await fixture(familyConfig);
  const delivery = { mode: 'webhook', url: 'https://callback.example/family', secret: f.signingKey };
  for (const args of [
    { chat_id: family.chatId, route_key: routeFor('group') },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:*` },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:071` },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:9007199254740992` },
    { chat_id: family.chatId, route_key: 'regular:-123:71' },
    { chat_id: '-123', route_key: 'regular:-123:71' },
    { chat_id: config.allowedChat, route_key: routeFor(71) },
  ]) {
    assert.equal((await f.rpc('events/subscribe', { name: 'telegram.message.received', arguments: args, delivery })).error.code, -32602);
  }
  f.deps.isPrivateFamilyChat = async () => false;
  assert.equal((await subscribeFamily(f)).error.code, -32602);
  assert.equal(f.store.values.size, 0);
});

test('family ingestion drops unverified guests, public chats, outsiders, background text and foreign references', async () => {
  const f = await fixture(familyConfig);
  assert.ok((await subscribeFamily(f)).result.id);
  const base = familyUpdate(f, 51);
  const denied = [
    { update_id: 51, guest_message: { ...base.message, guest_query_id: 'unbound-query' } },
    { ...base, message: { ...base.message, guest_query_id: 'not-a-regular-chat' } },
    { ...base, message: { ...base.message, entities: [], text: 'background text' } },
    { ...base, message: { ...base.message, from: { id: 444, is_bot: false } } },
    { ...base, message: { ...base.message, from: { id: 456, is_bot: true } } },
    { ...base, message: { ...base.message, sender_chat: base.message.chat } },
    { ...base, message: { ...base.message, chat: { id: -123, type: 'supergroup' } } },
    { ...base, message: { ...base.message, chat: { ...base.message.chat, username: 'public_family' } } },
  ];
  for (const update of denied) assert.equal((await f.telegram(update)).status, 200);
  f.deps.isPrivateFamilyChat = async () => false;
  assert.equal((await f.telegram(base)).status, 200);
  assert.equal(await f.store.get('event:tg_51'), undefined);
  assert.equal(f.deliveries.length, 0);
  f.deps.isPrivateFamilyChat = async () => true;
  const originalBotMessage = { ...base.message, from: { id: 9000, is_bot: true } };
  const reply = familyUpdate(f, 52);
  Object.assign(reply.message, { text: 'ответ боту', entities: [], reply_to_message: originalBotMessage });
  assert.equal((await f.telegram(reply)).status, 200);
  const outside = familyUpdate(f, 53);
  Object.assign(outside.message, { reply_to_message: { ...originalBotMessage, message_thread_id: 72 }, quote: { text: 'foreign secret' } });
  await f.telegram(outside);
  assert.equal((await f.store.get<Message>('event:tg_52'))?.family?.reference?.user_id, '9000');
  assert.equal((await f.store.get<Message>('event:tg_53'))?.family?.reference, undefined);
  assert.equal(f.deliveries.length, 2);
});

test('General requires a verified forum thread and the plain-group route accepts only a non-forum message', async () => {
  const forum = await fixture(familyConfig);
  assert.ok((await subscribeFamily(forum, 1)).result.id);
  const general = familyUpdate(forum, 60, 1);
  const { message_thread_id: _thread, is_topic_message: _topic, ...noThread } = general.message;
  await forum.telegram({ update_id: 59, message: noThread });
  await forum.telegram({ update_id: 58, message: { ...noThread, message_thread_id: 1 } });
  await forum.telegram(general);
  assert.equal(await forum.store.get('event:tg_59'), undefined);
  assert.equal(await forum.store.get('event:tg_58'), undefined);
  assert.equal(JSON.parse(forum.deliveries[0]!.body).data.route_key, routeFor(1));

  const plain = await fixture(familyConfig);
  plain.deps.isPrivateFamilyChat = async (_chatId, threadId) => threadId === null;
  assert.equal((await subscribeFamily(plain, 1)).error.code, -32602);
  assert.ok((await subscribeFamily(plain, 'group')).result.id);
  await plain.telegram(general);
  await plain.telegram({ update_id: 61, message: { ...noThread, chat: { ...noThread.chat, is_forum: false } } });
  assert.equal(await plain.store.get('event:tg_60'), undefined);
  assert.equal(JSON.parse(plain.deliveries[0]!.body).data.route_key, routeFor('group'));
  assert.equal(JSON.parse(plain.deliveries[0]!.body).data.thread_id, null);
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

test('Telegram webhook logs confirmed direct delivery and queue outcomes without message data', async t => {
  const f = await fixture(); await f.subscribe();
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  assert.equal((await f.telegram()).status, 200);
  assert.equal((await f.telegram()).status, 200);
  const queuedUpdate = f.update(43);
  f.failNextDelivery();
  const enqueue = f.deps.enqueue;
  f.deps.enqueue = async () => { throw new Error('Queue unavailable'); };
  assert.equal((await f.telegram(queuedUpdate)).status, 503);
  f.deps.enqueue = enqueue;
  assert.equal((await f.telegram(queuedUpdate)).status, 200);
  assert.equal((await f.telegram(queuedUpdate)).status, 200);
  assert.equal((await f.deliver('tg_43')).status, 204);
  const code = 'BRIDGE_TELEGRAM_DELIVERY';
  assert.deepEqual(logger.mock.calls.map(call => JSON.parse(call.arguments[0])), [
    { code, eventId: 'tg_42', result: 'delivered_directly' },
    { code, eventId: 'tg_43', result: 'queued' },
    { code, eventId: 'tg_43', result: 'queue_already_exists' },
  ]);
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

test('owner private topics keep exact routes, scoped history and durable replies', async () => {
  const f = await fixture();
  const subscribeTopic = (route: string) => f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: config.allowedChat, route_key: route },
    delivery: { mode: 'webhook', url: 'https://callback.example/private/' + route, secret: f.signingKey },
  });
  const context = (id: number) => f.rpc('tools/call', { name: 'get_message', arguments: { event_id: `tg_${id}` } });
  const reply = (id: number) => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: `tg_${id}`, text: 'topic reply' },
  });
  const update = (id: number, thread: number, text: string) => ({
    update_id: id, message: {
      ...f.update(id).message, message_id: id, message_thread_id: thread, is_topic_message: true, text,
    },
  });
  assert.ok((await f.subscribe()).result.id);
  await f.telegram(f.update(990));
  assert.ok((await context(990)).result.structuredContent);
  assert.equal(JSON.parse(f.deliveries[0]!.body).data.route_key, undefined);
  assert.equal((await subscribeTopic('private:123:71')).error.code, -32602);

  f.deps.privateTopicsEnabled = async () => true;
  for (const invalid of ['private:123:1', 'private:123:071', 'private:123:*', 'private:456:71', 'regular:123:71']) {
    assert.equal((await subscribeTopic(invalid)).error.code, -32602);
  }
  for (const thread of [71, 72]) {
    assert.ok((await subscribeTopic(`private:123:${thread}`)).result.id);
  }

  for (const [id, thread, text] of [[991, 71, 'marker A'], [992, 72, 'marker B'], [993, 71, 'follow A'], [994, 72, 'follow B']] as const) {
    assert.equal((await f.telegram(update(id, thread, text))).status, 200);
  }
  const valid = update(995, 71, 'do not process');
  for (const message of [
    f.update(995).message,
    { ...valid.message, message_thread_id: undefined },
    { ...valid.message, is_topic_message: undefined },
    { ...valid.message, message_thread_id: 1 },
    { ...valid.message, message_thread_id: -71 },
    { ...valid.message, message_thread_id: 9007199254740992 },
    { ...valid.message, from: { id: 456, is_bot: false } },
    { ...valid.message, sender_chat: { id: 123 } },
    { ...valid.message, forward_origin: { type: 'user' } },
    update(995, 73, 'unsubscribed').message,
  ]) {
    assert.equal((await f.telegram({ update_id: 995, message })).status, 200);
    assert.equal(await f.store.get('event:tg_995'), undefined);
  }
  assert.equal((await f.telegram({ update_id: 995, guest_message: valid.message })).status, 200);
  assert.equal(await f.store.get('event:tg_995'), undefined);

  for (const [id, thread, prior] of [[993, 71, 'marker A'], [994, 72, 'marker B']] as const) {
    const result = (await context(id)).result.structuredContent;
    assert.equal(result.route_key, `private:123:${thread}`);
    assert.deepEqual(result.history.map((item: Message) => item.text), [prior]);
    assert.equal((await reply(id)).result.structuredContent.state, 'sent');
    await f.telegram(update(id, thread, 'ignored duplicate'));
    assert.equal((await reply(id)).result.structuredContent.state, 'sent');
  }
  assert.equal(f.deliveries.length, 5);
  assert.deepEqual(f.replies, [
    { chat: '123', message: 993, threadId: 71, text: 'topic reply' },
    { chat: '123', message: 994, threadId: 72, text: 'topic reply' },
  ]);
  f.deps.privateTopicsEnabled = async () => { throw new Error('getMe unavailable'); };
  assert.equal((await f.telegram(f.update(996))).status, 503);
  assert.equal(await f.store.get('event:tg_996'), undefined);
});

test('closed groups with the same topic number have independent senders, contexts and replies', async () => {
  const second = { ...family, chatId: '-1009876543210123', userIds: ['678', '679'] };
  const cfg = { ...config, familyGroups: [{ ...family, userIds: [...family.userIds] }, second] };
  const f = await fixture(cfg);
  const publicChats = new Set<string>();
  f.deps.isPrivateFamilyChat = async (chat, thread) => cfg.familyGroups.some(group => group.chatId === chat) &&
    !publicChats.has(chat) && thread === 71;
  const route = (chat: string) => `regular:${chat}:71`;
  const subscribe = (chat: string, key = route(chat)) => f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: chat, route_key: key },
    delivery: { mode: 'webhook', url: 'https://callback.example/closed/' + chat, secret: f.signingKey },
  });
  const update = (id: number, chat: string, userId: number, marker: string) => {
    const base = familyUpdate(f, id);
    return { ...base, message: {
      ...base.message, chat: { ...base.message.chat, id: Number(chat) },
      from: { id: userId, is_bot: false }, text: `@family_test_bot ${marker}`,
    } };
  };
  const context = (id: number) => f.rpc('tools/call', { name: 'get_message', arguments: { event_id: `tg_${id}` } });
  const reply = (id: number) => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: `tg_${id}`, text: 'group reply' },
  });
  assert.equal((await subscribe(second.chatId, route(family.chatId))).error.code, -32602);
  for (const chat of [family.chatId, second.chatId]) assert.ok((await subscribe(chat)).result.id);

  for (const item of [
    update(970, family.chatId, 456, 'first group'),
    update(971, second.chatId, 678, 'second group'),
    update(972, family.chatId, 457, 'follow first'),
    update(973, second.chatId, 679, 'follow second'),
  ]) assert.equal((await f.telegram(item)).status, 200);

  for (const [id, chat, marker] of [[972, family.chatId, 'first group'], [973, second.chatId, 'second group']] as const) {
    const result = (await context(id)).result.structuredContent;
    assert.equal(result.route_key, route(chat));
    assert.deepEqual(result.history.map((item: Message) => item.text), [`@family_test_bot ${marker}`]);
    assert.equal((await reply(id)).result.structuredContent.state, 'sent');
  }
  assert.deepEqual(f.replies.map(({ chat, message, threadId }) => [chat, message, threadId]), [
    [family.chatId, 972, 71], [second.chatId, 973, 71],
  ]);
  publicChats.add(second.chatId);
  assert.equal((await context(973)).error.code, -32602);
  assert.ok((await context(972)).result.structuredContent);
  for (const item of [
    update(974, second.chatId, 678, 'public'),
    update(974, family.chatId, 678, 'wrong author'),
    update(974, '-1005555555555', 456, 'unknown group'),
  ]) {
    await f.telegram(item);
    assert.equal(await f.store.get('event:tg_974'), undefined);
  }
  publicChats.clear();
  cfg.familyGroups[0]!.userIds = ['457'];
  assert.equal((await context(970)).error.code, -32602);
  assert.equal((await reply(970)).error.code, -32602);
  assert.deepEqual((await context(972)).result.structuredContent.history, []);
  await f.telegram(update(974, family.chatId, 456, 'removed author'));
  cfg.familyGroups.pop();
  assert.equal((await context(973)).error.code, -32602);
  assert.equal((await reply(973)).error.code, -32602);
  await f.telegram(update(974, second.chatId, 679, 'removed group'));
  assert.equal(await f.store.get('event:tg_974'), undefined);
  assert.equal(f.deliveries.length, 4);
});
