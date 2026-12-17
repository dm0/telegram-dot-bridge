import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { createServer, type Server } from 'node:http';
import { Webhook } from 'standardwebhooks';
import { createApp } from '../src/bridge.js';
import type { GroupAccess } from '../src/access.js';
import { hash } from '../src/security.js';
import type { Config, Dependencies, FamilyGroup, Message, Store, Subscription } from '../src/model.js';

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
  publicUrl: 'https://bridge.example', adminUserId: '123',
  telegramBotId: '9000', allowedSubject: 'owner', telegramSecret: 'test-telegram-secret',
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

async function fixture(appConfig: Config = config, groups: FamilyGroup[] = []) {
  const store = new TestStore();
  if (groups.length) store.values.set('telegram-group-access', { groups: structuredClone(groups) });
  const signingKey = `whsec_${randomBytes(32).toString('base64')}`;
  const queue = new Set<string>();
  const replies: { chat: string; message: number; text: string; threadId?: number }[] = [];
  const acknowledged: string[] = [];
  const adminReplies: { messageId: number; text: string; threadId?: number; markup?: Record<string, unknown> }[] = [];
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
    async answerAdminCallback(queryId) { acknowledged.push(queryId); },
    async sendAdmin(messageId, text, threadId, markup) { adminReplies.push({ messageId, text, threadId, markup }); },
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
  return { deps, store, signingKey, queue, replies, adminReplies, acknowledged, probeReplies, deliveries, post, rpc, subscribe, update, telegram, deliver,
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
  const f = await fixture({ ...config, adminUserId: '456' }, [family]);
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
  const f = await fixture({ ...config, adminUserId: '456', guestDiagnostics: { mode: 'compare', botUsername: family.botUsername } }, [family]);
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
  const f = await fixture({ ...config, adminUserId: '456', guestDiagnostics: { mode: 'guest', botUsername: family.botUsername } }, [family]);
  assert.ok((await subscribeFamily(f)).result.id);
  const logger = t.mock.method(console, 'info', (_line: string) => undefined);
  const regular = familyUpdate(f, 90);
  regular.message.text = '@family_test_bot тест';
  assert.equal((await f.telegram(regular)).status, 200);
  assert.deepEqual(logger.mock.calls.map(call => JSON.parse(call.arguments[0]).code), ['BRIDGE_TELEGRAM_DELIVERY']);
  assert.equal(f.deliveries.length, 1);
});

