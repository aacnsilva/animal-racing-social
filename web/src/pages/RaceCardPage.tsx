import { useEffect } from 'react';
import { Empty, ErrorNotice, Loading, PagedList, PageHead, RaceStatus, StatTile, Tabs } from '../components/ui';
import { api, qs } from '../lib/api';
import {
  CLASS_LABEL,
  fmtCountdown,
  fmtDateTime,
  fmtTime,
  SPECIES_HABITAT,
  SPECIES_ICON,
  titleCase,
} from '../lib/format';
import { useAsync, useNow, usePaged } from '../lib/hooks';
import { Link, setQuery, useLocation } from '../lib/router';
import type { Page, Race } from '../lib/types';

function Filters({ species, raceClass }: { species: string; raceClass: string }) {
  return (
    <div className="filters">
      <Tabs
        label="Species"
        options={[
          ['', 'All species'],
          ['HORSE', '🐎 Horses'],
          ['GIRAFFE', '🦒 Giraffes'],
          ['SHARK', '🦈 Sharks'],
          ['OCTOPUS', '🐙 Octopuses'],
        ]}
        value={species}
        onChange={(value) => setQuery({ species: value || null })}
      />
      <Tabs
        label="Class"
        options={[
          ['', 'All classes'],
          ['SPRINT', 'Sprint'],
          ['STANDARD', 'Standard'],
          ['ENDURANCE', 'Endurance'],
        ]}
        value={raceClass}
        onChange={(value) => setQuery({ class: value || null })}
      />
    </div>
  );
}

export function RaceRow({ race, now }: { race: Race; now: number }) {
  const startsIn = Date.parse(race.startAt) - now;
  const closesIn = Date.parse(race.bettingClosesAt) - now;
  const finished = race.status === 'FINISHED' || race.status === 'SETTLED';
  let when: string;
  let sub: string;
  if (race.status === 'LIVE') {
    when = race.currentLap ? `Lap ${Math.min(race.currentLap, race.laps)}/${race.laps}` : 'Running';
    sub = 'Watch live';
  } else if (finished) {
    when = race.winner?.name ?? 'Result';
    sub = race.winner ? 'Winner' : fmtDateTime(race.finishedAt);
  } else if (race.status === 'CANCELLED') {
    when = 'Void';
    sub = race.cancelledReason ?? '';
  } else {
    when = startsIn > 0 ? fmtCountdown(startsIn) : 'Due off';
    sub =
      race.status === 'OPEN' && closesIn > 0
        ? `bets close in ${fmtCountdown(closesIn)}`
        : race.status === 'LOCKED'
          ? 'betting closed'
          : 'opening soon';
  }
  return (
    <Link
      to={`/races/${race.id}`}
      className={`race-row${race.status === 'LIVE' ? ' live' : ''}`}
      data-testid="race-card-item"
      data-race-id={race.id}
      data-surface={race.surface}
      data-habitat={SPECIES_HABITAT[race.species]}
    >
      <span className="time">{fmtTime(race.startAt)}</span>
      <span>
        <RaceStatus status={race.status} />
      </span>
      <span style={{ minWidth: 0 }}>
        <span className="venue" style={{ display: 'block' }}>
          {SPECIES_ICON[race.species]} {race.venueName}
        </span>
        <span className="meta">
          {CLASS_LABEL[race.class]} · {race.laps} laps · {titleCase(race.surface)}
        </span>
      </span>
      <span className="meta">
        {race.entrantCount} runners · {titleCase(race.species)}s
      </span>
      <span className="when">
        <span style={{ display: 'block' }}>{when}</span>
        <span className="meta" style={{ fontWeight: 600 }}>
          {sub}
        </span>
      </span>
      <span className="arrow">›</span>
    </Link>
  );
}

const HERO_WINDOW_MS = 15 * 60_000;

