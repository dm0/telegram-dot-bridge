import type { Store } from './model.js';

export const RECENT_ROUTES_KEY = 'telegram-recent-routes';
export const RECENT_ROUTE_TTL = 30 * 60_000;
export const ROUTE_LIST_LIMIT = 12;
const routeLimit = 32;

export interface RecentRoute {
  chatId: string;
  routeKey?: string;
  threadId: number | null;
  chatType: 'private' | 'group' | 'supergroup';
  messageId: number;
  sentAt: number;
  observedAt: number;
  label?: string;
  chatTitle?: string;
}

interface RecentRoutes {
  owner: string;
  userId: string;
  botId: string;
  routes: RecentRoute[];
  expiresAt: number;
}

type Owner = Pick<RecentRoutes, 'owner' | 'userId' | 'botId'>;

export function connectCommand(text: string) {
  const input = text.trimStart();
  const command = /^\/connect(?:@(\S*))?(?=\s|$)/i.exec(input);
  if (!command) return;
  const tail = input.slice(command[0].length);
  const label = tail.trim();
  // Only an explicit, single-line label can be saved.
  return {
    target: command[1]?.toLowerCase(),
    label: label && label.length <= 48 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(tail) ? label : undefined,
  };
}

export function routeChatTitle(value: unknown) {
  if (typeof value === 'string') return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80) || undefined;
}

function belongsTo(state: RecentRoutes, identity: Owner) {
  return state.owner === identity.owner && state.userId === identity.userId && state.botId === identity.botId;
}

export async function observeRoute(store: Store, identity: Owner, route: RecentRoute) {
  await store.change<RecentRoutes, void>(RECENT_ROUTES_KEY, state => {
    const existing = state && belongsTo(state, identity) ? state.routes : [];
    const previous = existing.find(item => item.chatId === route.chatId && item.routeKey === route.routeKey);
    if (previous && (previous.sentAt > route.sentAt ||
        (previous.sentAt === route.sentAt && previous.messageId >= route.messageId))) return { value: undefined, result: undefined };
    const routes = [route, ...existing.filter(item => item !== previous && item.observedAt + RECENT_ROUTE_TTL > route.observedAt)]
      .sort((a, b) => b.observedAt - a.observedAt).slice(0, routeLimit);
    return { value: { ...identity, routes, expiresAt: routes[0]!.observedAt + RECENT_ROUTE_TTL }, result: undefined };
  });
}

export async function recentRoutes(store: Store, identity: Owner, now: number) {
  const state = await store.get<RecentRoutes>(RECENT_ROUTES_KEY);
  return state && belongsTo(state, identity)
    ? state.routes.filter(route => route.observedAt + RECENT_ROUTE_TTL > now) : [];
}