test('guest probes require an exact mention and a guest query, and do not retry an ambiguous answer', async t => {
  const f = await fixture({ ...config, adminUserId: '456', guestDiagnostics: { mode: 'guest', botUsername: family.botUsername } }, [family]);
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
  const f = await fixture(config, [family]);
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

test('topic changes leave event discovery unchanged and old subscription documents renew in place', async () => {
  const f = await fixture(config, [family]);
  const privateOnly = await fixture();
  const originalSchema = (await f.rpc('events/list')).result.events;
  assert.deepEqual(originalSchema, (await privateOnly.rpc('events/list')).result.events);
  assert.equal(originalSchema[0].inputSchema.properties.chat_id.enum, undefined);
  assert.equal(originalSchema[0].inputSchema.properties.route_key.enum, undefined);

  for (const { key, chat, url, route } of [
    { key: 'subscription', chat: config.adminUserId, url: 'https://callback.example/dot', route: undefined },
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
  const f = await fixture(config, [family]);
  const delivery = { mode: 'webhook', url: 'https://callback.example/family', secret: f.signingKey };
  for (const args of [
    { chat_id: family.chatId, route_key: routeFor('group') },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:*` },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:071` },
    { chat_id: family.chatId, route_key: `regular:${family.chatId}:9007199254740992` },
    { chat_id: family.chatId, route_key: 'regular:-123:71' },
    { chat_id: '-123', route_key: 'regular:-123:71' },
    { chat_id: config.adminUserId, route_key: routeFor(71) },
  ]) {
    assert.equal((await f.rpc('events/subscribe', { name: 'telegram.message.received', arguments: args, delivery })).error.code, -32602);
  }
  f.deps.isPrivateFamilyChat = async () => false;
  assert.equal((await subscribeFamily(f)).error.code, -32602);
  assert.equal(await f.store.get(`subscription:${routeFor(71)}`), undefined);
});

test('family ingestion drops unverified guests, public chats, outsiders, background text and foreign references', async () => {
  const f = await fixture(config, [family]);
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
  const forum = await fixture(config, [family]);
  assert.ok((await subscribeFamily(forum, 1)).result.id);
  const general = familyUpdate(forum, 60, 1);
  const { message_thread_id: _thread, is_topic_message: _topic, ...noThread } = general.message;
  await forum.telegram({ update_id: 59, message: noThread });
  await forum.telegram({ update_id: 58, message: { ...noThread, message_thread_id: 1 } });
  await forum.telegram(general);
  assert.equal(await forum.store.get('event:tg_59'), undefined);
  assert.equal(await forum.store.get('event:tg_58'), undefined);
  assert.equal(JSON.parse(forum.deliveries[0]!.body).data.route_key, routeFor(1));

  const plain = await fixture(config, [family]);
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
  const { tools } = (await f.rpc('tools/list')).result;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name).sort(),
    ['get_message', 'list_unsubscribed_routes', 'send_reply']);
  const send = tools.find((tool: { name: string }) => tool.name === 'send_reply');
  assert.deepEqual(send.inputSchema.required, ['event_id', 'text']);
  assert.equal(send.inputSchema.properties.reply_id.type, 'string');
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
    name: 'telegram.message.received', arguments: { chat_id: config.adminUserId, route_key: route },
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
  const f = await fixture(config, [family, second]);
  const publicChats = new Set<string>();
  f.deps.isPrivateFamilyChat = async (chat, thread) => [family.chatId, second.chatId].includes(chat) &&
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
  await f.store.change<GroupAccess, void>('telegram-group-access', current => ({
    value: { groups: [{ ...family, userIds: ['457'] }, second] }, result: undefined,
  }));
  assert.equal((await context(970)).error.code, -32602);
  assert.equal((await reply(970)).error.code, -32602);
  assert.deepEqual((await context(972)).result.structuredContent.history, []);
  await f.telegram(update(974, family.chatId, 456, 'removed author'));
  await f.store.change<GroupAccess, void>('telegram-group-access', current => ({
    value: { groups: current!.groups.filter(group => group.chatId !== second.chatId) }, result: undefined,
  }));
  assert.equal((await context(973)).error.code, -32602);
  assert.equal((await reply(973)).error.code, -32602);
  await f.telegram(update(974, second.chatId, 679, 'removed group'));
  assert.equal(await f.store.get('event:tg_974'), undefined);
  assert.equal(f.deliveries.length, 4);
});

test('owner access commands enroll, revoke and disable without forwarding administrative updates', async () => {
  const f = await fixture();
  const second = '-1009876543210123';
  const publicChat = '-1005666666666';
  const closed = new Set([family.chatId, second]);
  f.deps.verifyGroup = async chatId => closed.has(chatId) ? { botId: family.botId, botUsername: family.botUsername } : undefined;
  const state = () => f.store.get<GroupAccess>('telegram-group-access');
  const schema = () => f.rpc('events/list');
  const originalSchema = (await schema()).result;
  const update = (id: number, fields: Record<string, unknown>) => ({
    ...f.update(id), message: { ...f.update(id).message, message_id: id, ...fields },
  });
  let id = 1100;
  const access = (text: string) => f.telegram(update(++id, { text }));
  const confirmation = () => f.adminReplies.at(-1)!.text.match(/\/access confirm [a-f0-9]{32}/)?.[0];
  const selection = () => {
    const keyboard = f.adminReplies.at(-1)!.markup!.keyboard as Record<string, any>[][];
    return keyboard[0]![0]!;
  };
  assert.ok((await f.subscribe()).result.id);
  assert.equal((await f.telegram(update(++id, { text: '/access' }), 'wrong')).status, 403);
  for (const fields of [
    { from: { id: 456, is_bot: false } },
    { chat: { id: Number(family.chatId), type: 'supergroup' } },
    { sender_chat: { id: 123 } },
    { forward_origin: { type: 'user' } },
  ]) await f.telegram(update(++id, { text: '/access', ...fields }));
  assert.equal(f.adminReplies.length, 0);
  await access(`/access add-group ${publicChat}`);
  assert.match(f.adminReplies.at(-1)!.text, /Не удалось/);
  assert.equal(await state(), undefined);

  await access('/access add-group');
  const chatPicker = selection().request_chat;
  assert.equal(chatPicker.bot_is_member, true);
  assert.equal(chatPicker.chat_has_username, false);
  const shared = (id: number) => update(id, { text: undefined, chat_shared: { chat_id: Number(family.chatId), request_id: chatPicker.request_id } });
  await f.telegram(update(++id, { ...shared(id).message, from: { id: 456, is_bot: false } }));
  assert.equal((await state())?.flow?.kind, 'pick');
  await f.telegram(shared(++id));
  assert.deepEqual((await state())?.groups, []);
  const firstConfirm = confirmation()!;
  assert.ok(firstConfirm);
  const concurrent = update(++id, { text: firstConfirm });
  const total = f.adminReplies.length;
  await Promise.all([f.telegram(concurrent), f.telegram(concurrent)]);
  assert.equal(f.adminReplies.length, total + 1);
  assert.deepEqual((await state())?.groups[0]?.userIds, ['123']);
  await access(firstConfirm);
  assert.match(f.adminReplies.at(-1)!.text, /устарело/);
  assert.equal((await state())?.groups.length, 1);

  await access(`/access add-group ${second}`);
  const secondConfirm = confirmation()!;
  assert.ok(secondConfirm);
  closed.delete(second);
  await access(secondConfirm);
  assert.match(f.adminReplies.at(-1)!.text, /Не удалось/);
  assert.equal((await state())?.groups.length, 1);
  closed.add(second);

  await access(`/access add-group ${second}`);
  const expired = confirmation()!;
  f.advance(5 * 60_000 + 1);
  await access(expired);
  assert.equal((await state())?.groups.length, 1);
  await access(`/access add-group ${second}`);
  await access(confirmation()!);
  await access(`/access add-user ${family.chatId}`);
  const userPicker = selection().request_users;
  await f.telegram(update(++id, { text: undefined, users_shared: { request_id: userPicker.request_id + 1, users: [{ user_id: 999 }] } }));
  assert.equal((await state())?.flow?.kind, 'pick');
  await f.telegram(update(++id, { text: undefined, users_shared: { request_id: userPicker.request_id, users: [{ user_id: 456 }] } }));
  assert.deepEqual((await state())?.groups[0]?.userIds, ['123']);
  await access(confirmation()!);
  async function selectSecondUser() {
    await access(`/access add-user ${second}`);
    const request_id = selection().request_users.request_id;
    await f.telegram(update(++id, { text: undefined, users_shared: { request_id, users: [{ user_id: 678 }] } }));
    await access(confirmation()!);
  }
  await access(`/access add-user ${second} 678`);
  assert.deepEqual((await state())?.groups[1]?.userIds, ['123']);
  await selectSecondUser();
  await access(`/access users ${second}`);
  assert.match(f.adminReplies.at(-1)!.text, /678/);
  assert.doesNotMatch(f.adminReplies.at(-1)!.text, /456/);
  assert.deepEqual((await state())?.groups.map(group => group.userIds), [['123', '456'], ['123', '678']]);
  await selectSecondUser();
  assert.equal(f.adminReplies.at(-1)!.text, 'Изменений нет.');
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual((await schema()).result, originalSchema);
  await f.telegram(f.update(++id));
  assert.equal(f.deliveries.length, 1);

  assert.ok((await subscribeFamily(f)).result.id);
  const secondRoute = `regular:${second}:71`;
  assert.ok((await f.rpc('events/subscribe', {
    name: 'telegram.message.received', arguments: { chat_id: second, route_key: secondRoute },
    delivery: { mode: 'webhook', url: 'https://callback.example/second', secret: f.signingKey },
  })).result.id);
  const otherUpdate = familyUpdate(f, ++id);
  otherUpdate.message.chat.id = Number(second);
  otherUpdate.message.from.id = 678;
  await f.telegram(otherUpdate);
  const firstUpdate = familyUpdate(f, ++id);
  f.failNextDelivery();
  await f.telegram(firstUpdate);
  assert.ok(f.queue.has(`tg_${firstUpdate.update_id}`));

  await access(`/access revoke-user ${family.chatId} 456`);
  await access(confirmation()!);
  assert.equal((await f.deliver(`tg_${firstUpdate.update_id}`)).status, 204);
  const tool = (name: string, eventId: number) => f.rpc('tools/call', {
    name, arguments: { event_id: `tg_${eventId}`, ...(name === 'send_reply' ? { text: 'reply' } : {}) },
  });
  assert.equal((await tool('get_message', firstUpdate.update_id)).error.code, -32602);
  assert.equal((await tool('send_reply', firstUpdate.update_id)).error.code, -32602);
  assert.ok((await tool('get_message', otherUpdate.update_id)).result);
  await access(`/access disable ${second}`);
  await access(confirmation()!);
  assert.equal((await tool('get_message', otherUpdate.update_id)).error.code, -32602);
  assert.equal((await tool('send_reply', otherUpdate.update_id)).error.code, -32602);
  assert.ok(await f.store.get(`subscription:${secondRoute}`));
  assert.ok(await f.store.get(`event:tg_${otherUpdate.update_id}`));
  assert.ok(await f.store.get(`event:tg_${firstUpdate.update_id}`));
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.replies.length, 0);
});

test('admin confirmation and previews stay in the confirmed private topic', async () => {
  const f = await fixture(config, [family]);
  f.deps.privateTopicsEnabled = async () => true;
  const command = (id: number, text: string, threadId?: number) => f.telegram({
    ...f.update(id), message: {
      ...f.update(id).message, message_id: id, text,
      ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
    },
  });
  await command(1200, '/access');
  assert.equal(f.adminReplies.length, 0);
  await command(1201, `/access disable ${family.chatId}`, 71);
  const confirm = f.adminReplies.at(-1)!.text.match(/\/access confirm [a-f0-9]{32}/)![0];
  await command(1202, confirm, 72);
  assert.match(f.adminReplies.at(-1)!.text, /устарело/);
  await command(1203, confirm, 71);
  assert.deepEqual(f.adminReplies.map(reply => reply.threadId), [71, 72, 71]);
  assert.match(f.adminReplies.at(-1)!.text, /отключена/);
  assert.equal(f.deliveries.length, 0);
});

