import { harvilleProbability, tricastPrice } from '../../../server/src/domain/pricing.ts';

const stored = [0.5262, 0.4728, 0.0001, 0.0002, 0.0004, 0.0004];
const engine: Record<string, { freq: number; joint: number }> = {
  'e1 e2 e4': { freq: 0.1443, joint: 0.1406 },
  'e1 e2 e5': { freq: 0.1343, joint: 0.1336 },
  'e1 e2 e3': { freq: 0.1287, joint: 0.1208 },
  'e1 e2 e6': { freq: 0.125, joint: 0.1188 },
};
const win = new Map(stored.map((p, i) => [`e${i + 1}`, p]));
for (const [key, { freq, joint }] of Object.entries(engine)) {
  const order = key.split(' ');
  const before = tricastPrice(win, order, 0.05);
  const after = tricastPrice(win, order, 0.05, joint);
  console.log(
    key,
    'harville p',
    harvilleProbability(win, order).toFixed(4),
    'MC joint',
    joint,
    'price',
    after.price,
    'engine freq',
    freq,
    'bettor EV',
    (freq * after.price).toFixed(2),
    '(Harville-only price',
    before.price,
    'EV',
    `${(freq * before.price).toFixed(2)})`,
  );
}
const exact = new Map([
  ['e1', 0.6],
  ['e2', 0.4],
  ['e3', 0],
  ['e4', 0],
  ['e5', 0],
  ['e6', 0],
]);
console.log('a+b = 1 case:', tricastPrice(exact, ['e1', 'e2', 'e3'], 0.05));
