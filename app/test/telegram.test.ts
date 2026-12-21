import assert from 'node:assert/strict';
import { test } from 'node:test';
import { telegramTransport } from '../src/telegram.js';

test('Telegram API confirms family chat privacy and targets the original chat, topic and message', async () => {
  const groupId = '-1001234567890123';
  let activeUsernames = ['public_group'];
  let requests = 0;
  const dependencies = telegramTransport({
    adminUserId: '123',
  }, '9000:test-token', async (url, options) => {
    requests++;
    url = String(url);
    assert.equal(new URL(url).origin, 'https://api.telegram.org');
    const request = JSON.parse(options?.body as string);
    if (url.endsWith('/getChat')) {
      assert.deepEqual(request, { chat_id: groupId });
      return Response.json({ ok: true, result: {
        id: Number(groupId), type: 'supergroup', is_forum: true, active_usernames: activeUsernames,
      } });
    }
    assert.ok(url.endsWith('/sendMessage'));
    assert.deepEqual(request, {
      chat_id: groupId, text: 'reply to the family', ...(request.text === 'reply to the family' ? { message_thread_id: 71 } : { text: 'reply in General' }),
      reply_parameters: { message_id: 104, allow_sending_without_reply: false },
      link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true, result: { message_id: 105 } });
  });
  assert.equal(await dependencies.isPrivateFamilyChat!(groupId, 71), false);
  activeUsernames = [];
  assert.equal(await dependencies.isPrivateFamilyChat!(groupId, 71), true);
  assert.equal(await dependencies.isPrivateFamilyChat!(groupId, null), false);
  assert.equal(await dependencies.sendTelegram(groupId, 104, 'reply to the family', 71), 105);
  assert.equal(await dependencies.sendTelegram(groupId, 104, 'reply in General', 1), 105);
  await assert.rejects(dependencies.sendTelegram('840', 104, 'blocked'));
  assert.equal(requests, 5);
});

test('diagnostic replies use the guest query or the original regular topic with fixed text', async () => {
  const chatId = '-1001234';
  const calls: { method: string; body: unknown }[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(init?.body as string) });
    return Response.json({ ok: true, result: { id: Number(chatId), type: 'supergroup', is_forum: true } });
  });
  await telegram.answerGuestProbe!('opaque-query');
  await telegram.sendGroupProbe!(chatId, 12, 71);
  assert.deepEqual(calls, [
    { method: 'answerGuestQuery', body: { guest_query_id: 'opaque-query', result: {
      type: 'article', id: 'guest-diagnostics', title: 'Test received guest_message',
      input_message_content: { message_text: 'Test received guest_message' },
    } } },
    { method: 'getChat', body: { chat_id: chatId } },
    { method: 'sendMessage', body: { chat_id: chatId, message_thread_id: 71, text: 'Test received message',
      reply_parameters: { message_id: 12, allow_sending_without_reply: false },
    } },
  ]);
});

test('Telegram private topic replies have an explicit topic and require the original message', async () => {
  let topics: boolean | undefined = true;
  const sent: unknown[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    if (String(url).endsWith('/getMe')) {
      return Response.json({ ok: true, result: { id: 9000, is_bot: true, has_topics_enabled: topics } });
    }
    assert.ok(String(url).endsWith('/sendMessage'));
    sent.push(JSON.parse(init?.body as string));
    return Response.json({ ok: true, result: { message_id: 101 } });
  });
  assert.equal(await telegram.privateTopicsEnabled(), true);
  await assert.rejects(telegram.sendTelegram('123', 43, 'no topic'));
  assert.equal(await telegram.sendTelegram('123', 43, 'topic', 71), 101);
  topics = false;
  await assert.rejects(telegram.sendTelegram('123', 43, 'wrong mode', 71));
  assert.equal(await telegram.sendTelegram('123', 44, 'plain'), 101);
  topics = undefined;
  await assert.rejects(telegram.sendTelegram('123', 43, 'unknown mode'));
  assert.deepEqual(sent, [
    { chat_id: '123', text: 'topic', message_thread_id: 71,
      reply_parameters: { message_id: 43, allow_sending_without_reply: false }, link_preview_options: { is_disabled: true } },
    { chat_id: '123', text: 'plain',
      reply_parameters: { message_id: 44, allow_sending_without_reply: true }, link_preview_options: { is_disabled: true } },
  ]);
});