test('inline access menu is scoped to the owner and topic, with one-time changes', async () => {
  const second = { ...family, chatId: '-1009876543210123', userIds: ['678', '998'] };
  const third = '-1005555555555';
  const f = await fixture(config, [{ ...family, userIds: ['123', ...family.userIds] }, second]);
  f.deps.getGroupMemberProfile = async (chat, member) => {
    if (chat === family.chatId && member === '456') return { first_name: 'Старый', username: 'known_user' };
    if (member === '457') throw new Error('lookup timed out');
  };
  f.deps.privateTopicsEnabled = async () => true;
  f.deps.getGroupTitle = async chatId => chatId === family.chatId ? 'Семья' : undefined;
  f.deps.verifyGroup = async chatId => chatId === third
    ? { botId: family.botId, botUsername: family.botUsername } : undefined;
  const state = () => f.store.get<GroupAccess>('telegram-group-access');
  let id = 1300;
  let latestAck = '';
  const message = (fields: Record<string, unknown>, threadId = 71) => ({
    ...f.update(++id).message, message_id: id, message_thread_id: threadId, is_topic_message: true, ...fields,
  });
  const update = (fields: Record<string, unknown>) => {
    const input = message(fields);
    return f.telegram({ update_id: id, message: input });
  };
  const buttons = () => {
    const keyboard = f.adminReplies.at(-1)!.markup!.inline_keyboard as { text: string; callback_data: string }[][];
    return keyboard.flat();
  };
  const key = (label: string) => {
    const target = buttons().find(item => item.text === label);
    assert.ok(target, `button ${label}`);
    assert.ok(Buffer.byteLength(target.callback_data) <= 64);
    assert.match(target.callback_data, /^access:[a-f0-9]{24}:[0-9]{1,2}$/);
    return target.callback_data;
  };
  const press = async (data: string, threadId = 71, userId = 123, fields: Record<string, unknown> = {}) => {
    const input = message({ from: { id: 9000, is_bot: true }, ...fields }, threadId);
    latestAck = `query-${id}`;
    return f.telegram({ update_id: id, callback_query: {
      id: latestAck, data, message: input, from: { id: userId, is_bot: false },
    } });
  };
  const openGroup = async (label: string) => { await update({ text: '/access' }); await press(key(label)); };

  await openGroup(`Семья (${family.chatId})`);
  assert.equal(f.adminReplies.at(-1)!.threadId, 71);
  assert.ok(f.acknowledged.includes(latestAck));
  await press(key('Пользователи'));
  assert.match(f.adminReplies.at(-1)!.text, /Старый @known_user \(ID 456\)/);
  assert.match(f.adminReplies.at(-1)!.text, /ID 457/);
  const rows = () => f.adminReplies.at(-1)!.markup!.inline_keyboard as
    { text: string; url?: string; callback_data?: string }[][];
  assert.deepEqual(rows()[0], [{ text: 'ID 123', url: 'tg://user?id=123' }]);
  assert.equal(rows()[1]?.[0]?.url, 'https://t.me/known_user');
  assert.equal(rows()[1]?.[1]?.text, 'Убрать доступ');
  assert.equal(rows()[2]?.[0]?.url, 'tg://user?id=457');
  await update({ text: `/access revoke-user ${family.chatId} 123` });
  assert.deepEqual((await state())?.groups[0]!.userIds, ['123', '456', '457']);
  await openGroup(`Семья (${family.chatId})`);
  await press(key('Пользователи'));
  await press(key('Назад'));
  await press(key('Назад'));
  await press(key(second.chatId));
  await press(key('Пользователи'));
  assert.match(f.adminReplies.at(-1)!.text, /678/);
  assert.doesNotMatch(f.adminReplies.at(-1)!.text, /456/);

  await openGroup(`Семья (${family.chatId})`);
  await press(key('Добавить пользователя'));
  const markup = f.adminReplies.at(-1)!.markup!.keyboard as Record<string, any>[][];
  assert.equal(markup[0]![0]!.request_users.request_name, true);
  assert.equal(markup[0]![0]!.request_users.request_username, true);
  await update({ text: undefined, users_shared: {
    request_id: markup[0]![0]!.request_users.request_id, users: [{ user_id: 998 }],
  } });
  const confirm = key('Подтвердить');
  const cancel = key('Отмена');
  const repliesBefore = f.adminReplies.length;
  await press(confirm, 71, 456);
  await press(confirm, 72);
  await press(confirm, 71, 123, { chat: { id: 456, type: 'private' } });
  await press(confirm.replace(/:\d+$/, ':99'));
  assert.equal(f.adminReplies.length, repliesBefore);
  assert.deepEqual((await state())?.groups[0]!.userIds, ['123', '456', '457']);
  await press(cancel);
  const afterCancel = f.adminReplies.length;
  assert.match(f.adminReplies.at(-1)!.text, /отменено/);
  await press(confirm);
  assert.equal(f.adminReplies.length, afterCancel);
  assert.deepEqual((await state())?.groups[0]!.userIds, ['123', '456', '457']);

  await openGroup(`Семья (${family.chatId})`);
  await press(key('Добавить пользователя'));
  const pick = f.adminReplies.at(-1)!.markup!.keyboard as Record<string, any>[][];
  await update({ text: undefined, users_shared: {
    request_id: pick[0]![0]!.request_users.request_id, users: [{ user_id: 998, first_name: 'Новая', last_name: 'Иванова', username: 'new_user' }],
  } });
  const freshConfirm = key('Подтвердить');
  await Promise.all([press(freshConfirm), press(freshConfirm)]);
  assert.deepEqual((await state())?.groups[0]!.userIds, ['123', '456', '457', '998']);
  assert.deepEqual((await state())?.groups[0]!.userProfiles?.['998'],
    { first_name: 'Новая', last_name: 'Иванова', username: 'new_user' });
  assert.deepEqual((await state())?.groups[1]!.userIds, ['678', '998']);

  await openGroup(`Семья (${family.chatId})`);
  await press(key('Пользователи'));
  const removeNew = () => rows().find(row => row[0]?.url === 'https://t.me/new_user')![1]!.callback_data!;
  await press(removeNew());
  assert.match(f.adminReplies.at(-1)!.text, /Новая Иванова @new_user.*998/);
  assert.match(f.adminReplies.at(-1)!.text, /Семья/);
  const expired = key('Подтвердить');
  f.advance(5 * 60_000 + 1);
  await press(expired);
  assert.ok((await state())?.groups[0]!.userIds.includes('998'));

  await openGroup(`Семья (${family.chatId})`);
  await press(key('Пользователи'));
  await press(removeNew());
  const revoke = key('Подтвердить');
  await press(key('Отмена'));
  await press(revoke);
  assert.ok((await state())?.groups[0]!.userIds.includes('998'));
  await openGroup(`Семья (${family.chatId})`);
  await press(key('Пользователи'));
  await press(removeNew());
  const revokeNow = key('Подтвердить');
  await press(revokeNow);
  await press(revokeNow);
  assert.deepEqual((await state())?.groups[0]!.userIds, ['123', '456', '457']);
  assert.equal((await state())?.groups[0]!.userProfiles?.['998'], undefined);
  assert.deepEqual((await state())?.groups[1]!.userIds, ['678', '998']);
  assert.match(f.adminReplies.at(-1)!.text, /Доступ через мост отозван/);
  assert.match(f.adminReplies.at(-1)!.text, /Семья/);
  assert.doesNotMatch(f.adminReplies.at(-1)!.text, /998/);

  await update({ text: '/access' });
  await press(key('Добавить группу'));
  const picker = f.adminReplies.at(-1)!.markup!.keyboard as Record<string, any>[][];
  await update({ text: undefined, chat_shared: {
    request_id: picker[0]![0]!.request_chat.request_id, chat_id: Number(third),
  } });
  assert.match(f.adminReplies.at(-1)!.text, /-1005555555555/);
  await press(key('Подтвердить'));
  assert.deepEqual((await state())?.groups[2]!.userIds, ['123']);
  await openGroup(second.chatId);
  await press(key('Отключить группу'));
  await press(key('Подтвердить'));
  assert.deepEqual((await state())?.groups.map(group => group.chatId), [family.chatId, third]);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.replies.length, 0);
});

