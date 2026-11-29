import { settings } from '../../lib/config.ts';
import { one, tx, type Client, type Queryable } from '../../lib/db.ts';
import { ApiError } from '../../lib/http.ts';
import { entrantKey } from '../../lib/ids.ts';
import { walletApi } from '../../lib/internal.ts';
import { payload, Topics, type PayloadOf } from '../../lib/kafka.ts';
import { log } from '../../lib/log.ts';
import { enqueue } from '../../lib/outbox.ts';
import { holdRaceResults } from '../../lib/resultLock.ts';
import { instruments } from '../../lib/instruments.ts';
import { bootstrap, type Runtime } from '../../lib/runtime.ts';
import { activeSpan, gauge } from '../../lib/telemetry.ts';
import { sleep } from '../../lib/time.ts';
import { decidePrice, type PricePolicy } from '../../domain/acceptance.ts';
import { combinedPrice, tricastPrice } from '../../domain/pricing.ts';
import { cashOutValue, loadLegs, type LegRow } from '../../read/cashout.ts';
import { readPrice } from '../../read/prices.ts';
import { liveTick } from '../../read/races.ts';
import { jointTricastProbability } from '../../read/tricast.ts';

type BetEvent = 'betRejected' | 'betAccepted' | 'cashOutRejected' | 'betCashedOut';

const publish = <C extends BetEvent>(client: Client, kind: C, value: PayloadOf<C>) =>
  enqueue(client, 'betting', Topics.betEvents, value.userId, payload<BetEvent>(kind, value));

type Rejection = 'PRICE_CHANGED' | 'MARKET_SUSPENDED' | 'MARKET_CLOSED' | 'INSUFFICIENT_FUNDS';

async function waitUntil(epochMs: number): Promise<void> {
  const delay = epochMs - Date.now();
  if (delay > 0) await sleep(Math.min(delay, 15_000));
}

async function legDecision(
  runtime: Runtime,
  db: Queryable,
  leg: LegRow,
  requestedAt: Date,
  policy: PricePolicy,
): Promise<{ ok: true; lockedPrice: number; tick: number | null } | { ok: false; reason: Rejection }> {
  const market = await one(
    db,
    `SELECT m.type, m.status, m.suspend_reason, r.status AS race_status, r.betting_closes_at
     FROM market.markets m JOIN racing.races r USING (race_id) WHERE m.market_id = $1`,
    [leg.market_id],
  );
  if (!market) return { ok: false, reason: 'MARKET_CLOSED' };
  const preRace = requestedAt < market.betting_closes_at;
  const lockSuspended = market.status === 'SUSPENDED' && market.suspend_reason === 'LOCK';
  const tricastAtLock =
    market.type === 'TRICAST' && market.status === 'CLOSED' && preRace && market.race_status === 'LOCKED';
  const acceptablePreRace =
    preRace &&
    (market.status === 'OPEN' || lockSuspended || tricastAtLock) &&
    ['OPEN', 'LOCKED'].includes(market.race_status);
  const acceptableLive = market.race_status === 'LIVE' && market.status === 'OPEN';
  if (!acceptablePreRace && !acceptableLive)
    return { ok: false, reason: market.status === 'SUSPENDED' ? 'MARKET_SUSPENDED' : 'MARKET_CLOSED' };
  const price = await readPrice(runtime.redis, db, leg.market_id);
  if (!price) return { ok: false, reason: 'MARKET_CLOSED' };
  let current: number;
  if (market.type === 'TRICAST') {
    const win = new Map(price.selections.map((selection) => [selection.entrantId, selection.probability]));
    const order = (leg.tricast_order ?? []).map(entrantKey);
    current = tricastPrice(
      win,
      order,
      settings.oddsMargin,
      await jointTricastProbability(db, leg.market_id, order),
    ).price;
  } else {
    const selection = price.selections.find((s) => s.entrantId === entrantKey(leg.entrant_id ?? 0));
    if (!selection) return { ok: false, reason: 'MARKET_CLOSED' };
    current = selection.price;
  }
  const decision = decidePrice(policy, leg.accepted_price, current, acceptableLive ? settings.livePriceTolerance : 0);
  if (!decision.ok) return decision;
  return {
    ok: true,
    lockedPrice: decision.lockedPrice,
    tick: market.race_status === 'LIVE' ? await liveTick(runtime.redis, leg.race_id) : null,
  };
}

