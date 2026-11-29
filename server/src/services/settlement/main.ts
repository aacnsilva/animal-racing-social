import { many, one, tx, type Client, type Pool } from '../../lib/db.ts';
import { entrantKey } from '../../lib/ids.ts';
import { payload, Topics } from '../../lib/kafka.ts';
import { log } from '../../lib/log.ts';
import { enqueueMany, type OutboxMessage } from '../../lib/outbox.ts';
import { instruments } from '../../lib/instruments.ts';
import { bootstrap, type Runtime } from '../../lib/runtime.ts';
import { activeSpan, gauge } from '../../lib/telemetry.ts';
import { legWins, type MarketType } from '../../domain/markets.ts';
import { singleOutcome } from '../../domain/settlement.ts';

export type OpenLeg = {
  user_id: string;
  bet_id: string;
  leg_no: number;
  market_id: string;
  entrant_id: number | null;
  tricast_order: number[] | null;
  locked_price: number | null;
  accepted_price: number;
  bet_type: 'SINGLE' | 'COMBO';
  bet_status: string;
  stake: string;
  season_id: string;
};

export function recordSettled(betType: 'SINGLE' | 'COMBO', outcome: string, payout: number, finishedAt?: Date | null) {
  if (finishedAt)
    instruments.settlementLag().record(Math.max(0, (Date.now() - finishedAt.getTime()) / 1000), {
      bet_type: betType,
      outcome,
    });
  if (payout > 0)
    instruments.pointsReturned().add(payout, { bet_type: betType, kind: outcome === 'VOID' ? 'refund' : 'payout' });
}

export const SETTLE_CHUNK = 500;

type Outcome = 'WON' | 'LOST' | 'VOID';
type SettledSingle = { betType: 'SINGLE'; outcome: string; payout: number };

const legKey = (userId: string, betId: string, legNo: number) => `${userId}:${betId}:${legNo}`;

async function settleChunk(
  client: Client,
  marketId: string,
  legs: readonly OpenLeg[],
  outcomes: readonly Outcome[],
): Promise<SettledSingle[]> {
  const updated = await client.query<{ user_id: string; bet_id: string; leg_no: number }>(
    `UPDATE betting.bet_legs l SET status = u.status, settled_at = now()
     FROM unnest($1::bigint[], $2::bigint[], $3::smallint[], $4::text[]) AS u(user_id, bet_id, leg_no, status)
     WHERE l.user_id = u.user_id AND l.bet_id = u.bet_id AND l.leg_no = u.leg_no AND l.status = 'OPEN'
     RETURNING l.user_id, l.bet_id, l.leg_no`,
    [legs.map((leg) => leg.user_id), legs.map((leg) => leg.bet_id), legs.map((leg) => leg.leg_no), outcomes],
  );
  const changed = new Set(updated.rows.map((row) => legKey(row.user_id, row.bet_id, row.leg_no)));
  const accepted = legs
    .map((leg, index) => ({ leg, outcome: outcomes[index] }))
    .filter(({ leg }) => leg.bet_status === 'ACCEPTED' && changed.has(legKey(leg.user_id, leg.bet_id, leg.leg_no)));
  const singles = accepted
    .filter(({ leg }) => leg.bet_type !== 'COMBO')
    .map(({ leg, outcome }) => ({
      leg,
      result: singleOutcome(Number(leg.stake), leg.locked_price ?? leg.accepted_price, outcome),
    }));
  const paid = new Set<string>();
  if (singles.length > 0) {
    const bets = await client.query<{ user_id: string; bet_id: string }>(
      `UPDATE betting.bets b SET status = u.status, payout = u.payout, settled_at = now()
       FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::bigint[]) AS u(user_id, bet_id, status, payout)
       WHERE b.user_id = u.user_id AND b.bet_id = u.bet_id AND b.status = 'ACCEPTED'
       RETURNING b.user_id, b.bet_id`,
      [
        singles.map(({ leg }) => leg.user_id),
        singles.map(({ leg }) => leg.bet_id),
        singles.map(({ result }) => result.status),
        singles.map(({ result }) => result.payout),
      ],
    );
    for (const row of bets.rows) paid.add(`${row.user_id}:${row.bet_id}`);
  }
  const results = new Map(singles.map(({ leg, result }) => [`${leg.user_id}:${leg.bet_id}`, result]));
  const messages: OutboxMessage[] = [];
  const settled: SettledSingle[] = [];
  for (const { leg, outcome } of accepted) {
    if (leg.bet_type === 'COMBO') {
      messages.push({
        topic: Topics.betEvents,
        key: leg.bet_id,
        body: payload('legSettled', { betId: leg.bet_id, legNo: leg.leg_no, marketId, outcome, userId: leg.user_id }),
      });
      continue;
    }
    const key = `${leg.user_id}:${leg.bet_id}`;
    const result = results.get(key)!;
    if (!paid.has(key)) continue;
    messages.push({
      topic: Topics.betEvents,
      key: leg.user_id,
      body: payload('betSettled', {
        betId: leg.bet_id,
        userId: leg.user_id,
        outcome: result.status,
        payout: String(result.payout),
        stake: leg.stake,
        seasonId: leg.season_id,
        betType: 'SINGLE',
      }),
    });
    settled.push({ betType: 'SINGLE', outcome: result.status, payout: result.payout });
  }
  await enqueueMany(client, 'betting', messages);
  return settled;
}