test('inline access menu paginates groups and member selection', async () => {
  const groups = Array.from({ length: 10 }, (_, index) => ({
    ...family, chatId: String(-1000 - index), userIds: Array.from({ length: 10 }, (_, user) => String(100 + user)),
  }));
  const f = await fixture(config, groups);
  let id = 1900;
  await f.telegram({ ...f.update(id), message: { ...f.update(id).message, text: '/access' } });
  const buttons = () => (f.adminReplies.at(-1)!.markup!.inline_keyboard as
    { text: string; callback_data: string }[][]).flat();
  async function press(label: string) {
    const data = buttons().find(item => item.text === label)?.callback_data;
    assert.ok(data);
    await f.telegram({ update_id: ++id, callback_query: {
      id: `query-${id}`, data, from: { id: 123, is_bot: false },
      message: { ...f.update(id).message, from: { id: 9000, is_bot: true } },
    } });
  }
  assert.equal(buttons().some(item => item.text === '-1009'), false);
  await press('Следующая →');
  await press('-1009');
  await press('Пользователи');
  assert.equal(buttons().some(item => item.text === 'ID 109'), false);
  await press('Следующая →');
  assert.equal(buttons().some(item => item.text === 'ID 109'), true);
  await press('← Предыдущая');
  assert.equal(buttons().some(item => item.text === 'ID 100'), true);
});

test('owner discovers exact private topics, then subscribes and replies without replaying the probe', async () => {
  const f = await fixture();
  f.deps.privateTopicsEnabled = async () => true;
  const probe = (id: number, thread: number, text: string) => ({
    update_id: id, message: {
      ...f.update(id).message, message_id: id,
      message_thread_id: thread, is_topic_message: true, text,
      quote: { text: 'PRIVATE_QUOTE' }, reply_to_message: { text: 'PRIVATE_REPLY' },
    },
  });
  const list = async () => (await f.rpc('tools/call', { name: 'list_unsubscribed_routes', arguments: {} })).result.structuredContent;
  const old = probe(501, 71, '/connect Old');
  await f.telegram(old);
  f.advance(1200);
  await f.telegram(probe(502, 72, 'PRIVATE_UNCONNECTED_TEXT'));
  f.advance(1200);
  const main = probe(503, 71, '/connect Main');
  await f.telegram(main);
  await f.telegram(old); await f.telegram(main);
  const snapshot = await list();
  assert.equal(snapshot.event_name, 'telegram.message.received');
  assert.deepEqual(snapshot.routes.map((route: { event_arguments: unknown; label?: string; message_id: number }) =>
    [route.event_arguments, route.label, route.message_id]), [
    [{ chat_id: '123', route_key: 'private:123:71' }, 'Main', 503],
    [{ chat_id: '123', route_key: 'private:123:72' }, undefined, 502],
  ]);
  const records = JSON.stringify([...f.store.values.values()]);
  for (const secret of ['PRIVATE_QUOTE', 'PRIVATE_REPLY', 'PRIVATE_UNCONNECTED_TEXT', 'Old', '/connect']) {
    assert.ok(!records.includes(secret));
    assert.ok(!JSON.stringify(snapshot).includes(secret));
  }
  assert.equal(f.store.values.size, 1);
  assert.equal(f.replies.length, 0);
  assert.equal(f.queue.size, 0);
  const auth = f.deps.authenticate;
  f.deps.authenticate = async token => token === 'other-token' ? { sub: 'other', expiresAt: f.deps.now() + 30_000 } : auth(token);
  const params = { name: 'list_unsubscribed_routes', arguments: {} };
  const denied = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
    { authorization: 'Bearer other-token' });
  assert.equal(denied.status, 401);
  assert.doesNotMatch(await denied.text(), /Main|private:123/);
  assert.equal((await f.rpc('tools/call', { ...params, arguments: { chat_id: '123' } })).error.code, -32602);

  const selected = snapshot.routes[0].event_arguments;
  const subscribe = () => f.rpc('events/subscribe', {
    name: snapshot.event_name, arguments: selected,
    delivery: { mode: 'webhook', url: 'https://callback.example/main', secret: f.signingKey },
  });
  const first = await subscribe();
  assert.ok(first.result.id);
  const epoch = (await f.store.get<Subscription>('subscription:private:123:71'))!.epoch;
  const repeated = await subscribe();
  assert.equal(repeated.result.id, first.result.id);
  assert.equal((await f.store.get<Subscription>('subscription:private:123:71'))!.epoch, epoch);
  assert.equal((await list()).routes.length, 1);

  await f.telegram(main);
  await f.telegram(probe(504, 71, '/connect subscribe now to another route'));
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.queue.size, 0);
  for (const id of [501, 502, 503, 504]) assert.equal(await f.store.get(`event:tg_${id}`), undefined);
  await f.telegram(probe(505, 71, 'пинг подключён'));
  assert.equal(f.deliveries.length, 1);
  const call = (name: string, args: object) =>
    f.rpc('tools/call', { name, arguments: { event_id: 'tg_505', ...args } });
  assert.deepEqual((await call('get_message', {})).result.structuredContent.history, []);
  assert.equal((await call('send_reply', { text: 'понг' })).result.structuredContent.state, 'sent');
  assert.deepEqual(f.replies, [{ chat: '123', message: 505, threadId: 71, text: 'понг' }]);
});

