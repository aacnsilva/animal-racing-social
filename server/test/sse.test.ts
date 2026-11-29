import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Fanout, Gateway, sseFrame, type Connection } from '../src/services/sse/main.ts';
import type { Envelope, PriceUpdated } from '../src/gen/ars/v1/events.ts';
import { FakeDb, FakeRedis } from './fakes.ts';

function connection(raceId: string, id: string) {
  const frames: string[] = [];
  const value: Connection = {
    id,
    raceId,
    userId: null,
    res: { write: (chunk: string | Buffer) => frames.push(String(chunk)), end: () => undefined },
    lastCashout: 0,
  };
  return { frames, value };
}

void describe('sse fan-out', () => {
  const fanout = new Fanout();
  const watchers = [connection('r1', 'a'), connection('r1', 'b'), connection('r1', 'c')];
  const other = connection('r2', 'd');
  for (const watcher of [...watchers, other]) fanout.add(watcher.value);

  void it('broadcasts one identical frame to every watcher of the race', () => {
    const data = { tick: 7, entrants: [{ id: 'e1', dist: 12.5 }], events: [] };
    fanout.broadcast('r1', 'race.tick', data);
    const expected = `event: race.tick\ndata: ${JSON.stringify(data)}\n\n`;
    for (const watcher of watchers) assert.deepEqual(watcher.frames, [expected]);
    assert.deepEqual(other.frames, []);
    fanout.send(other.value, 'race.tick', data);
    assert.deepEqual(other.frames, [sseFrame('race.tick', data)]);
    assert.equal(other.frames[0], expected);
  });

  void it('pings every connection with the same frame', () => {
    fanout.pingAll();
    for (const watcher of [...watchers, other]) assert.equal(watcher.frames.at(-1), 'event: ping\ndata: {}\n\n');
  });

  void it('ignores races nobody watches', () => {
    fanout.broadcast('r9', 'race.tick', { tick: 1 });
    assert.equal(fanout.watching('r9'), false);
    fanout.remove(other.value);
    assert.equal(fanout.watching('r2'), false);
  });
});

function userConnection(raceId: string, id: string, userId: string | null) {
  const { frames, value } = connection(raceId, id);
  value.userId = userId;
  return { frames, value };
}

function cashoutWorld(bets: number) {
  const db = new FakeDb();
  const redis = new FakeRedis();
  db.races.push({ race_id: 'r1', status: 'LIVE', tick_ms: 500 }, { race_id: 'r2', status: 'OPEN', tick_ms: 500 });
  db.markets.push(
    { market_id: '11', race_id: 'r1', type: 'FINISH_POSITION', status: 'OPEN', position: 1, price_version: 1 },
    { market_id: '21', race_id: 'r2', type: 'FINISH_POSITION', status: 'OPEN', position: 1, price_version: 1 },
  );
  for (const marketId of ['11', '21'])
    redis.hashes.set(`price:${marketId}`, {
      version: '4',
      tick: '9',
      selections: JSON.stringify(
        [1, 2, 3].map((e) => ({ selectionId: `${marketId}${e}`, entrantId: `e${e}`, price: 3, probability: 0.3 })),
      ),
    });
  redis.strings.set('race:r1:state', JSON.stringify({ status: 'LIVE', tick: 9 }));
  for (let index = 1; index <= bets; index += 1) {
    const userId = String((index % 2) + 1);
    const betId = String(index);
    db.bets.push({ user_id: userId, bet_id: betId, status: 'ACCEPTED', stake: '100' });
    const leg = {
      user_id: userId,
      bet_id: betId,
      entrant_id: (index % 3) + 1,
      tricast_order: null,
      locked_price: 3,
      accepted_price: 3,
      status: 'OPEN' as const,
    };
    db.legs.push({ ...leg, leg_no: 1, market_id: '11', race_id: 'r1' });
    if (index % 3 === 0) db.legs.push({ ...leg, leg_no: 2, market_id: '21', race_id: 'r2' });
  }
  db.bets.push({ user_id: '1', bet_id: '999', status: 'WON', stake: '5' });
  db.legs.push({
    user_id: '1',
    bet_id: '999',
    leg_no: 1,
    market_id: '11',
    race_id: 'r1',
    entrant_id: 1,
    tricast_order: null,
    locked_price: 3,
    accepted_price: 3,
    status: 'OPEN',
  });
  return { db, redis };
}

