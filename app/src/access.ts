import { randomBytes, randomInt } from 'node:crypto';
import { privateTopicContext, telegramId } from './family.js';
import type { Config, Dependencies, FamilyGroup, Store } from './model.js';
import { equal } from './security.js';

const KEY = 'telegram-group-access';
const FLOW_TTL = 5 * 60_000;
const DAY = 86_400_000;
const command = /^\/access(?:@[a-z0-9_]+)?(?=\s|$)/i;
type Action = 'add-group' | 'disable' | 'add-user' | 'revoke-user';
type Change = { action: Action; groupId: string; userId?: string };
type OwnerChat = { owner: string; privateChat: string; threadId: number | null };
type Flow = OwnerChat & { expiresAt: number } & (
  | { kind: 'pick'; requestId: number; action: 'add-group' | 'add-user'; groupId?: string }
  | { kind: 'confirm'; token: string; change: Change }
);
export type GroupAccess = { groups: FamilyGroup[]; flow?: Flow };
const readAccess = async (store: Store): Promise<GroupAccess> => await store.get<GroupAccess>(KEY) ?? { groups: [] };
export const groupAccess = async (store: Store, chatId: unknown) =>
  (await readAccess(store)).groups.find(group => group.chatId === chatId);
const sameLocation = (flow: Flow, location: OwnerChat) =>
  flow.owner === location.owner && flow.privateChat === location.privateChat && flow.threadId === location.threadId;
const validId = (value: string | undefined, group: boolean): value is string => value !== undefined &&
  (group ? /^-[1-9]\d*$/.test(value) : /^[1-9]\d*$/.test(value)) && Number.isSafeInteger(Number(value));
const removeKeyboard = { remove_keyboard: true };
const labels: Record<Action, string> = {
  'add-group': 'Добавить группу', disable: 'Отключить группу', 'add-user': 'Допустить пользователя', 'revoke-user': 'Отозвать допуск',
};
const help = 'Группы и доступ\n/access users CHAT_ID\n/access add-group [CHAT_ID]\n/access disable CHAT_ID\n/access add-user CHAT_ID [USER_ID]\n/access revoke-user CHAT_ID USER_ID';

