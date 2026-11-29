import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { comboViolation } from '../src/domain/combo.ts';
import { foldCombo, singleOutcome } from '../src/domain/settlement.ts';
import type { Pool } from '../src/lib/db.ts';
import { SETTLE_CHUNK, settleLegs, type OpenLeg } from '../src/services/settlement/main.ts';

void describe('single settlement', () => {
  void it('pays stake × locked price on a win and refunds a void', () => {
    assert.deepEqual(singleOutcome(100, 4.2, 'WON'), { status: 'WON', payout: 420 });
    assert.deepEqual(singleOutcome(100, 4.2, 'LOST'), { status: 'LOST', payout: 0 });
    assert.deepEqual(singleOutcome(100, 4.2, 'VOID'), { status: 'VOID', payout: 100 });
  });
});

void describe('combo folding', () => {
  void it('loses as soon as any leg loses', () => {
    assert.deepEqual(
      foldCombo(200, [
        { status: 'LOST', lockedPrice: 3 },
        { status: 'OPEN', lockedPrice: 2 },
      ]),
      { status: 'LOST', payout: 0, effectivePrice: 0 },
    );
  });

  void it('waits while legs are open', () => {
    assert.deepEqual(
      foldCombo(200, [
        { status: 'WON', lockedPrice: 3 },
        { status: 'OPEN', lockedPrice: 2 },
      ]),
      { status: 'OPEN' },
    );
  });

  void it('pays the product of winning legs and treats void legs as 1.00', () => {
    assert.deepEqual(
      foldCombo(200, [
        { status: 'WON', lockedPrice: 3.1 },
        { status: 'WON', lockedPrice: 1.8 },
      ]),
      { status: 'WON', payout: 1116, effectivePrice: 5.58 },
    );
    assert.deepEqual(
      foldCombo(200, [
        { status: 'WON', lockedPrice: 3.1 },
        { status: 'VOID', lockedPrice: 1.8 },
      ]),
      { status: 'WON', payout: 620, effectivePrice: 3.1 },
    );
  });

  void it('refunds when every leg is void', () => {
    assert.deepEqual(
      foldCombo(200, [
        { status: 'VOID', lockedPrice: 3.1 },
        { status: 'VOID', lockedPrice: 1.8 },
      ]),
      { status: 'VOID', payout: 200, effectivePrice: 1 },
    );
  });
});

const leg = (raceId: string, seasonId = 's1') => ({ marketId: `m${raceId}`, raceId, seasonId });

void describe('combo rules', () => {
  void it('requires 2..max legs on different races in one season', () => {
    assert.equal(comboViolation([leg('1')], 8), 'INVALID_SELECTION');
    assert.equal(comboViolation([leg('1'), leg('2')], 8), null);
    assert.equal(comboViolation([leg('1'), leg('1')], 8), 'COMBO_SAME_RACE');
    assert.equal(comboViolation([leg('1'), leg('2', 's2')], 8), 'COMBO_CROSS_SEASON');
    assert.equal(
      comboViolation(
        Array.from({ length: 9 }, (_, i) => leg(String(i))),
        8,
      ),
      'COMBO_TOO_MANY_LEGS',
    );
  });
});

type LegState = { user_id: string; bet_id: string; leg_no: number; status: string };
type BetState = { user_id: string; bet_id: string; status: string; payout: number | null };
type Outboxed = { topic: string; key: string; type: string };

function column<T>(value: unknown): T[] {
  return Array.isArray(value) ? value : [];
}

class SettlementDb {
  legs: LegState[] = [];
  bets: BetState[] = [];
  outbox: Outboxed[] = [];
  log: string[] = [];
  failOn: string | null = null;
  snapshot: string | null = null;

  async query(sql: string, params: unknown[] = []) {
    await Promise.resolve();
    const statement = sql.trim().split(/\s+/).slice(0, 3).join(' ');
    this.log.push(statement);
    if (this.failOn && sql.includes(this.failOn)) throw new Error('boom');
    if (sql === 'BEGIN') this.snapshot = JSON.stringify([this.legs, this.bets, this.outbox]);
    if (sql === 'ROLLBACK') [this.legs, this.bets, this.outbox] = JSON.parse(this.snapshot!);
    if (sql.startsWith('UPDATE betting.bet_legs')) {
      const [users, bets, legNos, statuses] = [
        column<string>(params[0]),
        column<string>(params[1]),
        column<number>(params[2]),
        column<string>(params[3]),
      ];
      const rows = users.flatMap((user, index) => {
        const found = this.legs.find(
          (row) => row.user_id === user && row.bet_id === bets[index] && row.leg_no === legNos[index],
        );
        if (!found || found.status !== 'OPEN') return [];
        found.status = statuses[index];
        return [{ user_id: found.user_id, bet_id: found.bet_id, leg_no: found.leg_no }];
      });
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('UPDATE betting.bets')) {
      const [users, bets, statuses, payouts] = [
        column<string>(params[0]),
        column<string>(params[1]),
        column<string>(params[2]),
        column<number>(params[3]),
      ];
      const rows = users.flatMap((user, index) => {
        const bet = this.bets.find((row) => row.user_id === user && row.bet_id === bets[index]);
        if (!bet || bet.status !== 'ACCEPTED') return [];
        bet.status = statuses[index];
        bet.payout = payouts[index];
        return [{ user_id: bet.user_id, bet_id: bet.bet_id }];
      });
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('INSERT INTO betting.outbox')) {
      const [topics, keys, types] = [column<string>(params[0]), column<string>(params[1]), column<string>(params[2])];
      topics.forEach((topic, index) => this.outbox.push({ topic, key: keys[index], type: types[index] }));
    }
    return { rows: [], rowCount: 0 };
  }

