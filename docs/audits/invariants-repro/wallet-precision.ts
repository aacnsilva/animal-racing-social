import { createPool, tx } from '../../../server/src/lib/db.ts';
import { applyChange, RECONCILIATION_SQL } from '../../../server/src/services/wallet/ledger.ts';

const pool = createPool(process.env.REPRO_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/ars', 4);
await pool.query(
  'DELETE FROM wallet.ledger_entries; DELETE FROM wallet.wallets; DELETE FROM wallet.outbox; DELETE FROM season.seasons',
);
await pool.query(
  "INSERT INTO season.seasons (season_id, name, status, starts_at, ends_at, last_race_at, starting_grant, daily_grant) VALUES (1, 's', 'ACTIVE', now() - interval '1 day', now() + interval '1 day', now() + interval '23 hours', $1, 50)",
  [String(Number.MAX_SAFE_INTEGER)],
);
const r1 = await tx(pool, (c) =>
  applyChange(c, { userId: '7', seasonId: '1', type: 'DAILY_GRANT', refId: 'd1', balanceDelta: 50, openStakeDelta: 0 }),
);
console.log('after +50 grant, JS state', r1.state);
const rows = (
  await pool.query(
    'SELECT type, amount::text, balance_after::text FROM wallet.ledger_entries WHERE user_id = 7 ORDER BY created_at, entry_id',
  )
).rows;
console.log(rows);
const w = (await pool.query('SELECT balance::text FROM wallet.wallets WHERE user_id = 7')).rows[0];
const s = (await pool.query('SELECT sum(amount)::text AS s FROM wallet.ledger_entries WHERE user_id = 7')).rows[0];
console.log('wallet.balance =', w.balance, ' sum(ledger.amount) =', s.s);
console.log('reconciliation', (await pool.query(RECONCILIATION_SQL)).rows[0]);
await pool.end();