export async function handleAccess(update: Record<string, any>, config: Config, deps: Dependencies) {
  const input = update.message;
  const text = typeof input?.text === 'string' ? input.text.trimStart() : '';
  const matched = command.exec(text);
  if (!matched && !input?.chat_shared && !input?.users_shared) return false;
  if (matched?.[0].includes('@') || update.guest_message !== undefined || input.chat?.type !== 'private' ||
      telegramId(input.chat.id) !== config.allowedChat || telegramId(input.from?.id) !== config.allowedUser ||
      input.from?.is_bot !== false || input.sender_chat || input.forward_origin || input.is_automatic_forward ||
      input.guest_query_id !== undefined || input.guest_bot_caller_user || input.guest_bot_caller_chat ||
      input.business_connection_id !== undefined || !Number.isSafeInteger(input.message_id) || input.message_id <= 0 ||
      !Number.isSafeInteger(input.date) || input.date * 1000 < deps.now() - DAY || input.date * 1000 > deps.now() + 60_000) return true;

  const topic = privateTopicContext(input, config.allowedChat, `tg_${update.update_id}`, deps.now());
  if (!topic && (input.is_topic_message !== undefined || input.message_thread_id !== undefined || await deps.privateTopicsEnabled())) return true;
  const location: OwnerChat = { owner: config.allowedUser, privateChat: config.allowedChat, threadId: topic?.threadId ?? null };
  const reserved = await deps.store.change<{ expiresAt: number }, boolean>(`telegram-admin:${update.update_id}`, existing => ({
    value: existing ? undefined : { expiresAt: deps.now() + 2 * DAY }, result: !existing,
  }));
  if (!reserved) return true;

  const send = async (text: string, markup?: Record<string, unknown>) => {
    try {
      await deps.sendAdmin?.(input.message_id, text, topic?.threadId, markup);
    } catch { /* A lost Telegram response must not repeat the command or its confirmation. */ }
  };
  const store = deps.store;
  const state = await readAccess(store);
  const now = deps.now();
  const flow = state.flow && state.flow.expiresAt > now && sameLocation(state.flow, location) ? state.flow : undefined;
  const args = matched ? text.slice(matched[0].length).trim().split(/\s+/).filter(Boolean) : [];
  const [verb, id, user] = args;
  const saveFlow = (next: Flow) => store.change<GroupAccess, boolean>(KEY, current => {
    if (flow?.kind === 'pick' && !matched && (current?.flow?.kind !== 'pick' || current.flow.requestId !== flow.requestId ||
        current.flow.expiresAt <= deps.now() || !sameLocation(current.flow, location))) return { value: undefined, result: false };
    return { value: { groups: current?.groups ?? [], flow: next }, result: true };
  });

  if (verb === 'confirm') {
    if (args.length !== 2 || !id || flow?.kind !== 'confirm' || !equal(flow.token, id)) {
      await send('Подтверждение устарело или не подходит к этой команде. Начните заново через /access.');
      return true;
    }
    const change = flow.change;
    const bot = change.action === 'add-group' ? await deps.verifyGroup?.(change.groupId).catch(() => undefined) : undefined;
    const result = await store.change<GroupAccess, string>(KEY, current => {
      const pending = current?.flow;
      if (!current || pending?.kind !== 'confirm' || pending.expiresAt <= deps.now() ||
          !sameLocation(pending, location) || !equal(pending.token, id)) return { value: undefined, result: 'Подтверждение устарело.' };
      const existing = current.groups.find(group => group.chatId === change.groupId);
      let groups = current.groups;
      let text = 'Изменений нет.';
      if (change.action === 'add-group' && !bot) {
        text = 'Не удалось подтвердить, что группа закрыта и бот состоит в ней.';
      } else if (change.action === 'add-group' && !existing && bot) {
        groups = [...groups, { chatId: change.groupId, userIds: [location.owner], ...bot }];
        text = `Группа ${change.groupId} добавлена. Доступ есть у владельца.`;
      } else if (change.action === 'disable' && existing) {
        groups = groups.filter(group => group.chatId !== change.groupId);
        text = `Группа ${change.groupId} отключена.`;
      } else if (existing && change.userId) {
        const userIds = change.action === 'add-user' ? [...new Set([...existing.userIds, change.userId])]
          : existing.userIds.filter(userId => userId !== change.userId);
        if (userIds.length !== existing.userIds.length) {
          groups = groups.map(group => group === existing ? { ...existing, userIds } : group);
          text = `Группа ${change.groupId}. ${change.action === 'add-user' ? 'Допущен' : 'Допуск отозван для'} ${change.userId}.`;
        }
      }
      return { value: { groups }, result: text };
    });
    await send(result, removeKeyboard);
    return true;
  }
  if ((verb === 'users' && args.length === 2) || (matched && !verb)) {
    const group = state.groups.find(item => item.chatId === id);
    const lines = verb === 'users'
      ? group ? [`Группа ${group.chatId}`, ...group.userIds] : ['Группа не настроена.']
      : [help, ...(state.groups.length ? state.groups.map(item => `Группа ${item.chatId}, пользователей: ${item.userIds.length}`) : ['Группы пока не настроены.'])];
    let page = '';
    for (const line of lines) {
      if (page.length + line.length > 3900) { await send(page); page = ''; }
      page += (page ? '\n' : '') + line;
    }
    await send(page);
    return true;
  }

  const known = (groupId: string | undefined): groupId is string => state.groups.some(group => group.chatId === groupId);
  let change: Change | undefined;
  if (matched) {
    if ((verb === 'add-group' && args.length === 1) || (verb === 'add-user' && args.length === 2 && known(id))) {
      const requestId = randomInt(1, 2 ** 31 - 1);
      await saveFlow({ ...location, kind: 'pick', requestId, action: verb, groupId: id, expiresAt: now + FLOW_TTL });
      const button = verb === 'add-group'
        ? { text: 'Выбрать закрытую группу', request_chat: { request_id: requestId, chat_is_channel: false, chat_has_username: false, bot_is_member: true } }
        : { text: 'Выбрать пользователя', request_users: { request_id: requestId, user_is_bot: false, max_quantity: 1 } };
      await send(verb === 'add-group' ? 'Выберите группу или введите /access add-group CHAT_ID.'
        : `Выберите пользователя для ${id} или введите /access add-user ${id} USER_ID.`,
      { keyboard: [[button]], one_time_keyboard: true, resize_keyboard: true });
      return true;
    }
    if ((verb === 'add-group' || verb === 'disable') && args.length === 2 && validId(id, true)) {
      change = { action: verb, groupId: id };
    }
    if ((verb === 'add-user' || verb === 'revoke-user') && args.length === 3 && id && known(id) && validId(user, false)) {
      change = { action: verb, groupId: id, userId: user };
    }
  } else if (flow?.kind === 'pick') {
    if (flow.action === 'add-group' && input.chat_shared?.request_id === flow.requestId) {
      const groupId = telegramId(input.chat_shared.chat_id);
      if (groupId && validId(groupId, true)) change = { action: 'add-group', groupId };
    }
    if (flow.action === 'add-user' && input.users_shared?.request_id === flow.requestId &&
        flow.groupId && known(flow.groupId) && Array.isArray(input.users_shared.users) && input.users_shared.users.length === 1) {
      const userId = telegramId(input.users_shared.users[0]?.user_id);
      if (userId && validId(userId, false)) change = { action: 'add-user', groupId: flow.groupId, userId };
    }
  }
  if (!change) {
    if (matched) await send(help);
    return true;
  }
  if (change.action === 'add-group' && !await deps.verifyGroup?.(change.groupId).catch(() => undefined)) {
    await send('Не удалось подтвердить, что группа закрыта и бот состоит в ней.', removeKeyboard);
    return true;
  }
  const token = randomBytes(16).toString('hex');
  const prepared = await saveFlow({ ...location, kind: 'confirm', token, change, expiresAt: now + FLOW_TTL });
  if (prepared) {
    await send(`${labels[change.action]}\nГруппа: ${change.groupId}${change.userId ? '\nПользователь: ' + change.userId : ''}\nПодтвердите в течение пяти минут в этом же чате и топике:\n/access confirm ${token}`, removeKeyboard);
  }
  return true;
}
