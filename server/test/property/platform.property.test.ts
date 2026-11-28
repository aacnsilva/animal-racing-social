import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { Partitioners } from 'kafkajs';
import { asyncProperty, property, type Source } from '../../../shared/testing/property.ts';
import {
  ADMIN_OWNED_SPECIES_COLUMNS,
  migrationOrder,
  pendingMigrations,
  speciesUpsert,
  type SpeciesSeed,
} from '../../src/domain/migrations.ts';
import { raceStartingRecipients } from '../../src/domain/notifications.ts';
import { engineRelease, relistReason } from '../../src/domain/relist.ts';
import { Router, serve } from '../../src/lib/http.ts';
import { CONSUMER_SESSION_TIMEOUT_MS, RETRY_BACKOFF_CAP_MS, retryDelayMs } from '../../src/lib/kafka.ts';

const MIGRATIONS_DIR = new URL('../../../db/migrations/', import.meta.url);
const segment = (source: Source) => source.string(1, 8, 'abcdefghijklmnopqrstuvwxyz0123456789');

void describe('kafka consumers stay in the group while retrying (971363e)', () => {
  void it('never sleeps between heartbeats for longer than the session timeout', () => {
    property(
      'retry backoff is capped below the session timeout',
      (source) => source.int(1, 200),
      (attempt) => {
        const delay = retryDelayMs(attempt);
        assert.ok(delay > 0 && delay <= RETRY_BACKOFF_CAP_MS, `attempt ${attempt} sleeps ${delay} ms`);
        assert.ok(delay < CONSUMER_SESSION_TIMEOUT_MS / 2, 'a retry sleep must leave room for the next heartbeat');
        assert.ok(retryDelayMs(attempt + 1) >= delay, 'backoff never shrinks');
      },
      { runs: 300 },
    );
  });
});

function javaMurmur2(data: Uint8Array): number {
  const m = 0x5bd1e995;
  const length = data.length;
  let h = (0x9747b28c ^ length) | 0;
  const at = (index: number) => data[index] ?? 0;
  for (let index = 0; index + 4 <= length; index += 4) {
    let k = at(index) | (at(index + 1) << 8) | (at(index + 2) << 16) | (at(index + 3) << 24);
    k = Math.imul(k, m);
    k ^= k >>> 24;
    k = Math.imul(k, m);
    h = Math.imul(h, m) ^ k;
  }
  const tail = length & ~3;
  const rest = length % 4;
  if (rest >= 3) h ^= at(tail + 2) << 16;
  if (rest >= 2) h ^= at(tail + 1) << 8;
  if (rest >= 1) h = Math.imul(h ^ at(tail), m);
  h ^= h >>> 13;
  h = Math.imul(h, m);
  h ^= h >>> 15;
  return h;
}

void describe('race events share one partition across Rust and TypeScript producers (be96551)', () => {
  void it('partitions keyed messages with the Java murmur2 hash that librdkafka murmur2_random uses', () => {
    const partitioner = Partitioners.DefaultPartitioner();
    property(
      'kafkajs keyed partitioning matches Java murmur2',
      (source) => {
        const key = source.bool()
          ? String(source.int(1, Number.MAX_SAFE_INTEGER))
          : source.string(0, 40, 'abcdefghijklmnopqrstuvwxyz0123456789-_:é');
        return { key, partitions: source.int(1, 64) };
      },
      ({ key, partitions }) => {
        const expected = (javaMurmur2(Buffer.from(key)) & 0x7fffffff) % partitions;
        const partitionMetadata = Array.from({ length: partitions }, (_, partitionId) => ({
          partitionId,
          leader: 0,
          replicas: [0],
          isr: [0],
          offlineReplicas: [],
          partitionErrorCode: 0,
        }));
        const actual = partitioner({ topic: 'race.lifecycle', partitionMetadata, message: { key, value: null } });
        assert.equal(actual, expected, `key ${JSON.stringify(key)} over ${partitions} partitions`);
      },
      { runs: 500 },
    );
  });
});

void describe('the HTTP router answers HEAD like GET (be96551)', () => {
  let base = '';
  let server: Server | null = null;
  const router = new Router();

  before(async () => {
    const listening = serve(router, 0);
    server = listening;
    await new Promise<void>((resolve) => listening.once('listening', resolve));
    const address = listening.address();
    assert.ok(address !== null && typeof address === 'object');
    base = `http://127.0.0.1:${address.port}`;
  });
  after(() => server?.close());

  void it('routes every HEAD request to the matching GET handler', async () => {
    await asyncProperty(
      'HEAD matches GET routes',
      (source) => {
        const fixed = source.array(1, 4, segment);
        const params = source.array(0, 3, segment);
        const values = params.map(() => String(source.int(1, 1e12)));
        return { fixed, params, values, id: source.int(0, 1e9) };
      },
      async ({ fixed, params, values, id }) => {
        const pattern = `/p${id}/${[...fixed, ...params.map((name, index) => `:${name}${index}`)].join('/')}`;
        router.routes = [];
        router.get(pattern, async () => ({ ok: true }));
        const path = `/p${id}/${[...fixed, ...values].join('/')}`;
        const head = await fetch(`${base}${path}`, { method: 'HEAD' });
        const get = await fetch(`${base}${path}`);
        await get.arrayBuffer();
        assert.equal(get.status, 200);
        assert.equal(head.status, get.status, `HEAD ${path} answered ${head.status}`);
        assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
      },
      { runs: 40 },
    );
  });
});

