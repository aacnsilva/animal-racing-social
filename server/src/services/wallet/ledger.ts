import { one, type Client } from '../../lib/db.ts';
import { ApiError } from '../../lib/http.ts';
import { newId, shardOf } from '../../lib/ids.ts';
import { payload, Topics } from '../../lib/kafka.ts';
import { instruments } from '../../lib/instruments.ts';
import { enqueue } from '../../lib/outbox.ts';

export type LedgerType =
  | 'SEASON_GRANT'
  | 'DAILY_GRANT'
  | 'LIFESAVER'
  | 'BET_STAKE'
  | 'BET_PAYOUT'
  | 'BET_REFUND'
  | 'BET_LOST'
  | 'CASHOUT'
  | 'ADMIN_ADJUST'
  | 'ADMIN_BONUS'
  | 'ADMIN_PENALTY';
export type WalletState = { balance: number; openStake: number };
export type ExactWalletState = { balance: bigint; openStake: bigint };

export const MAX_STORED_POINTS = 2n ** 63n - 1n;

export const publicState = (state: ExactWalletState): WalletState => ({
  balance: Number(state.balance),
  openStake: Number(state.openStake),
});

function exactInteger(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`not an exact integer: ${String(value)}`);
}

async function lockWallet(client: Client, userId: string, seasonId: string): Promise<ExactWalletState | null> {
  const row = await one(
    client,
    'SELECT balance::text AS balance, open_stake::text AS open_stake FROM wallet.wallets WHERE user_id = $1 AND season_id = $2 FOR UPDATE',
    [userId, seasonId],
  );
  return row ? { balance: exactInteger(row.balance), openStake: exactInteger(row.open_stake) } : null;
}

type Change = {
  userId: string;
  seasonId: string;
  type: LedgerType;
  refId: string;
  balanceDelta: number;
  openStakeDelta?: number;
  note?: string;
};

export function nextWalletState(
  current: ExactWalletState,
  change: Pick<Change, 'balanceDelta' | 'openStakeDelta'>,
): ExactWalletState {
  return {
    balance: current.balance + exactInteger(change.balanceDelta),
    openStake: current.openStake + exactInteger(change.openStakeDelta ?? 0),
  };
}

async function appendEntry(client: Client, change: Change, after: ExactWalletState): Promise<void> {
  const { userId, seasonId, type, refId } = change;
  const entryId = newId(shardOf(userId));
  const inserted = await client.query(
    `INSERT INTO wallet.ledger_entries (user_id, entry_id, season_id, type, amount, ref_id, balance_after, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, type, ref_id) DO NOTHING`,
    [userId, entryId, seasonId, type, change.balanceDelta, refId, after.balance.toString(), change.note ?? null],
  );
  if (inserted.rowCount === 0) return;
  instruments.ledgerEntries().add(1, { type });
  await enqueue(
    client,
    'wallet',
    Topics.walletEvents,
    userId,
    payload('ledgerEntryAppended', {
      entryId,
      userId,
      seasonId,
      type,
      amount: String(change.balanceDelta),
      refId,
      balanceAfter: String(after.balance),
      openStakeAfter: String(after.openStake),
    }),
  );
}

async function ensureExact(client: Client, userId: string, seasonId: string): Promise<ExactWalletState> {
  const existing = await lockWallet(client, userId, seasonId);
  if (existing) return existing;
  const season = await one(
    client,
    'SELECT starting_grant::text AS starting_grant FROM season.seasons WHERE season_id = $1',
    [seasonId],
  );
  if (!season) throw new ApiError(404, 'NOT_FOUND', 'Unknown season');
  const grant = exactInteger(season.starting_grant);
  const inserted = await client.query(
    'INSERT INTO wallet.wallets (user_id, season_id, balance) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [userId, seasonId, grant.toString()],
  );
  const state = await lockWallet(client, userId, seasonId);
  if (!state) throw new Error('wallet vanished');
  const grantEntry = { userId, seasonId, type: 'SEASON_GRANT' as const, refId: seasonId, balanceDelta: Number(grant) };
  if (inserted.rowCount === 1) await appendEntry(client, grantEntry, state);
  return state;
}

