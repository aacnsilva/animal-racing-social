import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asyncProperty, type Source } from '../../shared/testing/property.ts';
import { cashOutValue, cashOutValueFrom, loadLegs, prefetchSource } from '../src/read/cashout.ts';
import { readPrice, readPrices } from '../src/read/prices.ts';
import { FakeDb, FakeRedis, type FakeLeg, type FakeMarket } from './fakes.ts';

const selections = (marketId: string, scale: number) =>
  [1, 2, 3, 4].map((entrant) => ({
    selectionId: `${marketId}${entrant}`,
    entrantId: `e${entrant}`,
    price: 2 + entrant,
    probability: scale / (entrant + 1),
  }));

function priced(db: FakeDb, redis: FakeRedis, market: FakeMarket, cached: number | null) {
  db.markets.push(market);
  for (const selection of selections(market.market_id, 1))
    db.selections.push({
      market_id: market.market_id,
      selection_id: selection.selectionId,
      entrant_id: Number(selection.entrantId.slice(1)),
      price: selection.price,
      probability: selection.probability,
    });
  if (cached !== null)
    redis.hashes.set(`price:${market.market_id}`, {
      version: String(cached),
      tick: '7',
      selections: JSON.stringify(selections(market.market_id, 0.5)),
    });
}

const market = (market_id: string, price_version: number, extra: Partial<FakeMarket> = {}): FakeMarket => ({
  market_id,
  race_id: '1',
  type: 'FINISH_POSITION',
  status: 'OPEN',
  position: 1,
  price_version,
  ...extra,
});

void describe('readPrice reads Redis first', () => {
  void it('serves a current cached price with a single version check and no selection query', async () => {
    const db = new FakeDb();
    const redis = new FakeRedis();
    priced(db, redis, market('11', 3), 5);
    const price = await readPrice(redis.client(), db.pool(), '11');
    assert.deepEqual(price, { version: 5, tick: 7, selections: selections('11', 0.5) });
    assert.equal(db.log.length, 1);
    assert.match(db.log[0], /^SELECT price_version FROM market\.markets/);
  });

  void it('falls back to Postgres when the stored version is newer than the cache', async () => {
    const db = new FakeDb();
    const redis = new FakeRedis();
    priced(db, redis, market('11', 9), 5);
    assert.deepEqual(await readPrice(redis.client(), db.pool(), '11'), {
      version: 9,
      tick: 0,
      selections: selections('11', 1),
    });
  });

  void it('reads Postgres on a cache miss and keeps the cache for unknown markets', async () => {
    const db = new FakeDb();
    const redis = new FakeRedis();
    priced(db, redis, market('11', 2), null);
    assert.deepEqual(await readPrice(redis.client(), db.pool(), '11'), {
      version: 2,
      tick: 0,
      selections: selections('11', 1),
    });
    assert.equal(await readPrice(redis.client(), db.pool(), '404'), null);
    redis.hashes.set('price:405', { version: '1', tick: '0', selections: '[]' });
    assert.deepEqual(await readPrice(redis.client(), db.pool(), '405'), { version: 1, tick: 0, selections: [] });
  });

  void it('batches many markets into one Redis round of reads and at most two queries', async () => {
    const db = new FakeDb();
    const redis = new FakeRedis();
    for (let id = 1; id <= 40; id += 1) priced(db, redis, market(String(id), id % 3, {}), id % 4 === 0 ? null : 1);
    const ids = Array.from({ length: 42 }, (_, index) => String(index + 1));
    const batched = await readPrices(redis.client(), db.pool(), ids);
    assert.equal(db.log.length, 2);
    for (const id of ids) assert.deepEqual(batched.get(id), await readPrice(redis.client(), db.pool(), id), id);
  });
});

const RACE_STATUSES = ['OPEN', 'LIVE', 'LOCKED', 'FINISHED'];
const MARKET_STATUSES = ['OPEN', 'OPEN', 'SUSPENDED', 'CLOSED'];
const TYPES = ['FINISH_POSITION', 'TOP_N', 'TRICAST', 'LEADER_AT_LAP'];
const LEG_STATUSES: FakeLeg['status'][] = ['OPEN', 'OPEN', 'OPEN', 'WON', 'VOID', 'LOST'];

