import assert from 'node:assert/strict';
import { test } from 'node:test';
import { telegramTransport } from '../src/telegram.js';

test('Telegram API confirms family chat privacy and targets the original chat, topic and message', async () => {
  const groupId = '-1001234567890123';
  let activeUsernames = ['public_group'];
  let requests = 0;
  const dependencies = telegramTransport({
    allowedChat: '123',
    family: { chatId: groupId, userIds: ['456'], botUsername: 'family_test_bot', botId: '9000', threadIds: [71, 1] },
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
      chat_id: groupId, text: 'ответ семье', message_thread_id: 71,
      reply_parameters: { message_id: 104, allow_sending_without_reply: false },
      link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true, result: { message_id: 105 } });
  });
  assert.equal(await dependencies.isPrivateFamilyChat!(), false);
  activeUsernames = [];
  assert.equal(await dependencies.isPrivateFamilyChat!(), true);
  assert.equal(await dependencies.sendTelegram(groupId, 104, 'ответ семье', 71), 105);
  await assert.rejects(dependencies.sendTelegram('-840', 104, 'blocked'));
  assert.equal(requests, 3);
});
