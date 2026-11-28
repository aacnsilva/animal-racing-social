import { AgingChart } from '../components/charts';
import { ErrorNotice, Form, Loading, PagedList, PageHead, Panel, StatBars, StatTile, Tabs } from '../components/ui';
import { api, qs } from '../lib/api';
import {
  CLASS_LABEL,
  fmtDateTime,
  fmtRelative,
  fmtStat,
  SPECIES_ICON,
  STAT_KEYS,
  TEMPERAMENT_LABEL,
  titleCase,
} from '../lib/format';
import { useAsync, usePaged } from '../lib/hooks';
import { Link, setQuery, useLocation } from '../lib/router';
import type { Animal, AnimalHistoryItem, AnimalSummary, Page } from '../lib/types';

const age = (weeks: number) => `${Math.floor(weeks / 52)}y ${weeks % 52}w`;

function pct(part: number, whole: number): string {
  return whole ? `${Math.round((part / whole) * 100)}%` : '—';
}

function AnimalCard({ animal }: { animal: AnimalSummary }) {
  return (
    <Link
      to={`/animals/${animal.id}`}
      className="card animal-card"
      data-testid="animal-card"
      data-animal-id={animal.id}
    >
      <div className="animal-head">
        <span className="animal-icon">{SPECIES_ICON[animal.species]}</span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{animal.name}</h3>
          <div className="tiny muted">
            {titleCase(animal.lifeStage)} · {age(animal.ageWeeks)} · {TEMPERAMENT_LABEL[animal.temperament]}
          </div>
        </div>
        {animal.status === 'RETIRED' ? (
          <span className="chip grey">Retired</span>
        ) : animal.restingUntil ? (
          <span className="chip blue">Resting</span>
        ) : null}
      </div>
      <StatBars stats={animal.current} />
      <div className="row">
        <Form last5={animal.form.last5} />
        <span className="spacer" />
        <span className="tiny muted">
          {animal.form.wins}W · {animal.form.podiums}P · {animal.form.races} runs
        </span>
      </div>
    </Link>
  );
}

export function AnimalsPage() {
  const { query } = useLocation();
  const species = query.get('species') ?? '';
  const status = query.get('status') ?? 'ACTIVE';
  const paged = usePaged(
    (cursor) =>
      api<Page<AnimalSummary>>(
        `/v1/animals${qs({ species, status: status === 'ALL' ? null : status, cursor, limit: 30 })}`,
      ),
    [species, status],
  );
  return (
    <div>
      <PageHead
        eyebrow="The stable"
        title="Animals"
        text="Every stat is public. Animals age one week per real day, peak in their prime and retire after five seasons."
      />
      <div className="filters">
        <Tabs
          options={[
            ['', 'All'],
            ['HORSE', '🐎 Horses'],
            ['GIRAFFE', '🦒 Giraffes'],
            ['SHARK', '🦈 Sharks'],
            ['OCTOPUS', '🐙 Octopuses'],
          ]}
          value={species}
          onChange={(value) => setQuery({ species: value || null })}
        />
        <Tabs
          options={[
            ['ACTIVE', 'Active'],
            ['RETIRED', 'Retired'],
            ['ALL', 'Everyone'],
          ]}
          value={status}
          onChange={(value) => setQuery({ status: value === 'ACTIVE' ? null : value })}
        />
      </div>
      <PagedList paged={paged} empty="No animals match.">
        {(items) => (
          <div className="cards">
            {items.map((animal) => (
              <AnimalCard key={animal.id} animal={animal} />
            ))}
          </div>
        )}
      </PagedList>
    </div>
  );
}

