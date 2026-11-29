import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BetCard } from '../components/BetCard';
import { ErrorNotice, Loading, Panel } from '../components/ui';
import { api, ApiError, useSession } from '../lib/api';
import { onBet, toast } from '../lib/app';
import { friendlyError } from '../lib/errors';
import { useRaceInfos } from '../lib/raceCache';
import { Link } from '../lib/router';
import { visibleRaceBets } from '../lib/betDisplay';
import type { Bet, Market, Page, Race, RaceTick, Venue } from '../lib/types';
import { BetSlip, type SlipSelection } from '../race/BetSlip';
import { ComboSlip } from '../components/ComboSlip';
import { Entrants } from '../race/Entrants';
import { MarketsPanel } from '../race/Markets';
import { ReplayPlayback } from '../race/playback';
import { RaceHeader } from '../race/RaceHeader';
import { RaceResult } from '../race/RaceResult';
import { preloadRaceScene, RaceViewer, useReplayTick } from '../race/RaceViewer';
import { RaceFeed, Standings } from '../race/Standings';
import { RaceStream } from '../race/stream';

type Section = 'markets' | 'race' | 'result' | 'runners' | 'bets';

const venueCache = new Map<string, Venue>();
const venueInflight = new Map<string, Promise<Venue>>();

function fetchVenue(venueId: string, venueVersion: number): Promise<Venue> {
  const key = `${venueId}@${venueVersion}`;
  const cached = venueCache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = venueInflight.get(key);
  if (existing) return existing;
  const pending = api<Venue>(`/v1/venues/${venueId}?version=${venueVersion}`)
    .then((venue) => {
      venueCache.set(key, venue);
      venueInflight.delete(key);
      return venue;
    })
    .catch((error) => {
      venueInflight.delete(key);
      throw error;
    });
  venueInflight.set(key, pending);
  return pending;
}

function useCachedVenue(venueId: string | undefined, venueVersion: number | undefined): Venue | null {
  const key = venueId && venueVersion !== undefined ? `${venueId}@${venueVersion}` : null;
  const cached = key ? (venueCache.get(key) ?? null) : null;
  const [loaded, setLoaded] = useState<{ key: string; venue: Venue } | null>(null);
  useEffect(() => {
    if (!key || !venueId || venueVersion === undefined || venueCache.has(key)) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const venue = await fetchVenue(venueId, venueVersion);
        if (!cancelled) setLoaded({ key, venue });
      } catch {
        return;
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [key, venueId, venueVersion]);
  if (cached) return cached;
  return loaded?.key === key ? loaded.venue : null;
}

function useBeforeDeadline(deadlineIso: string | undefined, active: boolean): boolean {
  const deadline = deadlineIso ? Date.parse(deadlineIso) : Number.NaN;
  const [closedFor, setClosedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !deadlineIso || !Number.isFinite(deadline)) return undefined;
    const remaining = deadline - Date.now();
    const delay = remaining <= 0 ? 0 : Math.min(remaining + 50, 2_147_483_647);
    const timer = setTimeout(() => setClosedFor(deadlineIso), delay);
    return () => clearTimeout(timer);
  }, [deadlineIso, deadline, active]);
  return active && Number.isFinite(deadline) && closedFor !== deadlineIso;
}

