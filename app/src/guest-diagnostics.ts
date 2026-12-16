import { createHmac } from 'node:crypto';
import { telegramId } from './family.js';
import type { Config } from './model.js';

const chatTypes = new Set(['private', 'group', 'supergroup', 'channel']);
const DAY = 86_400_000;

type ProbeReply = { key: string; expiresAt: number } & (
  { kind: 'guest'; queryId: string } |
  { kind: 'regular'; chatId: string; messageId: number; threadId?: number }
);

export function observeGuestTest(update: Record<string, any>, config: Config, now: number): false | { reply?: ProbeReply } {
  const diagnostics = config.guestDiagnostics;
  if (!diagnostics) return false;
  const guest = update.guest_message !== undefined;
  if (guest ? update.message !== undefined : diagnostics.mode !== 'compare') return false;
  const message = guest ? update.guest_message : update.message;
  if (!message) return false;
  const chatType = chatTypes.has(message.chat?.type) ? message.chat.type : 'unknown';
  const group = chatType === 'group' || chatType === 'supergroup';
  const probe = typeof message.text === 'string' && message.text.trim().replace(/\s+/g, ' ').toLowerCase() === `@${diagnostics.botUsername} тест`;
  if (!guest && (!group || !probe || message.guest_query_id !== undefined ||
      message.guest_bot_caller_user !== undefined || message.guest_bot_caller_chat !== undefined ||
      message.forward_origin !== undefined)) return false;
  if (message.from?.is_bot !== false || message.sender_chat !== undefined ||
      telegramId(message.from.id) !== config.adminUserId || message.business_connection_id !== undefined) return guest ? false : {};

  const chatId = telegramId(message.chat?.id);
  const threadId = message.message_thread_id;
  const threadIdUsable = Number.isSafeInteger(threadId) && threadId > 0;
  const queryId = message.guest_query_id;
  const queryIdUsable = typeof queryId === 'string' && queryId.trim() !== '';
  const digest = (domain: string, fields: unknown[]) => createHmac('sha256', config.telegramSecret)
    .update(JSON.stringify([domain, ...fields])).digest('hex');
  // Compare observations across update types without treating equal numbers as identity.
  const fingerprint = chatId && (threadId === undefined || threadIdUsable)
    ? digest('telegram-guest-diagnostics/v1', [chatId, threadId ?? null]).slice(0, 24)
    : undefined;
  console.info(JSON.stringify({
    code: 'BRIDGE_TELEGRAM_GUEST_DIAGNOSTICS',
    updateType: guest ? 'guest_message' : 'message',
    chatType, isForum: message.chat?.is_forum === true, isTopicMessage: message.is_topic_message === true,
    chatIdPresent: message.chat?.id !== undefined, chatIdUsable: chatId !== undefined,
    threadIdPresent: threadId !== undefined, threadIdUsable,
    guestQueryIdPresent: queryId !== undefined, guestQueryIdUsable: queryIdUsable,
    fingerprint,
  }));
  if (!probe || !group || message.chat.username || message.forward_origin !== undefined ||
      !Number.isSafeInteger(message.date) || message.date * 1000 < now - DAY || message.date * 1000 > now + 60_000) return {};
  const expiresAt = message.date * 1000 + DAY + 60_000;
  if (guest) {
    if (!queryIdUsable) return {};
    return { reply: { kind: 'guest', queryId, expiresAt, key: `telegram-probe:${digest('guest-probe-reply/v1', [queryId])}` } };
  }
  const messageId = message.message_id;
  if (!chatId?.startsWith('-') || !Number.isSafeInteger(messageId) || messageId <= 0 ||
      (message.chat.is_forum === true ? !threadIdUsable || message.is_topic_message !== true
        : threadId !== undefined || message.is_topic_message === true)) return {};
  return { reply: { kind: 'regular', chatId, messageId, threadId, expiresAt,
    key: `telegram-probe:${digest('regular-probe-reply/v1', [chatId, threadId ?? null, messageId])}` } };
}
