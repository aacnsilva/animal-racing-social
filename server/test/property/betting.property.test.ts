import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asyncProperty, property, type Source } from '../../../shared/testing/property.ts';
import { decidePrice, type PricePolicy } from '../../src/domain/acceptance.ts';
import {
  cashOutAmount,
  harvilleProbability,
  isValidStake,
  MAX_POINTS,
  payoutFor,
  tricastPrice,
} from '../../src/domain/pricing.ts';
import { settings } from '../../src/lib/config.ts';
import { ApiError, v } from '../../src/lib/http.ts';
import type { Redis } from '../../src/lib/redis.ts';
import { quoteStillValid, type StoredQuote } from '../../src/read/cashout.ts';

const price = (source: Source) => Math.round(source.float(1.01, 1000) * 100) / 100;
const anyStake = (source: Source) => (source.bool() ? source.int(1, 1e6) : source.int(1, MAX_POINTS));

function driftedPrice(source: Source, accepted: number, tolerance: number): number {
  return Math.max(1.01, accepted * (1 + source.float(-tolerance, tolerance) * 0.999));
}

void describe('live bets survive per-tick repricing (c1662d2)', () => {
  void it('accepts any in-running drift within the live tolerance and locks the current price', () => {
    property(
      'live drift within tolerance is accepted',
      (source) => {
        const tolerance = source.float(0.01, 0.3);
        const accepted = price(source);
        const policy = source.pick<PricePolicy>(['NONE', 'BETTER']);
        return { tolerance, accepted, policy, current: driftedPrice(source, accepted, tolerance) };
      },
      ({ tolerance, accepted, policy, current }) => {
        assert.deepEqual(decidePrice(policy, accepted, current, tolerance), { ok: true, lockedPrice: current });
      },
      { runs: 500 },
    );
  });

  void it('rejects drift beyond the tolerance, except BETTER on rising prices', () => {
    property(
      'drift beyond tolerance is rejected',
      (source) => {
        const tolerance = source.float(0.01, 0.3);
        const accepted = price(source);
        const up = source.bool();
        const factor = up ? 1 + tolerance + source.float(0.001, 1) : 1 - tolerance - source.float(0.001, 0.5);
        return { tolerance, accepted, up, current: accepted * Math.max(0.01, factor) };
      },
      ({ tolerance, accepted, up, current }) => {
        assert.deepEqual(decidePrice('NONE', accepted, current, tolerance), { ok: false, reason: 'PRICE_CHANGED' });
        const better = decidePrice('BETTER', accepted, current, tolerance);
        assert.deepEqual(better, up ? { ok: true, lockedPrice: current } : { ok: false, reason: 'PRICE_CHANGED' });
      },
      { runs: 500 },
    );
  });

  void it('keeps pre-race bets on an exact match', () => {
    property(
      'zero tolerance means exact match',
      (source) => {
        const accepted = price(source);
        return { accepted, current: source.bool() ? accepted : price(source) };
      },
      ({ accepted, current }) => {
        const decision = decidePrice('NONE', accepted, current, 0);
        if (Math.abs(current - accepted) < 0.005) assert.deepEqual(decision, { ok: true, lockedPrice: current });
        else assert.deepEqual(decision, { ok: false, reason: 'PRICE_CHANGED' });
      },
      { runs: 300 },
    );
  });

  void it('never locks a price the book did not offer, whatever the client claims (B1)', () => {
    property(
      'locked price equals the current offer',
      (source) => {
        const offered = price(source);
        const claimed = source.bool() ? offered + source.float(-0.0049, 0.0049) : source.float(1, 1100);
        const policy = source.pick<PricePolicy>(['NONE', 'BETTER', 'ANY']);
        const tolerance = source.bool() ? 0 : source.float(0.01, 0.3);
        return { offered, claimed, policy, tolerance };
      },
      ({ offered, claimed, policy, tolerance }) => {
        const decision = decidePrice(policy, claimed, offered, tolerance);
        if (decision.ok) {
          assert.equal(decision.lockedPrice, offered);
          assert.ok(payoutFor(1_000_000, decision.lockedPrice) <= payoutFor(1_000_000, offered));
        }
      },
      { runs: 2000 },
    );
  });

  void it('ships a live tolerance wide enough for the acceptance delay', () => {
    property(
      'two ticks of typical repricing stay inside the default tolerance',
      (source) => {
        const accepted = price(source);
        let current = accepted;
        for (let tick = 0; tick < settings.acceptDelayTicks; tick += 1) current *= 1 + source.float(-0.04, 0.04);
        return { accepted, current };
      },
      ({ accepted, current }) => {
        assert.ok(settings.livePriceTolerance > 0);
        const decision = decidePrice('NONE', accepted, current, settings.livePriceTolerance);
        assert.equal(decision.ok, true, `live bet at ${accepted} rejected after drifting to ${current}`);
      },
      { runs: 300 },
    );
  });

  void it('keeps cash-out quotes valid however often the price versions bump', async () => {
    await asyncProperty(
      'cash-out quotes ignore price version bumps',
      (source) => {
        const markets = source.array(1, 6, (inner) => String(inner.int(1, 10_000)));
        const quote: StoredQuote = {
          betId: String(source.int(1, 1e9)),
          userId: String(source.int(1, 1e9)),
          amount: source.int(0, 1e6),
          versions: Object.fromEntries(markets.map((market) => [market, source.int(0, 1000)])),
          live: true,
          tick: source.int(0, 400),
          tickMs: 500,
        };
        const bumps = Object.fromEntries(markets.map((market) => [market, source.int(1, 50)]));
        const sameOwner = source.bool();
        return { quote, bumps, sameOwner };
      },
      async ({ quote, bumps, sameOwner }) => {
        const store = new Map<string, string>([['cashout:quote:q1', JSON.stringify(quote)]]);
        for (const [market, bump] of Object.entries(bumps))
          store.set(`price:${market}`, JSON.stringify({ version: (quote.versions[market] ?? 0) + bump }));
        const fake = { get: async (key: string) => store.get(key) ?? null, hGetAll: async () => ({}) };
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const redis = fake as unknown as Redis;
        const userId = sameOwner ? quote.userId : `${quote.userId}9`;
        const valid = await quoteStillValid(redis, 'q1', quote.betId, userId);
        assert.deepEqual(valid, sameOwner ? quote : null);
      },
      { runs: 200 },
    );
  });
});