const migrationName = (version: number, source: Source) =>
  `${String(version).padStart(source.int(1, 4), '0')}_${source.string(1, 12, 'abcdefghijklmnopqrstuvwxyz_')}.sql`;

void describe('migrations apply in one unambiguous order (24f2af3)', () => {
  void it('ships uniquely numbered migrations', () => {
    const files = readdirSync(MIGRATIONS_DIR);
    const ordered = migrationOrder(files);
    assert.equal(ordered.length, files.filter((file) => file.endsWith('.sql')).length);
  });

  void it('orders any directory listing by version and rejects shared numbers', () => {
    property(
      'migration order is total and duplicate versions fail fast',
      (source) => {
        const versions = source.array(1, 20, (inner) => inner.int(1, 40));
        return { files: versions.map((version) => migrationName(version, source)), extra: source.bool() };
      },
      ({ files, extra }) => {
        const listing = extra ? [...files, 'README.md'] : files;
        const versions = files.map((file) => Number(file.split('_')[0]));
        if (new Set(versions).size !== versions.length) {
          assert.throws(() => migrationOrder(listing), /share version/);
          return;
        }
        const ordered = migrationOrder(listing);
        assert.deepEqual(
          ordered.map((file) => Number(file.split('_')[0])),
          versions.toSorted((a, b) => a - b),
        );
        assert.deepEqual(migrationOrder(listing.toReversed()), ordered);
      },
      { runs: 500 },
    );
  });

  void it('refuses a pending migration that sorts before one already applied', () => {
    property(
      'pending migrations always come after applied ones',
      (source) => {
        const count = source.int(1, 20);
        const files = Array.from({ length: count }, (_, index) => migrationName(index + 1, source));
        const applied = source.subset(files);
        return { files: source.shuffle(files), applied };
      },
      ({ files, applied }) => {
        const appliedSet = new Set(applied);
        const latest = Math.max(0, ...applied.map((file) => Number(file.split('_')[0])));
        const gap = files.some((file) => !appliedSet.has(file) && Number(file.split('_')[0]) < latest);
        if (gap) {
          assert.throws(() => pendingMigrations(files, appliedSet), /sorts before already applied/);
          return;
        }
        const pending = pendingMigrations(files, appliedSet);
        assert.equal(pending.length + applied.length, files.length);
        for (const file of pending) assert.ok(Number(file.split('_')[0]) > latest);
      },
      { runs: 500 },
    );
  });
});

void describe('migrations upgrade every template entry, NULLs included (b0253f0)', () => {
  void it('guards every negated JSON predicate in the migrations against NULL', () => {
    for (const file of migrationOrder(readdirSync(MIGRATIONS_DIR))) {
      const sql = readFileSync(new URL(file, MIGRATIONS_DIR), 'utf8');
      for (const match of sql.matchAll(/NOT\s*\(([^;]*?)\)\s*\n/gs)) {
        const body = match[1] ?? '';
        for (const comparison of body.matchAll(/(\w*)\(?\s*entry->'closes'->>'\w+'\s*=/g))
          assert.equal(
            comparison[1],
            'coalesce',
            `${file}: NOT (...) over a nullable JSON comparison skips entries without the key`,
          );
      }
    }
  });
});

const json = (source: Source): unknown =>
  source.pick<unknown>([
    source.int(-100, 100),
    source.string(0, 6, 'abc'),
    { k: source.float(0, 1) },
    [source.int(0, 9), source.int(0, 9)],
    null,
  ]);

void describe('migrate refreshes species config on every run (fc501f3)', () => {
  void it('updates every engine-owned species column and keeps the admin-owned pool size', () => {
    property(
      'species upsert refreshes all config columns',
      (source) => {
        const seed: SpeciesSeed = {
          species: source.pick(['HORSE', 'GIRAFFE', 'SHARK', 'OCTOPUS']),
          habitat: source.pick(['TERRAIN', 'AQUATIC']),
          maxCareerDays: source.int(1, 400),
          lifeStages: json(source),
          ageCurve: json(source),
          retireThreshold: source.float(0, 1),
          targetPoolSize: source.int(1, 500),
          baseRanges: json(source),
        };
        return { seed, affinity: { surfaceAffinity: json(source), segmentAffinity: json(source) } };
      },
      ({ seed, affinity }) => {
        const { sql, values } = speciesUpsert(seed, affinity);
        const columns = /INSERT INTO stable\.species \(([^)]+)\)/.exec(sql)?.[1]?.split(', ') ?? [];
        const placeholders = /VALUES \(([^)]+)\)/.exec(sql)?.[1]?.split(', ') ?? [];
        const updated = (/DO UPDATE SET (.+)$/s.exec(sql)?.[1] ?? '').split(', ').map((part) => part.split(' = ')[0]);
        assert.equal(columns.length, values.length);
        assert.deepEqual(
          placeholders,
          columns.map((_column, index) => `$${index + 1}`),
        );
        assert.deepEqual(
          updated.toSorted(),
          columns.filter((column) => column !== 'species' && column !== 'target_pool_size').toSorted(),
        );
        assert.deepEqual([...ADMIN_OWNED_SPECIES_COLUMNS].toSorted(), ['species', 'target_pool_size']);
        const byColumn = new Map(columns.map((column, index) => [column, values[index]]));
        assert.equal(byColumn.get('species'), seed.species);
        assert.equal(byColumn.get('max_career_days'), seed.maxCareerDays);
        assert.equal(byColumn.get('retire_threshold'), seed.retireThreshold);
        assert.equal(byColumn.get('target_pool_size'), seed.targetPoolSize);
        assert.equal(byColumn.get('habitat'), seed.habitat);
        assert.equal(byColumn.get('base_ranges'), JSON.stringify(seed.baseRanges));
        assert.equal(byColumn.get('age_curve'), JSON.stringify(seed.ageCurve));
        assert.equal(byColumn.get('surface_affinity'), JSON.stringify(affinity.surfaceAffinity ?? {}));
      },
      { runs: 300 },
    );
  });
});

