import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { property, type Source } from '../../../shared/testing/property.ts';
import {
  canCreateMarkets,
  closesAtLock,
  lockAction,
  pendingAtStart,
  type ClosesRule,
} from '../../src/domain/marketLifecycle.ts';
import {
  expandTemplate,
  shouldCloseInRunning,
  validateTemplate,
  type MarketSpec,
  type MarketType,
  type TemplateEntry,
} from '../../src/domain/markets.ts';

const templates: Record<string, { markets: TemplateEntry[] }> = JSON.parse(
  readFileSync(new URL('../../../shared/market-templates.json', import.meta.url), 'utf8'),
);
const RACE_CLASSES = Object.keys(templates);
const FINISH_TYPES: ReadonlySet<MarketType> = new Set([
  'FINISH_POSITION',
  'TOP_N',
  'AGAINST_FINISH_POSITION',
  'AGAINST_TOP_N',
]);
const TICK_MS = 500;

type RaceTick = { lap: number; entrants: { id: string; dist: number; speed: number; pos: number; state: string }[] };

function tickAt(leaderDist: number, laps: number, lapLength: number, source: Source): RaceTick {
  const lap = Math.min(laps, Math.floor(leaderDist / lapLength) + 1);
  const others = source.array(1, 9, (inner) => Math.max(0, leaderDist - inner.float(0.5, lapLength)));
  return {
    lap,
    entrants: [leaderDist, ...others].map((dist, index) => ({
      id: `e${index + 1}`,
      dist,
      speed: source.float(8, 20),
      pos: index + 1,
      state: 'RUNNING',
    })),
  };
}

function inRunningOpen(spec: MarketSpec): boolean {
  return !spec.closesAtLock;
}

function openAt(spec: MarketSpec, tick: RaceTick, lapLength: number): boolean {
  return inRunningOpen(spec) && !shouldCloseInRunning(spec, tick, lapLength, TICK_MS);
}

void describe('finish markets close well before the end (38f7551, 84fc527)', () => {
  void it('never leaves a finish, top-N or against market open past one lap before half distance', () => {
    property(
      'shipped finish markets close before half distance',
      (source) => {
        const laps = source.int(1, 40);
        const lapLength = source.float(150, 2500);
        const leaderDist = source.float(0, laps * lapLength);
        return {
          raceClass: source.pick(RACE_CLASSES),
          laps,
          lapLength,
          tick: tickAt(leaderDist, laps, lapLength, source),
        };
      },
      ({ raceClass, laps, lapLength, tick }) => {
        for (const spec of expandTemplate(templates[raceClass]?.markets ?? [], laps)) {
          if (!FINISH_TYPES.has(spec.type)) continue;
          if (spec.type.startsWith('AGAINST_')) assert.ok(spec.closesAtLock, `${spec.type} must close at lock`);
          if (!openAt(spec, tick, lapLength)) continue;
          assert.ok(tick.lap < Math.floor(laps / 2), `${raceClass} ${spec.type} open on lap ${tick.lap} of ${laps}`);
          assert.ok(tick.lap < laps, `${spec.type} open on the final lap`);
        }
      },
      { runs: 600 },
    );
  });

  void it('honours lapsBeforeEnd and lapsBeforeHalf for any template and race length', () => {
    property(
      'closing rules hold for generated templates',
      (source) => {
        const laps = source.int(1, 40);
        const rule = source.pick(['lapsBeforeEnd', 'lapsBeforeHalf'] as const);
        const amount = source.int(0, 6);
        const type = source.pick<MarketType>(['FINISH_POSITION', 'TOP_N']);
        const entry: TemplateEntry = {
          type,
          params: type === 'TOP_N' ? { n: source.int(2, 5) } : { position: source.int(1, 3) },
          opens: { at: source.pick(['OPEN', 'START'] as const) },
          closes: { [rule]: amount },
        };
        return { laps, rule, amount, entry, lap: source.int(1, laps) };
      },
      ({ laps, rule, amount, entry, lap }) => {
        const [spec] = expandTemplate(validateTemplate([entry]), laps);
        assert.ok(spec);
        const limit = rule === 'lapsBeforeEnd' ? Math.max(1, laps - amount) : Math.floor(laps / 2) - amount;
        if (spec.closesAtLock) {
          assert.equal(rule, 'lapsBeforeHalf');
          assert.ok(limit <= 1, `pre-race only although lap ${limit} was available`);
          assert.equal(spec.opensAt, 'OPEN', 'pre-race-only markets must open before the race');
          return;
        }
        assert.ok(spec.closesAtLap !== null && spec.closesAtLap <= limit);
        const tick: RaceTick = { lap, entrants: [{ id: 'e1', dist: 0, speed: 10, pos: 1, state: 'RUNNING' }] };
        assert.equal(shouldCloseInRunning(spec, tick, 1000, TICK_MS), lap >= spec.closesAtLap);
      },
      { runs: 600 },
    );
  });
});