test('route discovery rechecks group access and expiry and excludes background, guests and unclear topics', async () => {
  const group = { ...family, userIds: ['123', '456'] };
  const second = { ...group, chatId: '-1009876543210' };
  const f = await fixture(config, [group, second]);
  const closed = new Set([group.chatId, second.chatId]);
  f.deps.isPrivateFamilyChat = async (chatId, thread) => closed.has(chatId) && thread !== null;
  f.deps.privateTopicsEnabled = async () => true;
  const update = (id: number, chat = group.chatId, threadId = 71) => {
    const base = familyUpdate(f, id, threadId);
    return { ...base, message: {
      ...base.message, chat: { ...base.message.chat, id: Number(chat), title: 'Семья' }, from: { id: 123, is_bot: false },
    } };
  };
  const list = async () => (await f.rpc('tools/call', { name: 'list_unsubscribed_routes', arguments: {} })).result.structuredContent.routes;

  const base = update(601);
  const rejected = [
    { ...base, message: { ...base.message, from: { id: 456, is_bot: false } } },
    { ...base, message: { ...base.message, sender_chat: { id: 123 } } },
    { ...base, message: { ...base.message, forward_origin: { type: 'user' } } },
    { ...base, message: { ...base.message, text: 'PRIVATE_BACKGROUND', entities: [] } },
    { ...base, message: { ...base.message, chat: { ...base.message.chat, username: 'public_group' } } },
    { ...base, message: { ...base.message, message_thread_id: undefined } },
    { ...base, message: { ...base.message, text: '/access', entities: [] } },
    { update_id: 601, guest_message: base.message },
    update(601, '-100111111'),
    f.update(601), // Private General or an omitted topic in Threaded Mode.
  ];
  for (const input of rejected) assert.equal((await f.telegram(input)).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal(f.store.values.size, 1); // Only the pre-existing group allowlist.

  const first = update(602);
  const command = '/connect@family_test_bot';
  await f.telegram({ ...first, message: {
    ...first.message, text: `${command} Группа`, entities: [{ type: 'bot_command', offset: 0, length: command.length }],
  } });
  assert.equal((await list())[0].chat_title, 'Семья');
  assert.equal((await list())[0].label, 'Группа');
  f.advance(1000);
  await f.telegram(update(603, second.chatId, 72));
  assert.deepEqual((await list()).map((route: { event_arguments: unknown }) => route.event_arguments),
    [{ chat_id: second.chatId, route_key: `regular:${second.chatId}:72` },
      { chat_id: group.chatId, route_key: `regular:${group.chatId}:71` }]);
  closed.delete(group.chatId);
  assert.equal((await list()).length, 1);
  closed.add(group.chatId);
  await f.store.change<GroupAccess, void>('telegram-group-access', () => ({
    value: { groups: [{ ...group, userIds: ['456'] }, second] }, result: undefined,
  }));
  assert.equal((await list()).length, 1);
  assert.equal((await list())[0].event_arguments.chat_id, second.chatId);
  const beforeExpiry = update(604, second.chatId, 72);
  f.advance(30 * 60_000);
  assert.deepEqual(await list(), []);
  await f.telegram(beforeExpiry);
  assert.deepEqual(await list(), []);
  assert.equal(f.deliveries.length, 0);
  assert.equal(f.queue.size, 0);
});

test('recent routes cap storage and list size and use the ordinary private chat argument shape', async () => {
  const f = await fixture();
  await f.telegram(f.update(700));
  const params = { name: 'list_unsubscribed_routes', arguments: {} };
  assert.deepEqual((await f.rpc('tools/call', params)).result.structuredContent.routes[0].event_arguments, { chat_id: '123' });
  f.deps.privateTopicsEnabled = async () => true;
  assert.deepEqual((await f.rpc('tools/call', params)).result.structuredContent.routes, []);
  for (let id = 701; id < 738; id++) {
    f.advance(1000);
    const base = f.update(id);
    await f.telegram({ ...base, message: {
      ...base.message, message_id: id, message_thread_id: id, is_topic_message: true, text: '/connect\nPRIVATE_MULTILINE',
    } });
  }
  const saved = await f.store.get<{ routes: unknown[] }>('telegram-recent-routes');
  assert.equal(saved?.routes.length, 32);
  const result = (await f.rpc('tools/call', params)).result.structuredContent.routes;
  assert.equal(result.length, 12);
  assert.equal(result[0].thread_id, 737);
  assert.ok(!JSON.stringify(saved).includes('PRIVATE_MULTILINE'));
});

test('the single Telegram admin ID gates the private topic, access menu and route observations', async () => {
  const f = await fixture({ ...config, adminUserId: '321' }, [family]);
  f.deps.privateTopicsEnabled = async () => true;
  const input = {
    ...f.update().message, message_id: 91, chat: { id: 321, type: 'private' },
    from: { id: 321, is_bot: false }, message_thread_id: 71, is_topic_message: true,
  };
  let id = 899;
  for (const override of [
    { chat: { id: 123, type: 'private' } },
    { from: { id: 123, is_bot: false } },
    { chat: { id: 321, type: 'supergroup' } },
  ]) {
    await f.telegram({ update_id: ++id, message: { ...input, ...override, text: '/access' } });
    await f.telegram({ update_id: ++id, message: { ...input, ...override, text: '/connect Main' } });
  }
  for (const text of ['/access', '/connect@family_test_bot outsider']) {
    const groupUpdate = familyUpdate(f, ++id);
    groupUpdate.message.from.id = 457;
    groupUpdate.message.text = text;
    groupUpdate.message.entities = [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }];
    await f.telegram(groupUpdate);
  }
  assert.equal(f.adminReplies.length, 0);
  assert.equal(await f.store.get('telegram-recent-routes'), undefined);
  await f.telegram({ update_id: ++id, message: { ...input, text: '/access' } });
  await f.telegram({ update_id: ++id, message: { ...input, text: '/connect Main' } });
  assert.equal(f.adminReplies[0]?.threadId, 71);
  const list = await f.rpc('tools/call', { name: 'list_unsubscribed_routes', arguments: {} });
  assert.deepEqual(list.result.structuredContent.routes[0].event_arguments, {
    chat_id: '321', route_key: 'private:321:71',
  });
  assert.ok((await subscribeFamily(f)).result.id);
  const groupUpdate = familyUpdate(f, ++id);
  groupUpdate.message.from.id = 457;
  await f.telegram(groupUpdate);
  assert.equal(f.deliveries.length, 1);
});

test('one Telegram topic receives progress and final replies with per-key deduplication', async () => {
  const f = await fixture(config, [family]);
  assert.ok((await subscribeFamily(f)).result.id);
  const incoming = familyUpdate(f, 1201);
  await f.telegram(incoming);
  const call = (reply_id: string, text: string, extra = {}) => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: 'tg_1201', reply_id, text, ...extra },
  });
  const original = f.deps.sendTelegram;
  let markStarted!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const resumed = new Promise<void>(resolve => { finish = resolve; });
  f.deps.sendTelegram = async (...args) => {
    if (args[2] === 'Сейчас посмотрю') {
      markStarted();
      await resumed;
    }
    return (await original(...args)) + (args[2] === 'Итог' ? 1 : 0);
  };
  const pending = call('progress-1', 'Сейчас посмотрю');
  await started;
  try {
    const repeated = await call('progress-1', 'Сейчас посмотрю');
    assert.equal(repeated.result.structuredContent.state, 'sending');
    assert.equal((await call('progress-1', 'Другой текст')).error.code, -32602);
  } finally {
    finish();
  }
  assert.equal((await pending).result.structuredContent.state, 'sent');
  for (const extra of [{ chat_id: '-456' }, { route_key: routeFor(72) }, { thread_id: 72 }]) {
    assert.equal((await call('final', 'Утечка', extra)).error.code, -32602);
  }
  assert.equal((await call('final', 'Итог')).result.structuredContent.state, 'sent');
  await f.restart();
  await f.telegram(incoming);
  assert.equal((await call('progress-1', 'Сейчас посмотрю')).result.structuredContent.message_id, 900);
  const repeatedFinal = (await call('final', 'Итог')).result.structuredContent;
  assert.deepEqual(repeatedFinal, { event_id: 'tg_1201', reply_id: 'final', state: 'sent', message_id: 901 });
  assert.deepEqual(f.replies, [
    { chat: family.chatId, message: 1201, text: 'Сейчас посмотрю', threadId: 71 },
    { chat: family.chatId, message: 1201, text: 'Итог', threadId: 71 },
  ]);
  assert.equal(f.deliveries.length, 1);

  f.advance(1000);
  await f.telegram(familyUpdate(f, 1202));
  const read = await f.rpc('tools/call', { name: 'get_message', arguments: { event_id: 'tg_1202' } });
  assert.deepEqual(read.result.structuredContent.history[0].response, {
    message_id: 901, reply_to_message_id: 1201, text: 'Итог',
  });
  assert.doesNotMatch(JSON.stringify(read), /Сейчас посмотрю/);
  const stored = await f.store.get<Message>('event:tg_1201');
  assert.equal(stored?.replies?.find(reply => reply.id === 'progress-1')?.text, undefined);
  assert.equal(stored?.replies?.find(reply => reply.id === 'final')?.text, 'Итог');
});

