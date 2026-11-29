import { envInt } from '../../lib/config.ts';
import { one, tx, type Client } from '../../lib/db.ts';
import { ApiError, Router, v } from '../../lib/http.ts';
import { Topics } from '../../lib/kafka.ts';
import { log } from '../../lib/log.ts';
import { bootstrap, every } from '../../lib/runtime.ts';
import { gauge, withSpan } from '../../lib/telemetry.ts';
import { activeSeason } from '../../lib/seasons.ts';
import { addDays, utcDay } from '../../lib/time.ts';
import { ADMIN_POINT_KINDS, adminPointsDelta, adminPointsLedgerType } from '../../domain/adminPoints.ts';
import { applyChange, ensureWallet, RECONCILIATION_SQL, refundRejectedStake } from './ledger.ts';
import { lifesaverClaim, lifesaverStatus } from './lifesaver.ts';

const reconciled = (name: string, description: string, unit: string, value: () => number) =>
  gauge(name, description, unit, async () => [{ value: value() }]);

async function dailyClaim(client: Client, userId: string) {
  const season = await activeSeason(client);
  if (!season) throw new ApiError(409, 'CONFLICT', 'No active season');
  const today = utcDay();
  await client.query('INSERT INTO wallet.daily_rewards (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const reward = (await one(
    client,
    'SELECT last_claim_day, streak, best_streak FROM wallet.daily_rewards WHERE user_id = $1 FOR UPDATE',
    [userId],
  ))!;
  if (reward.last_claim_day === today) throw new ApiError(409, 'ALREADY_CLAIMED', 'Daily reward already claimed today');
  const streak = reward.last_claim_day === addDays(today, -1) ? reward.streak + 1 : 1;
  const amount = Number(season.daily_grant);
  const result = await applyChange(client, {
    userId,
    seasonId: season.season_id,
    type: 'DAILY_GRANT',
    refId: `${userId}:${today}`,
    balanceDelta: amount,
  });
  await client.query(
    'UPDATE wallet.daily_rewards SET last_claim_day = $2, streak = $3, best_streak = GREATEST(best_streak, $3) WHERE user_id = $1',
    [userId, today, streak],
  );
  return { amount, balance: result.state.balance, streak };
}

