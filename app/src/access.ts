import { randomBytes, randomInt } from 'node:crypto';
import { privateTopicContext, telegramId, telegramProfile } from './family.js';
import type { Config, Dependencies, FamilyGroup, Store, TelegramProfile } from './model.js';
import { equal } from './security.js';

const KEY = 'telegram-group-access';
const FLOW_TTL = 5 * 60_000;
const MENU_PAGE_SIZE = 8;
const menuKey = /^access:([0-9a-f]{24}):(0|[1-9]\d?)$/;
const DAY = 86_400_000;
const command = /^\/access(?:@[a-z0-9_]+)?(?=\s|$)/i;
type Action = 'add-group' | 'disable' | 'add-user' | 'revoke-user';
type Change = {
  action: Action; groupId: string; userId?: string; selected?: true; profile?: TelegramProfile; page?: number;
};
type OwnerChat = { owner: string; privateChat: string; threadId: number | null };
type Flow = OwnerChat & { expiresAt: number } & (
  | { kind: 'pick'; requestId: number; action: 'add-group' | 'add-user'; groupId?: string }
  | { kind: 'confirm'; token: string; change: Change }
);
export type GroupAccess = { groups: FamilyGroup[]; flow?: Flow; revision?: number };
type Menu = OwnerChat & { expiresAt: number; revision: number; actions: string[][]; used?: true };
type Button = { text: string } & ({ args: string[] } | { url: string });
const profileLabel = (id: string, profile?: TelegramProfile) => {
  const label = [profile?.first_name, profile?.last_name, profile?.username && `@${profile.username}`].filter(Boolean).join(' ');
  return label ? `${label} (ID ${id})` : `ID ${id}`;
};
const button = (text: string, ...args: string[]): Button => ({ text, args });
const groupLabel = (group: FamilyGroup, title?: string) => title ? `${title} (${group.chatId})` : group.chatId;
const pageNumber = (raw?: string) => raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;

function navigationButtons(length: number, page: number, args: string[]) {
  const buttons: Button[] = [];
  if (page > 0) buttons.push(button('← Предыдущая', ...args, String(page - 1)));
  if ((page + 1) * MENU_PAGE_SIZE < length) buttons.push(button('Следующая →', ...args, String(page + 1)));
  return buttons;
}
const readAccess = async (store: Store): Promise<GroupAccess> => await store.get<GroupAccess>(KEY) ?? { groups: [] };
export const groupAccess = async (store: Store, chatId: unknown) =>
  (await readAccess(store)).groups.find(group => group.chatId === chatId);
const sameLocation = (flow: OwnerChat, location: OwnerChat) =>
  flow.owner === location.owner && flow.privateChat === location.privateChat && flow.threadId === location.threadId;
const validId = (value: string | undefined, group: boolean): value is string => value !== undefined &&
  (group ? /^-[1-9]\d*$/.test(value) : /^[1-9]\d*$/.test(value)) && Number.isSafeInteger(Number(value));
const removeKeyboard = { remove_keyboard: true };
const labels: Record<Action, string> = {
  'add-group': 'Добавить группу', disable: 'Отключить группу', 'add-user': 'Допустить пользователя', 'revoke-user': 'Отозвать допуск',
};
const help = 'Группы и доступ\n/access users CHAT_ID\n/access add-group [CHAT_ID]\n/access disable CHAT_ID\n/access add-user CHAT_ID\n/access revoke-user CHAT_ID USER_ID';

