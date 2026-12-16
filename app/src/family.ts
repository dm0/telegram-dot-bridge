import { hash } from './security.js';
import type { RouteContext, FamilyGroup, Message } from './model.js';

export const FAMILY_RETENTION = 86_400_000;
export const FAMILY_HISTORY_LIMIT = 5;

function familyGroup(value: unknown, botId: string): FamilyGroup {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid family group');
  const { chatId, userIds, botUsername, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length || typeof chatId !== 'string' || !/^-[1-9]\d*$/.test(chatId) ||
      !Number.isSafeInteger(Number(chatId)) || !Array.isArray(userIds) || !userIds.length || userIds.length > 50 ||
      !userIds.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))) ||
      typeof botUsername !== 'string' || !/^[a-z][a-z0-9_]{4,31}$/i.test(botUsername) ||
      !/^[1-9]\d*$/.test(botId) || !Number.isSafeInteger(Number(botId))) throw new Error('Invalid family group');
  return { chatId, userIds: [...new Set<string>(userIds)], botUsername: botUsername.toLowerCase(), botId };
}

export function familyGroups(value: unknown, botId: string): FamilyGroup[] {
  if (!Array.isArray(value)) throw new Error('Expected an array of family groups');
  const groups = value.map(group => familyGroup(group, botId));
  if (new Set(groups.map(group => group.chatId)).size !== groups.length ||
      new Set(groups.map(group => group.botUsername)).size > 1) throw new Error('Conflicting family groups');
  return groups;
}

export const familyRouteKey = (chatId: string, threadId: number | null) => `regular:${chatId}:${threadId ?? 'group'}`;
const privateRouteKey = (chatId: string, threadId: number) => `private:${chatId}:${threadId}`;
const validThreadId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function chatRoute(chatId: string, key: unknown): { key: string; threadId: number | null } | undefined {
  if (typeof key !== 'string') return;
  const group = chatId.startsWith('-');
  if (group && key === familyRouteKey(chatId, null)) return { key, threadId: null };
  const threadId = Number(key.slice(key.lastIndexOf(':') + 1));
  if (validThreadId(threadId) && (group || threadId !== 1) && key === (group ? familyRouteKey(chatId, threadId) : privateRouteKey(chatId, threadId))) {
    return { key, threadId };
  }
}

function timeline(routeKey: string, eventId: string, now: number): string {
  return `${hash(routeKey)}:${String(now).padStart(16, '0')}:${eventId.slice(3).padStart(16, '0')}`;
}

export function privateTopicContext(input: Record<string, any>, chatId: string, eventId: string, now: number): RouteContext | undefined {
  const threadId = input.message_thread_id;
  if (input.is_topic_message !== true || !validThreadId(threadId) || threadId === 1) return;
  const routeKey = privateRouteKey(chatId, threadId);
  return { routeKey, threadId, timeline: timeline(routeKey, eventId, now) };
}

export function telegramId(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value !== 0 ? String(value) : undefined;
}

export function familyContext(input: Record<string, any>, group: FamilyGroup, eventId: string, now: number): RouteContext | undefined {
  const author = telegramId(input.from?.id);
  if (!author || !group.userIds.includes(author) || telegramId(input.chat?.id) !== group.chatId ||
      !['group', 'supergroup'].includes(input.chat.type) || input.chat.username) return;
  const threadId = input.message_thread_id;
  if (input.chat.is_forum === true) {
    if (input.is_topic_message !== true || !validThreadId(threadId)) return;
  } else if (threadId !== undefined || input.is_topic_message === true) return;
  const reply = input.reply_to_message;
  const sameThreadReply = reply && telegramId(reply.chat?.id) === group.chatId &&
    reply.message_thread_id === threadId && (reply.is_topic_message === true) === (threadId !== undefined) &&
    !input.external_reply && !reply.guest_query_id && !reply.guest_bot_caller_user && !reply.guest_bot_caller_chat &&
    !reply.business_connection_id && !reply.sender_chat && !reply.forward_origin && !reply.is_automatic_forward;
  const replyAuthor = sameThreadReply ? telegramId(reply.from?.id) : undefined;
  const replyToBot = replyAuthor === group.botId && reply.from?.is_bot === true;
  const text = input.text as string;
  const addressed = Array.isArray(input.entities) && input.entities.some((entity: any) => {
    if (!entity || !Number.isSafeInteger(entity.offset) || entity.offset < 0 ||
        !Number.isSafeInteger(entity.length) || entity.length <= 0 || entity.offset + entity.length > text.length) return false;
    const target = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
    return (entity.type === 'mention' && target === `@${group.botUsername}`) ||
      (entity.type === 'bot_command' && entity.offset === 0 && target === `/ask@${group.botUsername}`);
  });
  if (!addressed && !replyToBot) return;
  const routeKey = familyRouteKey(group.chatId, threadId ?? null);
  const reference = replyAuthor && Number.isSafeInteger(reply.message_id) && reply.message_id > 0 &&
    (replyToBot || (reply.from?.is_bot === false && group.userIds.includes(replyAuthor))) ? {
      message_id: reply.message_id as number, user_id: replyAuthor,
      ...(typeof reply.text === 'string' ? { text: reply.text.slice(0, 4096) } : {}),
      ...(typeof input.quote?.text === 'string' ? { quote: input.quote.text.slice(0, 1024) } : {}),
    } : undefined;
  return {
    routeKey, timeline: timeline(routeKey, eventId, now),
    ...(threadId === undefined ? {} : { threadId }),
    ...(reference ? { reference } : {}),
  };
}

export function familyHistoryStart(message: Message, now: number): string {
  const topic = message.family!.timeline.split(':', 1)[0];
  return `${topic}:${String(now - FAMILY_RETENTION).padStart(16, '0')}:`;
}
