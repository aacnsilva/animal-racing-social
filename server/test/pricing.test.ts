import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cashOutAmount,
  combinedPrice,
  harvilleProbability,
  MAX_POINTS,
  payoutFor,
  priceFromProbability,
  tricastPrice,
  tricastProbability,
} from '../src/domain/pricing.ts';
import { jointFromOrders } from '../src/read/tricast.ts';

void describe('priceFromProbability', () => {
  void it('applies the margin and rounds to two decimals', () => {
    assert.equal(priceFromProbability(0.5, 0.05), 1.9);
    assert.equal(priceFromProbability(0.25, 0.05), 3.81);
  });

  void it('clamps to the [1.01, 1000] range while that keeps the house edge', () => {
    assert.equal(priceFromProbability(0.99, 0.05), 1.01);
    assert.equal(priceFromProbability(0, 0.05, 5000), 1000);
  });

  void it('drops to 1.00 once 1.01 would give a near-certain selection positive EV (E12)', () => {
    assert.equal(priceFromProbability(0.999, 0.05), 1);
    assert.equal(priceFromProbability(1, 0.05), 1);
    assert.equal(priceFromProbability(1 / 1.01, 0.05), 1.01);
    for (let k = 1; k <= 1_000_000; k++) {
      const p = k / 1_000_000;
      const price = priceFromProbability(p, 0.05, 5000);
      assert.ok(p * price <= 1, `p=${p} price=${price}`);
      if (p <= 1 / 1.01) assert.ok(price >= 1.01, `p=${p} lost the 1.01 floor`);
    }
  });

  void it('matches the odds engine on shared vectors (E11)', () => {
    const vectors: [number, number, number][] = [
      [0.5, 0.05, 1.9],
      [0.25, 0.05, 3.81],
      [0.99, 0.05, 1.01],
      [0.990099, 0.05, 1.01],
      [0.9901, 0.05, 1],
      [0.995, 0.05, 1],
      [1, 0.05, 1],
      [0.9, 0, 1.11],
      [0.333333, 0, 3],
      [0.497, 0, 2.01],
      [0.990099, 0, 1.01],
      [0.7, 0.001, 1.42],
      [0.0001, 0.05, 1000],
      [0.00025, 0, 1000],
      [0.498, 0, 2],
    ];
    for (const [p, margin, expected] of vectors) assert.equal(priceFromProbability(p, margin, 5000), expected);
  });

  void it('floors probabilities at half a run', () => {
    assert.equal(priceFromProbability(0, 0.05, 100), 190.48);
  });
});

