import { telegramId } from './family.js';
import type { Config, Dependencies } from './model.js';

export function telegramTransport(
  config: Pick<Config, 'adminUserId'>,
  botToken: string,
  fetchTelegram: typeof fetch = fetch,
): Pick<Dependencies, 'isPrivateFamilyChat' | 'privateTopicsEnabled' | 'verifyGroup' | 'getGroupTitle' | 'answerAdminCallback' | 'sendAdmin' | 'sendTelegram' | 'sendSubscribedTelegram' | 'answerGuestProbe' | 'sendGroupProbe'> {
  async function request(method: 'getMe' | 'getChat' | 'getChatMember' | 'sendMessage' | 'answerGuestQuery' | 'answerCallbackQuery', body: Record<string, unknown>) {
    const response = await fetchTelegram(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Telegram API request failed');
    const result = await response.json() as { ok?: boolean; result?: Record<string, unknown> };
    if (result.ok !== true || !result.result) throw new Error('Telegram API result unavailable');
    return result.result;
  }
  const botId = botToken.split(':')[0]!;
  function closedGroup(chat: Record<string, unknown>, chatId: string) {
    return telegramId(chat.id) === chatId && (chat.type === 'group' || chat.type === 'supergroup') &&
      !chat.username && (chat.active_usernames === undefined || (Array.isArray(chat.active_usernames) && chat.active_usernames.length === 0));
  }

  function groupTitle(chat: Record<string, unknown>) {
    return typeof chat.title === 'string' ? chat.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 48) || undefined : undefined;
  }

  async function botInfo() {
    const bot = await request('getMe', {});
    if (telegramId(bot.id) !== botId || bot.is_bot !== true) throw new Error('Telegram bot identity unavailable');
    return bot;
  }

  async function privateTopicsEnabled() {
    const bot = await botInfo();
    if (typeof bot.has_topics_enabled !== 'boolean') throw new Error('Telegram topic mode unavailable');
    return bot.has_topics_enabled;
  }

  return {
    privateTopicsEnabled,
    async verifyGroup(chatId) {
      if (!/^-[1-9]\d*$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) return;
      const chat = await request('getChat', { chat_id: chatId });
      if (!closedGroup(chat, chatId)) return;
      const [bot, member] = await Promise.all([
        botInfo(), request('getChatMember', { chat_id: chatId, user_id: Number(botId) }),
      ]);
      const user = member.user as { id?: number; is_bot?: boolean } | undefined;
      if (telegramId(user?.id) !== botId || user?.is_bot !== true ||
          (!['creator', 'administrator', 'member'].includes(String(member.status)) &&
           !(member.status === 'restricted' && member.is_member === true)) ||
          typeof bot.username !== 'string' || !/^[a-z][a-z0-9_]{4,31}$/i.test(bot.username)) return;
      return { botId, botUsername: bot.username.toLowerCase() };
    },
    async getGroupTitle(chatId) {
      const chat = await request('getChat', { chat_id: chatId });
      if (closedGroup(chat, chatId)) return groupTitle(chat);
    },
    async answerAdminCallback(queryId) {
      await request('answerCallbackQuery', { callback_query_id: queryId });
    },
    async sendAdmin(messageId, text, threadId, markup) {
      if (await privateTopicsEnabled() !== (threadId !== undefined)) throw new Error('Private chat topic mode changed');
      await request('sendMessage', {
        chat_id: config.adminUserId, text, message_thread_id: threadId, reply_markup: markup,
        reply_parameters: { message_id: messageId, allow_sending_without_reply: false },
      });
    },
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
      const chat = await request('getChat', { chat_id: chatId });
      return closedGroup(chat, chatId) && (chat.is_forum === true) === (threadId !== null);
    },
    sendTelegram(chatId, messageId, text, threadId) {
      return sendText(chatId, text, threadId, messageId);
    },
    sendSubscribedTelegram(chatId, text, threadId) {
      return sendText(chatId, text, threadId);
    },
  };

  async function sendText(chatId: string, text: string, threadId?: number, messageId?: number) {
    // Group sends are authorized by the saved event or active subscription and the live registry.
    const family = /^-[1-9]\d*$/.test(chatId) && Number.isSafeInteger(Number(chatId));
    if (!family && chatId !== config.adminUserId) throw new Error('Chat not allowed');
    if (!family && await privateTopicsEnabled() !== (threadId !== undefined)) throw new Error('Private chat topic mode changed');
    const result = await request('sendMessage', {
      chat_id: chatId, text,
      // Supergroup General uses the default destination. Private topic IDs are sent explicitly.
      ...(threadId !== undefined && (!family || threadId !== 1) ? { message_thread_id: threadId } : {}),
      ...(messageId === undefined ? {} : {
        reply_parameters: { message_id: messageId, allow_sending_without_reply: !family && threadId === undefined },
      }),
      link_preview_options: { is_disabled: true },
    });
    if (!Number.isSafeInteger(result.message_id)) throw new Error('Telegram delivery unconfirmed');
    return result.message_id as number;
  }
}
