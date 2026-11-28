import { tricastPrice } from '../../../server/src/domain/pricing.ts';

const stored = [0.5262, 0.4728, 0.0001, 0.0002, 0.0004, 0.0004];
const empirical: Record<string, number> = {
  'e1 e2 e4': 0.1443,
  'e1 e2 e5': 0.1343,
  'e1 e2 e3': 0.1287,
  'e1 e2 e6': 0.125,
};
const win = new Map(stored.map((p, i) => [`e${i + 1}`, p]));
for (const [key, freq] of Object.entries(empirical)) {
  const q = tricastPrice(win, key.split(' '), 0.05);
  console.log(
    key,
    'harville p',
    q.probability.toFixed(4),
    'price',
    q.price,
    'engine freq',
    freq,
    'bettor EV',
    (freq * q.price).toFixed(2),
  );
}
const exact = new Map([
  ['e1', 0.6],
  ['e2', 0.4],
  ['e3', 0.0001],
  ['e4', 0.0001],
  ['e5', 0.0001],
  ['e6', 0.0001],
]);
console.log('a+b = 1 case:', tricastPrice(exact, ['e1', 'e2', 'e3'], 0.05));
