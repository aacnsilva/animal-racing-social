import { memo, useState } from 'react';
import { Lane, Panel, Tabs } from '../components/ui';
import { readLocal, writeLocal } from '../lib/hooks';
import { fmtClock, fmtRaceTime } from '../lib/format';
import type { Entrant, Market, Race, RaceTick } from '../lib/types';
import { eventText, nameLookup } from './events';
import type { FeedItem } from './stream';

type Row = {
  id: string;
  pos: number | null;
  lane: number;
  name: string;
  extra: string;
  stamina: number | null;
  state: string;
  fading: boolean;
};

const FADE_MIN_CHASER_CHANCE = 0.1;
const FADE_CHANCE_RATIO = 3;

const STATE_SHORT: Record<string, string> = {
  SPRINTING: 'sprint',
  TIRED: 'tired',
  STUMBLED: 'stumble',
  DNF: 'DNF',
  FINISHED: 'fin',
};
type GapMode = 'leader' | 'interval';
const GAP_MODE_KEY = 'ars.standings.gapMode';

const RESULT_SHORT: Record<string, string> = { DISQUALIFIED: 'DQ', DNF: 'DNF', NON_RUNNER: 'NR' };

function liveWinChances(winMarket: Market | null | undefined): Map<string, number> | null {
  if (!winMarket || winMarket.status !== 'OPEN' || !winMarket.selections.length) return null;
  return new Map(winMarket.selections.map((selection) => [selection.entrantId, selection.probability]));
}

function fadingRunners(order: { id: string; state: string }[], winChances: Map<string, number> | null): Set<string> {
  const fading = new Set<string>();
  if (!winChances) return fading;
  let bestBehind = 0;
  for (const runner of order.toReversed()) {
    const chance = winChances.get(runner.id);
    if (chance === undefined) continue;
    const running = runner.state !== 'FINISHED' && runner.state !== 'DNF';
    if (running && bestBehind >= FADE_MIN_CHASER_CHANCE && bestBehind >= FADE_CHANCE_RATIO * chance) {
      fading.add(runner.id);
    }
    if (running) bestBehind = Math.max(bestBehind, chance);
  }
  return fading;
}

function rowsFor(race: Race, tick: RaceTick | null, gapMode: GapMode, winMarket?: Market | null): Row[] {
  const entrants = race.entrants ?? [];
  const byId = new Map(entrants.map((e) => [e.entrantId, e]));
  if (tick && tick.entrants.length) {
    const sorted = tick.entrants.toSorted((a, b) => a.pos - b.pos);
    const fading = fadingRunners(sorted, liveWinChances(winMarket));
    const leaderDist = Math.max(...sorted.filter((e) => e.state !== 'DNF').map((e) => e.dist), 0);
    return sorted.map((t, i) => {
      const entrant = byId.get(t.id);
      const ahead = sorted.slice(0, i).findLast((e) => e.state !== 'DNF');
      const gap = gapMode === 'interval' ? (ahead ? ahead.dist - t.dist : 0) : leaderDist - t.dist;
      const isLeader = leaderDist - t.dist < 0.05;
      const result = entrant?.result;
      const finishedText =
        result && (result.resultStatus === 'FINISHED' || result.resultStatus === 'DISQUALIFIED') && result.finishTimeMs
          ? fmtRaceTime(result.finishTimeMs)
          : STATE_SHORT[t.state];
      return {
        id: t.id,
        pos: t.pos,
        lane: entrant?.lane ?? Math.round(t.lane),
        name: entrant?.animal.name ?? t.id,
        extra:
          t.state === 'FINISHED' || t.state === 'DNF'
            ? result && result.resultStatus !== 'FINISHED'
              ? (RESULT_SHORT[result.resultStatus] ?? finishedText)
              : finishedText
            : `${isLeader ? 'lead' : `+${Math.max(0, gap).toFixed(1)} m`}${STATE_SHORT[t.state] ? ` · ${STATE_SHORT[t.state]}` : ''}`,
        stamina: t.staminaPct,
        state: t.state,
        fading: fading.has(t.id),
      };
    });
  }
  const withResult = entrants.filter((e) => e.result);
  if (withResult.length) {
    return entrants
      .toSorted((a, b) => (a.result?.officialPosition ?? 99) - (b.result?.officialPosition ?? 99))
      .map((e) => ({
        id: e.entrantId,
        pos: e.result?.officialPosition ?? null,
        lane: e.lane,
        name: e.animal.name,
        extra:
          e.result?.resultStatus === 'FINISHED'
            ? e.result.finishTimeMs
              ? fmtRaceTime(e.result.finishTimeMs)
              : ''
            : (RESULT_SHORT[e.result?.resultStatus ?? ''] ?? ''),
        stamina: null,
        state: e.result?.resultStatus ?? '',
        fading: false,
      }));
  }
  return entrants
    .toSorted((a, b) => a.lane - b.lane)
    .map((e: Entrant) => ({
      id: e.entrantId,
      pos: null,
      lane: e.lane,
      name: e.animal.name,
      extra: e.temperament.replace('_', ' ').toLowerCase(),
      stamina: null,
      state: '',
      fading: false,
    }));
}