type World = { db: FakeDb; redis: FakeRedis; bets: { userId: string; betId: string; stake: number }[] };

function world(source: Source): World {
  const db = new FakeDb();
  const redis = new FakeRedis();
  const raceCount = source.int(1, 3);
  for (let race = 1; race <= raceCount; race += 1) {
    const raceId = String(race);
    const status = source.pick(RACE_STATUSES);
    db.races.push({ race_id: raceId, status, tick_ms: source.pick([250, 500]) });
    if (status === 'LIVE' && source.bool())
      redis.strings.set(
        `race:${raceId}:state`,
        JSON.stringify({ status: source.pick(['LIVE', 'FINISHED']), tick: source.int(0, 300) }),
      );
    const markets = source.int(1, 4);
    for (let index = 0; index < markets; index += 1) {
      const type = index === 0 && source.bool() ? 'FINISH_POSITION' : source.pick(TYPES);
      const marketId = `${race}${index}`;
      const stored = source.int(1, 6);
      priced(
        db,
        redis,
        market(marketId, stored, {
          race_id: raceId,
          type,
          status: source.pick(MARKET_STATUSES),
          position: type === 'FINISH_POSITION' ? (index === 0 ? 1 : source.int(1, 3)) : null,
        }),
        source.bool() ? source.int(1, 6) : null,
      );
    }
  }
  const markets = db.markets;
  const bets = source.array(1, 6, (inner) => ({
    userId: String(inner.int(1, 3)),
    stake: inner.int(1, 500),
    legs: inner.array(1, 3, () => {
      const target = inner.pick(markets);
      const tricast = target.type === 'TRICAST';
      return {
        market_id: target.market_id,
        race_id: target.race_id,
        entrant_id: tricast ? null : inner.int(1, 5),
        tricast_order: tricast ? inner.shuffle([1, 2, 3, 4]).slice(0, 3) : null,
        locked_price: inner.bool() ? inner.int(101, 900) / 100 : null,
        accepted_price: inner.int(101, 900) / 100,
        status: inner.pick(LEG_STATUSES),
      };
    }),
  }));
  return {
    db,
    redis,
    bets: bets.map((bet, index) => {
      const betId = String(index + 1);
      db.bets.push({ user_id: bet.userId, bet_id: betId, status: 'ACCEPTED', stake: String(bet.stake) });
      bet.legs.forEach((leg, legIndex) =>
        db.legs.push({ ...leg, user_id: bet.userId, bet_id: betId, leg_no: legIndex + 1 }),
      );
      return { userId: bet.userId, betId, stake: bet.stake };
    }),
  };
}

void describe('batched cash-out quotes', () => {
  void it('value every bet exactly as the per-bet queries do', async () => {
    await asyncProperty(
      'prefetched quote source agrees with direct lookups',
      world,
      async ({ db, redis, bets }) => {
        const legs = await Promise.all(bets.map((bet) => loadLegs(db.pool(), bet.userId, bet.betId)));
        db.log.length = 0;
        const source = await prefetchSource(redis.client(), db.pool(), legs);
        assert.ok(db.log.length <= 3, `prefetch ran ${db.log.length} queries`);
        db.log.length = 0;
        for (const [index, bet] of bets.entries()) {
          const batched = await cashOutValueFrom(source, bet.stake, legs[index]);
          assert.equal(db.log.length, 0, 'prefetched values never fall back to Postgres');
          assert.deepEqual(batched, await cashOutValue(redis.client(), db.pool(), bet.stake, legs[index]));
          db.log.length = 0;
        }
        const ids = db.markets.map((row) => row.market_id).concat('999');
        const prices = await readPrices(redis.client(), db.pool(), ids);
        for (const id of ids) assert.deepEqual(prices.get(id), await readPrice(redis.client(), db.pool(), id));
      },
      { runs: 300 },
    );
  });
});
