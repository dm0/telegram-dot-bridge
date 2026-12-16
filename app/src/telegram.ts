import { telegramId } from './family.js';
import type { Config, Dependencies } from './model.js';

export function telegramTransport(
  config: Pick<Config, 'allowedChat' | 'family'>,
  botToken: string,
  fetchTelegram: typeof fetch = fetch,
): Pick<Dependencies, 'isPrivateFamilyChat' | 'sendTelegram' | 'answerGuestProbe' | 'sendGroupProbe'> {
  async function request(method: 'getChat' | 'sendMessage' | 'answerGuestQuery', body: Record<string, unknown>) {
    const response = await fetchTelegram(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Telegram API request failed');
    const result = await response.json() as { ok?: boolean; result?: Record<string, unknown> };
    if (result.ok !== true || !result.result) throw new Error('Telegram API result unavailable');
    return result.result;
  }
  return {
    async answerGuestProbe(queryId) {
      const text = 'Тест: получен guest_message';
      await request('answerGuestQuery', { guest_query_id: queryId, result: {
        type: 'article', id: 'guest-diagnostics', title: text, input_message_content: { message_text: text },
      } });
    },
    async sendGroupProbe(chatId, messageId, threadId) {
      const chat = await request('getChat', { chat_id: chatId });
      if (telegramId(chat.id) !== chatId || (chat.type !== 'group' && chat.type !== 'supergroup') ||
          (chat.is_forum === true) !== (threadId !== undefined) || chat.username ||
          (chat.active_usernames !== undefined && (!Array.isArray(chat.active_usernames) || chat.active_usernames.length))) return;
      await request('sendMessage', {
        chat_id: chatId, text: 'Тест: получен message',
        ...(threadId !== undefined && threadId !== 1 ? { message_thread_id: threadId } : {}),
        reply_parameters: { message_id: messageId, allow_sending_without_reply: false },
      });
    },
    async isPrivateFamilyChat() {
      if (!config.family) return false;
      const chat = await request('getChat', { chat_id: config.family.chatId });
      return telegramId(chat.id) === config.family.chatId && (chat.type === 'group' || chat.type === 'supergroup') &&
        (chat.is_forum === true) === !config.family.threadIds.includes(null) &&
        !chat.username && (chat.active_usernames === undefined || (Array.isArray(chat.active_usernames) && chat.active_usernames.length === 0));
    },
    async sendTelegram(chatId, messageId, text, threadId) {
      const family = chatId === config.family?.chatId;
      if (!family && chatId !== config.allowedChat) throw new Error('Chat not allowed');
      const result = await request('sendMessage', {
        chat_id: chatId, text,
        // The General topic uses the default destination; the reply also binds its original message.
        ...(family && threadId !== undefined && threadId !== 1 ? { message_thread_id: threadId } : {}),
        reply_parameters: { message_id: messageId, allow_sending_without_reply: !family },
        link_preview_options: { is_disabled: true },
      });
      if (!Number.isSafeInteger(result.message_id)) throw new Error('Telegram delivery unconfirmed');
      return result.message_id as number;
    },
  };
}