function NextRaceHero({ races, now }: { races: Race[]; now: number }) {
  const live = races.filter((r) => r.status === 'LIVE');
  const next = races.find((r) => (r.status === 'OPEN' || r.status === 'SCHEDULED') && Date.parse(r.startAt) > now);
  const featured = live[0] ?? next;
  if (!featured) return null;
  const isLive = featured.status === 'LIVE';
  const startsIn = Date.parse(featured.startAt) - now;
  const lap = Math.min(featured.currentLap ?? 1, featured.laps);
  const progress = isLive
    ? Math.max(0.04, Math.min(1, lap / featured.laps))
    : Math.max(0, Math.min(1, 1 - startsIn / HERO_WINDOW_MS));
  const upNext = races
    .filter((r) => r.id !== featured.id && r.status !== 'LIVE' && Date.parse(r.startAt) > now)
    .slice(0, 3);
  return (
    <div className="hero">
      <Link
        to={`/races/${featured.id}`}
        className={`hero-card${isLive ? ' live' : ''}`}
        data-surface={featured.surface}
        data-habitat={SPECIES_HABITAT[featured.species]}
      >
        <span className="hero-watermark" aria-hidden>
          {SPECIES_ICON[featured.species]}
        </span>
        <div className="hero-top">
          <span className={`hero-flag${isLive ? ' live' : ''}`}>{isLive ? 'Live now' : 'Next off'}</span>
          <span className="hero-off">Off {fmtTime(featured.startAt)}</span>
        </div>
        <h1 className="hero-venue">{featured.venueName}</h1>
        <div className="row wrap hero-chips">
          <RaceStatus status={featured.status} testId={false} />
          <span className="chip">
            {SPECIES_ICON[featured.species]} {titleCase(featured.species)}s
          </span>
          <span className="chip">{CLASS_LABEL[featured.class]}</span>
          <span className="chip">{featured.laps} laps</span>
          <span className="chip surface-chip">{titleCase(featured.surface)}</span>
        </div>
        <div className="hero-clock">
          <span className="hero-clock-label">{isLive ? 'Racing' : 'Off in'}</span>
          <span className="big">{isLive ? `Lap ${lap}/${featured.laps}` : fmtCountdown(startsIn)}</span>
        </div>
        <span className="hero-progress" aria-hidden>
          <i style={{ width: `${(progress * 100).toFixed(1)}%` }} />
        </span>
        <div className="hero-foot">
          <span className="small muted">
            {isLive
              ? 'The 3D view and in-running markets are live.'
              : `${featured.entrantCount} runners · prices are live`}
          </span>
          <span className="hero-cta">{isLive ? 'Watch live' : 'Runners & prices'} →</span>
        </div>
      </Link>
      <div className="hero-side">
        <div className="hero-stats">
          <StatTile label="Live now" value={live.length} />
          <StatTile label="On the card" value={races.filter((r) => r.status !== 'LIVE').length} />
        </div>
        {upNext.length > 0 && (
          <div className="up-next">
            <div className="up-next-title">Up next</div>
            {upNext.map((race) => (
              <Link key={race.id} to={`/races/${race.id}`} className="up-next-row" data-surface={race.surface}>
                <span className="up-next-time">{fmtTime(race.startAt)}</span>
                <span className="up-next-venue">
                  {SPECIES_ICON[race.species]} {race.venueName}
                </span>
                <span className="up-next-in">{fmtCountdown(Date.parse(race.startAt) - now)}</span>
              </Link>
            ))}
          </div>
        )}
        <div className="points-note">
          <b>Points only.</b> Fictional points, seasons and leaderboards. No real money, ever.
        </div>
      </div>
    </div>
  );
}

function Upcoming({ species, raceClass }: { species: string; raceClass: string }) {
  const now = useNow(1000);
  const schedule = useAsync(
    () => api<Page<Race>>(`/v1/schedule${qs({ species, class: raceClass, limit: 100 })}`),
    [species, raceClass],
  );
  useEffect(() => {
    const id = setInterval(schedule.reload, 15_000);
    return () => clearInterval(id);
  }, [schedule.reload]);
  const races = schedule.data?.items ?? [];
  return (
    <>
      {!species && !raceClass && <NextRaceHero races={races} now={now} />}
      <Filters species={species} raceClass={raceClass} />
      {schedule.error ? <ErrorNotice error={schedule.error} onRetry={schedule.reload} /> : null}
      {!schedule.data && schedule.loading ? (
        <Loading label="Loading the race card…" />
      ) : races.length === 0 ? (
        <Empty>
          No races on the card right now. The scheduler books races up to 24 hours ahead; check back in a minute.
        </Empty>
      ) : (
        <div className="race-list">
          {races.map((race) => (
            <RaceRow key={race.id} race={race} now={now} />
          ))}
        </div>
      )}
    </>
  );
}

function Results({ species, raceClass }: { species: string; raceClass: string }) {
  const now = useNow(30_000);
  const paged = usePaged(
    (cursor) => api<Page<Race>>(`/v1/races${qs({ status: 'FINISHED', species, cursor, limit: 30 })}`),
    [species],
  );
  const items = raceClass ? paged.items.filter((race) => race.class === raceClass) : paged.items;
  return (
    <>
      <Filters species={species} raceClass={raceClass} />
      <PagedList paged={{ ...paged, items }} empty="No finished races yet." loadingLabel="Loading results…">
        {(races) => (
          <div className="race-list">
            {races.map((race) => (
              <RaceRow key={race.id} race={race} now={now} />
            ))}
          </div>
        )}
      </PagedList>
    </>
  );
}

export function RaceCardPage({ view }: { view: 'upcoming' | 'results' }) {
  const { query } = useLocation();
  const species = query.get('species') ?? '';
  const raceClass = query.get('class') ?? '';
  const search = query.toString();
  return (
    <div>
      <PageHead
        eyebrow="Race card"
        title={view === 'upcoming' ? 'Today at the track' : 'Results'}
        text="Horses and giraffes on land, sharks and octopuses in the water: six races an hour. Every race is simulated and sealed before the first bet."
      >
        <div className="tabs">
          <Link to={`/${search ? `?${search}` : ''}`} className={view === 'upcoming' ? 'active' : ''}>
            Upcoming
          </Link>
          <Link to={`/results${search ? `?${search}` : ''}`} className={view === 'results' ? 'active' : ''}>
            Results
          </Link>
        </div>
      </PageHead>
      {view === 'upcoming' && (
        <Link to="/play" className="gp-promo" data-testid="gp-promo" style={{ marginBottom: 14 }}>
          <span className="emoji" aria-hidden>
            🏁
          </span>
          <span className="copy">
            <b>Animal Grand Prix</b>
            <span>Take the reins yourself: race solo or against friends.</span>
          </span>
          <span className="go">Play now ›</span>
        </Link>
      )}
      {view === 'upcoming' ? (
        <Upcoming species={species} raceClass={raceClass} />
      ) : (
        <Results species={species} raceClass={raceClass} />
      )}
    </div>
  );
}
