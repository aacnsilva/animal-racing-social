import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createPool, tx, type Pool } from '../../src/lib/db.ts';
import { ApiError } from '../../src/lib/http.ts';
import type { Runtime } from '../../src/lib/runtime.ts';
import { holdRaceResults, lockRaceResults, resultLockKey } from '../../src/lib/resultLock.ts';
import { adminPointsDelta } from '../../src/domain/adminPoints.ts';
import { recordCashout } from '../../src/services/api/betting.ts';
import { processBet } from '../../src/services/bet-worker/main.ts';
import {
  applyChange,
  ensureWallet,
  RECONCILIATION_SQL,
  refundRejectedStake,
} from '../../src/services/wallet/ledger.ts';
import { lifesaverStatus } from '../../src/services/wallet/lifesaver.ts';

const url = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const idle = async (): Promise<void> => undefined;

const UNSETTLED_ON_RESULTED = `
  SELECT count(*)::int AS n FROM betting.bet_legs l
  JOIN betting.bets b USING (user_id, bet_id) JOIN market.markets m ON m.market_id = l.market_id
  WHERE b.status = 'ACCEPTED' AND l.status = 'OPEN' AND m.status IN ('RESULTED', 'VOID')`;

const SETTLEMENT_SCAN = `
  SELECT l.bet_id FROM betting.bet_legs l JOIN betting.bets b USING (user_id, bet_id)
  WHERE l.market_id = $1 AND l.status = 'OPEN' AND b.status IN ('ACCEPTED', 'CASHED_OUT')`;

async function reset(pool: Pool, startingGrant = '1000'): Promise<void> {
  await pool.query(
    `TRUNCATE betting.cashouts, betting.bet_legs, betting.bets, betting.outbox, market.selections, market.markets,
       racing.race_entrants, racing.races, racing.venues, racing.engine_versions, wallet.ledger_entries,
       wallet.wallets, wallet.outbox, season.seasons CASCADE`,
  );
  await pool.query(
    `INSERT INTO season.seasons (season_id, name, status, starts_at, ends_at, last_race_at, starting_grant, daily_grant)
     VALUES (1, 's', 'ACTIVE', now() - interval '1 day', now() + interval '1 day', now() + interval '23 hours', $1, 50)`,
    [startingGrant],
  );
}

async function liveBetFixture(pool: Pool, betStatus = 'PENDING'): Promise<void> {
  await pool.query(
    "INSERT INTO racing.engine_versions (engine_version, params, params_hash, is_active) VALUES ('1.5.0', '{}', '\\x00', true)",
  );
  await pool.query(
    `INSERT INTO racing.venues (venue_id, version, name, race_class, surface, lap_length, laps_min, laps_max, segments, assets)
     VALUES ('v', 1, 'v', 'STANDARD', 'GRASS', 400, 4, 6, '[]', '{}')`,
  );
  await pool.query(
    `INSERT INTO racing.races (race_id, season_id, species, race_class, venue_id, venue_version, engine_version, laps,
       estimated_duration_s, status, start_at, betting_closes_at)
     VALUES (10, 1, 'HORSE', 'STANDARD', 'v', 1, '1.5.0', 6, 300, 'LIVE', now() - interval '60 seconds', now() - interval '120 seconds')`,
  );
  await pool.query(
    `INSERT INTO market.markets (market_id, race_id, type, params, status, template_version, opens_rule, closes_rule, closes_at_lap, price_version)
     VALUES (20, 10, 'LEADER_AT_LAP', '{"lap":4}', 'OPEN', 1, '{}', '{}', 4, 1)`,
  );
  await pool.query(
    `INSERT INTO market.selections (selection_id, market_id, race_id, entrant_id, price, probability, price_version)
     VALUES (30, 20, 10, 1, 2.5, 0.38, 1)`,
  );
  await pool.query(
    `INSERT INTO betting.bets (user_id, bet_id, season_id, type, status, stake, leg_count, accept_price_changes, idempotency_key)
     VALUES (7, 40, 1, 'SINGLE', $1, 100, 1, 'NONE', '00000000-0000-4000-8000-000000000001')`,
    [betStatus],
  );
  await pool.query(
    `INSERT INTO betting.bet_legs (user_id, bet_id, leg_no, market_id, race_id, entrant_id, accepted_price, price_version)
     VALUES (7, 40, 1, 20, 10, 1, 2.5, 1)`,
  );
}