test('an unknown explicit reply is not resent and leaves other keys available', async () => {
  const f = await fixture();
  assert.ok((await f.subscribe()).result.id);
  await f.telegram();
  const original = f.deps.sendTelegram;
  const attempts: string[] = [];
  f.deps.sendTelegram = async (...args) => {
    attempts.push(args[2]);
    if (args[2] === 'проверю') throw new Error('Telegram response lost');
    return original(...args);
  };
  const call = (reply_id: unknown, text = 'итог') => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: 'tg_42', reply_id, text },
  });
  for (const id of ['', null, 'spaces here', 'a'.repeat(65), 'future\n', '../route']) {
    assert.equal((await call(id)).error.code, -32602);
  }
  assert.equal((await call('progress-1', 'проверю')).result.structuredContent.state, 'unknown');
  assert.equal((await call('final')).result.structuredContent.state, 'sent');
  assert.equal((await call('progress-1', 'проверю')).result.structuredContent.state, 'unknown');
  assert.equal((await call('progress-1', 'не проверю')).error.code, -32602);
  for (const id of ['progress-2', 'progress-3']) {
    assert.equal((await call(id, id)).result.structuredContent.state, 'sent');
  }
  assert.equal((await call('progress-4')).error.code, -32602);
  assert.deepEqual(attempts, ['проверю', 'итог', 'progress-2', 'progress-3']);
});

test('preexisting unkeyed reply keeps its receipt and conflict behavior after a keyed send', async () => {
  const f = await fixture();
  assert.ok((await f.subscribe()).result.id);
  await f.telegram();
  await f.store.change<Message, void>('event:tg_42', current => ({
    value: { ...current!, reply: { state: 'sent', hash: hash('старый ответ'), startedAt: f.deps.now(), messageId: 765 } },
    result: undefined,
  }));
  const call = (text: string, reply_id?: string) => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: 'tg_42', text, reply_id },
  });
  const original = { event_id: 'tg_42', state: 'sent', message_id: 765 };
  assert.deepEqual((await call('старый ответ')).result.structuredContent, original);
  assert.equal((await call('другой текст')).error.code, -32602);
  assert.equal((await call('дополнение', 'final')).result.structuredContent.state, 'sent');
  assert.deepEqual((await call('старый ответ')).result.structuredContent, original);
  assert.equal(f.replies.length, 1);
});

test('expired events reject new and repeated reply IDs while awaiting physical TTL', async () => {
  const f = await fixture();
  const initial = f.update();
  assert.ok((await f.subscribe()).result.id);
  await f.telegram(initial);
  const call = (reply_id: string) => f.rpc('tools/call', {
    name: 'send_reply', arguments: { event_id: 'tg_42', reply_id, text: 'test' },
  });
  assert.equal((await call('progress')).result.structuredContent.state, 'sent');
  f.advance(86_400_000);
  await f.store.change<Subscription, void>('subscription', current => ({
    value: { ...current!, expiresAt: f.deps.now() + 60_000 }, result: undefined,
  }));
  assert.equal((await call('progress')).error.code, -32602);
  assert.equal((await call('final')).error.code, -32602);
  assert.equal((await f.store.get<Message>('event:tg_42'))?.replies?.length, 1);
  // Simulate Firestore eventually collecting the event, then replay the old Telegram update.
  f.store.values.delete('event:tg_42');
  await f.telegram(initial);
  assert.equal(await f.store.get('event:tg_42'), undefined);
  assert.equal(f.replies.length, 1);
  assert.equal(f.deliveries.length, 1);
});

async function backgroundFixture() {
  const plain = { ...family, chatId: '-1009876543210' };
  const f = await fixture(config, [family, plain]);
  const authenticate = f.deps.authenticate;
  f.deps.authenticate = async token => ({
    ...await authenticate(token === 'other-grant' ? 'owner-token' : token),
    grantId: token === 'other-grant' ? 'other-grant' : 'owner-grant',
  });
  const sent: { chatId: string; text: string; threadId?: number }[] = [];
  f.deps.sendSubscribedTelegram = async (chatId, text, threadId) => {
    sent.push({ chatId, text, threadId });
    return 990 + sent.length;
  };
  f.deps.isPrivateFamilyChat = async (chatId, thread) => chatId === family.chatId ? thread !== null : chatId === plain.chatId && thread === null;
  f.deps.verifyGroup = async chatId => ({ botId: family.botId, botUsername: chatId === plain.chatId ? plain.botUsername : family.botUsername });
  await f.restart();
  const deliveryId = (label = 'daily-report') => new Date(f.deps.now()).toISOString().slice(0, 19) + 'Z/' + label;
  const call = (route_key: string, delivery_id: string, text = 'synthetic report', extra = {}, token = 'owner-token') =>
    f.rpc('tools/call', { name: 'send_subscribed_message', arguments: { route_key, delivery_id, text, ...extra } },
      { authorization: `Bearer ${token}` });
  const subscribe = (chat_id: string, route_key: string, url = 'https://callback.example/background') =>
    f.rpc('events/subscribe', {
      name: 'telegram.message.received', arguments: { chat_id, route_key },
      delivery: { mode: 'webhook', url, secret: f.signingKey },
    });
  return { ...f, sent, deliveryId, call, subscribeRoute: subscribe, plain };
}

test('background messages use the exact existing subscription route without an event', async () => {
  const f = await backgroundFixture();
  const plainDm = 'private:123:chat';
  const privateTopic = 'private:123:71';
  const plainGroup = `regular:${f.plain.chatId}:group`;
  assert.ok((await f.subscribe()).result.id);
  const existing = await f.store.get<Subscription>('subscription');
  assert.ok((await f.call(plainDm, f.deliveryId())).result.structuredContent.message_id);
  assert.deepEqual(await f.store.get<Subscription>('subscription'), existing);
  f.deps.privateTopicsEnabled = async () => true;
  assert.ok((await f.subscribeRoute('123', privateTopic)).result.id);
  assert.ok((await subscribeFamily(f)).result.id);
  assert.ok((await f.subscribeRoute(f.plain.chatId, plainGroup)).result.id);
  for (const route of [privateTopic, routeFor(71), plainGroup]) {
    assert.equal((await f.call(route, f.deliveryId())).result.structuredContent.state, 'sent');
  }
  assert.deepEqual(f.sent.map(item => [item.chatId, item.threadId]), [
    ['123', undefined], ['123', 71], [family.chatId, 71], [f.plain.chatId, undefined],
  ]);
  for (const route of [plainDm, 'private:123:072', 'private:456:71', routeFor(72), `regular:${f.plain.chatId}:71`]) {
    assert.equal((await f.call(route, f.deliveryId('mismatch'))).error.code, -32602);
  }
  for (const extra of [{ chat_id: '456' }, { thread_id: 72 }, { event_id: 'tg_1' }]) {
    assert.equal((await f.call(privateTopic, f.deliveryId('mismatch'), 'test', extra)).error.code, -32602);
  }
  assert.equal((await f.call(privateTopic, f.deliveryId('foreign'), 'test', {}, 'other-grant')).error.code, -32602);
  assert.equal(f.sent.length, 4);
  assert.equal(f.deliveries.length, 0);
});

