import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createPool, tx } from '../../../server/src/lib/db.ts';
import { applyChange, refundRejectedStake } from '../../../server/src/services/wallet/ledger.ts';

process.env.WALLET_URL = 'http://127.0.0.1:39111';
const { processBet } = await import('../../../server/src/services/bet-worker/main.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pool = createPool(process.env.REPRO_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/ars', 6);
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params);

await q(
  `TRUNCATE betting.bet_legs, betting.bets, betting.outbox, market.selections, market.markets, racing.race_entrants, racing.races, racing.venues, racing.engine_versions, wallet.ledger_entries, wallet.wallets, wallet.outbox, season.seasons CASCADE`,
);
await q(
  "INSERT INTO season.seasons (season_id, name, status, starts_at, ends_at, last_race_at, starting_grant, daily_grant) VALUES (1, 's', 'ACTIVE', now() - interval '1 day', now() + interval '1 day', now() + interval '23 hours', 1000, 50)",
);
await q(
  "INSERT INTO racing.engine_versions (engine_version, params, params_hash, is_active) VALUES ('1.5.0', '{}', '\\x00', true)",
);
await q(
  "INSERT INTO racing.venues (venue_id, version, name, race_class, surface, lap_length, laps_min, laps_max, segments, assets) VALUES ('v', 1, 'v', 'STANDARD', 'GRASS', 400, 4, 6, '[]', '{}')",
);
await q(
  "INSERT INTO racing.races (race_id, season_id, species, race_class, venue_id, venue_version, engine_version, laps, estimated_duration_s, status, start_at, betting_closes_at) VALUES (10, 1, 'HORSE', 'STANDARD', 'v', 1, '1.5.0', 6, 300, 'LIVE', now() - interval '60 seconds', now() - interval '120 seconds')",
);
await q(
  "INSERT INTO market.markets (market_id, race_id, type, params, status, template_version, opens_rule, closes_rule, closes_at_lap, price_version) VALUES (20, 10, 'LEADER_AT_LAP', '{\"lap\":4}', 'OPEN', 1, '{}', '{}', 4, 1)",
);
await q(
  'INSERT INTO market.selections (selection_id, market_id, race_id, entrant_id, price, probability, price_version) VALUES (30, 20, 10, 1, 2.5, 0.38, 1)',
);
await q(
  "INSERT INTO betting.bets (user_id, bet_id, season_id, type, status, stake, leg_count, accept_price_changes, idempotency_key) VALUES (7, 40, 1, 'SINGLE', 'PENDING', 100, 1, 'NONE', '00000000-0000-0000-0000-000000000001')",
);
await q(
  'INSERT INTO betting.bet_legs (user_id, bet_id, leg_no, market_id, race_id, entrant_id, accepted_price, price_version) VALUES (7, 40, 1, 20, 10, 1, 2.5, 1)',
);

async function debit(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  await sleep(1500);
  const result = await tx(pool, (c) =>
    applyChange(c, {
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

const server = createServer((req, res) => {
  void debit(req, res);
}).listen(39111);

const redis = { get: async () => null, hGetAll: async () => ({}) };
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const worker = processBet({ pool, redis } as never, '7', '40', 0);

await sleep(400);
await q("UPDATE market.markets SET status = 'CLOSED' WHERE market_id = 20");
await q(
  'UPDATE market.markets SET status = \'RESULTED\', result = \'{"winning":["30"],"winningEntrants":["e1"]}\' WHERE market_id = 20',
);
const settlementSource = readFileSync(
  new URL('../../../server/src/services/settlement/main.ts', import.meta.url),
  'utf8',
);
const legStart = settlementSource.indexOf('SELECT l.*, b.type AS bet_type');
const legSql = settlementSource.slice(legStart, settlementSource.indexOf('`', legStart));
const scanned = await q(legSql, ['20']);
console.log(
  'settlement scan of resulted market 20 (query copied from settlement/main.ts at runtime):',
  scanned.rowCount,
  'legs',
);

await worker;
server.close();
console.log('bet', (await q('SELECT status, locked_price FROM betting.bets WHERE bet_id = 40')).rows[0]);
console.log('leg', (await q('SELECT status FROM betting.bet_legs WHERE bet_id = 40')).rows[0]);
console.log('market', (await q('SELECT status FROM market.markets WHERE market_id = 20')).rows[0]);
console.log('wallet', (await q('SELECT balance, open_stake FROM wallet.wallets WHERE user_id = 7')).rows[0]);
const refunded = await tx(pool, (c) => refundRejectedStake(c, '7', '40'));
console.log('wallet consumer refund of the rejected stake applied:', refunded);
console.log('wallet', (await q('SELECT balance, open_stake FROM wallet.wallets WHERE user_id = 7')).rows[0]);
await pool.end();