type BetFacts = { betType: string; phase: 'pre' | 'live'; requestedAt: Date };

function recordDecision(facts: BetFacts, outcome: 'accepted' | 'rejected', reason: string): void {
  const labels = { bet_type: facts.betType, phase: facts.phase };
  instruments.betsDecided().add(1, { ...labels, outcome, reason });
  instruments.acceptanceDuration().record((Date.now() - facts.requestedAt.getTime()) / 1000, labels);
  activeSpan()?.setAttributes({ 'ars.bet_outcome': outcome, 'ars.reject_reason': reason });
}

export async function processBet(runtime: Runtime, userId: string, betId: string, acceptAtMs: number): Promise<void> {
  const bet = await one(runtime.pool, 'SELECT * FROM betting.bets WHERE user_id = $1 AND bet_id = $2', [userId, betId]);
  if (!bet || bet.status !== 'PENDING') return;
  const facts: BetFacts = { betType: bet.type, phase: acceptAtMs > 0 ? 'live' : 'pre', requestedAt: bet.requested_at };
  activeSpan()?.setAttributes({ 'ars.bet_type': bet.type, 'ars.phase': facts.phase });
  const reject = async (reason: Rejection) => {
    recordDecision(facts, 'rejected', reason);
    await tx(runtime.pool, async (client) => {
      const updated = await client.query(
        `UPDATE betting.bets SET status = 'REJECTED', reject_reason = $3 WHERE user_id = $1 AND bet_id = $2 AND status = 'PENDING'`,
        [userId, betId, reason],
      );
      if (updated.rowCount === 0) return;
      await publish(client, 'betRejected', { betId, userId, reason });
    });
    log.info('bet rejected', { betId, reason });
  };
  await waitUntil(acceptAtMs);
  let legs = await loadLegs(runtime.pool, userId, betId);
  if (legs.some((leg) => leg.locked_price === null)) {
    const decisions: { leg: LegRow; lockedPrice: number; tick: number | null }[] = [];
    for (const leg of legs) {
      const decision = await legDecision(runtime, runtime.pool, leg, bet.requested_at, bet.accept_price_changes);
      if (!decision.ok) return reject(decision.reason);
      decisions.push({ leg, lockedPrice: decision.lockedPrice, tick: decision.tick });
    }
    await tx(runtime.pool, async (client) => {
      for (const decision of decisions) {
        await client.query(
          'UPDATE betting.bet_legs SET locked_price = $4, placed_at_tick = $5 WHERE user_id = $1 AND bet_id = $2 AND leg_no = $3',
          [userId, betId, decision.leg.leg_no, decision.lockedPrice, decision.tick],
        );
      }
    });
    legs = await loadLegs(runtime.pool, userId, betId);
  }
  try {
    await walletApi.debit(userId, bet.season_id, betId, Number(bet.stake));
  } catch (error) {
    if (error instanceof ApiError && error.code === 'INSUFFICIENT_FUNDS') return reject('INSUFFICIENT_FUNDS');
    throw error;
  }
  const lockedPrice = combinedPrice(legs.map((leg) => leg.locked_price ?? leg.accepted_price));
  const outcome = await tx(runtime.pool, async (client) => {
    await holdRaceResults(
      client,
      legs.map((leg) => leg.race_id),
    );
    const settled = await one(
      client,
      `SELECT 1 FROM market.markets WHERE market_id = ANY($1::bigint[]) AND status IN ('RESULTED', 'VOID') LIMIT 1`,
      [legs.map((leg) => leg.market_id)],
    );
    if (settled) return 'MARKET_SETTLED';
    const updated = await client.query(
      `UPDATE betting.bets SET status = 'ACCEPTED', locked_price = $3, accepted_at = now() WHERE user_id = $1 AND bet_id = $2 AND status = 'PENDING'`,
      [userId, betId, lockedPrice],
    );
    if (updated.rowCount === 0) return 'UNCHANGED';
    const first = legs[0];
    await publish(client, 'betAccepted', {
      betId,
      userId,
      marketId: first.market_id,
      raceId: first.race_id,
      selection: {
        entrantId: first.entrant_id === null ? undefined : entrantKey(first.entrant_id),
        order: (first.tricast_order ?? []).map(entrantKey),
      },
      stake: String(bet.stake),
      lockedPrice,
      betType: bet.type,
      raceIds: legs.map((leg) => leg.race_id),
      seasonId: bet.season_id,
    });
    return 'ACCEPTED';
  });
  if (outcome === 'MARKET_SETTLED') return reject('MARKET_CLOSED');
  recordDecision(facts, 'accepted', 'none');
  instruments.pointsStaked().add(Number(bet.stake), { bet_type: facts.betType, phase: facts.phase });
  log.info('bet accepted', { betId, lockedPrice });
}