void describe('payouts never overflow BIGINT (22ae7a5)', () => {
  void it('caps payouts at the largest safe integer for every safe stake and price', () => {
    property(
      'payout is a safe integer within bounds',
      (source) => ({ stake: anyStake(source), price: price(source) }),
      ({ stake, price: locked }) => {
        const payout = payoutFor(stake, locked);
        assert.ok(Number.isSafeInteger(payout), `payout ${payout} is not a safe integer`);
        assert.ok(payout <= MAX_POINTS && payout <= 2 ** 63 - 1);
        assert.ok(payout >= Math.min(stake, MAX_POINTS), 'a winning bet never pays less than its stake');
      },
      { runs: 1000 },
    );
  });

  void it('caps cash-outs the same way', () => {
    property(
      'cash-out is a safe non-negative integer',
      (source) => {
        const legs = source.int(1, 8);
        return {
          stake: anyStake(source),
          prices: Array.from({ length: legs }, () => price(source)),
          probabilities: Array.from({ length: legs }, () => source.float(0, 1)),
          margin: source.float(0, 0.2),
        };
      },
      ({ stake, prices, probabilities, margin }) => {
        const amount = cashOutAmount(stake, prices, probabilities, margin);
        assert.ok(Number.isSafeInteger(amount) && amount >= 0 && amount <= MAX_POINTS, `cash-out ${amount}`);
      },
      { runs: 1000 },
    );
  });

  void it('accepts exactly the safe positive integers as stakes and integer inputs', () => {
    property(
      'stakes and integer inputs are safe integers',
      (source) =>
        source.pick<unknown>([
          source.int(1, MAX_POINTS),
          source.int(-1000, 0),
          MAX_POINTS + source.int(1, 1e6) * 2,
          source.float(1, 1e6),
          String(source.int(1, MAX_POINTS)),
          `${source.int(1, 9)}${'0'.repeat(source.int(16, 25))}`,
          Number.NaN,
          Number.POSITIVE_INFINITY,
        ]),
      (raw) => {
        const numeric = typeof raw === 'string' ? Number(raw) : raw;
        const safe = typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric >= 1;
        assert.equal(isValidStake(raw), typeof raw === 'number' && safe);
        if (safe) assert.equal(v.int(raw, 'n', { min: 1 }), numeric);
        else
          assert.throws(
            () => v.int(raw, 'n', { min: 1 }),
            (error: unknown) => error instanceof ApiError && error.code === 'VALIDATION_FAILED',
          );
      },
      { runs: 800 },
    );
  });
});

void describe('tricast prices keep the house edge (E13)', () => {
  void it('never offer EV above one against the joint frequency and never allow a profitable instant cash-out', () => {
    property(
      'tricast price respects the Monte Carlo joint and the Harville cash-out',
      (source) => {
        const runners = source.int(3, 10);
        const ids = Array.from({ length: runners }, (_, index) => `e${index + 1}`);
        const win = new Map(
          ids.map((id) => [id, source.pick([0, 0.0001, 0.0002, source.float(0, 1), source.float(0, 0.01)])] as const),
        );
        const order = source.shuffle(ids).slice(0, 3);
        const joint = source.pick([null, 0, source.float(0, 1), source.float(0, 0.02)]);
        return { win, order, joint, margin: source.float(0, 0.2), stake: anyStake(source) };
      },
      ({ win, order, joint, margin, stake }) => {
        const quote = tricastPrice(win, order, margin, joint);
        assert.ok(quote.price >= 1 && quote.price <= 1000, `price ${quote.price}`);
        if (joint !== null) assert.ok(joint * quote.price <= 1, `joint ${joint} x price ${quote.price}`);
        const harville = harvilleProbability(win, order);
        assert.ok(harville * quote.price <= 1, `harville ${harville} x price ${quote.price}`);
        const instant = cashOutAmount(stake, [quote.price], [harville], settings.cashOutMargin);
        assert.ok(instant <= stake, `stake ${stake} cashes out at ${instant} straight away`);
      },
      { runs: 2000 },
    );
  });
});