type Delta = { change: number; tick: number };
type DeltaMemo = { raceId: string; tick: number; positions: Map<string, number>; deltas: Map<string, Delta> };

const DELTA_HOLD_MS = 4000;

function computeNextMemo(prev: DeltaMemo, raceId: string, tick: RaceTick | null, hold: number): DeltaMemo {
  if (!tick) return prev.raceId === raceId ? prev : { raceId, tick: -1, positions: new Map(), deltas: new Map() };
  const current = tick.tick;
  if (prev.raceId === raceId && current === prev.tick) return prev;
  const positions = new Map(tick.entrants.map((entry) => [entry.id, entry.pos]));
  const sameRace = prev.raceId === raceId;
  const deltas = !sameRace || current < prev.tick ? new Map<string, Delta>() : new Map(prev.deltas);
  if (sameRace && current > prev.tick) {
    for (const [id, pos] of positions) {
      const before = prev.positions.get(id);
      if (before === undefined || before === pos) continue;
      const prior = deltas.get(id);
      const carried = prior && current - prior.tick <= hold ? prior.change : 0;
      deltas.set(id, { change: carried + before - pos, tick: current });
    }
  }
  return { raceId, tick: current, positions, deltas };
}

function createDeltaTracker() {
  let state: DeltaMemo = { raceId: '', tick: -1, positions: new Map(), deltas: new Map() };
  return {
    visible(raceId: string, tick: RaceTick | null, hold: number): Map<string, number> {
      state = computeNextMemo(state, raceId, tick, hold);
      const current = tick?.tick ?? -1;
      const visible = new Map<string, number>();
      for (const [id, delta] of state.deltas) {
        if (delta.change !== 0 && current >= delta.tick && current - delta.tick <= hold) visible.set(id, delta.change);
      }
      return visible;
    },
  };
}

function usePositionDeltas(raceId: string, tick: RaceTick | null, tickMs: number): Map<string, number> {
  const [tracker] = useState(createDeltaTracker);
  const hold = Math.max(1, Math.round(DELTA_HOLD_MS / Math.max(1, tickMs)));
  return tracker.visible(raceId, tick, hold);
}