export async function processCashout(
  runtime: Runtime,
  userId: string,
  betId: string,
  cashoutId: string,
  acceptAtMs: number,
): Promise<void> {
  const cashout = await one(runtime.pool, 'SELECT * FROM betting.cashouts WHERE user_id = $1 AND cashout_id = $2', [
    userId,
    cashoutId,
  ]);
  if (!cashout || cashout.status !== 'PENDING') return;
  await waitUntil(acceptAtMs);
  const phase = acceptAtMs > 0 ? 'live' : 'pre';
  activeSpan()?.setAttributes({ 'ars.flow': 'cashout', 'ars.phase': phase });
  const reject = async (reason: string) => {
    instruments.cashouts().add(1, { phase, outcome: 'rejected', reason });
    await tx(runtime.pool, async (client) => {
      const updated = await client.query(
        `UPDATE betting.cashouts SET status = 'REJECTED', reject_reason = $3, decided_at = now() WHERE user_id = $1 AND cashout_id = $2 AND status = 'PENDING'`,
        [userId, cashoutId, reason],
      );
      if (updated.rowCount === 0) return;
      await publish(client, 'cashOutRejected', { betId, userId, reason, cashoutId });
    });
    log.info('cash-out rejected', { betId, reason });
  };
  const bet = await one(runtime.pool, 'SELECT * FROM betting.bets WHERE user_id = $1 AND bet_id = $2', [userId, betId]);
  if (!bet || bet.status !== 'ACCEPTED') return reject('ALREADY_SETTLED');
  const legs = await loadLegs(runtime.pool, userId, betId);
  const value = await cashOutValue(runtime.redis, runtime.pool, Number(bet.stake), legs);
  if (!value.ok) return reject(value.reason === 'MARKET_SUSPENDED' ? 'MARKET_SUSPENDED' : 'ALREADY_SETTLED');
  if (value.amount < Number(cashout.min_amount)) return reject('BELOW_MIN');
  const accepted = await tx(runtime.pool, async (client) => {
    const updated = await client.query(
      `UPDATE betting.bets SET status = 'CASHED_OUT', cashout_amount = $3, settled_at = now() WHERE user_id = $1 AND bet_id = $2 AND status = 'ACCEPTED'`,
      [userId, betId, value.amount],
    );
    if (updated.rowCount === 0) return false;
    await client.query(
      `UPDATE betting.cashouts SET status = 'ACCEPTED', final_amount = $3, decided_at = now() WHERE user_id = $1 AND cashout_id = $2`,
      [userId, cashoutId, value.amount],
    );
    await publish(client, 'betCashedOut', {
      betId,
      userId,
      amount: String(value.amount),
      tick: value.tick ?? undefined,
      stake: String(bet.stake),
      seasonId: bet.season_id,
    });
    return true;
  });
  if (!accepted) return reject('ALREADY_SETTLED');
  instruments.cashouts().add(1, { phase, outcome: 'accepted', reason: 'none' });
  instruments.pointsReturned().add(value.amount, { bet_type: bet.type, kind: 'cashout' });
  log.info('cash-out accepted', { betId, amount: value.amount });
}

export async function start(): Promise<void> {
  const runtime = await bootstrap('bet-worker', { outbox: ['betting'] });
  gauge('ars.bets.pending_oldest_age', 'Age of the oldest bet still waiting for a decision', 's', async () => {
    const { rows } = await runtime.pool.query(
      `SELECT coalesce(extract(epoch from now() - min(requested_at)), 0) AS age FROM betting.bets WHERE status = 'PENDING'`,
    );
    return [{ value: Number(rows[0].age) }];
  });
  const bet = (requested: { userId: string; betId: string; acceptAtMs: string }) =>
    processBet(runtime, requested.userId, requested.betId, Number(requested.acceptAtMs));
  await runtime.consume('bet-worker', [Topics.betCommands], {
    betRequested: bet,
    comboRequested: bet,
    cashOutRequested: (requested) =>
      processCashout(runtime, requested.userId, requested.betId, requested.cashoutId, Number(requested.acceptAtMs)),
  });
}