void describe('harville tricast', () => {
  const win = new Map([
    ['e1', 0.5],
    ['e2', 0.3],
    ['e3', 0.2],
  ]);

  void it('computes exact-order probabilities that sum to one over all orders', () => {
    const orders = [
      ['e1', 'e2', 'e3'],
      ['e1', 'e3', 'e2'],
      ['e2', 'e1', 'e3'],
      ['e2', 'e3', 'e1'],
      ['e3', 'e1', 'e2'],
      ['e3', 'e2', 'e1'],
    ];
    const total = orders.reduce((sum, order) => sum + harvilleProbability(win, order), 0);
    assert.ok(Math.abs(total - 1) < 1e-9);
    assert.ok(Math.abs(harvilleProbability(win, ['e1', 'e2', 'e3']) - 0.5 * (0.3 / 0.5) * (0.2 / 0.2)) < 1e-12);
  });

  void it('rejects orders with repeated entrants', () => {
    assert.equal(harvilleProbability(win, ['e1', 'e1', 'e2']), 0);
    assert.equal(tricastPrice(win, ['e1', 'e1', 'e2'], 0.05).price, 1000);
    assert.equal(tricastPrice(win, ['e1', 'e1', 'e2'], 0.05, 0.4).price, 1000);
    assert.equal(tricastProbability(win, ['e1', 'e2', 'e9'], 0.4), 0);
  });

  void it('does not jump to the 1000 cap when two runners won every simulation (E13)', () => {
    const exact = new Map([
      ['e1', 0.6],
      ['e2', 0.4],
      ['e3', 0],
      ['e4', 0],
      ['e5', 0],
      ['e6', 0],
    ]);
    assert.ok(Math.abs(harvilleProbability(exact, ['e1', 'e2', 'e3']) - 0.15) < 1e-12);
    assert.ok(tricastPrice(exact, ['e1', 'e2', 'e3'], 0.05).price < 10);
  });

  void it('renormalises floored win probabilities that sum past one (E13)', () => {
    const floored = new Map([
      ['e1', 0.5],
      ['e2', 0.3],
      ['e3', 0.2],
      ['e4', 0.0001],
    ]);
    const orders = ['e1', 'e2', 'e3', 'e4'].flatMap((a) =>
      ['e1', 'e2', 'e3', 'e4'].flatMap((b) => ['e1', 'e2', 'e3', 'e4'].map((c) => [a, b, c])),
    );
    const total = orders.reduce((sum, order) => sum + harvilleProbability(floored, order), 0);
    assert.ok(Math.abs(total - 1) < 1e-9, `orders sum to ${total}`);
  });

  void it('prices the audited field from the Monte Carlo joint frequency (E13)', () => {
    const stored = new Map(
      [0.5262, 0.4728, 0.0001, 0.0002, 0.0004, 0.0004].map((p, index) => [`e${index + 1}`, p] as const),
    );
    const joint = 0.1171;
    const quote = tricastPrice(stored, ['e1', 'e2', 'e3'], 0.05, joint);
    assert.equal(quote.probability, joint);
    assert.ok(joint * quote.price <= 1 / 1.05 + 0.005);
    assert.ok(0.1287 * quote.price < 1.1, `old Harville price gave EV 2.33, now ${0.1287 * quote.price}`);
  });

  void it('never prices below Harville, so an instant pre-race cash-out cannot profit (E13)', () => {
    const stored = new Map([
      ['e1', 0.5262],
      ['e2', 0.4728],
      ['e3', 0.0001],
      ['e4', 0.0002],
      ['e5', 0.0004],
      ['e6', 0.0004],
    ]);
    const order = ['e1', 'e2', 'e5'];
    const quote = tricastPrice(stored, order, 0.05, 0.1343);
    assert.equal(quote.probability, harvilleProbability(stored, order));
    assert.ok(cashOutAmount(1000, [quote.price], [harvilleProbability(stored, order)], 0.05) < 1000);
  });
});

void describe('stored tricast joint probabilities', () => {
  void it('reads the probability of the remaining two places from the first entrant row', () => {
    const orders = { 'e2 e3': 0.45, 'e3 e2': 0.05 };
    assert.equal(jointFromOrders(orders, ['e1', 'e2', 'e3']), 0.45);
    assert.equal(jointFromOrders(orders, ['e1', 'e3', 'e2']), 0.05);
    assert.equal(jointFromOrders(orders, ['e1', 'e2', 'e4']), 0);
    assert.equal(jointFromOrders(null, ['e1', 'e2', 'e3']), null);
    assert.equal(jointFromOrders(['e2 e3'], ['e1', 'e2', 'e3']), null);
    assert.equal(jointFromOrders({ 'e2 e3': 'x' }, ['e1', 'e2', 'e3']), 0);
  });
});

void describe('payouts', () => {
  void it('multiplies combo prices', () => {
    assert.equal(combinedPrice([3.1, 1.8]), 5.58);
  });

  void it('floors payouts to whole points', () => {
    assert.equal(payoutFor(100, 4.2), 420);
    assert.equal(payoutFor(3, 1.55), 4);
  });

  void it('values cash-out from current probabilities minus the margin', () => {
    assert.equal(cashOutAmount(100, [4.2], [0.25], 0.05), 99);
    assert.equal(cashOutAmount(200, [3.1, 1.8], [1, 0.5], 0.05), 530);
  });

  void it('caps payouts and cash-outs so they always fit a BIGINT column', () => {
    assert.equal(payoutFor(9_000_000_000_000_000, 1917.95), MAX_POINTS);
    assert.equal(payoutFor(1000, 1e24), MAX_POINTS);
    assert.equal(cashOutAmount(1000, [1e24], [1], 0), MAX_POINTS);
    assert.ok(MAX_POINTS < 2 ** 63);
  });
});