type Quoted = { betId: string; quoteId: string };

function quoted(frames: string[]): Quoted[] {
  return frames.map((frame) => {
    const data: Quoted = JSON.parse(frame.split('\n')[1].slice(6));
    return data;
  });
}

const envelope = (update: PriceUpdated): Envelope => ({
  eventId: 'e1',
  type: 'PriceUpdated',
  version: 1,
  occurredAt: new Date(0).toISOString(),
  payload: { $case: 'priceUpdated', value: update },
});

void describe('sse cash-out quotes', () => {
  void it('quotes every open bet of every watching user with a fixed number of queries', async () => {
    for (const bets of [3, 30]) {
      const { db, redis } = cashoutWorld(bets);
      const gateway = new Gateway(db.pool(), redis.client());
      const [first, second, third] = [
        userConnection('r1', 'a', '1'),
        userConnection('r1', 'b', '1'),
        userConnection('r1', 'c', '2'),
      ];
      const tabs = [first, second, third];
      const anonymous = userConnection('r1', 'd', null);
      for (const tab of [...tabs, anonymous]) gateway.add(tab.value);
      await gateway.pushCashouts('r1');
      assert.equal(db.log.length, 3, `${bets} bets ran ${db.log.length} queries`);
      assert.equal(redis.calls.filter((call) => call.startsWith('mGet')).length, 1);
      const user1 = Array.from({ length: bets }, (_, i) => String(i + 1)).filter((id) => Number(id) % 2 === 0);
      const user2 = Array.from({ length: bets }, (_, i) => String(i + 1)).filter((id) => Number(id) % 2 === 1);
      assert.deepEqual(
        quoted(first.frames)
          .map((q) => q.betId)
          .toSorted(),
        user1.toSorted(),
      );
      assert.deepEqual(quoted(second.frames), quoted(first.frames));
      assert.deepEqual(
        quoted(third.frames)
          .map((q) => q.betId)
          .toSorted(),
        user2.toSorted(),
      );
      assert.deepEqual(anonymous.frames, []);
      for (const { quoteId } of quoted(third.frames)) assert.ok(redis.strings.has(`cashout:quote:${quoteId}`));
      db.log.length = 0;
      await gateway.pushCashouts('r1');
      assert.equal(db.log.length, 0, 'connections are throttled to one quote round per second');
    }
  });

  void it('coalesces price bursts into one follow-up round without blocking the consumer', async () => {
    const { db, redis } = cashoutWorld(1);
    const gateway = new Gateway(db.pool(), redis.client());
    let runs = 0;
    const gate: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    gateway.pushCashouts = async () => {
      runs += 1;
      if (runs === 1) await opened;
    };
    gateway.add(userConnection('r1', 'a', '1').value);
    const { priceUpdated } = gateway.handlers();
    const update: PriceUpdated = { raceId: 'r1', marketId: '11', priceVersion: 5, tick: 9, selections: [] };
    for (let index = 0; index < 5; index += 1) await priceUpdated?.(update, envelope(update));
    assert.equal(runs, 1, 'the consumer returns while the first round is still in flight');
    gate.open?.();
    await gateway.cashoutsIdle();
    assert.equal(runs, 2);
    gateway.scheduleCashouts('r1');
    await gateway.cashoutsIdle();
    assert.equal(runs, 3);
    assert.equal(gateway.cashoutRuns.size, 0);
  });

  void it('keeps serving after a failed quote round', async () => {
    const { db, redis } = cashoutWorld(1);
    const gateway = new Gateway(db.pool(), redis.client());
    let runs = 0;
    gateway.pushCashouts = async () => {
      runs += 1;
      throw new Error('db down');
    };
    gateway.scheduleCashouts('r1');
    await gateway.cashoutsIdle();
    gateway.scheduleCashouts('r1');
    await gateway.cashoutsIdle();
    assert.equal(runs, 2);
  });
});