function StandingsInner({
  race,
  tick,
  title,
  winMarket,
  focusId,
  onFocus,
}: {
  race: Race;
  tick: RaceTick | null;
  title: string;
  winMarket?: Market | null;
  focusId?: string | null;
  onFocus?: (entrantId: string | null) => void;
}) {
  const [gapMode, setGapMode] = useState<GapMode>(() =>
    readLocal<GapMode>(GAP_MODE_KEY, 'leader') === 'interval' ? 'interval' : 'leader',
  );
  const chooseGapMode = (mode: GapMode) => {
    setGapMode(mode);
    writeLocal(GAP_MODE_KEY, mode);
  };
  const rows = rowsFor(race, tick, gapMode, winMarket);
  const deltas = usePositionDeltas(race.id, tick, race.tickMs);
  const showGapToggle = Boolean(tick?.entrants.length);
  return (
    <section className="card standings-panel">
      <div className="card-head" style={{ marginBottom: 0 }}>
        <h2>{title}</h2>
        {tick && (
          <span className="chip">
            Lap {Math.min(tick.lap, race.laps)}/{race.laps}
          </span>
        )}
      </div>
      {showGapToggle && (
        <Tabs
          label="Gap shown"
          className="gap-toggle"
          options={[
            ['leader', 'To leader', 'gap-mode-leader'],
            ['interval', 'Interval', 'gap-mode-interval'],
          ]}
          value={gapMode}
          onChange={chooseGapMode}
        />
      )}
      <div className="standings" data-testid="standings">
        {rows.map((row) => {
          const delta = deltas.get(row.id) ?? 0;
          return (
            <button
              type="button"
              key={row.id}
              className={`standing-row${row.pos !== null && row.pos <= 3 ? ` p${row.pos}` : ''}${focusId === row.id ? ' focused' : ''}${delta > 0 ? ' gained' : delta < 0 ? ' lost' : ''}`}
              aria-pressed={focusId === row.id}
              title={focusId === row.id ? 'Following on camera (click to follow the leader)' : 'Follow on camera'}
              onClick={() => onFocus?.(focusId === row.id ? null : row.id)}
              disabled={!onFocus}
              data-testid="standing-row"
              data-entrant-id={row.id}
              data-pos={row.pos ?? ''}
            >
              <span className="pos">
                {row.pos ?? '–'}
                {delta !== 0 && (
                  <span
                    className={`pos-delta ${delta > 0 ? 'up' : 'down'}`}
                    data-testid="standing-delta"
                    aria-label={`${delta > 0 ? 'Up' : 'Down'} ${Math.abs(delta)}`}
                  >
                    {delta > 0 ? '▲' : '▼'}
                    {Math.abs(delta)}
                  </span>
                )}
              </span>
              <Lane lane={row.lane} small />
              <span style={{ minWidth: 0 }}>
                <span className="name" style={{ display: 'block' }}>
                  {row.name}
                </span>
                {row.stamina !== null && (
                  <span className="standing-meta" title={`Stamina ${Math.round(row.stamina)}%`}>
                    <span className="stamina" aria-hidden="true">
                      <i
                        style={{
                          transform: `scaleX(${(Math.max(0, Math.min(100, row.stamina)) / 100).toFixed(3)})`,
                          background: row.stamina < 25 ? 'var(--warn)' : undefined,
                        }}
                      />
                    </span>
                    <span className="stamina-pct" data-testid="standing-stamina">
                      {Math.round(row.stamina)}%
                    </span>
                  </span>
                )}
              </span>
              <span className="extra">
                {row.extra}
                {row.fading && (
                  <span
                    className="fade-tag"
                    data-testid="standing-fading"
                    title="The live odds expect a runner behind to pass: it has less left to give than its lead suggests."
                  >
                    ▼ fading
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export const Standings = memo(StandingsInner);

function RaceFeedInner({ race, feed }: { race: Race; feed: FeedItem[] }) {
  const name = nameLookup(race.entrants);
  const items = feed.toReversed().slice(0, 40);
  return (
    <Panel title="Race feed">
      {items.length === 0 ? (
        <div className="small muted">Overtakes, stumbles, laps and finishes appear here once the race is running.</div>
      ) : (
        <div className="feed">
          {items.map((item) => {
            const { text } = eventText(item.event, name);
            return (
              <div key={item.seq}>
                <span className="t">{fmtClock(item.tick * race.tickMs)}</span>
                <span>{text}</span>
              </div>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

export const RaceFeed = memo(
  RaceFeedInner,
  (prev, next) =>
    prev.feed === next.feed && prev.race.entrants === next.race.entrants && prev.race.tickMs === next.race.tickMs,
);