test('background sending checks ownership, route membership, explicit unsubscribe and concurrent revocation', async () => {
  const f = await backgroundFixture();
  const route = routeFor(71);
  const key = `subscription:${route}`;
  assert.ok((await subscribeFamily(f)).result.id);
  const active = (await f.store.get<Subscription>(key))!;
  const attempt = () => f.call(route, f.deliveryId());
  const wire = f.deps.verifyGroup;
  f.deps.verifyGroup = async () => undefined;
  assert.equal((await attempt()).error.code, -32602);
  f.deps.verifyGroup = wire;
  for (const subscription of [
    { ...active, owner: 'other' }, { ...active, chatId: f.plain.chatId }, { ...active, routeKey: routeFor(72) },
  ]) {
    await f.store.change<Subscription, void>(key, () => ({ value: subscription, result: undefined }));
    assert.equal((await attempt()).error.code, -32602);
  }
  f.store.values.delete(key);
  assert.equal((await attempt()).error.code, -32602);
  await f.store.change<Subscription, void>(key, () => ({ value: active, result: undefined }));
  const unsubscribe = () => f.rpc('events/unsubscribe', {
    name: 'telegram.message.received', arguments: { chat_id: family.chatId, route_key: route },
    delivery: { mode: 'webhook', url: 'https://callback.example/family/71' },
  });
  const change = f.store.change.bind(f.store);
  f.store.change = async (...args) => {
    const result = await change(...args);
    if (args[0].startsWith('background-delivery:')) {
      f.store.change = change;
      assert.ok((await unsubscribe()).result);
    }
    return result;
  };
  assert.equal((await attempt()).error.data.reason, 'subscription_permission_unavailable');
  assert.equal((await f.store.get<Subscription>(key))!.active, false);
  assert.equal((await attempt()).error.code, -32602);
  assert.equal(f.sent.length, 0);
});

test('unsubscribe is scoped to the same grant and subscription and a new confirmed subscription restores sending', async () => {
  const f = await backgroundFixture();
  const route = routeFor(71);
  const neighbor = routeFor(72);
  const unsubscribe = (url: string, token = 'owner-token') => f.rpc('events/unsubscribe', {
    name: 'telegram.message.received', arguments: { chat_id: family.chatId, route_key: route },
    delivery: { mode: 'webhook', url },
  }, { authorization: `Bearer ${token}` });
  const oldUrl = 'https://callback.example/family/71';
  const newUrl = 'https://callback.example/replacement';
  assert.ok((await subscribeFamily(f)).result.id);
  assert.ok((await subscribeFamily(f, 72)).result.id);
  assert.ok((await unsubscribe(oldUrl, 'other-grant')).result);
  assert.equal((await f.call(route, f.deliveryId('first'))).result.structuredContent.state, 'sent');
  assert.ok((await unsubscribe(oldUrl)).result);
  assert.equal((await f.call(route, f.deliveryId('first'))).error.data.reason, 'subscription_permission_unavailable');
  assert.equal((await f.call(neighbor, f.deliveryId('neighbor'))).result.structuredContent.state, 'sent');
  const old = (await f.store.get<Subscription>(`subscription:${route}`))!;
  f.advance(1000);
  assert.ok((await f.subscribeRoute(family.chatId, route, newUrl)).result.id);
  const replacement = await f.store.get<Subscription>(`subscription:${route}`);
  assert.notEqual(replacement?.id, old.id);
  assert.ok(replacement!.confirmedAt! > old.confirmedAt!);
  assert.ok((await unsubscribe(oldUrl)).result);
  assert.deepEqual(await f.store.get<Subscription>(`subscription:${route}`), replacement);
  assert.equal((await f.call(route, f.deliveryId('after-renewal'))).result.structuredContent.state, 'sent');
});

test('background delivery is atomic, bounded and cannot resume after its timestamp expires', { timeout: 10_000 }, async () => {
  const f = await backgroundFixture();
  assert.ok((await f.subscribe()).result.id);
  const route = 'private:123:chat';
  const id = f.deliveryId();
  const original = f.deps.sendSubscribedTelegram!;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const persist = new Promise<void>(resolve => { release = resolve; });
  f.deps.sendSubscribedTelegram = async (chatId, text, threadId) => {
    if (text === 'slow') {
      entered();
      await persist;
    }
    if (text === 'unknown') throw new Error('response lost');
    return original(chatId, text, threadId);
  };
  await f.restart();
  const pending = f.call(route, id, 'slow');
  await started;
  try {
    assert.equal((await f.call(route, id, 'slow')).result.structuredContent.state, 'sending');
    assert.equal((await f.call(route, id, 'different')).error.code, -32602);
  } finally {
    release();
  }
  assert.equal((await pending).result.structuredContent.state, 'sent');
  const unknown = f.deliveryId('uncertain');
  assert.equal((await f.call(route, unknown, 'unknown')).result.structuredContent.state, 'unknown');
  assert.equal((await f.call(route, unknown, 'unknown')).result.structuredContent.state, 'unknown');
  for (let index = 2; index < 8; index++) {
    assert.equal((await f.call(route, f.deliveryId(`planned-${index}`))).result.structuredContent.state, 'sent');
  }
  assert.equal((await f.call(route, f.deliveryId('over-limit'))).error.code, -32602);
  assert.equal(f.sent.length, 7);
  const buckets = [...f.store.values.entries()].filter(([key]) => key.startsWith('background-delivery:'));
  assert.equal(buckets.length, 1);
  assert.doesNotMatch(JSON.stringify(buckets), /synthetic report|slow/);
  f.advance(86_400_000);
  await f.store.change<Subscription, void>('subscription', current => ({
    value: { ...current!, expiresAt: f.deps.now() + 60_000 }, result: undefined,
  }));
  f.store.values.delete(buckets[0]![0]);
  assert.equal((await f.call(route, id, 'slow')).error.code, -32602);
  assert.equal(f.sent.length, 7);
});

test('legacy verification safely inherits a thirty-day background window without changing inbound expiry', async () => {
  const f = await backgroundFixture();
  const route = 'private:123:chat';
  const day = 86_400_000;
  assert.ok((await f.subscribe()).result.id);
  const { confirmedAt: _confirmed, ...previous } = (await f.store.get<Subscription>('subscription'))!;
  const legacy = { ...previous, verifiedUntil: f.deps.now() - 30 * day + 300_000 + 1000, expiresAt: f.deps.now() - day };
  const save = (value: Subscription) => f.store.change<Subscription, void>('subscription', () => ({ value, result: undefined }));
  await save(legacy);
  assert.ok((await f.rpc('tools/list')).result.tools.some((tool: { name: string }) => tool.name === 'send_subscribed_message'));
  await f.telegram();
  assert.equal(f.deliveries.length, 0);
  const id = f.deliveryId();
  assert.equal((await f.call(route, id)).result.structuredContent.state, 'sent');
  assert.equal((await f.call(route, id)).result.structuredContent.state, 'sent');
  assert.equal(f.sent.length, 1);
  assert.deepEqual(await f.store.get<Subscription>('subscription'), legacy);
  f.advance(1000);
  assert.equal((await f.call(route, id)).error.data.reason, 'subscription_permission_unavailable');
  for (const invalid of [
    { ...legacy, verifiedUntil: 0 }, { ...legacy, verifiedUntil: f.deps.now() + 300_001 },
    { ...legacy, active: false, verifiedUntil: f.deps.now() + 300_000 },
  ]) {
    await save(invalid);
    assert.equal((await f.call(route, f.deliveryId('new'))).error.data.reason, 'subscription_permission_unavailable');
  }
  await save(legacy);
  assert.ok((await f.subscribe()).result.id);
  assert.equal((await f.store.get<Subscription>('subscription'))!.confirmedAt, f.deps.now());
  assert.equal((await f.call(route, f.deliveryId('renewed'))).result.structuredContent.state, 'sent');
});