export async function settleLegs(
  pool: Pool,
  marketId: string,
  legs: readonly OpenLeg[],
  decide: (leg: OpenLeg) => Outcome,
  finishedAt?: Date | null,
): Promise<number> {
  let settled = 0;
  for (let offset = 0; offset < legs.length; offset += SETTLE_CHUNK) {
    const chunk = legs.slice(offset, offset + SETTLE_CHUNK);
    const outcomes = chunk.map(decide);
    const singles = await tx(pool, (client) => settleChunk(client, marketId, chunk, outcomes));
    for (const single of singles) recordSettled(single.betType, single.outcome, single.payout, finishedAt);
    settled += singles.length;
  }
  return settled;
}

async function settleMarket(runtime: Runtime, marketId: string, decide: (leg: OpenLeg) => Outcome): Promise<void> {
  const race = await one(
    runtime.pool,
    'SELECT r.finished_at FROM market.markets m JOIN racing.races r USING (race_id) WHERE m.market_id = $1',
    [marketId],
  );
  activeSpan()?.setAttribute('ars.flow', 'settlement');
  const legs = await many<OpenLeg>(
    runtime.pool,
    `SELECT l.*, b.type AS bet_type, b.status AS bet_status, b.stake, b.season_id
     FROM betting.bet_legs l JOIN betting.bets b USING (user_id, bet_id)
     WHERE l.market_id = $1 AND l.status = 'OPEN' AND b.status IN ('ACCEPTED', 'CASHED_OUT')
     ORDER BY l.user_id, l.bet_id, l.leg_no`,
    [marketId],
  );
  const settled = await settleLegs(runtime.pool, marketId, legs, decide, race?.finished_at);
  if (legs.length > 0) log.info('market settled', { marketId, legs: legs.length, singles: settled });
}

export async function start(): Promise<void> {
  const runtime = await bootstrap('settlement', { outbox: ['betting'] });
  gauge(
    'ars.legs.unsettled_on_finished_races',
    'Open bet legs on races that finished more than 30 s ago',
    '',
    async () => {
      const { rows } = await runtime.pool.query(
        `SELECT count(*)::int AS n FROM betting.bet_legs l JOIN betting.bets b USING (user_id, bet_id) JOIN racing.races r ON r.race_id = l.race_id
       WHERE l.status = 'OPEN' AND b.status = 'ACCEPTED' AND r.status IN ('FINISHED', 'SETTLED') AND r.finished_at < now() - interval '30 seconds'`,
      );
      return [{ value: rows[0].n }];
    },
  );
  await runtime.consume('settlement', [Topics.marketEvents], {
    marketResulted: async (resulted) => {
      const market = await one(runtime.pool, 'SELECT type, params, result FROM market.markets WHERE market_id = $1', [
        resulted.marketId,
      ]);
      if (!market) return;
      const winning: string[] = market.result?.winningEntrants ?? [];
      const marketType: MarketType = market.type;
      const order: string[] = resulted.order.length ? resulted.order : winning;
      await settleMarket(runtime, resulted.marketId, (leg) =>
        legWins(
          marketType,
          {
            entrantId: leg.entrant_id === null ? null : entrantKey(leg.entrant_id),
            order: (leg.tricast_order ?? []).map(entrantKey),
          },
          winning,
          order,
        )
          ? 'WON'
          : 'LOST',
      );
    },
    marketVoided: (voided) => settleMarket(runtime, voided.marketId, () => 'VOID'),
  });
}
