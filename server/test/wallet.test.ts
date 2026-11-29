import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { property } from '../../shared/testing/property.ts';
import { MAX_POINTS } from '../src/domain/pricing.ts';
import { MAX_STORED_POINTS, nextWalletState, publicState } from '../src/services/wallet/ledger.ts';

void describe('wallet balance arithmetic is exact above 2^53 (W1)', () => {
  void it('adds a daily grant to a maximal starting grant without losing a point', () => {
    const start = { balance: BigInt(Number.MAX_SAFE_INTEGER), openStake: 0n };
    const next = nextWalletState(start, { balanceDelta: 50 });
    assert.equal(next.balance, 9007199254741041n);
    assert.notEqual(BigInt(Number.MAX_SAFE_INTEGER + 50), 9007199254741041n);
  });

  void it('adds two capped payouts exactly', () => {
    let state = { balance: 0n, openStake: 2n };
    state = nextWalletState(state, { balanceDelta: MAX_POINTS, openStakeDelta: -1 });
    state = nextWalletState(state, { balanceDelta: MAX_POINTS, openStakeDelta: -1 });
    assert.equal(state.balance, 2n * BigInt(MAX_POINTS));
    assert.equal(state.openStake, 0n);
    assert.ok(state.balance < MAX_STORED_POINTS);
  });

  void it('keeps the cached balance equal to the sum of the ledger for any sequence of safe deltas', () => {
    property(
      'balance = sum of ledger amounts',
      (source) => ({
        start: source.int(0, MAX_POINTS),
        deltas: source.array(1, 40, (inner) =>
          inner.bool() ? inner.int(-1000, 1000) : inner.int(1, MAX_POINTS) * (inner.bool() ? 1 : -1),
        ),
      }),
      ({ start, deltas }) => {
        let state = { balance: BigInt(start), openStake: 0n };
        let ledger = BigInt(start);
        for (const delta of deltas) {
          state = nextWalletState(state, { balanceDelta: delta });
          ledger += BigInt(delta);
          assert.equal(state.balance, ledger);
        }
      },
      { runs: 500 },
    );
  });

  void it('rejects fractional or unsafe deltas instead of rounding them', () => {
    const state = { balance: 10n, openStake: 0n };
    assert.throws(() => nextWalletState(state, { balanceDelta: 0.5 }));
    assert.throws(() => nextWalletState(state, { balanceDelta: 2 ** 60 }));
  });

  void it('reports a public view of the exact state', () => {
    assert.deepEqual(publicState({ balance: 1500n, openStake: 200n }), { balance: 1500, openStake: 200 });
  });
});
