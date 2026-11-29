import { memo, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Spinner } from '../components/ui';
import { fmtClock, fmtCountdown } from '../lib/format';
import { readLocal, useNow, writeLocal } from '../lib/hooks';
import type { Entrant, Race, RaceTick, Venue } from '../lib/types';
import { eventText, nameLookup, type Tone } from './events';
import { LivePlayback, StaticPlayback, type FrameSource, type ReplayPlayback } from './playback';
import type { CameraMode, RaceScene } from './scene';
import type { FeedItem, RaceStream } from './stream';

type SceneModule = { RaceScene: typeof RaceScene };

let sceneModulePromise: Promise<SceneModule> | null = null;

export function preloadRaceScene(): Promise<SceneModule> {
  sceneModulePromise ??= import('./scene').catch((error) => {
    sceneModulePromise = null;
    throw error;
  });
  return sceneModulePromise;
}

const CAMERAS: { mode: CameraMode; label: string; short: string }[] = [
  { mode: 'follow', label: 'Follow', short: 'Follow' },
  { mode: 'tv', label: 'Trackside', short: 'Side' },
  { mode: 'overview', label: 'Overview', short: 'Overview' },
];

const noopSubscribe = () => () => undefined;

function buildStaticSource(entrants: Entrant[], finished: boolean, totalLength: number): FrameSource {
  if (!finished) return new StaticPlayback(entrants.map((e) => ({ id: e.entrantId, lane: e.lane })));
  return new StaticPlayback(
    entrants.map(({ entrantId, lane, result }) => {
      const status = result?.resultStatus;
      const out = status === 'DNF' || status === 'NON_RUNNER';
      return {
        id: entrantId,
        lane,
        dist: !result ? 0 : out ? result.distanceCovered : totalLength,
        state: !result ? 'RUNNING' : out ? 'DNF' : 'FINISHED',
        pos: result?.officialPosition,
      };
    }),
  );
}

function ReplayBar({ replay, onExit }: { replay: ReplayPlayback; onExit: () => void }) {
  const subscribe = (listener: () => void) => replay.subscribe(listener);
  const position = useSyncExternalStore(subscribe, () => Math.floor(replay.positionMs / 250));
  const playing = useSyncExternalStore(subscribe, () => replay.isPlaying);
  const speed = useSyncExternalStore(subscribe, () => replay.speed);
  return (
    <div className="replay-bar">
      <button
        className="btn small"
        onClick={() => (playing ? replay.pause() : replay.play())}
        aria-label={playing ? 'Pause' : 'Play'}
      >
        {playing ? '❚❚' : '▶'}
      </button>
      <input
        type="range"
        min={0}
        max={Math.max(1, replay.durationMs)}
        step={250}
        value={position * 250}
        onChange={(e) => replay.seek(Number(e.target.value))}
        aria-label="Scrub replay"
      />
      <span className="num small">
        {fmtClock(position * 250)} / {fmtClock(replay.durationMs)}
      </span>
      <span className="speed">
        {[1, 2, 4, 8].map((s) => (
          <button key={s} className={speed === s ? 'active' : ''} onClick={() => replay.setSpeed(s)}>
            {s}×
          </button>
        ))}
      </span>
      <button className="btn small ghost" onClick={onExit} style={{ color: '#fff' }}>
        Exit
      </button>
    </div>
  );
}

function CountdownOverlay({ startAt }: { startAt: string }) {
  const now = useNow(1000);
  const startsIn = Date.parse(startAt) - now;
  return (
    <div className="hud-center" style={{ placeItems: 'start center', paddingTop: 58 }}>
      <div>
        <div className="tiny" style={{ textTransform: 'uppercase', letterSpacing: '0.12em', opacity: 0.8 }}>
          Off in
        </div>
        <div className="big">{startsIn > 0 ? fmtCountdown(startsIn) : 'Any moment'}</div>
      </div>
    </div>
  );
}