test('enrollment checks the exact closed chat and the bot membership with Telegram', async () => {
  const chatId = '-1001234567890123';
  let username: string | undefined;
  let status = 'left';
  let returnedChat = chatId;
  const methods: string[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    const method = String(url).split('/').at(-1)!;
    methods.push(method);
    const body = JSON.parse(init?.body as string);
    if (method === 'getChat') {
      assert.equal(body.chat_id, chatId);
      return Response.json({ ok: true, result: { id: Number(returnedChat), type: 'supergroup', username } });
    }
    if (method === 'getChatMember') {
      assert.deepEqual(body, { chat_id: chatId, user_id: 9000 });
      return Response.json({ ok: true, result: { status, user: { id: 9000, is_bot: true } } });
    }
    assert.equal(method, 'getMe');
    return Response.json({ ok: true, result: { id: 9000, is_bot: true, username: 'Family_Test_Bot' } });
  });
  assert.equal(await telegram.verifyGroup!(chatId), undefined);
  status = 'member';
  assert.deepEqual(await telegram.verifyGroup!(chatId), { botId: '9000', botUsername: 'family_test_bot' });
  methods.length = 0;
  username = 'public_family';
  assert.equal(await telegram.verifyGroup!(chatId), undefined);
  assert.deepEqual(methods, ['getChat']);
  username = undefined;
  returnedChat = '-1009876543210123';
  assert.equal(await telegram.verifyGroup!(chatId), undefined);
});

test('inline admin responses acknowledge the callback and send the keyboard in the original topic', async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    const method = String(url).split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(init?.body as string) });
    return Response.json({ ok: true, result: method === 'getMe'
      ? { id: 9000, is_bot: true, has_topics_enabled: true }
      : method === 'sendMessage' ? { message_id: 19 } : true });
  });
  const keyboard = { inline_keyboard: [[{ text: 'Back', callback_data: 'access:000000000000000000000000:0' }]] };
  await telegram.answerAdminCallback!('callback');
  await telegram.sendAdmin!(18, 'Group access', 71, keyboard);
  assert.deepEqual(calls, [
    { method: 'answerCallbackQuery', body: { callback_query_id: 'callback' } },
    { method: 'getMe', body: {} },
    { method: 'sendMessage', body: {
      chat_id: '123', text: 'Group access', message_thread_id: 71, reply_markup: keyboard,
      reply_parameters: { message_id: 18, allow_sending_without_reply: false },
    } },
  ]);
});

test('subscribed Telegram sends pass the saved topic without reply parameters', async () => {
  const calls: Record<string, unknown>[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    const method = String(url).split('/').at(-1);
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 9000, is_bot: true, has_topics_enabled: true } });
    assert.equal(method, 'sendMessage');
    calls.push(JSON.parse(init?.body as string));
    return Response.json({ ok: true, result: { message_id: 42 } });
  });
  assert.equal(await telegram.sendSubscribedTelegram!('123', 'private', 71), 42);
  assert.equal(await telegram.sendSubscribedTelegram!('-10012345', 'group topic', 72), 42);
  assert.deepEqual(calls, [
    { chat_id: '123', text: 'private', message_thread_id: 71, link_preview_options: { is_disabled: true } },
    { chat_id: '-10012345', text: 'group topic', message_thread_id: 72, link_preview_options: { is_disabled: true } },
  ]);
});

test('member profile lookup uses the exact group and user and tolerates missing metadata', async () => {
  const calls: unknown[] = [];
  let member: Record<string, unknown> = { id: 456, first_name: 'Profile\n', username: 'name_user' };
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    assert.ok(String(url).endsWith('/getChatMember'));
    assert.ok(init?.signal instanceof AbortSignal);
    calls.push(JSON.parse(init?.body as string));
    return Response.json({ ok: true, result: { status: 'member', user: member } });
  });
  assert.deepEqual(await telegram.getGroupMemberProfile!('-1001234', '456'), { first_name: 'Profile', username: 'name_user' });
  member = { id: 456, username: 'bad/path' };
  assert.equal(await telegram.getGroupMemberProfile!('-1001234', '456'), undefined);
  member = { id: 999, first_name: 'Other user' };
  assert.equal(await telegram.getGroupMemberProfile!('-1001234', '456'), undefined);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ chat_id: '-1001234', user_id: 456 })));
});

test('a rejected profile link falls back to the visible names and working access buttons', async () => {
  const copies: Record<string, any>[] = [];
  const telegram = telegramTransport({ adminUserId: '123' }, '9000:test-token', async (url, init) => {
    if (String(url).endsWith('/getMe')) {
      return Response.json({ ok: true, result: { id: 9000, is_bot: true, has_topics_enabled: false } });
    }
    copies.push(JSON.parse(init?.body as string));
    if (copies.length === 1) return Response.json({ ok: false, description: 'Bad Request: BUTTON_USER_INVALID' }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 63 } });
  });
  const remove = { text: 'Remove access', callback_data: 'access:00112233445566778899aabb:0' };
  await telegram.sendAdmin!(7, 'Group\nName (ID 456)', undefined, {
    inline_keyboard: [[{ text: 'Name', url: 'tg://user?id=456' }, remove]],
  });
  assert.equal(copies.length, 2);
  assert.equal(copies[1]?.text, copies[0]?.text);
  assert.deepEqual(copies[1]?.reply_markup, { inline_keyboard: [[remove]] });
});
