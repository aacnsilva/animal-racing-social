import { createPool, tx } from '../../../server/src/lib/db.ts';
import { applyChange, ensureWallet } from '../../../server/src/services/wallet/ledger.ts';
import { lifesaverStatus } from '../../../server/src/services/wallet/lifesaver.ts';
import { adminPointsDelta } from '../../../server/src/domain/adminPoints.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pool = createPool(process.env.REPRO_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/ars', 4);
await pool.query(
  'DELETE FROM wallet.ledger_entries; DELETE FROM wallet.wallets; DELETE FROM wallet.outbox; DELETE FROM season.seasons',
);
await pool.query(
  "INSERT INTO season.seasons (season_id, name, status, starts_at, ends_at, last_race_at, starting_grant, daily_grant) VALUES (1, 's', 'ACTIVE', now() - interval '1 day', now() + interval '1 day', now() + interval '23 hours', 1000, 50)",
);
await tx(pool, (c) => ensureWallet(c, '7', '1'));

const penalty = (async () => {
  const c = await pool.connect();
  await c.query('BEGIN');
  await sleep(150);
  const before = await ensureWallet(c, '7', '1');
  const delta = adminPointsDelta('PENALTY', 1_000_000, before.balance);
  await applyChange(c, {
    userId: '7',
    seasonId: '1',
    type: 'ADMIN_PENALTY',
    refId: 'admin:1',
    balanceDelta: delta,
    openStakeDelta: 0,
  });
  await c.query('COMMIT');
  c.release();
})();
const grant = (async () => {
  await sleep(50);
  const c = await pool.connect();
  await c.query('BEGIN');
  await applyChange(c, {
    userId: '7',
    seasonId: '1',
    type: 'DAILY_GRANT',
    refId: '7:today',
    balanceDelta: 50,
    openStakeDelta: 0,
  });
  await sleep(300);
  await c.query('COMMIT');
  c.release();
})();
await Promise.all([penalty, grant]);
console.log(
  (
    await pool.query(
      'SELECT type, amount, balance_after, created_at FROM wallet.ledger_entries WHERE user_id = 7 ORDER BY entry_id',
    )
  ).rows,
);
console.log(await tx(pool, (c) => lifesaverStatus(c, '7')));
await pool.end();