async function resultMarket(pool: Pool): Promise<void> {
  await tx(pool, async (client) => {
    await lockRaceResults(client, '10');
    await client.query(
      `UPDATE market.markets SET status = 'RESULTED', result = '{"winning":["30"],"winningEntrants":["e1"]}' WHERE market_id = 20`,
    );
  });
}

void describe('database-backed invariant regressions', { skip: url ? false : 'set TEST_DATABASE_URL' }, () => {
  let pool: Pool;
  let server: Server;
  let duringDebit: () => Promise<void> = idle;
  const runtime = (): Runtime => {
    const redis = { get: async () => null, hGetAll: async () => ({}) };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { pool, redis } as unknown as Runtime;
  };

  async function debit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const input = JSON.parse(body);
    await duringDebit();
    const result = await tx(pool, (client) =>
      applyChange(client, {
        userId: input.userId,
        seasonId: input.seasonId,
        type: 'BET_STAKE',
        refId: input.betId,
        balanceDelta: -input.amount,
        openStakeDelta: input.amount,
      }),
    );
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ balance: result.state.balance, duplicate: !result.applied }));
  }

  before(async () => {
    pool = createPool(url ?? '', 6);
    server = createServer((req, res) => {
      void debit(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address: AddressInfo | string | null = server.address();
    if (address === null || typeof address === 'string') throw new Error('stub wallet did not bind');
    process.env.WALLET_URL = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    server.close();
    await pool.end();
  });

  beforeEach(() => {
    duringDebit = idle;
  });

  void it('rejects and refunds a bet whose market resulted while its stake was being debited (W5)', async () => {
    await reset(pool);
    await liveBetFixture(pool);
    duringDebit = () => resultMarket(pool);
    await processBet(runtime(), '7', '40', 0);
    const bet = (await pool.query('SELECT status, reject_reason FROM betting.bets WHERE bet_id = 40')).rows[0];
    assert.deepEqual(bet, { status: 'REJECTED', reject_reason: 'MARKET_CLOSED' });
    const events = await pool.query("SELECT 1 FROM betting.outbox WHERE event_type = 'BetRejected' AND msg_key = '7'");
    assert.equal(events.rowCount, 1);
    assert.equal((await pool.query(UNSETTLED_ON_RESULTED)).rows[0].n, 0);
    assert.equal(await tx(pool, (client) => refundRejectedStake(client, '7', '40')), true);
    assert.equal(await tx(pool, (client) => refundRejectedStake(client, '7', '40')), false);
    const wallet = (await pool.query('SELECT balance::text, open_stake::text FROM wallet.wallets WHERE user_id = 7'))
      .rows[0];
    assert.deepEqual(wallet, { balance: '1000', open_stake: '0' });
    assert.equal((await pool.query(RECONCILIATION_SQL)).rows[0].mismatched, 0);
  });

  void it('accepts while the market is open, and settlement then sees the bet (W5)', async () => {
    await reset(pool);
    await liveBetFixture(pool);
    await processBet(runtime(), '7', '40', 0);
    assert.equal((await pool.query('SELECT status FROM betting.bets WHERE bet_id = 40')).rows[0].status, 'ACCEPTED');
    await resultMarket(pool);
    assert.equal((await pool.query(SETTLEMENT_SCAN, ['20'])).rowCount, 1);
  });

  void it('makes a market result wait for an acceptance that holds its race (W5)', async () => {
    const acceptance = await pool.connect();
    const other = await pool.connect();
    const manager = await pool.connect();
    try {
      await acceptance.query('BEGIN');
      await holdRaceResults(acceptance, ['10', '10']);
      await other.query('BEGIN');
      const shared = await other.query('SELECT pg_try_advisory_xact_lock_shared(hashtext($1)) AS ok', [
        resultLockKey('10'),
      ]);
      assert.equal(shared.rows[0].ok, true);
      await other.query('COMMIT');
      await manager.query('BEGIN');
      const sql = 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok';
      assert.equal((await manager.query(sql, [resultLockKey('10')])).rows[0].ok, false);
      assert.equal((await manager.query(sql, [resultLockKey('11')])).rows[0].ok, true);
      await acceptance.query('COMMIT');
      assert.equal((await manager.query(sql, [resultLockKey('10')])).rows[0].ok, true);
      await manager.query('COMMIT');
    } finally {
      acceptance.release();
      other.release();
      manager.release();
    }
  });

  void it('keeps balance equal to the ledger sum above 2^53 (W1)', async () => {
    await reset(pool, String(Number.MAX_SAFE_INTEGER));
    await tx(pool, (client) =>
      applyChange(client, { userId: '7', seasonId: '1', type: 'DAILY_GRANT', refId: 'd1', balanceDelta: 50 }),
    );
    const wallet = (await pool.query('SELECT balance::text FROM wallet.wallets WHERE user_id = 7')).rows[0];
    const ledger = (await pool.query('SELECT sum(amount)::text AS total FROM wallet.ledger_entries WHERE user_id = 7'))
      .rows[0];
    assert.equal(wallet.balance, '9007199254741041');
    assert.equal(ledger.total, '9007199254741041');
    const reconciliation = (await pool.query(RECONCILIATION_SQL)).rows[0];
    assert.equal(reconciliation.mismatched, 0);
    const entry = (await pool.query("SELECT balance_after::text FROM wallet.ledger_entries WHERE ref_id = 'd1'"))
      .rows[0];
    assert.equal(entry.balance_after, '9007199254741041');
  });

  void it('reports PENALIZED when the penalty was applied last, whatever the transaction start times (W6)', async () => {
    await reset(pool);
    await tx(pool, (client) => ensureWallet(client, '7', '1'));
    const penalty = (async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await sleep(150);
        const wallet = await ensureWallet(client, '7', '1');
        const balanceDelta = adminPointsDelta('PENALTY', 1_000_000, wallet.balance);
        await applyChange(client, {
          userId: '7',
          seasonId: '1',
          type: 'ADMIN_PENALTY',
          refId: 'admin:1',
          balanceDelta,
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    })();
    const grant = (async () => {
      await sleep(50);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await applyChange(client, {
          userId: '7',
          seasonId: '1',
          type: 'DAILY_GRANT',
          refId: '7:today',
          balanceDelta: 50,
        });
        await sleep(300);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    })();
    await Promise.all([penalty, grant]);
    const order = await pool.query(
      `SELECT type, created_at FROM wallet.ledger_entries WHERE user_id = 7 AND amount <> 0 ORDER BY entry_id`,
    );
    assert.deepEqual(
      order.rows.map((row) => row.type),
      ['SEASON_GRANT', 'DAILY_GRANT', 'ADMIN_PENALTY'],
    );
    assert.ok(order.rows[1].created_at > order.rows[2].created_at, 'the grant transaction started after the penalty');
    const status = await tx(pool, (client) => lifesaverStatus(client, '7'));
    assert.equal(status.state, 'PENALIZED');
    assert.equal(status.claimable, false);
  });

  void it('replays a duplicate cash-out Idempotency-Key instead of failing (B7)', async () => {
    await reset(pool);
    await liveBetFixture(pool, 'ACCEPTED');
    const key = '00000000-0000-4000-8000-0000000000c1';
    const quote = { betId: '40', userId: '7', amount: 120, versions: { 20: 1 }, live: false, tick: null, tickMs: 500 };
    const request = { userId: '7', betId: '40', key, quoteId: 'q1', minAmount: 100, quote };
    const [first, second] = await Promise.all([recordCashout(pool, request), recordCashout(pool, request)]);
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    assert.deepEqual(second.body, first.body);
    const third = await recordCashout(pool, request);
    assert.equal(third.status, 202);
    assert.equal((await pool.query('SELECT 1 FROM betting.cashouts WHERE bet_id = 40')).rowCount, 1);
    assert.equal((await pool.query("SELECT 1 FROM betting.outbox WHERE event_type = 'CashOutRequested'")).rowCount, 1);
    await pool.query(
      `INSERT INTO betting.bets (user_id, bet_id, season_id, type, status, stake, leg_count, accept_price_changes, idempotency_key)
       VALUES (7, 41, 1, 'SINGLE', 'ACCEPTED', 100, 1, 'NONE', '00000000-0000-4000-8000-000000000002')`,
    );
    await assert.rejects(
      recordCashout(pool, { ...request, betId: '41' }),
      (error: unknown) => error instanceof ApiError && error.status === 409,
    );
  });
});