const version = (source: Source) =>
  `${source.int(1, 3)}.${source.int(0, 9)}.${source.int(0, 9)}${source.bool() ? `+${source.string(1, 6, 'abcdef0123')}` : ''}`;

void describe('upcoming races on a retired engine or old markets are relisted (fe184e0)', () => {
  void it('relists exactly the races whose engine release or market template is behind', () => {
    property(
      'relist decisions follow the engine release and template version',
      (source) => {
        const raceEngine = version(source);
        const activeEngine = source.bool()
          ? `${raceEngine.split('+')[0]}+${source.string(0, 4, 'xyz')}`
          : version(source);
        const activeTemplate = source.int(1, 20);
        return {
          raceEngine,
          activeEngine,
          oldestMarketTemplate: source.int(0, 3) === 0 ? null : Math.max(1, activeTemplate + source.int(-3, 1)),
          activeTemplate: source.int(0, 3) === 0 ? null : activeTemplate,
        };
      },
      (candidate) => {
        const reason = relistReason(candidate);
        const sameRelease = engineRelease(candidate.raceEngine) === engineRelease(candidate.activeEngine);
        if (!sameRelease) {
          assert.equal(reason, 'ENGINE_RETIRED');
          return;
        }
        const behind =
          candidate.oldestMarketTemplate !== null &&
          candidate.activeTemplate !== null &&
          candidate.oldestMarketTemplate < candidate.activeTemplate;
        assert.equal(reason, behind ? 'MARKETS_OUTDATED' : null);
      },
      { runs: 600 },
    );
  });

  void it('ignores build metadata when comparing engine versions', () => {
    property(
      'build metadata never retires a race',
      (source) => {
        const release = `${source.int(1, 3)}.${source.int(0, 9)}.${source.int(0, 9)}`;
        return { release, a: source.string(0, 6, 'abc012'), b: source.string(0, 6, 'abc012') };
      },
      ({ release, a, b }) => {
        const tagged = (build: string) => (build === '' ? release : `${release}+${build}`);
        assert.equal(
          relistReason({ raceEngine: tagged(a), activeEngine: tagged(b), oldestMarketTemplate: 3, activeTemplate: 3 }),
          null,
        );
      },
      { runs: 200 },
    );
  });
});

type AlertEvent = { kind: 'bet'; user: string; at: number } | { kind: 'run'; at: number };

void describe('race-starting alerts reach late bettors (dd7f52f)', () => {
  void it('alerts every bettor exactly once when a run happens after their bet', () => {
    property(
      'each bettor gets one race-starting alert',
      (source) => {
        const users = source.array(1, 8, (inner) => `u${inner.int(1, 12)}`);
        const events: AlertEvent[] = [
          ...source.array(1, 20, (inner): AlertEvent => ({
            kind: 'bet',
            user: inner.pick(users),
            at: inner.int(0, 120),
          })),
          ...source.array(1, 10, (inner): AlertEvent => ({ kind: 'run', at: inner.int(0, 120) })),
        ];
        return events.toSorted((a, b) => a.at - b.at || (a.kind === 'bet' ? -1 : 1));
      },
      (events) => {
        const bettors: string[] = [];
        const alerts: string[] = [];
        for (const event of events) {
          if (event.kind === 'bet') bettors.push(event.user);
          else alerts.push(...raceStartingRecipients(bettors, new Set(alerts)));
        }
        assert.equal(new Set(alerts).size, alerts.length, 'nobody is alerted twice');
        const lastRun = events.findLast((event) => event.kind === 'run')?.at ?? -1;
        const covered = new Set(
          events.flatMap((event) => (event.kind === 'bet' && event.at <= lastRun ? [event.user] : [])),
        );
        for (const user of covered) assert.ok(alerts.includes(user), `${user} bet before a run but got no alert`);
      },
      { runs: 500 },
    );
  });
});