void describe('leader-at-lap markets close a lap early (fe184e0)', () => {
  void it('closes before the leader starts the lap lapsBeforeCheckpoint ahead of the checkpoint', () => {
    property(
      'leader markets close lapsBeforeCheckpoint laps early',
      (source) => {
        const laps = source.int(2, 40);
        const lapsBefore = source.int(1, 4);
        const every = source.int(1, 4);
        const lapLength = source.float(150, 2500);
        const entry: TemplateEntry = {
          type: 'LEADER_AT_LAP',
          every,
          opens: { at: source.pick(['OPEN', 'START'] as const) },
          closes: { lapsBeforeCheckpoint: lapsBefore },
        };
        const leaderDist = source.float(0, laps * lapLength);
        return { laps, lapsBefore, lapLength, entry, tick: tickAt(leaderDist, laps, lapLength, source) };
      },
      ({ laps, lapsBefore, lapLength, entry, tick }) => {
        for (const spec of expandTemplate(validateTemplate([entry]), laps)) {
          const checkpoint = spec.params.lap ?? 0;
          assert.ok(checkpoint < laps, 'no leader market on the final lap');
          if (checkpoint - lapsBefore <= 1) {
            assert.ok(spec.closesAtLock, `lap ${checkpoint} market must be pre-race only`);
            assert.equal(spec.opensAt, 'OPEN');
            continue;
          }
          if (openAt(spec, tick, lapLength))
            assert.ok(
              tick.lap < checkpoint - lapsBefore,
              `lap ${checkpoint} market open on lap ${tick.lap} (closes ${lapsBefore} lap(s) early)`,
            );
        }
      },
      { runs: 600 },
    );
  });

  void it('never lets the shipped leader markets run into their own checkpoint lap', () => {
    property(
      'shipped leader markets close before their checkpoint lap',
      (source) => {
        const laps = source.int(2, 40);
        const lapLength = source.float(150, 2500);
        const leaderDist = source.float(0, laps * lapLength);
        return {
          raceClass: source.pick(RACE_CLASSES),
          laps,
          lapLength,
          tick: tickAt(leaderDist, laps, lapLength, source),
        };
      },
      ({ raceClass, laps, lapLength, tick }) => {
        for (const spec of expandTemplate(templates[raceClass]?.markets ?? [], laps)) {
          if (spec.type !== 'LEADER_AT_LAP' || !openAt(spec, tick, lapLength)) continue;
          assert.ok(tick.lap < (spec.params.lap ?? 0), `lap ${spec.params.lap} market open on lap ${tick.lap}`);
        }
      },
      { runs: 400 },
    );
  });
});

type ModelMarket = { closes: ClosesRule; status: 'PENDING' | 'OPEN' | 'SUSPENDED' | 'CLOSED' };

void describe('market lifecycle survives out-of-order race events (be96551)', () => {
  void it('never leaves a market suspended once the race is live, whatever order lock and start arrive in', () => {
    property(
      'lock after start never suspends live markets',
      (source) => {
        const markets = source.array(1, 12, (inner): ModelMarket => {
          const closes: ClosesRule = inner.pick([{ at: 'LOCK' }, { lapsBeforeHalf: 1 }, {}, null]);
          return { closes, status: inner.pick(['PENDING', 'OPEN'] as const) };
        });
        return { markets, order: source.pick([['LOCK', 'START'] as const, ['START', 'LOCK'] as const]) };
      },
      ({ markets, order }) => {
        const state = markets.map((market) => ({ ...market }));
        let raceStatus = order[0] === 'START' ? 'LIVE' : 'LOCKED';
        for (const event of order) {
          if (event === 'LOCK') {
            for (const market of state) {
              if (market.status !== 'OPEN') continue;
              const action = lockAction(market.closes, raceStatus);
              if (action === 'CLOSE') market.status = 'CLOSED';
              else if (action === 'SUSPEND') market.status = 'SUSPENDED';
            }
          } else {
            raceStatus = 'LIVE';
            for (const market of state) {
              if (market.status === 'SUSPENDED') market.status = 'OPEN';
              else if (market.status === 'PENDING')
                market.status = pendingAtStart(market.closes) === 'CLOSE' ? 'CLOSED' : 'OPEN';
            }
          }
        }
        for (const market of state) {
          assert.notEqual(market.status, 'SUSPENDED', `market ${JSON.stringify(market.closes)} stuck suspended`);
          assert.notEqual(market.status, 'PENDING');
          if (closesAtLock(market.closes))
            assert.equal(market.status, 'CLOSED', 'lock-closing markets never trade in-running');
          else assert.equal(market.status, 'OPEN');
        }
      },
      { runs: 500 },
    );
  });
});

void describe('market manager skips races it does not know (fc501f3)', () => {
  void it('only creates markets for races that exist and are not cancelled', () => {
    property(
      'unknown or cancelled races get no markets',
      (source) =>
        source.pick<string | null | undefined>([
          null,
          undefined,
          'CANCELLED',
          'SCHEDULED',
          'OPEN',
          'LOCKED',
          'LIVE',
          source.string(1, 12, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ_'),
        ]),
      (status) => {
        assert.equal(canCreateMarkets(status), status !== null && status !== undefined && status !== 'CANCELLED');
      },
      { runs: 200 },
    );
  });
});
