import { createHash } from 'node:crypto';
import { decidePrice } from '../../../server/src/domain/acceptance.ts';
import { payoutFor, priceFromProbability, MAX_POINTS, cashOutAmount } from '../../../server/src/domain/pricing.ts';
import { foldCombo, type LegState } from '../../../server/src/domain/settlement.ts';

console.log('== NONE policy pre-race locks the client-supplied price ==');
for (const [offered, claimed] of [
  [1000, 1000.0049],
  [1.01, 1.0149],
  [3.2, 3.2049],
]) {
  const d = decidePrice('NONE', claimed, offered, 0);
  console.log(
    'offered',
    offered,
    'client acceptedPrice',
    claimed,
    '->',
    d,
    'payout on 1,000,000 stake',
    payoutFor(1_000_000, d.ok ? d.lockedPrice : 0),
    'vs',
    payoutFor(1_000_000, offered),
  );
}

console.log('== foldCombo exhaustive over all status vectors, 2..8 legs, prices in {1.01, 2.37, 1000} ==');
const statuses = ['OPEN', 'WON', 'LOST', 'VOID'] as const;
const prices = [1.01, 2.37, 1000];
let cases = 0;
for (let n = 2; n <= 8; n++) {
  for (let code = 0; code < 4 ** n; code++) {
    for (const price of prices)
      for (const stake of [1, 7, 100, MAX_POINTS]) {
        const legs: LegState[] = [];
        let c = code;
        for (let i = 0; i < n; i++) {
          legs.push({ status: statuses[c % 4], lockedPrice: price });
          c = Math.floor(c / 4);
        }
        const out = foldCombo(stake, legs);
        cases++;
        const anyLost = legs.some((l) => l.status === 'LOST');
        const anyOpen = legs.some((l) => l.status === 'OPEN');
        const allVoid = legs.every((l) => l.status === 'VOID');
        if (anyLost) {
          if (out.status !== 'LOST' || out.payout !== 0) throw new Error('lost');
          continue;
        }
        if (anyOpen) {
          if (out.status !== 'OPEN') throw new Error('open');
          continue;
        }
        if (allVoid) {
          if (out.status !== 'VOID' || out.payout !== stake) throw new Error('void');
          continue;
        }
        if (
          out.status !== 'WON' ||
          !(out.payout >= stake) ||
          !(out.payout <= MAX_POINTS) ||
          !Number.isSafeInteger(out.payout)
        )
          throw new Error(`won ${JSON.stringify({ legs, stake, out })}`);
      }
  }
}
console.log(
  'checked',
  cases,
  'cases: LOST=>0, OPEN=>wait, allVOID=>stake, WON=>stake<=payout<=MAX_SAFE_INTEGER, integral: OK',
);

console.log('== cashOutAmount bounds: 0 <= amount <= stake*prod(locked) (sampled) ==');
let worst = 0;
for (let i = 0; i < 200000; i++) {
  const n = 1 + (i % 8);
  const locked = Array.from({ length: n }, (_, k) => 1.01 + ((i * 7919 + k * 104729) % 99899) / 100);
  const probs = Array.from({ length: n }, (_, k) => ((i * 31 + k * 17) % 1001) / 1000);
  const stake = 1 + (i % 100000);
  const a = cashOutAmount(stake, locked, probs, 0.05);
  const cap = Math.min(MAX_POINTS, Math.floor(stake * locked.reduce((x, y) => x * y, 1)));
  if (a < 0 || a > cap || !Number.isInteger(a)) throw new Error('cashout bound');
  worst = Math.max(worst, a / Math.max(1, cap));
}
console.log('cashOut <= capped max payout: OK (max ratio', worst.toFixed(4), ')');

const lines: string[] = [];
for (let k = 1; k <= 1_000_000; k++) lines.push(priceFromProbability(k / 1_000_000, 0.05, 5000).toFixed(2));
console.log('TS_PRICE_GRID_SHA256', createHash('sha256').update(lines.join('\n')).digest('hex'));
