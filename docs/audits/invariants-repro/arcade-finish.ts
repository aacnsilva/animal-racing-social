import { Room, MIN_LAP_MS } from '../../../server/src/domain/arcade.ts';

const room = new Room('ABCDE', 'A', 0);
room.join('A', 'Alice', 'HORSE');
room.join('M', 'Mallory', 'HORSE');
room.configure('A', { laps: 3, trackId: 'aurora' });
room.start('A', 0, () => 0.5);
room.ready('A');
room.ready('M');
room.tick(1);
room.tick(room.startAt);
const t = room.startAt + MIN_LAP_MS * 3;
console.log('finish accepted at', t - room.startAt, 'ms after start:', room.finish('M', 0, t));
console.log('Mallory finishMs =', room.players.get('M')!.finishMs, '(3 laps on any track, claimed 0)');
let lo = Infinity,
  hi = -Infinity;
for (let e = MIN_LAP_MS * 3; e < MIN_LAP_MS * 3 + 5000; e += 7)
  for (const c of [-1e9, -1, 0, e - 3001, e - 1500, e, e + 1, 1e9, Number.NaN, Infinity]) {
    const r = new Room('X', 'P', 0);
    r.join('P', 'p', 'HORSE');
    r.start('P', 0, () => 0.1);
    r.ready('P');
    r.tick(0);
    r.tick(r.startAt);
    r.finish('P', c, r.startAt + e);
    const d = e - r.players.get('P')!.finishMs!;
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
console.log('elapsed - finishMs over sweep: min', lo, 'max', hi);
