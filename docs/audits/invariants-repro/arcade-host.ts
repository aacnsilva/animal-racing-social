import { Hub } from '../../../server/src/services/arcade/hub.ts';
import { signJwt } from '../../../server/src/lib/crypto.ts';

const secret = 'test-secret';
const hub = new Hub(secret, () => 0.42);
const sent: Record<string, string[]> = { a: [], b: [] };
const sock = (name: string) => ({ send: (t: string) => sent[name].push(t), close: () => undefined });
const a = sock('a');
const b = sock('b');
hub.open(a, 0);
hub.handle(
  a,
  JSON.stringify({ t: 'hello', ticket: signJwt({ sub: 'A', name: 'Alice', aud: 'arcade' }, secret, 60) }),
  0,
);
const code = JSON.parse(sent.a.find((m) => m.includes('joined'))!).code;
hub.drop(a, 1000);
hub.open(b, 2000);
hub.handle(
  b,
  JSON.stringify({ t: 'hello', code, ticket: signJwt({ sub: 'B', name: 'Bob', aud: 'arcade' }, secret, 60) }),
  2000,
);
const room = hub.rooms.get(code)!;
console.log('players', [...room.players.keys()], 'hostId', room.hostId);
hub.handle(b, JSON.stringify({ t: 'start' }), 3000);
hub.handle(b, JSON.stringify({ t: 'config', laps: 2 }), 3001);
console.log(sent.b.filter((m) => m.includes('error')));
hub.tick(10 * 60_000);
console.log('room still alive after 10 min:', hub.rooms.has(code), 'phase', room.phase);
