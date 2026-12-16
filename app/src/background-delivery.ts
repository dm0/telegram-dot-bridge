import { Fault, type Reply, type Store } from './model.js';
import { hash } from './security.js';

export const BACKGROUND_DELIVERY_PREFIX = 'background-delivery:';
const DAY = 86_400_000;
const DAILY_LIMIT = 8;
export const DELIVERY_ID_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';
const deliveryIdRegex = new RegExp(DELIVERY_ID_PATTERN);

interface Delivery extends Reply { id: string }
interface DeliveryDay {
  expiresAt: number;
  deliveries: Delivery[];
}

export function deliveryTime(id: unknown, now: number) {
  if (typeof id !== 'string' || !deliveryIdRegex.test(id)) throw new Fault(-32602, 'Invalid delivery_id');
  const stamp = id.slice(0, 20);
  const time = Date.parse(stamp);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== stamp.replace('Z', '.000Z')) {
    throw new Fault(-32602, 'Invalid delivery_id');
  }
  if (time <= now - DAY || time > now + 60_000) throw new Fault(-32602, 'Delivery is outside its time window');
  return time;
}

export async function reserveBackgroundDelivery(
  store: Store, owner: string, route: string, id: string, text: string, now: () => number,
) {
  const day = Math.floor(deliveryTime(id, now()) / DAY);
  const key = BACKGROUND_DELIVERY_PREFIX + hash(JSON.stringify([owner, route, day]));
  const digest = hash(text);
  const reservation = await store.change<DeliveryDay, { claimed: boolean; delivery: Delivery }>(key, current => {
    const startedAt = now();
    deliveryTime(id, startedAt);
    const record = current ?? { expiresAt: (day + 2) * DAY, deliveries: [] };
    const existing = record.deliveries.find(item => item.id === id);
    if (existing) {
      if (existing.hash !== digest) throw new Fault(-32602, 'A delivery with different text is already reserved');
      return { value: undefined, result: { claimed: false, delivery: existing } };
    }
    if (record.deliveries.length >= DAILY_LIMIT) throw new Fault(-32602, 'Daily delivery limit reached');
    const delivery: Delivery = { id, state: 'sending', hash: digest, startedAt };
    return { value: { ...record, deliveries: [...record.deliveries, delivery] }, result: { claimed: true, delivery } };
  });
  return { key, ...reservation };
}

export async function recordBackgroundDelivery(store: Store, key: string, delivery: Delivery) {
  await store.change<DeliveryDay, void>(key, current => {
    if (!current) return { value: undefined, result: undefined };
    const deliveries = current.deliveries.map(item => item.id === delivery.id ? delivery : item);
    return { value: { ...current, deliveries }, result: undefined };
  });
}