export function AnimalPage({ id }: { id: string }) {
  const animal = useAsync(() => api<Animal>(`/v1/animals/${id}`), [id]);
  const history = usePaged(
    (cursor) => api<Page<AnimalHistoryItem>>(`/v1/animals/${id}/history${qs({ cursor, limit: 20 })}`),
    [id],
  );
  if (animal.error) return <ErrorNotice error={animal.error} onRetry={animal.reload} />;
  if (!animal.data) return <Loading />;
  const a = animal.data;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <PageHead
        flush
        eyebrow={
          <>
            <Link to="/animals">Animals</Link> · {titleCase(a.species)}
          </>
        }
        title={
          <>
            <span className="animal-icon">{SPECIES_ICON[a.species]}</span> {a.name}
          </>
        }
        text={
          <>
            {titleCase(a.lifeStage)} · {age(a.ageWeeks)} old · career day {a.careerDay} ·{' '}
            {TEMPERAMENT_LABEL[a.temperament]}
            {a.status === 'RETIRED'
              ? ` · retired ${fmtDateTime(a.retiredAt)}${a.retireReason ? ` (${titleCase(a.retireReason)})` : ''}`
              : ''}
            {a.restingUntil ? ` · resting until ${fmtDateTime(a.restingUntil)}` : ''}
          </>
        }
      />
      <div className="tiles">
        <StatTile label="Runs" value={a.form.races} />
        <StatTile label="Wins" value={a.form.wins} note={`${pct(a.form.wins, a.form.races)} strike rate`} />
        <StatTile label="Podiums" value={a.form.podiums} note={`${pct(a.form.podiums, a.form.races)} top three`} />
        <StatTile label="Form">
          <div style={{ marginTop: 8 }}>
            <Form last5={a.form.last5} />
          </div>
        </StatTile>
      </div>
      <div className="grid-2">
        <Panel title="Stats" note="current · base on hover">
          <StatBars stats={a.current} compare={a.base} />
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table className="table">
              <thead>
                <tr>
                  <th aria-label="Stat" />
                  <th className="right">Current</th>
                  <th className="right">Base</th>
                </tr>
              </thead>
              <tbody>
                {STAT_KEYS.map((k) => (
                  <tr key={k}>
                    <td className="muted">{titleCase(k)}</td>
                    <td className="right num">{fmtStat(k, a.current[k])}</td>
                    <td className="right num muted">{fmtStat(k, a.base[k])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <Panel title="Aging curve" note="condition vs base stats">
          <AgingChart animal={a} />
        </Panel>
      </div>
      <Panel title="Venue form" note="course specialists win more at home">
        {a.venueForm.length === 0 ? (
          <div className="small muted">No runs recorded at any venue yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Venue</th>
                  <th className="right">Runs</th>
                  <th className="right">Wins</th>
                  <th className="right">Podiums</th>
                  <th className="right">Win %</th>
                </tr>
              </thead>
              <tbody>
                {a.venueForm.map((form) => (
                  <tr key={form.venueId}>
                    <td>
                      <Link to={`/venues/${form.venueId}`} className="link">
                        {form.venueName}
                      </Link>
                    </td>
                    <td className="right num">{form.races}</td>
                    <td className="right num">{form.wins}</td>
                    <td className="right num">{form.podiums}</td>
                    <td className="right num">{pct(form.wins, form.races)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <section className="card flush">
        <div className="card-head" style={{ padding: '14px 16px 0' }}>
          <h2>Race history</h2>
        </div>
        <PagedList paged={history} empty="No finished races yet.">
          {(items) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Venue</th>
                    <th>Class</th>
                    <th className="right">Pos</th>
                    <th className="right">Time</th>
                    <th className="right hide-sm">Laps led</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.raceId}>
                      <td className="small">
                        <Link to={`/races/${item.raceId}`} className="link">
                          {fmtRelative(item.finishedAt)}
                        </Link>
                      </td>
                      <td>{item.venueName}</td>
                      <td>
                        <span className="chip">{CLASS_LABEL[item.class]}</span>
                      </td>
                      <td className="right num">
                        {item.resultStatus && item.resultStatus !== 'FINISHED' ? (
                          <span className="chip red">
                            {item.resultStatus === 'DISQUALIFIED'
                              ? 'DQ'
                              : item.resultStatus === 'NON_RUNNER'
                                ? 'NR'
                                : item.resultStatus}
                          </span>
                        ) : (
                          <>
                            <b>{item.position ?? '—'}</b>
                            <span className="muted">/{item.fieldSize}</span>
                          </>
                        )}
                      </td>
                      <td className="right num">{item.timeSec !== null ? `${item.timeSec.toFixed(2)}s` : '—'}</td>
                      <td className="right num hide-sm">{item.lapsLed.length ? item.lapsLed.join(', ') : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      </section>
    </div>
  );
}
