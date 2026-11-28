import { randomUUID } from 'node:crypto';
import { settings } from '../lib/config.ts';
import { many, one, type Queryable } from '../lib/db.ts';
import { entrantKey } from '../lib/ids.ts';
import { getJson, setJson, type Redis } from '../lib/redis.ts';
import { cashOutAmount, harvilleProbability } from '../domain/pricing.ts';
import { readPrice, readPrices, type CachedPrice } from './prices.ts';
import { liveStateKey, liveTick } from './races.ts';

export type LegRow = {
  leg_no: number;
  market_id: string;
  race_id: string;
  entrant_id: number | null;
  tricast_order: number[] | null;
  locked_price: number | null;
  accepted_price: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'VOID';
};

export type CashOutValue =
  | { ok: true; amount: number; versions: Record<string, number>; live: boolean; tick: number | null; tickMs: number }
  | { ok: false; reason: 'MARKET_SUSPENDED' | 'NOT_CASHABLE' };

export type QuotedMarket = { type: string; race_status: string; tick_ms: number };

export type QuoteSource = {
  market: (marketId: string) => Promise<QuotedMarket | undefined>;
  winMarket: (raceId: string) => Promise<string | undefined>;
  marketStatus: (marketId: string) => Promise<string | undefined>;
  price: (marketId: string) => Promise<CachedPrice | null>;
  liveTick: (raceId: string) => Promise<number | null>;
};

export function directSource(redis: Redis, db: Queryable): QuoteSource {
  return {
    market: (marketId) =>
      one<QuotedMarket>(
        db,
        `SELECT m.market_id, m.type, m.status, r.status AS race_status, r.tick_ms FROM market.markets m JOIN racing.races r USING (race_id) WHERE m.market_id = $1`,
        [marketId],
      ),
    winMarket: async (raceId) =>
      (
        await one(
          db,
          `SELECT market_id FROM market.markets WHERE race_id = $1 AND type = 'FINISH_POSITION' AND (params->>'position')::int = 1`,
          [raceId],
        )
      )?.market_id,
    marketStatus: async (marketId) =>
      (await one(db, 'SELECT status FROM market.markets WHERE market_id = $1', [marketId]))?.status,
    price: (marketId) => readPrice(redis, db, marketId),
    liveTick: (raceId) => liveTick(redis, raceId),
  };
}

type PrefetchedMarket = QuotedMarket & { market_id: string; race_id: string; status: string; is_win: boolean };

function cached<K, V>(values: Map<K, V>, key: K, load: (key: K) => Promise<V>): Promise<V> {
  return values.has(key) ? Promise.resolve(values.get(key)!) : load(key);
}

export async function prefetchSource(
  redis: Redis,
  db: Queryable,
  bets: readonly (readonly LegRow[])[],
): Promise<QuoteSource> {
  const direct = directSource(redis, db);
  const open = bets.flat().filter((leg) => leg.status === 'OPEN');
  const marketIds = [...new Set(open.map((leg) => leg.market_id))];
  const raceIds = [...new Set(open.map((leg) => leg.race_id))];
  if (marketIds.length === 0) return direct;
  const rows = await many<PrefetchedMarket>(
    db,
    `SELECT m.market_id, m.race_id, m.type, m.status, r.status AS race_status, r.tick_ms,
       (m.type = 'FINISH_POSITION' AND (m.params->>'position')::int = 1) AS is_win
     FROM market.markets m JOIN racing.races r USING (race_id)
     WHERE m.market_id = ANY($1::bigint[])
        OR (m.race_id = ANY($2::bigint[]) AND m.type = 'FINISH_POSITION' AND (m.params->>'position')::int = 1)`,
    [marketIds, raceIds],
  );
  const markets = new Map<string, QuotedMarket | undefined>(marketIds.map((marketId) => [marketId, undefined]));
  const statuses = new Map<string, string | undefined>(marketIds.map((marketId) => [marketId, undefined]));
  const wins = new Map<string, string | undefined>(raceIds.map((raceId) => [raceId, undefined]));
  for (const row of rows) {
    const marketId = row.market_id;
    const raceId = row.race_id;
    markets.set(marketId, row);
    statuses.set(marketId, row.status);
    if (row.is_win && wins.has(raceId) && wins.get(raceId) === undefined) wins.set(raceId, marketId);
  }
  const priced = new Set<string>();
  const liveRaces = new Set<string>();
  for (const leg of open) {
    const market = markets.get(leg.market_id);
    if (!market || !['OPEN', 'LIVE'].includes(market.race_status)) continue;
    if (market.race_status === 'LIVE') liveRaces.add(leg.race_id);
    const pricedId = market.type === 'TRICAST' ? wins.get(leg.race_id) : leg.market_id;
    if (pricedId !== undefined && statuses.get(pricedId) === 'OPEN') priced.add(pricedId);
  }
  const races = [...liveRaces];
  const [prices, states] = await Promise.all([
    readPrices(redis, db, [...priced]),
    races.length > 0 ? redis.mGet(races.map(liveStateKey)) : Promise.resolve([]),
  ]);
  const ticks = new Map<string, number | null>(
    races.map((raceId, index) => {
      const raw = states[index];
      const state: { status?: string; tick?: number } | null = raw ? JSON.parse(raw) : null;
      return [raceId, state?.status === 'LIVE' ? (state.tick ?? null) : null];
    }),
  );
  return {
    market: (marketId) => cached(markets, marketId, direct.market),
    winMarket: (raceId) => cached(wins, raceId, direct.winMarket),
    marketStatus: (marketId) => cached(statuses, marketId, direct.marketStatus),
    price: (marketId) => cached(prices, marketId, direct.price),
    liveTick: (raceId) => cached(ticks, raceId, direct.liveTick),
  };
}