export async function start(): Promise<void> {
  const runtime = await bootstrap('wallet', { outbox: ['wallet'], health: false });
  const { pool } = runtime;
  const router = new Router()
    .get('/healthz', async () => {
      await pool.query('SELECT 1');
      return { ok: true };
    })
    .post('/internal/ensure', async (ctx) => {
      const body = await ctx.body();
      const userId = v.id(body.userId, 'userId');
      const seasonId = v.id(body.seasonId, 'seasonId');
      const state = await tx(pool, (client) => ensureWallet(client, userId, seasonId));
      return {
        seasonId,
        balance: state.balance,
        inOpenBets: state.openStake,
        rankScore: state.balance + state.openStake,
      };
    })
    .post('/internal/debit', async (ctx) => {
      const body = await ctx.body();
      const change = {
        userId: v.id(body.userId, 'userId'),
        seasonId: v.id(body.seasonId, 'seasonId'),
        type: 'BET_STAKE' as const,
        refId: v.id(body.betId, 'betId'),
        balanceDelta: -v.int(body.amount, 'amount', { min: 1 }),
        openStakeDelta: v.int(body.amount, 'amount', { min: 1 }),
      };
      const result = await tx(pool, (client) => applyChange(client, change));
      return { balance: result.state.balance, duplicate: !result.applied };
    })
    .post('/internal/adjust', async (ctx) => {
      const body = await ctx.body();
      const change = {
        userId: v.id(body.userId, 'userId'),
        seasonId: v.id(body.seasonId, 'seasonId'),
        type: 'ADMIN_ADJUST' as const,
        refId: v.str(body.refId, 'refId'),
        balanceDelta: v.int(body.amount, 'amount'),
        note: v.str(body.reason, 'reason', { max: 200 }),
      };
      const result = await tx(pool, (client) => applyChange(client, change));
      return { balance: result.state.balance };
    })
    .post('/internal/admin-points', async (ctx) => {
      const body = await ctx.body();
      const userId = v.id(body.userId, 'userId');
      const seasonId = v.id(body.seasonId, 'seasonId');
      const kind = v.oneOf(body.kind, 'kind', ADMIN_POINT_KINDS);
      const requested = v.int(body.amount, 'amount', { min: 1 });
      const refId = v.str(body.refId, 'refId');
      const note = v.str(body.reason, 'reason', { max: 200 });
      return tx(pool, async (client) => {
        const type = adminPointsLedgerType(kind);
        const before = await ensureWallet(client, userId, seasonId);
        const existing = await one(
          client,
          'SELECT amount, balance_after FROM wallet.ledger_entries WHERE user_id = $1 AND type = $2 AND ref_id = $3',
          [userId, type, refId],
        );
        if (existing) {
          const applied = Math.abs(Number(existing.amount));
          return { kind, requested, applied, balance: Number(existing.balance_after), duplicate: true };
        }
        const balanceDelta = adminPointsDelta(kind, requested, before.balance);
        const result = await applyChange(client, { userId, seasonId, type, refId, balanceDelta, note });
        return { kind, requested, applied: Math.abs(balanceDelta), balance: result.state.balance, duplicate: false };
      });
    });
  const userActions: Record<string, (client: Client, userId: string) => Promise<unknown>> = {
    '/internal/lifesaver/status': lifesaverStatus,
    '/internal/lifesaver/claim': lifesaverClaim,
    '/internal/daily-claim': dailyClaim,
  };
  for (const [path, action] of Object.entries(userActions)) {
    router.post(path, async (ctx) => {
      const userId = v.id((await ctx.body()).userId, 'userId');
      return tx(pool, (client) => action(client, userId));
    });
  }
  runtime.serve(router, 3002);

  const reconciliation = { mismatched: 0, openStakeDrift: 0, balanceDrift: 0, checkedAt: 0 };
  every(
    envInt('RECONCILE_INTERVAL_MS', 300_000),
    () =>
      withSpan('wallet.reconcile', { root: true, attributes: { 'ars.flow': 'reconciliation' } }, async (span) => {
        const { rows } = await tx(
          pool,
          (client) => client.query(RECONCILIATION_SQL),
          'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
        );
        reconciliation.mismatched = rows[0].mismatched;
        reconciliation.openStakeDrift = Number(rows[0].open_stake_drift);
        reconciliation.balanceDrift = Number(rows[0].balance_drift);
        reconciliation.checkedAt = Date.now();
        span.setAttributes({
          'ars.mismatched_wallets': reconciliation.mismatched,
          'ars.open_stake_drift': reconciliation.openStakeDrift,
        });
        if (reconciliation.mismatched > 0) log.error('ledger reconciliation mismatch', reconciliation);
      }),
    runtime,
    'ledger reconciliation',
  );
  reconciled(
    'ars.ledger.mismatched_wallets',
    'Wallets whose cached balance or open stake disagrees with the ledger',
    '',
    () => reconciliation.mismatched,
  );
  reconciled(
    'ars.ledger.open_stake_drift',
    'Points of open stake not explained by the ledger',
    '',
    () => reconciliation.openStakeDrift,
  );
  reconciled(
    'ars.ledger.balance_drift',
    'Points of balance not explained by the ledger',
    '',
    () => reconciliation.balanceDrift,
  );
  reconciled('ars.ledger.reconciled_age', 'Seconds since the last successful reconciliation', 's', () =>
    reconciliation.checkedAt ? (Date.now() - reconciliation.checkedAt) / 1000 : 0,
  );

  await runtime.consume('wallet', [Topics.betEvents], {
    betSettled: (settled) => {
      const type = settled.outcome === 'WON' ? 'BET_PAYOUT' : settled.outcome === 'VOID' ? 'BET_REFUND' : 'BET_LOST';
      return tx(pool, (client) =>
        applyChange(client, {
          userId: settled.userId,
          seasonId: settled.seasonId,
          type,
          refId: settled.betId,
          balanceDelta: type === 'BET_LOST' ? 0 : Number(settled.payout),
          openStakeDelta: -Number(settled.stake),
        }),
      );
    },
    betRejected: (rejected) => tx(pool, (client) => refundRejectedStake(client, rejected.userId, rejected.betId)),
    betCashedOut: (cashed) =>
      tx(pool, (client) =>
        applyChange(client, {
          userId: cashed.userId,
          seasonId: cashed.seasonId,
          type: 'CASHOUT',
          refId: cashed.betId,
          balanceDelta: Number(cashed.amount),
          openStakeDelta: -Number(cashed.stake),
        }),
      ),
  });
}
