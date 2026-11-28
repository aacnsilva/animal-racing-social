import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Fanout, sseFrame, type Connection } from '../src/services/sse/main.ts';

function connection(raceId: string, id: string) {
  const frames: string[] = [];
  const value: Connection = {
    id,
    raceId,
    userId: null,
    res: { write: (chunk: string | Buffer) => frames.push(String(chunk)), end: () => undefined },
    lastCashout: 0,
  };
  return { frames, value };
}

void describe('sse fan-out', () => {
  const fanout = new Fanout();
  const watchers = [connection('r1', 'a'), connection('r1', 'b'), connection('r1', 'c')];
  const other = connection('r2', 'd');
  for (const watcher of [...watchers, other]) fanout.add(watcher.value);

  void it('broadcasts one identical frame to every watcher of the race', () => {
    const data = { tick: 7, entrants: [{ id: 'e1', dist: 12.5 }], events: [] };
    fanout.broadcast('r1', 'race.tick', data);
    const expected = `event: race.tick\ndata: ${JSON.stringify(data)}\n\n`;
    for (const watcher of watchers) assert.deepEqual(watcher.frames, [expected]);
    assert.deepEqual(other.frames, []);
    fanout.send(other.value, 'race.tick', data);
    assert.deepEqual(other.frames, [sseFrame('race.tick', data)]);
    assert.equal(other.frames[0], expected);
  });

  void it('pings every connection with the same frame', () => {
    fanout.pingAll();
    for (const watcher of [...watchers, other]) assert.equal(watcher.frames.at(-1), 'event: ping\ndata: {}\n\n');
  });

  void it('ignores races nobody watches', () => {
    fanout.broadcast('r9', 'race.tick', { tick: 1 });
    assert.equal(fanout.watching('r9'), false);
    fanout.remove(other.value);
    assert.equal(fanout.watching('r2'), false);
  });
});