  pool(): Pool {
    const client = { query: (sql: string, params?: unknown[]) => this.query(sql, params), release: () => undefined };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { connect: async () => client } as unknown as Pool;
  }
}

function openLeg(userId: string, betId: string, extra: Partial<OpenLeg> = {}): OpenLeg {
  return {
    user_id: userId,
    bet_id: betId,
    leg_no: 1,
    market_id: '7',
    entrant_id: 1,
    tricast_order: null,
    locked_price: 2.5,
    accepted_price: 2,
    bet_type: 'SINGLE',
    bet_status: 'ACCEPTED',
    stake: '100',
    season_id: '1',
    ...extra,
  };
}

function seeded(legs: OpenLeg[], betStatus: (row: OpenLeg) => string = (row) => row.bet_status) {
  const db = new SettlementDb();
  for (const row of legs) {
    db.legs.push({ user_id: row.user_id, bet_id: row.bet_id, leg_no: row.leg_no, status: 'OPEN' });
    if (!db.bets.some((bet) => bet.user_id === row.user_id && bet.bet_id === row.bet_id))
      db.bets.push({ user_id: row.user_id, bet_id: row.bet_id, status: betStatus(row), payout: null });
  }
  return db;
}

const decide = (row: OpenLeg) => (row.entrant_id === 1 ? 'WON' : row.entrant_id === 3 ? 'VOID' : 'LOST');

void describe('batched leg settlement', () => {
  const legs = [
    openLeg('1', '10', { entrant_id: 1 }),
    openLeg('1', '11', { entrant_id: 2, bet_type: 'COMBO', leg_no: 2 }),
    openLeg('2', '12', { entrant_id: 2, bet_status: 'CASHED_OUT' }),
    openLeg('3', '13', { entrant_id: 3, locked_price: null }),
  ];

  void it('settles legs, pays singles and enqueues events in leg order inside one transaction', async () => {
    const db = seeded(legs);
    assert.equal(await settleLegs(db.pool(), '7', legs, decide), 2);
    assert.deepEqual(
      db.legs.map((row) => row.status),
      ['WON', 'LOST', 'LOST', 'VOID'],
    );
    assert.deepEqual(db.bets, [
      { user_id: '1', bet_id: '10', status: 'WON', payout: 250 },
      { user_id: '1', bet_id: '11', status: 'ACCEPTED', payout: null },
      { user_id: '2', bet_id: '12', status: 'CASHED_OUT', payout: null },
      { user_id: '3', bet_id: '13', status: 'VOID', payout: 100 },
    ]);
    assert.deepEqual(db.outbox, [
      { topic: 'bet.events', key: '1', type: 'BetSettled' },
      { topic: 'bet.events', key: '11', type: 'LegSettled' },
      { topic: 'bet.events', key: '3', type: 'BetSettled' },
    ]);
    assert.deepEqual(
      db.log.filter((statement) => ['BEGIN', 'COMMIT'].includes(statement)),
      ['BEGIN', 'COMMIT'],
    );
  });

  void it('is idempotent when a market event is redelivered', async () => {
    const db = seeded(legs);
    await settleLegs(db.pool(), '7', legs, decide);
    const outbox = db.outbox.length;
    assert.equal(await settleLegs(db.pool(), '7', legs, decide), 0);
    assert.equal(db.outbox.length, outbox);
  });

  void it('skips singles that were settled or cashed out concurrently', async () => {
    const db = seeded([legs[0]], () => 'CASHED_OUT');
    assert.equal(await settleLegs(db.pool(), '7', [legs[0]], decide), 0);
    assert.equal(db.legs[0].status, 'WON');
    assert.deepEqual(db.outbox, []);
  });

  void it('commits in bounded chunks', async () => {
    const many = Array.from({ length: SETTLE_CHUNK * 2 + 3 }, (_, index) => openLeg(String(index), String(index)));
    const db = seeded(many);
    assert.equal(await settleLegs(db.pool(), '7', many, () => 'LOST'), many.length);
    assert.equal(db.log.filter((statement) => statement === 'COMMIT').length, 3);
    assert.equal(db.outbox.length, many.length);
  });

  void it('rolls back the failing chunk and rethrows so the consumer retries', async () => {
    const db = seeded(legs);
    db.failOn = 'INSERT INTO betting.outbox';
    await assert.rejects(settleLegs(db.pool(), '7', legs, decide), /boom/);
    assert.ok(db.log.includes('ROLLBACK'));
    assert.deepEqual(
      db.legs.map((row) => row.status),
      ['OPEN', 'OPEN', 'OPEN', 'OPEN'],
    );
    db.failOn = null;
    assert.equal(await settleLegs(db.pool(), '7', legs, decide), 2);
  });
});