test('a lone group bot mention resolves the earlier cedar reply separately from pine history', async () => {
  const f = await fixture(config, [family]);
  assert.ok((await subscribeFamily(f)).result.id);
  const key = `subscription:${routeFor(71)}`;
  const existing = await f.store.get<Subscription>(key);
  const source = familyUpdate(f, 1901);
  source.message.text = 'кедр';
  source.message.entities = [];
  await f.telegram(source); // A regular group message is not stored in history.
  f.advance(1);
  const newer = familyUpdate(f, 1902);
  newer.message.text = '@family_test_bot сосна';
  await f.telegram(newer);
  f.advance(1);
  const mention = familyUpdate(f, 1903);
  await f.telegram({ ...mention, message: { ...mention.message, text: '@family_test_bot', reply_to_message: source.message } });

  const event = JSON.parse(f.deliveries[1]!.body);
  assert.equal(f.deliveries.length, 2);
  assert.equal(event.name, 'telegram.message.received');
  assert.equal(event.data.text, '@family_test_bot');
  assert.equal(event.data.has_reply_context, true);
  assert.doesNotMatch(f.deliveries[1]!.body, /кедр|сосна|reply_context":\s*\{/);
  assert.equal(await f.store.get('event:tg_1901'), undefined);
  assert.deepEqual(await f.store.get<Subscription>(key), existing);

  const schema = (await f.rpc('events/list')).result.events[0].payloadSchema;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.has_reply_context.type, 'boolean');
  assert.equal(schema.required.includes('has_reply_context'), false);
  for (const property of Object.keys(event.data)) assert.ok(property in schema.properties);
  const tools = (await f.rpc('tools/list')).result.tools;
  const tool = tools.find((item: { name: string }) => item.name === 'get_message');
  assert.equal(tools.some((item: { name: string }) => item.name === 'send_subscribed_message'), false);
  assert.deepEqual(tool.outputSchema.properties.reply_context.required, ['message_id', 'user_id']);
  assert.equal(tool.outputSchema.required.includes('reply_context'), false);

  const read = (await f.rpc('tools/call', { name: 'get_message', arguments: { event_id: event.eventId } })).result;
  assert.deepEqual(JSON.parse(read.content[0].text), read.structuredContent);
  assert.deepEqual(read.structuredContent.reply_context, { message_id: 1901, user_id: '456', text: 'кедр' });
  assert.deepEqual(read.structuredContent.history.map((entry: Message) => entry.text), ['@family_test_bot сосна']);
});

test('unavailable reply references omit the hint and never expose their text', async () => {
  const f = await fixture(config, [family]);
  assert.ok((await subscribeFamily(f)).result.id);
  const source = { ...familyUpdate(f, 1920).message, text: 'скрытый кедр' };
  for (const [id, reference] of [
    [1921, undefined], [1922, { ...source, message_thread_id: 72 }],
    [1923, { ...source, from: { id: 123456789, is_bot: false } }],
  ] as const) {
    const mention = familyUpdate(f, id);
    await f.telegram({ ...mention, message: { ...mention.message, text: '@family_test_bot', reply_to_message: reference } });
    const webhook = f.deliveries.at(-1)!;
    assert.equal(JSON.parse(webhook.body).data.event_id, `tg_${id}`);
    assert.equal(JSON.parse(webhook.body).data.has_reply_context, undefined);
    assert.doesNotMatch(webhook.body, /скрытый кедр/);
    const read = (await f.rpc('tools/call', { name: 'get_message', arguments: { event_id: `tg_${id}` } })).result;
    assert.equal(read.structuredContent.reply_context, undefined);
    assert.doesNotMatch(JSON.stringify(read), /скрытый кедр/);
  }

  const queued = familyUpdate(f, 1924);
  const update = { ...queued, message: {
    ...queued.message, from: { id: 457, is_bot: false }, text: '@family_test_bot', reply_to_message: source,
  } };
  f.failNextDelivery();
  await f.telegram(update);
  assert.ok(f.queue.has('tg_1924'));
  await f.store.change<GroupAccess, void>('telegram-group-access', current => ({
    value: { ...current!, groups: [{ ...family, userIds: ['457'] }] }, result: undefined,
  }));
  assert.equal((await f.deliver('tg_1924')).status, 204);
  const webhook = f.deliveries.at(-1)!;
  assert.equal(JSON.parse(webhook.body).data.event_id, 'tg_1924');
  assert.equal(JSON.parse(webhook.body).data.has_reply_context, undefined);
  assert.doesNotMatch(webhook.body, /скрытый кедр/);
  const read = (await f.rpc('tools/call', { name: 'get_message', arguments: { event_id: 'tg_1924' } })).result;
  assert.equal(read.structuredContent.reply_context, undefined);
  assert.doesNotMatch(JSON.stringify(read), /скрытый кедр/);
});

test('legacy add-by-ID buttons and pending confirmations cannot enroll users or remove the owner', async () => {
  const group = { ...family, userIds: ['123', '456'] };
  const f = await fixture(config, [group]);
  const webhook = (id: number, text: string) => f.telegram({ ...f.update(id), message: { ...f.update(id).message, text } });
  const expiresAt = f.deps.now() + 60_000;
  const owner = { owner: '123', privateChat: '123', threadId: null };
  await f.store.change('telegram-menu:00112233445566778899aabb', () => ({
    value: { ...owner, expiresAt, revision: 0, actions: [['add-user', group.chatId, '987']] }, result: undefined,
  }));
  await f.telegram({ update_id: 2701, callback_query: {
    id: 'legacy-add', from: { id: 123, is_bot: false }, data: 'access:00112233445566778899aabb:0',
    message: { ...f.update(2701).message, from: { id: 9000, is_bot: true } },
  } });
  const state = () => f.store.get<GroupAccess>('telegram-group-access');
  assert.equal((await state())?.flow, undefined);
  const token = '00112233445566778899aabbccddeeff';
  for (const [updateId, action, userId] of [[2702, 'add-user', '987'], [2703, 'revoke-user', '123']] as const) {
    await f.store.change<GroupAccess, void>('telegram-group-access', current => ({
      value: { ...current!, flow: { ...owner, expiresAt, kind: 'confirm', token, change: { action, groupId: group.chatId, userId } } },
      result: undefined,
    }));
    await webhook(updateId, `/access confirm ${token}`);
    assert.match(f.adminReplies.at(-1)!.text, /недоступна/);
    assert.deepEqual((await state())?.groups[0]?.userIds, ['123', '456']);
  }
});