export async function ensureWallet(client: Client, userId: string, seasonId: string): Promise<WalletState> {
  return publicState(await ensureExact(client, userId, seasonId));
}

export async function applyChange(client: Client, change: Change): Promise<{ applied: boolean; state: WalletState }> {
  const current = await ensureExact(client, change.userId, change.seasonId);
  const duplicate = await one(
    client,
    'SELECT 1 FROM wallet.ledger_entries WHERE user_id = $1 AND type = $2 AND ref_id = $3',
    [change.userId, change.type, change.refId],
  );
  if (duplicate) return { applied: false, state: publicState(current) };
  const next = nextWalletState(current, change);
  if (next.balance < 0n) throw new ApiError(409, 'INSUFFICIENT_FUNDS', 'Not enough points');
  if (next.openStake < 0n) throw new Error(`open stake would go negative for ${change.userId}`);
  if (next.balance > MAX_STORED_POINTS || next.openStake > MAX_STORED_POINTS)
    throw new ApiError(409, 'BALANCE_LIMIT', 'This wallet cannot hold any more points');
  await client.query(
    'UPDATE wallet.wallets SET balance = $3, open_stake = $4, updated_at = now() WHERE user_id = $1 AND season_id = $2',
    [change.userId, change.seasonId, next.balance.toString(), next.openStake.toString()],
  );
  await appendEntry(client, change, next);
  return { applied: true, state: publicState(next) };
}

export async function refundRejectedStake(client: Client, userId: string, betId: string): Promise<boolean> {
  const stake = await one(
    client,
    `SELECT season_id, amount::text AS amount FROM wallet.ledger_entries WHERE user_id = $1 AND type = 'BET_STAKE' AND ref_id = $2`,
    [userId, betId],
  );
  if (!stake) return false;
  const amount = Number(-exactInteger(stake.amount));
  const result = await applyChange(client, {
    userId,
    seasonId: stake.season_id,
    type: 'BET_REFUND',
    refId: betId,
    balanceDelta: amount,
    openStakeDelta: -amount,
    note: 'bet rejected after debit',
  });
  return result.applied;
}

export const RECONCILIATION_SQL = `
  WITH per_bet AS (
    SELECT user_id, season_id, ref_id,
      sum(CASE WHEN type = 'BET_STAKE' THEN -amount ELSE 0 END) AS staked,
      bool_or(type IN ('BET_PAYOUT', 'BET_LOST', 'BET_REFUND', 'CASHOUT')) AS closed
    FROM wallet.ledger_entries
    WHERE type IN ('BET_STAKE', 'BET_PAYOUT', 'BET_LOST', 'BET_REFUND', 'CASHOUT')
    GROUP BY user_id, season_id, ref_id
  ),
  expected AS (
    SELECT w.user_id, w.season_id, w.balance, w.open_stake,
      (SELECT coalesce(sum(l.amount), 0) FROM wallet.ledger_entries l WHERE l.user_id = w.user_id AND l.season_id = w.season_id) AS ledger_balance,
      (SELECT coalesce(sum(b.staked), 0) FROM per_bet b WHERE b.user_id = w.user_id AND b.season_id = w.season_id AND NOT b.closed) AS ledger_open_stake
    FROM wallet.wallets w
  )
  SELECT
    count(*) FILTER (WHERE balance <> ledger_balance OR open_stake <> ledger_open_stake)::int AS mismatched,
    coalesce(sum(abs(open_stake - ledger_open_stake)), 0)::bigint AS open_stake_drift,
    coalesce(sum(abs(balance - ledger_balance)), 0)::bigint AS balance_drift
  FROM expected`;