export async function handleAccess(update: Record<string, any>, config: Config, deps: Dependencies) {
  const callback = update.callback_query;
  const callbackKey = typeof callback?.data === 'string' ? menuKey.exec(callback.data) : null;
  const input = callback ? callback.message : update.message;
  const sender = callback ? callback.from : input?.from;
  const text = !callback && typeof input?.text === 'string' ? input.text.trimStart() : '';
  const matched = command.exec(text);
  if (!callbackKey && !matched && !input?.chat_shared && !input?.users_shared) return false;

  if (callbackKey) {
    if (typeof callback.id !== 'string' || !callback.id.length || callback.id.length > 128) return true;
    // Acknowledge presses without returning any administrative data to the caller.
    try { await deps.answerAdminCallback?.(callback.id); } catch { /* A missing ACK does not authorize or retry an action. */ }
  }
  if (callback && (!callbackKey || update.message || input?.from?.is_bot !== true ||
      telegramId(input.from.id) !== config.telegramBotId)) return true;
  if (matched?.[0].includes('@') || update.guest_message !== undefined || input?.chat?.type !== 'private' ||
      telegramId(input.chat.id) !== config.adminUserId || telegramId(sender?.id) !== config.adminUserId ||
      sender?.is_bot !== false || input.sender_chat || input.forward_origin || input.is_automatic_forward ||
      input.guest_query_id !== undefined || input.guest_bot_caller_user || input.guest_bot_caller_chat ||
      input.business_connection_id !== undefined || !Number.isSafeInteger(input.message_id) || input.message_id <= 0 ||
      !Number.isSafeInteger(input.date) || input.date * 1000 < deps.now() - DAY || input.date * 1000 > deps.now() + 60_000) return true;

  const topic = privateTopicContext(input, config.adminUserId, `tg_${update.update_id}`, deps.now());
  if (!topic && (input.is_topic_message !== undefined || input.message_thread_id !== undefined || await deps.privateTopicsEnabled())) return true;
  const location: OwnerChat = { owner: config.adminUserId, privateChat: config.adminUserId, threadId: topic?.threadId ?? null };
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
  const revision = state.revision ?? 0;
  let args = matched ? text.slice(matched[0].length).trim().split(/\s+/).filter(Boolean) : [];
  if (callbackKey) {
    const selection = await store.change<Menu, string[] | undefined>(`telegram-menu:${callbackKey[1]}`, current => {
      const action = current?.actions[Number(callbackKey[2])];
      if (!current || !action || current.used || current.expiresAt <= deps.now() ||
          current.revision !== revision || !sameLocation(current, location)) return { value: undefined, result: undefined };
      return { value: { ...current, used: true }, result: action };
    });
    if (!selection) return true;
    args = selection;
  }
  const [verb, id, user] = args;
  const commandInput = matched || callbackKey;
  const sendMenu = async (text: string, rows: Button[][], menuRevision = revision) => {
    const key = randomBytes(12).toString('hex');
    const actions = rows.flat().flatMap(item => 'args' in item ? [item.args] : []);
    await store.change<Menu, void>(`telegram-menu:${key}`, () => ({
      value: { ...location, expiresAt: deps.now() + FLOW_TTL, revision: menuRevision, actions }, result: undefined,
    }));
    let index = 0;
    await send(text, { inline_keyboard: rows.map(row =>
      row.map(item => 'url' in item ? item : { text: item.text, callback_data: `access:${key}:${index++}` })) });
  };
  const displayName = async (group: FamilyGroup) =>
    groupLabel(group, await deps.getGroupTitle?.(group.chatId).catch(() => undefined));
  async function memberProfile(group: FamilyGroup, userId: string) {
    const stored = telegramProfile(group.userProfiles?.[userId]);
    if (stored?.first_name || stored?.last_name) return stored;
    const found = await deps.getGroupMemberProfile?.(group.chatId, userId).catch(() => undefined);
    return found ? { ...stored, ...found } : stored;
  }

  async function showUsers(group: FamilyGroup, requestedPage: number, menuRevision = revision, notice?: string) {
    const page = Math.min(requestedPage, Math.max(0, Math.ceil(group.userIds.length / MENU_PAGE_SIZE) - 1));
    const userIds = group.userIds.slice(page * MENU_PAGE_SIZE, (page + 1) * MENU_PAGE_SIZE);
    const [title, profiles] = await Promise.all([
      displayName(group), Promise.all(userIds.map(userId => memberProfile(group, userId))),
    ]);
    const names = userIds.map((userId, index) => profileLabel(userId, profiles[index]));
    const rows = userIds.map((userId, index) => {
      const username = profiles[index]?.username;
      const row: Button[] = [{ text: names[index]!.slice(0, 64), url: username ? `https://t.me/${username}` : `tg://user?id=${userId}` }];
      if (userId !== config.adminUserId) row.push(button('Убрать доступ', 'revoke-user', group.chatId, userId, String(page)));
      return row;
    });
    const navigation = navigationButtons(group.userIds.length, page, ['list-users', group.chatId]);
    if (navigation.length) rows.push(navigation);
    rows.push([button('Назад', 'group', group.chatId)]);
    await sendMenu([notice, title, names.join('\n') || 'Список пуст.'].filter(Boolean).join('\n'), rows, menuRevision);
  }

  const saveFlow = (next: Flow) => store.change<GroupAccess, boolean>(KEY, current => {
    if (callbackKey && (current?.revision ?? 0) !== revision) return { value: undefined, result: false };
    if (flow?.kind === 'pick' && !commandInput && (current?.flow?.kind !== 'pick' || current.flow.requestId !== flow.requestId ||
        current.flow.expiresAt <= deps.now() || !sameLocation(current.flow, location))) return { value: undefined, result: false };
    return { value: { ...current, groups: current?.groups ?? [], flow: next }, result: true };
  });

  if (callbackKey && verb === 'cancel') {
    const cancelled = await store.change<GroupAccess, boolean>(KEY, current => {
      const pending = current?.flow;
      if (!current || (current.revision ?? 0) !== revision || pending?.kind !== 'confirm' ||
          pending.expiresAt <= deps.now() || !sameLocation(pending, location) || !id || !equal(pending.token, id)) {
        return { value: undefined, result: false };
      }
      return { value: { groups: current.groups, revision }, result: true };
    });
    if (cancelled) await send('Изменение отменено.');
    return true;
  }
  if (verb === 'confirm') {
    if (args.length !== 2 || !id || flow?.kind !== 'confirm' || !equal(flow.token, id)) {
      await send('Подтверждение устарело или не подходит к этой команде. Начните заново через /access.');
      return true;
    }
    const change = flow.change;
    if ((change.action === 'add-user' && change.selected !== true) ||
        (change.action === 'revoke-user' && change.userId === config.adminUserId)) {
      await send('Операция недоступна. Откройте /access заново.');
      return true;
    }
    const bot = change.action === 'add-group' ? await deps.verifyGroup?.(change.groupId).catch(() => undefined) : undefined;
    const result = await store.change<GroupAccess, { text: string; group?: FamilyGroup; revision?: number }>(KEY, current => {
      const pending = current?.flow;
      if (!current || (callbackKey && (current.revision ?? 0) !== revision) || pending?.kind !== 'confirm' || pending.expiresAt <= deps.now() ||
          !sameLocation(pending, location) || !equal(pending.token, id)) return { value: undefined, result: { text: 'Подтверждение устарело.' } };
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
        const userId = change.userId;
        const userIds = change.action === 'add-user' ? [...new Set([...existing.userIds, userId])]
          : existing.userIds.filter(id => id !== userId);
        const userProfiles = { ...existing.userProfiles };
        const previous = userProfiles[userId];
        if (change.action === 'revoke-user') delete userProfiles[userId];
        else if (change.profile) userProfiles[userId] = { ...previous, ...change.profile };
        if (userIds.length !== existing.userIds.length || JSON.stringify(previous) !== JSON.stringify(userProfiles[userId])) {
          const updated = { ...existing, userIds, ...(existing.userProfiles || change.profile ? { userProfiles } : {}) };
          groups = groups.map(group => group === existing ? updated : group);
          if (change.action === 'revoke-user') {
            const revision = (current.revision ?? 0) + 1;
            return { value: { groups, revision }, result: { text: 'Доступ через мост отозван.', group: updated, revision } };
          }
          text = `Группа ${change.groupId}. Допущен ${profileLabel(userId, userProfiles[userId])}.`;
        }
      }
      return {
        value: { groups, revision: (current.revision ?? 0) + (groups === current.groups ? 0 : 1) },
        result: { text },
      };
    });
    if (result.group) await showUsers(result.group, change.page ?? 0, result.revision, result.text);
    else await send(result.text, removeKeyboard);
    return true;
  }
  if ((matched && !verb) || (callbackKey && verb === 'groups')) {
    const page = pageNumber(id);
    const offset = page * MENU_PAGE_SIZE;
    const visible = await Promise.all(state.groups.slice(offset, offset + MENU_PAGE_SIZE)
      .map(async group => button(await displayName(group), 'group', group.chatId, String(page))));
    const rows = visible.map(item => [item]);
    const navigation = navigationButtons(state.groups.length, page, ['groups']);
    if (navigation.length) rows.push(navigation);
    rows.push([button('Добавить группу', 'add-group')]);
    await sendMenu(state.groups.length ? 'Доступ к группам' : 'Группы пока не настроены.', rows);
    return true;
  }

  const group = state.groups.find(item => item.chatId === id);
  if (callbackKey && verb === 'group') {
    if (group) await sendMenu(await displayName(group), [
      [button('Пользователи', 'list-users', group.chatId, '0')],
      [button('Добавить пользователя', 'add-user', group.chatId)],
      [button('Отключить группу', 'disable', group.chatId)],
      [button('Назад', 'groups', user ?? '0')],
    ]);
    return true;
  }

  if ((callbackKey && (verb === 'list-users' || verb === 'remove-users')) ||
      (matched && verb === 'users' && args.length === 2)) {
    if (group) await showUsers(group, callbackKey ? pageNumber(user) : 0);
    else if (matched) await send('Группа не настроена.');
    return true;
  }

  const known = (groupId: string | undefined): groupId is string => state.groups.some(group => group.chatId === groupId);
  let change: Change | undefined;
  if (commandInput) {
    if ((verb === 'add-group' && args.length === 1) || (verb === 'add-user' && args.length === 2 && known(id))) {
      const requestId = randomInt(1, 2 ** 31 - 1);
      if (!await saveFlow({ ...location, kind: 'pick', requestId, action: verb, groupId: id, expiresAt: now + FLOW_TTL })) return true;
      const button = verb === 'add-group'
        ? { text: 'Выбрать закрытую группу', request_chat: { request_id: requestId, chat_is_channel: false, chat_has_username: false, bot_is_member: true } }
        : { text: 'Выбрать пользователя', request_users: { request_id: requestId, user_is_bot: false, max_quantity: 1, request_name: true, request_username: true } };
      await send(verb === 'add-group' ? 'Выберите группу или введите /access add-group CHAT_ID.'
        : `Выберите пользователя для ${id} кнопкой Telegram.`,
      { keyboard: [[button]], one_time_keyboard: true, resize_keyboard: true });
      return true;
    }
    if ((verb === 'add-group' || verb === 'disable') && args.length === 2 && validId(id, true)) {
      change = { action: verb, groupId: id };
    }
    if (verb === 'revoke-user' && group && validId(user, false) &&
        user !== config.adminUserId && group.userIds.includes(user) &&
        (args.length === 3 || (callbackKey && args.length === 4))) {
      change = { action: verb, groupId: group.chatId, userId: user, page: pageNumber(args[3]) };
    }
  } else if (flow?.kind === 'pick') {
    if (flow.action === 'add-group' && input.chat_shared?.request_id === flow.requestId) {
      const groupId = telegramId(input.chat_shared.chat_id);
      if (groupId && validId(groupId, true)) change = { action: 'add-group', groupId };
    }
    if (flow.action === 'add-user' && input.users_shared?.request_id === flow.requestId &&
        flow.groupId && known(flow.groupId) && Array.isArray(input.users_shared.users) && input.users_shared.users.length === 1) {
      const selected = input.users_shared.users[0];
      const userId = telegramId(selected?.user_id);
      if (userId && validId(userId, false)) change = {
        action: 'add-user', groupId: flow.groupId, userId, selected: true, profile: telegramProfile(selected),
      };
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
  const selectedGroup = state.groups.find(group => group.chatId === change!.groupId);
  const [title, profile] = await Promise.all([
    selectedGroup ? displayName(selectedGroup) : change.groupId,
    change.action === 'revoke-user' && selectedGroup && change.userId
      ? memberProfile(selectedGroup, change.userId) : change.profile,
  ]);
  const token = randomBytes(16).toString('hex');
  const prepared = await saveFlow({ ...location, kind: 'confirm', token, change, expiresAt: now + FLOW_TTL });
  if (prepared) {
    await sendMenu(`${labels[change.action]}\nГруппа: ${title}${change.userId ? '\nПользователь: ' + profileLabel(change.userId, profile) : ''}${change.action === 'revoke-user' ? '\nУчастник останется в группе Telegram.' : ''}\nПодтвердите в течение пяти минут в этом же чате и топике. Запасная команда:\n/access confirm ${token}`, [
      [button('Подтвердить', 'confirm', token), button('Отмена', 'cancel', token)],
    ]);
  }
  return true;
}