function RaceViewerInner({
  race,
  venue,
  stream,
  replay,
  displayTick,
  feed,
  replayLoading,
  onWatchReplay,
  onExitReplay,
  focusId,
  onFocus,
}: {
  race: Race;
  venue: Venue | null;
  stream: RaceStream;
  replay: ReplayPlayback | null;
  displayTick: RaceTick | null;
  feed: FeedItem[];
  replayLoading: boolean;
  onWatchReplay: () => void;
  onExitReplay: () => void;
  focusId: string | null;
  onFocus: (entrantId: string | null) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<RaceScene | null>(null);
  const sceneReady = scene !== null;
  const [webglError, setWebglError] = useState<string | null>(null);
  const [mode, setMode] = useState<CameraMode>(() => readLocal<CameraMode>('ars.camera', 'follow'));
  const live = useMemo(() => new LivePlayback(race.tickMs), [race.tickMs]);
  const entrants = race.entrants ?? [];
  const [seenFocus, setSeenFocus] = useState(focusId);
  if (seenFocus !== focusId) {
    setSeenFocus(focusId);
    if (focusId && mode === 'overview') setMode('follow');
  }
  const entrantKey = entrants.map((e) => `${e.entrantId}:${e.lane}`).join(',');
  const resultKey = entrants.map((e) => `${e.result?.officialPosition ?? ''}${e.result?.resultStatus ?? ''}`).join(',');

  useEffect(() => {
    live.reset(stream.getState().tick);
    return stream.onTick((tick, kind) => {
      if (kind === 'snapshot') live.reset(tick);
      else if (tick) live.push(tick);
    });
  }, [stream, live]);

  const sceneKey = venue && entrants.length ? `${venue.id}@${venue.version}|${entrantKey}|${race.species}` : null;

  const createScene = useEffectEvent((SceneClass: typeof RaceScene, container: HTMLDivElement) => {
    if (!venue) return null;
    return new SceneClass(container, {
      venueId: venue.id,
      segments: venue.segments,
      lapLength: venue.lapLength,
      lanes: venue.lanes || 10,
      surface: venue.surface || race.surface,
      species: race.species,
      entrants: entrants.map((e) => ({ id: e.entrantId, lane: e.lane })),
    });
  });

  useEffect(() => {
    void preloadRaceScene().catch(() => undefined);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || sceneKey === null) return undefined;
    let disposed = false;
    let created: RaceScene | null = null;
    let raf1 = 0;
    let raf2 = 0;
    const yieldFrame = () =>
      new Promise<void>((resolve) => {
        raf1 = requestAnimationFrame(() => {
          raf2 = requestAnimationFrame(() => resolve());
        });
      });
    const build = async () => {
      let SceneClass: typeof RaceScene;
      try {
        [{ RaceScene: SceneClass }] = await Promise.all([preloadRaceScene(), yieldFrame()]);
      } catch {
        setWebglError('The 3D viewer failed to load');
        return;
      }
      if (disposed) return;
      try {
        created = createScene(SceneClass, container);
        if (!created) return;
        setScene(created);
        setWebglError(null);
      } catch (error) {
        setWebglError((error instanceof Error && error.message) || 'WebGL is not available');
      }
    };
    void build();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      created?.dispose();
      setScene(null);
    };
  }, [sceneKey]);

  const finished = race.status === 'FINISHED' || race.status === 'SETTLED';
  const hasLiveTick = Boolean(stream.getState().tick);

  const totalLength = venue ? venue.lapLength * race.laps : 0;
  const staticKey = `${entrantKey}|${resultKey}|${finished}|${totalLength}`;
  const [staticSource, setStaticSource] = useState(() => ({
    key: staticKey,
    source: buildStaticSource(entrants, finished, totalLength),
  }));
  if (staticSource.key !== staticKey) {
    setStaticSource({ key: staticKey, source: buildStaticSource(entrants, finished, totalLength) });
  }
  const staticFrames = staticSource.source;

  useEffect(() => {
    if (!scene) return;
    if (replay) scene.setSource(replay);
    else if (hasLiveTick) scene.setSource(live);
    else scene.setSource(staticFrames);
  }, [scene, replay, hasLiveTick, live, staticFrames]);

  useEffect(() => {
    scene?.setFocus(focusId);
  }, [scene, focusId]);

  useEffect(() => {
    writeLocal('ars.camera', mode);
    scene?.setCameraMode(mode);
  }, [scene, mode]);

  const name = nameLookup(entrants);
  const tickerSource: { key: string | number; text: string; tone: Tone }[] = [];
  if (replay) {
    const current = displayTick?.tick ?? 0;
    for (let t = Math.max(0, current - 16); t <= current; t += 1) {
      const tick = replay.ticks[t];
      if (!tick) continue;
      tick.events.forEach((event, i) => {
        const { text, tone } = eventText(event, name);
        tickerSource.push({ key: `${tick.tick}-${i}`, text, tone });
      });
    }
  } else {
    const latestTick = displayTick?.tick ?? 0;
    for (const item of feed.filter((entry) => latestTick - entry.tick < 16)) {
      const { text, tone } = eventText(item.event, name);
      tickerSource.push({ key: item.seq, text, tone });
    }
  }
  const ticker = tickerSource.slice(-4);

  const preRace = race.status === 'SCHEDULED' || race.status === 'OPEN' || race.status === 'LOCKED';
  const lap = displayTick ? Math.min(displayTick.lap, race.laps) : preRace ? 0 : race.laps;
  const leaderDist = displayTick?.entrants.length ? Math.max(...displayTick.entrants.map((e) => e.dist)) : 0;
  const progress =
    totalLength > 0 && displayTick
      ? Math.max(0, Math.min(1, leaderDist / totalLength))
      : finished
        ? 1
        : Math.max(0, Math.min(1, (lap - 1) / Math.max(1, race.laps)));

  return (
    <div className="viewer" data-testid="race-viewer" ref={containerRef}>
      {webglError && (
        <div className="viewer-fallback">
          <div className="stack" style={{ alignItems: 'center', maxWidth: 420 }}>
            <div style={{ fontSize: '2rem' }}>🏟️</div>
            <b>3D view unavailable</b>
            <span className="small">
              Your browser could not start WebGL ({webglError}). Live standings, the race feed and betting keep working.
            </span>
          </div>
        </div>
      )}
      {!webglError && !sceneReady && (
        <div className="viewer-fallback">
          <span>
            <Spinner /> Building the track…
          </span>
        </div>
      )}
      <div className="hud">
        <div className="hud-top">
          <div className="hud-pill hud-telemetry">
            <div className="hud-tele-row">
              {preRace ? (
                <span className="hud-label">Parade ring</span>
              ) : (
                <span className="lap">
                  <small>Lap</small> {lap}/{race.laps}
                </span>
              )}
              {replay && <span className="chip gold">Replay</span>}
              {!replay && race.status === 'LIVE' && <span className="status status-LIVE">LIVE</span>}
            </div>
            {!preRace && (
              <span className="hud-progress" aria-hidden>
                <i style={{ transform: `scaleX(${progress.toFixed(4)})` }} />
              </span>
            )}
          </div>
          {!webglError && (
            <div className="hud-controls">
              <fieldset className="hud-cams" aria-label="Camera">
                {CAMERAS.map((camera) => (
                  <button
                    key={camera.mode}
                    type="button"
                    className={mode === camera.mode ? 'active' : ''}
                    aria-pressed={mode === camera.mode}
                    onClick={() => setMode(camera.mode)}
                    aria-label={camera.label}
                    title={camera.label}
                  >
                    <span className="hide-sm">{camera.label}</span>
                    <span className="show-sm">{camera.short}</span>
                  </button>
                ))}
              </fieldset>
              <label className="hud-focus">
                <span className="sr-only">Animal to follow</span>
                <select
                  value={focusId ?? ''}
                  onChange={(e) => onFocus(e.target.value || null)}
                  aria-label="Animal to follow"
                  data-testid="camera-focus"
                >
                  <option value="">Leader</option>
                  {entrants
                    .toSorted((a, b) => a.lane - b.lane)
                    .map((e) => (
                      <option key={e.entrantId} value={e.entrantId}>
                        {e.lane}. {e.animal.name}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          )}
        </div>
        <div className="stack" style={{ gap: 8 }}>
          <div className="hud-ticker">
            {ticker.map((item) => (
              <div key={item.key} className={item.tone}>
                {item.text}
              </div>
            ))}
          </div>
          {replay && <ReplayBar replay={replay} onExit={onExitReplay} />}
        </div>
      </div>
      {preRace && !replay && <CountdownOverlay startAt={race.startAt} />}
      {finished && !replay && (
        <div className="hud-center" style={hasLiveTick ? { placeItems: 'end center', paddingBottom: 60 } : undefined}>
          <div className="stack" style={{ gap: 8, alignItems: 'center' }}>
            {!hasLiveTick && <b>Race finished</b>}
            <button className="btn primary" onClick={onWatchReplay} disabled={replayLoading}>
              {replayLoading ? <Spinner /> : '▶'} Watch replay
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export const RaceViewer = memo(RaceViewerInner);

export function useReplayTick(replay: ReplayPlayback | null): RaceTick | null {
  return useSyncExternalStore(replay ? (listener) => replay.subscribe(listener) : noopSubscribe, () =>
    replay ? replay.tickAt(replay.positionMs) : null,
  );
}
