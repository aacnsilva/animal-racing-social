import { Fanout } from '../src/services/sse/main.ts';

const viewers = Number(process.argv[2] ?? 1000);
const rounds = Number(process.argv[3] ?? 400);

let bytes = 0;
const res = {
  write: (chunk: string | Buffer) => {
    bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
    return true;
  },
  end: () => undefined,
};

const gateway = new Fanout();
for (let index = 0; index < viewers; index += 1)
  gateway.add({ id: `c${index}`, raceId: 'r1', userId: null, res, lastCashout: 0 });

const tick = {
  tick: 321,
  lap: 4,
  entrants: Array.from({ length: 10 }, (_, index) => ({
    id: `e${index + 1}`,
    dist: 2345.67 + index,
    lane: 1 + (index % 4),
    speed: 15.43,
    staminaPct: 61.2,
    state: 'RUNNING',
    pos: index + 1,
  })),
  events: [{ type: 'OVERTAKE', id: 'e3', otherId: 'e4' }],
};

function perConnection(): void {
  for (const connection of gateway.byRace.get('r1') ?? []) gateway.send(connection, 'race.tick', tick);
}

function shared(): void {
  gateway.broadcast('r1', 'race.tick', tick);
}

function measure(label: string, work: () => void): number {
  for (let index = 0; index < 20; index += 1) work();
  let best = Infinity;
  for (let trial = 0; trial < 5; trial += 1) {
    const started = process.hrtime.bigint();
    for (let index = 0; index < rounds; index += 1) work();
    best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6 / rounds);
  }
  process.stdout.write(`${label.padEnd(34)} ${best.toFixed(4)} ms per tick fan-out\n`);
  return best;
}

process.stdout.write(`race.tick fan-out to ${viewers} viewers\n`);
const before = measure('stringify per connection (before)', perConnection);
const after = measure('stringify once (after)', shared);
process.stdout.write(`speed-up ${(before / after).toFixed(1)}x (${bytes} bytes written)\n`);
