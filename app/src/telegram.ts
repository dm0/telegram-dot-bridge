import { telegramId } from './family.js';
import type { Config, Dependencies } from './model.js';

export function telegramTransport(
  config: Pick<Config, 'allowedChat' | 'familyGroups'>,
  botToken: string,
  fetchTelegram: typeof fetch = fetch,
): Pick<Dependencies, 'isPrivateFamilyChat' | 'privateTopicsEnabled' | 'sendTelegram' | 'answerGuestProbe' | 'sendGroupProbe'> {
  async function request(method: 'getMe' | 'getChat' | 'sendMessage' | 'answerGuestQuery', body: Record<string, unknown>) {
    const response = await fetchTelegram(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Telegram API request failed');
    const result = await response.json() as { ok?: boolean; result?: Record<string, unknown> };
    if (result.ok !== true || !result.result) throw new Error('Telegram API result unavailable');
    return result.result;
  }
  const isFamilyChat = (chatId: string) => config.familyGroups?.some(group => group.chatId === chatId) === true;

  async function privateTopicsEnabled() {
    const bot = await request('getMe', {});
    if (telegramId(bot.id) !== botToken.split(':')[0] || bot.is_bot !== true ||
        typeof bot.has_topics_enabled !== 'boolean') throw new Error('Telegram topic mode unavailable');
    return bot.has_topics_enabled;
  }

  return {
    privateTopicsEnabled,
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
    async isPrivateFamilyChat(chatId, threadId) {
      if (!isFamilyChat(chatId)) return false;
      const chat = await request('getChat', { chat_id: chatId });
      return telegramId(chat.id) === chatId && (chat.type === 'group' || chat.type === 'supergroup') &&
        (chat.is_forum === true) === (threadId !== null) &&
        !chat.username && (chat.active_usernames === undefined || (Array.isArray(chat.active_usernames) && chat.active_usernames.length === 0));
    },
    async sendTelegram(chatId, messageId, text, threadId) {
      const family = isFamilyChat(chatId);
      if (!family && chatId !== config.allowedChat) throw new Error('Chat not allowed');
      if (!family && await privateTopicsEnabled() !== (threadId !== undefined)) throw new Error('Private chat topic mode changed');
      const result = await request('sendMessage', {
        chat_id: chatId, text,
        // Supergroup General uses the default destination. Private topic IDs are sent explicitly.
        ...(threadId !== undefined && (!family || threadId !== 1) ? { message_thread_id: threadId } : {}),
        reply_parameters: { message_id: messageId, allow_sending_without_reply: !family && threadId === undefined },
        link_preview_options: { is_disabled: true },
      });
      if (!Number.isSafeInteger(result.message_id)) throw new Error('Telegram delivery unconfirmed');
      return result.message_id as number;
    },
  };
}
