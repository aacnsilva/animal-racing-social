import { many, one, type Queryable } from '../lib/db.ts';
import { entrantKey } from '../lib/ids.ts';
import type { Redis } from '../lib/redis.ts';

export type PriceSelection = { selectionId: string; entrantId: string; price: number; probability: number };
export type CachedPrice = { version: number; tick: number; selections: PriceSelection[] };

const priceKey = (marketId: string) => `price:${marketId}`;

export async function writePrice(redis: Redis, marketId: string, price: CachedPrice): Promise<void> {
  await redis.hSet(priceKey(marketId), {
    version: String(price.version),
    tick: String(price.tick),
    selections: JSON.stringify(price.selections),
  });
  await redis.expire(priceKey(marketId), 172800);
}

type SelectionRow = { selection_id: string; entrant_id: number; price: number; probability: number };

const selectionJson = (row: SelectionRow): PriceSelection => ({
  selectionId: row.selection_id,
  entrantId: entrantKey(row.entrant_id),
  price: row.price,
  probability: row.probability,
});

export async function storedSelections(db: Queryable, marketId: string): Promise<PriceSelection[]> {
  const rows = await many<SelectionRow>(
    db,
    'SELECT selection_id, entrant_id, price, probability FROM market.selections WHERE market_id = $1 ORDER BY entrant_id',
    [marketId],
  );
  return rows.map(selectionJson);
}

export async function dbPrice(db: Queryable, marketId: string): Promise<CachedPrice | null> {
  const market = await one(db, 'SELECT price_version FROM market.markets WHERE market_id = $1', [marketId]);
  if (!market) return null;
  return { version: market.price_version, tick: 0, selections: await storedSelections(db, marketId) };
}

function cachedPrice(cached: Record<string, string>): CachedPrice | null {
  if (cached.version === undefined || cached.selections === undefined) return null;
  return {
    version: Number(cached.version),
    tick: Number(cached.tick ?? 0),
    selections: JSON.parse(cached.selections),
  };
}

function supersedes(dbVersion: number | null | undefined, cached: CachedPrice): dbVersion is number {
  return dbVersion != null && dbVersion > cached.version;
}

export async function readPrice(redis: Redis, db: Queryable, marketId: string): Promise<CachedPrice | null> {
  const fromRedis = cachedPrice(await redis.hGetAll(priceKey(marketId)));
  if (!fromRedis) return dbPrice(db, marketId);
  const market = await one(db, 'SELECT price_version FROM market.markets WHERE market_id = $1', [marketId]);
  if (!supersedes(market?.price_version, fromRedis)) return fromRedis;
  return { version: market.price_version, tick: 0, selections: await storedSelections(db, marketId) };
}

export async function readPrices(
  redis: Redis,
  db: Queryable,
  marketIds: readonly string[],
): Promise<Map<string, CachedPrice | null>> {
  const ids = [...new Set(marketIds)];
  const prices = new Map<string, CachedPrice | null>();
  if (ids.length === 0) return prices;
  const [cached, markets] = await Promise.all([
    Promise.all(ids.map((marketId) => redis.hGetAll(priceKey(marketId)))),
    many<{ market_id: string; price_version: number }>(
      db,
      'SELECT market_id, price_version FROM market.markets WHERE market_id = ANY($1::bigint[])',
      [ids],
    ),
  ]);
  const versions = new Map(markets.map((row) => [row.market_id, row.price_version]));
  const fromDb: string[] = [];
  ids.forEach((marketId, index) => {
    const fromRedis = cachedPrice(cached[index]);
    if (fromRedis && !supersedes(versions.get(marketId), fromRedis)) prices.set(marketId, fromRedis);
    else if (versions.has(marketId)) fromDb.push(marketId);
    else prices.set(marketId, null);
  });
  if (fromDb.length === 0) return prices;
  const rows = await many<SelectionRow & { market_id: string }>(
    db,
    'SELECT market_id, selection_id, entrant_id, price, probability FROM market.selections WHERE market_id = ANY($1::bigint[]) ORDER BY market_id, entrant_id',
    [fromDb],
  );
  const selections = new Map<string, PriceSelection[]>(fromDb.map((marketId) => [marketId, []]));
  for (const row of rows) selections.get(row.market_id)?.push(selectionJson(row));
  for (const marketId of fromDb)
    prices.set(marketId, { version: versions.get(marketId)!, tick: 0, selections: selections.get(marketId)! });
  return prices;
}
