import { one, type Queryable } from '../lib/db.ts';
import { entrantNumber } from '../lib/ids.ts';

function safeEntrantNumber(key: string): number | null {
  try {
    return entrantNumber(key);
  } catch {
    return null;
  }
}

export function jointFromOrders(orders: unknown, order: readonly string[]): number | null {
  if (typeof orders !== 'object' || orders === null || Array.isArray(orders)) return null;
  const value: unknown = Reflect.get(orders, `${order[1]} ${order[2]}`);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export async function jointTricastProbability(
  db: Queryable,
  marketId: string,
  order: readonly string[],
): Promise<number | null> {
  const first = order.length === 3 ? safeEntrantNumber(order[0]) : null;
  if (first === null) return null;
  const row = await one(db, 'SELECT tricast_orders FROM market.selections WHERE market_id = $1 AND entrant_id = $2', [
    marketId,
    first,
  ]);
  return jointFromOrders(row?.tricast_orders, order);
}