export function RacePage({ id }: { id: string }) {
  const session = useSession();
  const ready = session.status !== 'loading';
  const userKey = ready ? (session.user?.userId ?? 'anon') : null;
  const [owned, setOwned] = useState<{ userKey: string | null; stream: RaceStream }>(() => ({
    userKey,
    stream: new RaceStream(id),
  }));
  if (userKey !== null && owned.userKey !== userKey) {
    if (owned.userKey === null) setOwned({ userKey, stream: owned.stream });
    else setOwned({ userKey, stream: new RaceStream(id) });
  }
  const stream = owned.stream;
  const state = useSyncExternalStore(stream.subscribe, stream.getState);
  const [failure, setFailure] = useState<{ stream: RaceStream; notFound: boolean; error: unknown } | null>(null);
  const currentFailure = failure?.stream === stream ? failure : null;
  const notFound = currentFailure?.notFound ?? false;
  const loadError = currentFailure ? currentFailure.error : null;
  const [slip, setSlip] = useState<SlipSelection | null>(null);
  const [replay, setReplay] = useState<ReplayPlayback | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [section, setSection] = useState<Section | null>(null);
  const [focus, setFocus] = useState<{ raceId: string; entrantId: string } | null>(null);
  const viewerAnchor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void preloadRaceScene().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!ready) return undefined;
    stream.start();
    return () => stream.stop();
  }, [stream, ready]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const racePromise = api<Race>(`/v1/races/${id}`).then((loadedRace) => {
          void fetchVenue(loadedRace.venueId, loadedRace.venueVersion).catch(() => undefined);
          return loadedRace;
        });
        const [loadedRace, markets] = await Promise.all([
          racePromise,
          api<Market[]>(`/v1/races/${id}/markets`).catch(() => null),
        ]);
        if (!cancelled) stream.seed(loadedRace, markets, null);
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && (error.status === 404 || error.code === 'VALIDATION_FAILED'))
          setFailure({ stream, notFound: true, error: null });
        else setFailure({ stream, notFound: false, error });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [stream, id]);

  const authed = session.status === 'authed';
  useEffect(() => {
    if (!ready || !authed) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const page = await api<Page<Bet>>(`/v1/me/bets?raceId=${id}&limit=50`);
        if (!cancelled) stream.seedBets(page.items);
      } catch {
        return;
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [stream, ready, authed, id]);

  useEffect(() => onBet((bet) => stream.upsertBet(bet)), [stream]);

  const raceStatus = state.race?.status;
  const [seenStatus, setSeenStatus] = useState(raceStatus);
  if (seenStatus !== raceStatus) {
    setSeenStatus(raceStatus);
    if (raceStatus === 'LIVE' || raceStatus === 'FINISHED') setSection(null);
  }

  const hasResults = Boolean(state.race?.entrants?.some((e) => e.result));
  useEffect(() => {
    if (raceStatus !== 'FINISHED' && raceStatus !== 'SETTLED') return undefined;
    if (hasResults) return undefined;
    const timer = setTimeout(() => {
      api<Race>(`/v1/races/${id}`)
        .then((fresh) => stream.mergeRace(fresh))
        .catch(() => undefined);
    }, 1500);
    return () => clearTimeout(timer);
  }, [raceStatus, hasResults, stream, id]);

  const race = state.race;
  const venue = useCachedVenue(race?.venueId, race?.venueVersion);
  const preCloseOpen = useBeforeDeadline(race?.bettingClosesAt, race?.status === 'OPEN');

  const otherRaceIds = useMemo(
    () => state.myBets.flatMap((bet) => bet.legs.map((leg) => leg.raceId)).filter((raceId) => raceId !== id),
    [state.myBets, id],
  );
  const otherRaces = useRaceInfos(otherRaceIds);
  const replayTick = useReplayTick(replay);
  const displayTick: RaceTick | null = replay ? replayTick : state.tick;

  const onPick = useCallback((selection: SlipSelection) => setSlip(selection), []);

  const raceId = race?.id ?? null;
  const raceTickMs = race?.tickMs ?? 250;

  const chooseFocus = useCallback(
    (entrantId: string | null) => {
      if (!raceId) return;
      setFocus(entrantId ? { raceId, entrantId } : null);
    },
    [raceId],
  );

  const watchReplay = useCallback(async () => {
    if (!raceId) return;
    setReplayLoading(true);
    try {
      const ticks = await api<RaceTick[]>(`/v1/races/${raceId}/ticks`);
      const playback = new ReplayPlayback(ticks, raceTickMs);
      setReplay(playback);
      playback.play();
      (viewerAnchor.current?.firstElementChild ?? viewerAnchor.current)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    } catch (error) {
      toast(friendlyError(error), 'error');
    } finally {
      setReplayLoading(false);
    }
  }, [raceId, raceTickMs]);

  const onWatchReplay = useCallback(() => {
    void watchReplay();
  }, [watchReplay]);

  const onExitReplay = useCallback(() => {
    setReplay((current) => {
      current?.pause();
      return null;
    });
  }, []);

  if (notFound) {
    return (
      <div className="card empty">
        <h2>Race not found</h2>
        <p>
          <Link to="/" className="link">
            Back to the race card
          </Link>
        </p>
      </div>
    );
  }
  if (!race) return loadError ? <ErrorNotice error={loadError} /> : <Loading label="Loading race…" />;

  const bettingOpen = preCloseOpen || race.status === 'LIVE';
  const finished = race.status === 'FINISHED' || race.status === 'SETTLED';
  const entrants = race.entrants ?? [];
  const winMarket = state.markets.find((m) => m.type === 'FINISH_POSITION' && m.params.position === 1);
  const racesForBets: Record<string, Race> = { ...otherRaces, [race.id]: race };
  const visibleBets = visibleRaceBets(state.myBets);
  const fallbackSection: Section = finished ? 'result' : race.status === 'LIVE' ? 'race' : 'markets';
  const activeSection = section ?? fallbackSection;
  const focusId =
    focus?.raceId === race.id && entrants.some((e) => e.entrantId === focus.entrantId) ? focus.entrantId : null;
  const sectionClass = (name: Section) => `race-section${activeSection === name ? '' : ' m-hide'}`;
  const sections: { id: Section; label: string; count?: number }[] = [
    ...(finished ? [{ id: 'result' as const, label: 'Result' }] : []),
    { id: 'markets', label: 'Markets' },
    { id: 'race', label: finished ? 'Standings' : race.status === 'LIVE' ? 'Live' : 'Field' },
    { id: 'runners', label: 'Runners' },
    { id: 'bets', label: 'My bets', count: visibleBets.length },
  ];

  return (
    <div className="race-page">
      <RaceHeader race={race} venue={venue} connection={state.connection} />
      {race.status === 'CANCELLED' && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          This race was cancelled ({race.cancelledReason ?? 'no reason given'}). All markets are void and stakes are
          refunded.
        </div>
      )}
      <div className="stage" ref={viewerAnchor}>
        <RaceViewer
          race={race}
          venue={venue}
          stream={stream}
          replay={replay}
          displayTick={displayTick}
          feed={state.feed}
          replayLoading={replayLoading}
          onWatchReplay={onWatchReplay}
          focusId={focusId}
          onFocus={chooseFocus}
          onExitReplay={onExitReplay}
        />
        <div className="race-tabs" role="tablist" aria-label="Race sections" data-testid="race-sections">
          {sections.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={activeSection === item.id}
              className={activeSection === item.id ? 'active' : ''}
              data-testid={`race-section-${item.id}`}
              onClick={() => setSection(item.id)}
            >
              {item.label}
              {item.count ? <span className="count">{item.count}</span> : null}
            </button>
          ))}
        </div>
        <div className={sectionClass('race')}>
          <Standings
            race={race}
            tick={displayTick}
            winMarket={replay || race.status !== 'LIVE' ? null : winMarket}
            focusId={focusId}
            onFocus={chooseFocus}
            title={
              replay
                ? 'Replay standings'
                : race.status === 'LIVE'
                  ? 'Live standings'
                  : finished
                    ? 'Final standings'
                    : 'Field'
            }
          />
        </div>
      </div>
      <div className="race-body">
        <main>
          <div className={sectionClass('markets')}>
            <MarketsPanel
              race={race}
              markets={state.markets}
              bettingOpen={bettingOpen}
              selected={slip}
              onPick={onPick}
            />
          </div>
          {finished && (
            <div className={sectionClass('result')}>
              <RaceResult
                raceId={race.id}
                version={state.resultVersion}
                entrants={entrants}
                onWatchReplay={onWatchReplay}
                replayLoading={replayLoading}
              />
            </div>
          )}
          <div className={sectionClass('runners')}>
            <Entrants entrants={entrants} winMarket={winMarket} />
          </div>
        </main>
        <aside>
          {slip && (
            <BetSlip
              race={race}
              markets={state.markets}
              slip={slip}
              bettingOpen={bettingOpen}
              onClose={() => setSlip(null)}
              onPlaced={(bet) => stream.upsertBet(bet)}
              onRequote={(next) => setSlip(next)}
            />
          )}
          <div className={sectionClass('bets')}>
            <ComboSlip docked />
            <Panel
              title="My bets"
              aside={
                authed && (
                  <Link to="/bets" className="small link">
                    All bets
                  </Link>
                )
              }
            >
              {!authed ? (
                <div className="small muted">Sign in to bet with your season points.</div>
              ) : visibleBets.length === 0 ? (
                <div className="small muted">No bets on this race yet. Pick a price to get started.</div>
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {visibleBets.map((bet) => (
                    <BetCard
                      key={bet.id}
                      bet={bet}
                      races={racesForBets}
                      focusRaceId={race.id}
                      live={state.cashouts[bet.id]}
                      cashout="live"
                    />
                  ))}
                </div>
              )}
            </Panel>
          </div>
          <div className={sectionClass('race')}>
            <RaceFeed race={race} feed={state.feed} />
          </div>
        </aside>
      </div>
    </div>
  );
}
