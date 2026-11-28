import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BetCard } from '../components/BetCard';
import { ErrorNotice, Loading } from '../components/ui';
import { api, ApiError, useSession } from '../lib/api';
import { onBet, toast } from '../lib/app';
import { friendlyError } from '../lib/errors';
import { useAsync, useNow } from '../lib/hooks';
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
import { RaceViewer, useReplayTick } from '../race/RaceViewer';
import { RaceFeed, Standings } from '../race/Standings';
import { RaceStream } from '../race/stream';

type Section = 'markets' | 'race' | 'result' | 'runners' | 'bets';

export function RacePage({ id }: { id: string }) {
  const session = useSession();
  const ready = session.status !== 'loading';
  const userKey = session.user?.userId ?? 'anon';
  const [owned, setOwned] = useState(() => ({ userKey, stream: new RaceStream(id) }));
  if (owned.userKey !== userKey) setOwned({ userKey, stream: new RaceStream(id) });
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
  const now = useNow(1000);

  useEffect(() => {
    if (!ready) return undefined;
    stream.start();
    return () => stream.stop();
  }, [stream, ready]);

  const authed = session.status === 'authed';
  useEffect(() => {
    if (!ready) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const [race, markets, bets] = await Promise.all([
          api<Race>(`/v1/races/${id}`),
          api<Market[]>(`/v1/races/${id}/markets`).catch(() => null),
          authed
            ? api<Page<Bet>>(`/v1/me/bets?raceId=${id}&limit=50`)
                .then((p) => p.items)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!cancelled) stream.seed(race, markets, bets);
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
  }, [stream, ready, id, authed]);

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
  const venue = useAsync<Venue | null>(
    () => (race ? api<Venue>(`/v1/venues/${race.venueId}?version=${race.venueVersion}`) : Promise.resolve(null)),
    [race?.venueId, race?.venueVersion],
  );

  const otherRaceIds = state.myBets
    .flatMap((bet) => bet.legs.map((leg) => leg.raceId))
    .filter((raceId) => raceId !== id);
  const otherRaces = useRaceInfos(otherRaceIds);
  const replayTick = useReplayTick(replay);
  const displayTick: RaceTick | null = replay ? replayTick : state.tick;

  const onPick = useCallback((selection: SlipSelection) => setSlip(selection), []);

  const watchReplay = async () => {
    if (!race) return;
    setReplayLoading(true);
    try {
      const ticks = await api<RaceTick[]>(`/v1/races/${race.id}/ticks`);
      const playback = new ReplayPlayback(ticks, race.tickMs);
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
  };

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

  const bettingOpen = (race.status === 'OPEN' && now < Date.parse(race.bettingClosesAt)) || race.status === 'LIVE';
  const finished = race.status === 'FINISHED' || race.status === 'SETTLED';
  const entrants = race.entrants ?? [];
  const winMarket = state.markets.find((m) => m.type === 'FINISH_POSITION' && m.params.position === 1);
  const racesForBets: Record<string, Race> = { ...otherRaces, [race.id]: race };
  const visibleBets = visibleRaceBets(state.myBets);
  const replayAvailable = finished;
  const fallbackSection: Section = finished ? 'result' : race.status === 'LIVE' ? 'race' : 'markets';
  const activeSection = section ?? fallbackSection;
  const focusId =
    focus?.raceId === race.id && (race.entrants ?? []).some((e) => e.entrantId === focus.entrantId)
      ? focus.entrantId
      : null;
  const chooseFocus = (entrantId: string | null) => setFocus(entrantId ? { raceId: race.id, entrantId } : null);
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
      <RaceHeader race={race} venue={venue.data} connection={state.connection} now={now} />
      {race.status === 'CANCELLED' && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          This race was cancelled ({race.cancelledReason ?? 'no reason given'}). All markets are void and stakes are
          refunded.
        </div>
      )}
      <div className="stage" ref={viewerAnchor}>
        <RaceViewer
          race={race}
          venue={venue.data}
          stream={stream}
          replay={replay}
          displayTick={displayTick}
          feed={state.feed}
          now={now}
          replayAvailable={replayAvailable}
          replayLoading={replayLoading}
          onWatchReplay={() => void watchReplay()}
          focusId={focusId}
          onFocus={chooseFocus}
          onExitReplay={() => {
            replay?.pause();
            setReplay(null);
          }}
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
                onWatchReplay={() => void watchReplay()}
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
            <section className="card">
              <div className="card-head">
                <h2>My bets</h2>
                {session.status === 'authed' && (
                  <Link to="/bets" className="small link">
                    All bets
                  </Link>
                )}
              </div>
              {session.status !== 'authed' ? (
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
            </section>
          </div>
          <div className={sectionClass('race')}>
            <RaceFeed race={race} feed={state.feed} />
          </div>
        </aside>
      </div>
    </div>
  );
}
