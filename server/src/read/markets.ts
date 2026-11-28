import { many, one, type Queryable, type Row } from '../lib/db.ts';
import type { Redis } from '../lib/redis.ts';
import { readPrice, storedSelections } from './prices.ts';

const LIVE_STATUSES = new Set(['PENDING', 'OPEN', 'SUSPENDED', 'CLOSED']);

async function marketJson(db: Queryable, redis: Redis, row: Row) {
  const price = LIVE_STATUSES.has(row.status) ? await readPrice(redis, db, row.market_id) : undefined;
  const selections = price === undefined ? await storedSelections(db, row.market_id) : (price?.selections ?? []);
  const priceVersion: number = price?.version ?? row.price_version;
  return {
    id: row.market_id,
    raceId: row.race_id,
    type: row.type,
    params: row.params,
    status: row.status,
    closesAtLap: row.closes_at_lap,
    priceVersion,
    selections,
    result: row.result ? { winning: row.result.winning ?? [], order: row.result.order ?? [] } : null,
  };
}

export type MarketJson = Awaited<ReturnType<typeof marketJson>>;

export async function marketsForRace(
  db: Queryable,
  redis: Redis,
  raceId: string,
  status?: string | null,
): Promise<MarketJson[]> {
  const rows = await many(
    db,
    `SELECT * FROM market.markets WHERE race_id = $1 AND ($2::text IS NULL OR status = $2)
     ORDER BY CASE type WHEN 'FINISH_POSITION' THEN 1 WHEN 'TOP_N' THEN 2 WHEN 'AGAINST_FINISH_POSITION' THEN 3 WHEN 'AGAINST_TOP_N' THEN 4 WHEN 'LEADER_AT_LAP' THEN 5 ELSE 6 END,
       coalesce((params->>'position')::int, (params->>'n')::int, (params->>'lap')::int, 0)`,
    [raceId, status ?? null],
  );
  return Promise.all(rows.map((row) => marketJson(db, redis, row)));
}

export async function loadMarket(db: Queryable, redis: Redis, marketId: string): Promise<MarketJson | null> {
  const row = await one(db, 'SELECT * FROM market.markets WHERE market_id = $1', [marketId]);
  return row ? marketJson(db, redis, row) : null;
}
