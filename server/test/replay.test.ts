import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { property } from '../../shared/testing/property.ts';
import { LruCache } from '../src/lib/lru.ts';
import { indexTicks, replayTicks, ticksFrom } from '../src/services/api/races.ts';
import type { Deps } from '../src/services/api/context.ts';

function replayDeps(ticks: number) {
  const script = zstdCompressSync(
    Buffer.from(JSON.stringify({ ticks: Array.from({ length: ticks }, (_, tick) => ({ tick, entrants: [] })) })),
  );
  const queries: string[] = [];
  const pool = {
    query: async (sql: string) => {
      await Promise.resolve();
      queries.push(sql);
      if (sql.includes('FROM racing.races')) return { rows: [{ status: 'FINISHED' }] };
      if (sql.includes('FROM racing.race_replays'))
        return { rows: [{ script, expires_at: new Date(Date.now() + 60_000) }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { deps: { pool } as unknown as Deps, queries };
}

void describe('replay tick cache', () => {
  void it('parses a finished race script once and shares it between requests', async () => {
    const { deps, queries } = replayDeps(50);
    const [first, concurrent] = await Promise.all([replayTicks(deps, 'replay-1'), replayTicks(deps, 'replay-1')]);
    assert.equal(first, concurrent);
    assert.equal(await replayTicks(deps, 'replay-1'), first);
    assert.equal(queries.length, 2);
    assert.deepEqual(
      ticksFrom(first, 45).map((tick) => tick.tick),
      [45, 46, 47, 48, 49],
    );
  });

  void it('does not cache failures', async () => {
    let fail = true;
    const { deps } = replayDeps(3);
    const query = deps.pool.query.bind(deps.pool);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (deps.pool as unknown as { query: unknown }).query = async (sql: string) => {
      if (fail) throw new Error('db down');
      return query(sql);
    };
    await assert.rejects(replayTicks(deps, 'replay-2'), /db down/);
    fail = false;
    assert.equal((await replayTicks(deps, 'replay-2')).ticks.length, 3);
  });

  void it('slices from a tick exactly like filtering, sorted or not', () => {
    property(
      'ticksFrom matches filter',
      (source) => ({
        ticks: source.array(0, 40, (inner) => ({ tick: inner.int(0, 60) })),
        sort: source.bool(),
        from: source.int(-2, 64),
      }),
      ({ ticks, sort, from }) => {
        const list = sort ? ticks.toSorted((a, b) => a.tick - b.tick) : ticks;
        assert.deepEqual(
          ticksFrom(indexTicks(list), from),
          list.filter((tick) => tick.tick >= from),
        );
      },
      { runs: 500 },
    );
  });

  void it('evicts the least recently used entry', () => {
    const cache = new LruCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    assert.equal(cache.get('a'), 1);
    cache.set('c', 3);
    assert.deepEqual([...cache.entries.keys()], ['a', 'c']);
    cache.delete('a', 9);
    assert.equal(cache.get('a'), 1);
    cache.delete('a');
    assert.equal(cache.get('a'), undefined);
  });
});
