import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { property, type Source } from '../../shared/testing/property.ts';
import { isDeadBet, ledgerTone, legDotStatus, visibleRaceBets } from '../src/lib/betDisplay.ts';
import { floatsComboSlip } from '../src/lib/paths.ts';
import type { BetLeg, BetStatus } from '../src/lib/types.ts';

const BET_STATUSES: readonly BetStatus[] = ['PENDING', 'ACCEPTED', 'REJECTED', 'WON', 'LOST', 'VOID', 'CASHED_OUT'];
const LEG_STATUSES: readonly BetLeg['status'][] = ['OPEN', 'WON', 'LOST', 'VOID'];

const bet = (source: Source) => ({ id: String(source.int(1, 1e9)), status: source.pick(BET_STATUSES) });

void describe("the race page's My bets panel hides rejected bets (08d4c8f)", () => {
  void it('keeps every non-rejected bet in order and drops only the rejected ones', () => {
    property(
      'visible race bets are exactly the non-rejected ones',
      (source) => source.array(0, 30, bet),
      (bets) => {
        const visible = visibleRaceBets(bets);
        assert.ok(visible.every((item) => item.status !== 'REJECTED'));
        assert.deepEqual(
          visible,
          bets.filter((item) => item.status !== 'REJECTED'),
        );
        assert.equal(visible.length + bets.filter((item) => item.status === 'REJECTED').length, bets.length);
      },
      { runs: 300 },
    );
  });
});

void describe('lost and rejected bets read as lost (b387dee)', () => {
  void it('never shows a live open dot on a dead bet and leaves live bets untouched', () => {
    property(
      'dead bets have no live legs',
      (source) => ({
        status: source.pick(BET_STATUSES),
        legs: source.array(1, 8, (inner) => inner.pick(LEG_STATUSES)),
      }),
      ({ status, legs }) => {
        const dead = isDeadBet(status);
        assert.equal(dead, status === 'LOST' || status === 'REJECTED');
        for (const leg of legs) {
          const shown = legDotStatus(status, leg);
          if (dead) assert.notEqual(shown, 'OPEN', `a ${status} bet shows an open leg`);
          else assert.equal(shown, leg);
          if (leg !== 'OPEN') assert.equal(shown, leg, 'settled legs keep their own status');
        }
      },
      { runs: 300 },
    );
  });
});

void describe('the wallet ledger colours entries by sign (91b34be)', () => {
  void it('shows only credits in green, zero and debits in red', () => {
    property(
      'ledger tone follows the sign',
      (source) => source.pick([0, -0, source.int(1, 1e9), -source.int(1, 1e9), source.float(-5, 5)]),
      (amount) => {
        assert.equal(ledgerTone(amount), amount > 0 ? 'green' : 'red');
        if (amount === 0) assert.equal(ledgerTone(amount), 'red', 'a zero entry is not a credit');
      },
      { runs: 300 },
    );
  });
});

const segment = (source: Source) => source.string(1, 10, 'abcdefghijklmnopqrstuvwxyz0123456789-');

void describe('the floating combo slip never covers the race page sidebar (3983e61)', () => {
  void it('docks the combo slip on race pages and floats it everywhere else', () => {
    property(
      'combo slip floats only off race pages',
      (source) => {
        const race = source.bool();
        if (race) return { race, path: `/races/${source.int(1, Number.MAX_SAFE_INTEGER)}${source.bool() ? '/' : ''}` };
        const parts = source.array(0, 4, segment);
        return { race: parts.length === 2 && parts[0] === 'races', path: `/${parts.join('/')}` };
      },
      ({ race, path }) => {
        assert.equal(floatsComboSlip(path), !race, path);
      },
      { runs: 400 },
    );
  });
});