export async function cashOutValue(
  redis: Redis,
  db: Queryable,
  stake: number,
  legs: readonly LegRow[],
): Promise<CashOutValue> {
  return cashOutValueFrom(directSource(redis, db), stake, legs);
}

export async function cashOutValueFrom(
  source: QuoteSource,
  stake: number,
  legs: readonly LegRow[],
): Promise<CashOutValue> {
  const lockedPrices: number[] = [];
  const probabilities: number[] = [];
  const versions: Record<string, number> = {};
  let live = false;
  let tick: number | null = null;
  let tickMs = settings.tickMs;
  for (const leg of legs) {
    if (leg.status === 'LOST') return { ok: false, reason: 'NOT_CASHABLE' };
    if (leg.status === 'VOID') continue;
    lockedPrices.push(leg.locked_price ?? leg.accepted_price);
    if (leg.status === 'WON') continue;
    const market = await source.market(leg.market_id);
    if (!market) return { ok: false, reason: 'NOT_CASHABLE' };
    tickMs = market.tick_ms;
    if (market.race_status === 'LOCKED') return { ok: false, reason: 'MARKET_SUSPENDED' };
    if (!['OPEN', 'LIVE'].includes(market.race_status)) return { ok: false, reason: 'NOT_CASHABLE' };
    let pricedMarketId = leg.market_id;
    if (market.type === 'TRICAST') {
      const win = await source.winMarket(leg.race_id);
      if (win === undefined) return { ok: false, reason: 'NOT_CASHABLE' };
      pricedMarketId = win;
    }
    const status = await source.marketStatus(pricedMarketId);
    if (status === 'SUSPENDED') return { ok: false, reason: 'MARKET_SUSPENDED' };
    if (status !== 'OPEN') return { ok: false, reason: 'NOT_CASHABLE' };
    const price = await source.price(pricedMarketId);
    if (!price) return { ok: false, reason: 'NOT_CASHABLE' };
    versions[pricedMarketId] = price.version;
    if (market.type === 'TRICAST') {
      const win = new Map(price.selections.map((selection) => [selection.entrantId, selection.probability]));
      probabilities.push(harvilleProbability(win, (leg.tricast_order ?? []).map(entrantKey)));
    } else {
      probabilities.push(
        price.selections.find((selection) => selection.entrantId === entrantKey(leg.entrant_id ?? 0))?.probability ?? 0,
      );
    }
    if (market.race_status === 'LIVE') {
      live = true;
      tick = (await source.liveTick(leg.race_id)) ?? tick;
    }
  }
  return {
    ok: true,
    amount: cashOutAmount(stake, lockedPrices, probabilities, settings.cashOutMargin),
    versions,
    live,
    tick,
    tickMs,
  };
}

export type StoredQuote = {
  betId: string;
  userId: string;
  amount: number;
  versions: Record<string, number>;
  live: boolean;
  tick: number | null;
  tickMs: number;
};

export async function issueQuote(
  redis: Redis,
  db: Queryable,
  bet: { userId: string; betId: string; stake: number },
  legs: readonly LegRow[],
) {
  return issueQuoteFrom(redis, directSource(redis, db), bet, legs);
}

export async function issueQuoteFrom(
  redis: Redis,
  source: QuoteSource,
  bet: { userId: string; betId: string; stake: number },
  legs: readonly LegRow[],
) {
  const value = await cashOutValueFrom(source, bet.stake, legs);
  if (!value.ok) return value;
  const quoteId = randomUUID();
  const { ok: _ok, ...stored } = value;
  await setJson(
    redis,
    `cashout:quote:${quoteId}`,
    { betId: bet.betId, userId: bet.userId, ...stored } satisfies StoredQuote,
    60,
  );
  const priceVersion = Math.max(0, ...Object.values(value.versions));
  return {
    ok: true as const,
    quote: {
      quoteId,
      amount: value.amount,
      priceVersion,
      expiresAtTick: value.live && value.tick !== null ? value.tick + 2 : null,
      expiresAt: new Date(Date.now() + (value.live ? 2 * value.tickMs : 30_000)).toISOString(),
    },
    live: value.live,
    tick: value.tick,
    tickMs: value.tickMs,
  };
}

export async function quoteStillValid(
  redis: Redis,
  quoteId: string,
  betId: string,
  userId: string,
): Promise<StoredQuote | null> {
  const stored = await getJson<StoredQuote>(redis, `cashout:quote:${quoteId}`);
  if (!stored || stored.betId !== betId || stored.userId !== userId) return null;
  return stored;
}

export async function loadLegs(db: Queryable, userId: string, betId: string): Promise<LegRow[]> {
  return many<LegRow>(db, 'SELECT * FROM betting.bet_legs WHERE user_id = $1 AND bet_id = $2 ORDER BY leg_no', [
    userId,
    betId,
  ]);
}
