import { useCallback, useEffect, useEffectEvent, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Empty, ErrorNotice, Field, Loading, Notice, PageHead, Pager, SignInPrompt, Tabs } from '../components/ui';
import { api, ApiError, qs, useSession } from '../lib/api';
import { toast } from '../lib/app';
import { friendlyError } from '../lib/errors';
import { CLASS_LABEL, fmtDateTime, fmtPoints, fmtSigned, fmtTime, pickOption, SPECIES_HABITAT } from '../lib/format';
import { useAsync, usePaged } from '../lib/hooks';
import { Link, setQuery, useLocation } from '../lib/router';
import type { LedgerEntry, Page, Race, RaceClass, Season, Species, User, Venue } from '../lib/types';

type Result = { kind: 'success' | 'error'; text: string; code?: string } | null;

function ResultNotice({ result, testId }: { result: Result; testId?: string }) {
  if (!result) return null;
  return (
    <Notice tone={`small ${result.kind}`} code={result.code} testId={testId}>
      {result.text}
    </Notice>
  );
}

const fail = (error: unknown): Result =>
  error instanceof RangeError
    ? { kind: 'error', text: 'Pick valid start and end dates.' }
    : { kind: 'error', text: friendlyError(error), code: error instanceof ApiError ? error.code : undefined };

function useAction() {
  const [result, setResult] = useState<Result>(null);
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<string | void>) => {
    setBusy(true);
    setResult(null);
    try {
      const text = await action();
      if (text) setResult({ kind: 'success', text });
    } catch (error) {
      setResult(fail(error));
    } finally {
      setBusy(false);
    }
  };
  return { result, setResult, busy, run };
}

function Card({ title, children, hint }: { title: string; children: ReactNode; hint?: string }) {
  return (
    <section className="card stack">
      <div>
        <h2>{title}</h2>
        {hint && (
          <div className="small muted" style={{ marginTop: 4 }}>
            {hint}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

function Input({
  label,
  onValue,
  className = 'input',
  ...props
}: { label: string; onValue: (value: string) => void } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <Field label={label}>
      <input className={className} onChange={(e) => onValue(e.target.value)} {...props} />
    </Field>
  );
}

function Table<T>({
  rows,
  empty,
  head,
  maxHeight,
  children,
}: {
  rows: T[] | null | undefined;
  empty?: ReactNode;
  head?: ReactNode;
  maxHeight?: number;
  children: (row: T) => ReactNode;
}) {
  if (!rows) return <Loading />;
  if (!rows.length && empty) return typeof empty === 'string' ? <div className="small muted">{empty}</div> : empty;
  return (
    <div className="table-wrap" style={maxHeight ? { maxHeight } : undefined}>
      <table className="table">
        {head && (
          <thead>
            <tr>{head}</tr>
          </thead>
        )}
        <tbody>{rows.map(children)}</tbody>
      </table>
    </div>
  );
}

const SPECIES_OPTIONS: readonly Species[] = ['HORSE', 'GIRAFFE', 'SHARK', 'OCTOPUS'];
const RACE_CLASS_OPTIONS: readonly RaceClass[] = ['SPRINT', 'STANDARD', 'ENDURANCE'];
const AUTO_FILL = { gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))' };

function fieldOf(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  return Object.fromEntries(Object.entries(value))[key];
}

function reasonBody(reason: string) {
  return reason.trim() ? { reason: reason.trim() } : {};
}

function ScheduleRace() {
  const [species, setSpecies] = useState<Species>('HORSE');
  const [raceClass, setRaceClass] = useState<RaceClass>('SPRINT');
  const [minutes, setMinutes] = useState('2');
  const [venueId, setVenueId] = useState('');
  const [fieldSize, setFieldSize] = useState('');
  const [raceId, setRaceId] = useState<string | null>(null);
  const { result, busy, run } = useAction();
  const venues = useAsync(() => api<Venue[]>(`/v1/venues${qs({ class: raceClass })}`), [raceClass]);

  const submit = () => {
    setRaceId(null);
    return run(async () => {
      const requested = Number(minutes);
      const seconds = Math.max(70, Number.isFinite(requested) ? requested * 60 : 120);
      const startAt = new Date(Date.now() + seconds * 1000).toISOString();
      const response = await api<{ raceId: string }>('/v1/admin/races', {
        method: 'POST',
        body: {
          startAt,
          species,
          class: raceClass,
          venueId: venueId || undefined,
          fieldSize: fieldSize ? Number(fieldSize) : undefined,
        },
      });
      setRaceId(response.raceId);
      return `Scheduled for ${fmtTime(startAt)}${seconds !== requested * 60 ? ' (moved to the earliest allowed start)' : ''}. It appears on the card once its script is sealed.`;
    });
  };

  return (
    <Card
      title="Schedule a one-off race"
      hint="Starts must be at least 65 seconds ahead. The engine plans laps and seals the script asynchronously."
    >
      <div className="form-grid">
        <Field label="Species">
          <select
            className="select"
            data-testid="admin-race-species"
            value={species}
            onChange={(e) => {
              setSpecies(pickOption(SPECIES_OPTIONS, e.target.value, 'HORSE'));
              setVenueId('');
            }}
          >
            <option value="HORSE">Horse</option>
            <option value="GIRAFFE">Giraffe</option>
            <option value="SHARK">Shark</option>
            <option value="OCTOPUS">Octopus</option>
          </select>
        </Field>
        <Field label="Class">
          <select
            className="select"
            data-testid="admin-race-class"
            value={raceClass}
            onChange={(e) => {
              setRaceClass(pickOption(RACE_CLASS_OPTIONS, e.target.value, 'SPRINT'));
              setVenueId('');
            }}
          >
            {RACE_CLASS_OPTIONS.map((c) => (
              <option key={c} value={c}>
                {CLASS_LABEL[c]}
              </option>
            ))}
          </select>
        </Field>
        <Input
          label="Minutes from now"
          data-testid="admin-race-minutes"
          type="number"
          min="1.1"
          step="0.5"
          value={minutes}
          onValue={setMinutes}
        />
        <Field label="Venue (optional)">
          <select
            className="select"
            value={venueId}
            onChange={(e) => setVenueId(e.target.value)}
            data-testid="admin-race-venue"
          >
            <option value="">Random</option>
            {(venues.data ?? [])
              .filter((venue) => venue.habitat === SPECIES_HABITAT[species])
              .map((venue) => (
                <option key={venue.id} value={venue.id}>
                  {venue.name}
                </option>
              ))}
          </select>
        </Field>
        <Field label="Field size">
          <select
            className="select"
            value={fieldSize}
            onChange={(e) => setFieldSize(e.target.value)}
            data-testid="admin-race-field-size"
          >
            <option value="">Default</option>
            {[6, 7, 8, 9, 10].map((n) => (
              <option key={n} value={n}>
                {n} runners
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="row wrap">
        <button
          className="btn primary"
          data-testid="admin-schedule-submit"
          onClick={() => void submit()}
          disabled={busy}
        >
          Schedule race
        </button>
        {raceId && (
          <span className="small">
            Race id{' '}
            <Link to={`/races/${raceId}`} className="link mono" data-testid="admin-scheduled-race-id">
              {raceId}
            </Link>
          </span>
        )}
      </div>
      <ResultNotice result={result} />
    </Card>
  );
}

function CancelRace() {
  const [raceId, setRaceId] = useState('');
  const [reason, setReason] = useState('');
  const { result, busy, run } = useAction();
  const submit = () =>
    run(async () => {
      await api(`/v1/admin/races/${encodeURIComponent(raceId.trim())}/cancel`, {
        method: 'POST',
        body: reasonBody(reason),
      });
      return `Cancellation requested for race ${raceId.trim()}. Markets will be voided and stakes refunded.`;
    });
  return (
    <Card title="Cancel a race" hint="Voids every market and refunds all bets.">
      <div className="form-grid" style={AUTO_FILL}>
        <Input
          label="Race id"
          className="input mono"
          data-testid="admin-cancel-race-id"
          value={raceId}
          onValue={setRaceId}
        />
        <Input label="Reason" value={reason} placeholder="ADMIN" onValue={setReason} />
      </div>
      <div>
        <button
          className="btn danger"
          data-testid="admin-cancel-submit"
          onClick={() => void submit()}
          disabled={busy || !raceId.trim()}
        >
          Cancel race
        </button>
      </div>
      <ResultNotice result={result} testId="admin-cancel-message" />
    </Card>
  );
}

function UpcomingRaces() {
  const schedule = useAsync(() => api<Page<Race>>('/v1/schedule?limit=50'), []);
  return (
    <Card title="On the card">
      {schedule.error ? <ErrorNotice error={schedule.error} onRetry={schedule.reload} /> : null}
      <Table rows={schedule.data?.items} empty="Nothing scheduled." maxHeight={320}>
        {(race) => (
          <tr key={race.id}>
            <td className="num">{fmtTime(race.startAt)}</td>
            <td>
              <Link to={`/races/${race.id}`} className="link">
                {race.venueName}
              </Link>
              <div className="tiny muted mono">{race.id}</div>
            </td>
            <td>
              <span className={`status status-${race.status}`}>{race.status}</span>
            </td>
          </tr>
        )}
      </Table>
      <div>
        <button className="btn small" onClick={schedule.reload}>
          Refresh
        </button>
      </div>
    </Card>
  );
}

const MARKET_ACTIONS = [
  { action: 'suspend', label: 'Suspend', className: 'btn' },
  { action: 'resume', label: 'Resume', className: 'btn' },
  { action: 'void', label: 'Void', className: 'btn danger' },
] as const;

function MarketControl() {
  const [marketId, setMarketId] = useState('');
  const [reason, setReason] = useState('');
  const { result, run } = useAction();
  const act = (action: string) =>
    run(async () => {
      await api(`/v1/admin/markets/${encodeURIComponent(marketId.trim())}/${action}`, {
        method: 'POST',
        body: reasonBody(reason),
      });
      return `${action} requested for market ${marketId.trim()}.`;
    });
  return (
    <Card title="Market controls" hint="Find market ids on a race page (each market card carries its id).">
      <div className="form-grid" style={AUTO_FILL}>
        <Input
          label="Market id"
          className="input mono"
          data-testid="admin-market-id"
          value={marketId}
          onValue={setMarketId}
        />
        <Input label="Reason" value={reason} placeholder="MANUAL" onValue={setReason} />
      </div>
      <div className="row wrap">
        {MARKET_ACTIONS.map(({ action, label, className }) => (
          <button
            key={action}
            className={className}
            data-testid={`admin-market-${action}`}
            disabled={!marketId.trim()}
            onClick={() => void act(action)}
          >
            {label}
          </button>
        ))}
      </div>
      <ResultNotice result={result} testId="admin-market-message" />
    </Card>
  );
}

const identity = (value: unknown) => value;

function JsonEditor({
  title,
  hint,
  load,
  save,
  transform = identity,
}: {
  title: string;
  hint: string;
  load: () => Promise<unknown>;
  save: (value: unknown) => Promise<unknown>;
  transform?: (value: unknown) => unknown;
}) {
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState<unknown>(null);
  const { result, setResult, busy, run } = useAction();
  const apply = (value: unknown) => {
    setLoaded(value);
    setText(JSON.stringify(transform(value), null, 2));
  };
  const applyInitial = useEffectEvent(apply);
  useEffect(() => {
    let cancelled = false;
    const execute = async () => {
      try {
        const value = await load();
        if (!cancelled) applyInitial(value);
      } catch (error) {
        if (!cancelled) setResult(fail(error));
      }
    };
    void execute();
    return () => {
      cancelled = true;
    };
  }, [load, setResult]);
  const submit = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      setResult({ kind: 'error', text: `Invalid JSON: ${error instanceof Error ? error.message : 'parse failed'}` });
      return;
    }
    void run(async () => {
      apply(await save(parsed));
      return 'Saved as a new version.';
    });
  };
  const version = fieldOf(loaded, 'version');
  return (
    <Card title={title} hint={hint}>
      {typeof version === 'number' && <span className="chip">version {version}</span>}
      <textarea className="textarea" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      <div className="row">
        <button className="btn primary" onClick={submit} disabled={busy}>
          Save new version
        </button>
        <button className="btn ghost" onClick={() => void run(async () => apply(await load()))}>
          Reload
        </button>
      </div>
      <ResultNotice result={result} />
    </Card>
  );
}

const programmeLoad = () => api<unknown>('/v1/admin/programme');
const programmeSave = (value: unknown) => api<unknown>('/v1/admin/programme', { method: 'PUT', body: value });
const stripProgramme = (value: unknown) => {
  if (!value || typeof value !== 'object') return value;
  const { racesPerHour, classMix, speciesRotation, horizonHours, recoveryMinutes }: Record<string, unknown> =
    Object.fromEntries(Object.entries(value));
  return { racesPerHour, classMix, speciesRotation, horizonHours, recoveryMinutes };
};

function Templates() {
  const [raceClass, setRaceClass] = useState<RaceClass>('STANDARD');
  const load = useCallback(() => api<unknown>(`/v1/admin/market-templates/${raceClass}`), [raceClass]);
  return (
    <div className="stack">
      <Tabs
        options={RACE_CLASS_OPTIONS.map((c) => [c, CLASS_LABEL[c]] as const)}
        value={raceClass}
        onChange={setRaceClass}
      />
      <JsonEditor
        key={raceClass}
        title={`Market template · ${CLASS_LABEL[raceClass]}`}
        hint="Edit the markets array. Changes apply to races scheduled afterwards."
        load={load}
        save={(value) =>
          api<unknown>(`/v1/admin/market-templates/${raceClass}`, {
            method: 'PUT',
            body: { markets: fieldOf(value, 'markets') ?? value },
          })
        }
        transform={(value) => ({ markets: fieldOf(value, 'markets') ?? [] })}
      />
    </div>
  );
}

const SEASON_FIELDS = [
  { key: 'startsAt', label: 'Starts', type: 'datetime-local' },
  { key: 'endsAt', label: 'Ends', type: 'datetime-local' },
  { key: 'startingGrant', label: 'Starting grant', type: 'number' },
  { key: 'dailyGrant', label: 'Daily grant', type: 'number' },
  { key: 'lifesaverGrant', label: 'Lifesaver grant', type: 'number' },
] as const;

function Seasons() {
  const seasons = useAsync(() => api<Season[]>('/v1/admin/seasons'), []);
  const [form, setForm] = useState({
    name: '',
    startsAt: '',
    endsAt: '',
    startingGrant: '1000',
    dailyGrant: '50',
    lifesaverGrant: '500',
  });
  const { result, run } = useAction();
  const create = () =>
    run(async () => {
      await api<Season>('/v1/admin/seasons', {
        method: 'POST',
        body: {
          name: form.name,
          startsAt: new Date(form.startsAt).toISOString(),
          endsAt: new Date(form.endsAt).toISOString(),
          startingGrant: Number(form.startingGrant),
          dailyGrant: Number(form.dailyGrant),
          lifesaverGrant: Number(form.lifesaverGrant),
        },
      });
      seasons.reload();
      return 'Season created.';
    });
  return (
    <div className="admin-grid">
      <Card title="Seasons">
        {seasons.error ? <ErrorNotice error={seasons.error} /> : null}
        <Table
          rows={seasons.data}
          head={
            <>
              <th>Name</th>
              <th>Status</th>
              <th>Window</th>
              <th className="right">Grants</th>
            </>
          }
        >
          {(season) => (
            <tr key={season.id}>
              <td>
                <b>{season.name}</b>
                <div className="tiny muted mono">{season.id}</div>
              </td>
              <td>
                <span className={`chip ${season.status === 'ACTIVE' ? 'green' : 'grey'}`}>{season.status}</span>
              </td>
              <td className="small">
                {fmtDateTime(season.startsAt)} → {fmtDateTime(season.endsAt)}
              </td>
              <td className="right num small">
                {fmtPoints(season.startingGrant)} / {fmtPoints(season.dailyGrant)} / {fmtPoints(season.lifesaverGrant)}
              </td>
            </tr>
          )}
        </Table>
      </Card>
      <Card title="Create season" hint="Seasons cannot overlap and must last at least two hours.">
        <Input label="Name" value={form.name} onValue={(name) => setForm({ ...form, name })} />
        <div className="form-grid form-pair">
          {SEASON_FIELDS.map(({ key, label, type }) => (
            <Input
              key={key}
              label={label}
              type={type}
              value={form[key]}
              onValue={(value) => setForm({ ...form, [key]: value })}
            />
          ))}
        </div>
        <div>
          <button
            className="btn primary"
            onClick={() => void create()}
            disabled={!form.name || !form.startsAt || !form.endsAt}
          >
            Create season
          </button>
        </div>
        <ResultNotice result={result} />
      </Card>
    </div>
  );
}

const POINT_KINDS = ['PENALTY', 'BONUS'] as const;
type PointKind = (typeof POINT_KINDS)[number];
const POINT_KIND_LABEL: Record<PointKind, string> = { PENALTY: 'Cheating penalty', BONUS: 'Bonus' };

type PointsResponse = { kind: PointKind; requested: number; applied: number; balance: number };

function pointsMessage(response: PointsResponse): string {
  const balance = `New balance ${fmtPoints(response.balance)} pts.`;
  if (response.kind === 'BONUS') return `Bonus of ${fmtPoints(response.applied)} pts granted. ${balance}`;
  const capped =
    response.applied < response.requested
      ? ` (${fmtPoints(response.requested)} requested, capped at the available balance)`
      : '';
  return `Penalty of ${fmtPoints(response.applied)} pts applied${capped}. ${balance}`;
}

type AdminUser = User & {
  bannedAt: string | null;
  banReason: string | null;
  wallets: { seasonId: string; balance: number; inOpenBets: number }[];
};

function RoleChips({ user }: { user: { role: string; bannedAt: string | null } }) {
  return (
    <>
      {user.role === 'ADMIN' && <span className="chip gold">admin</span>}{' '}
      {user.bannedAt && <span className="chip red">banned</span>}
    </>
  );
}

function UserDetail({ userId, onChanged }: { userId: string; onChanged: () => void }) {
  const detail = useAsync(() => api<AdminUser>(`/v1/admin/users/${userId}`), [userId]);
  const ledger = useAsync(() => api<{ items: LedgerEntry[] }>(`/v1/admin/users/${userId}/ledger`), [userId]);
  const [kind, setKind] = useState<PointKind>('PENALTY');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [banReason, setBanReason] = useState('');
  const { result, run } = useAction();
  if (detail.error) return <ErrorNotice error={detail.error} />;
  if (!detail.data) return <Loading />;
  const u = detail.data;
  const adjust = () =>
    run(async () => {
      const response = await api<PointsResponse>(`/v1/admin/users/${userId}/points`, {
        method: 'POST',
        body: { kind, amount: Number(amount), reason },
      });
      setAmount('');
      setReason('');
      detail.reload();
      ledger.reload();
      return pointsMessage(response);
    });
  const ban = (banned: boolean) =>
    run(async () => {
      await api(`/v1/admin/users/${userId}/ban`, {
        method: 'POST',
        body: banned ? { banned, reason: banReason || undefined } : { banned },
      });
      detail.reload();
      onChanged();
      return banned ? 'User banned and sessions revoked.' : 'User unbanned.';
    });
  return (
    <div className="stack">
      <dl className="kv">
        <dt>Name</dt>
        <dd>
          <b>{u.displayName}</b> <RoleChips user={u} />
        </dd>
        <dt>User id</dt>
        <dd className="mono">{u.userId}</dd>
        <dt>Providers</dt>
        <dd>{u.providers.join(', ') || '—'}</dd>
        <dt>Joined</dt>
        <dd>{fmtDateTime(u.createdAt)}</dd>
        {u.bannedAt && (
          <>
            <dt>Banned</dt>
            <dd>
              {fmtDateTime(u.bannedAt)} {u.banReason ? `· ${u.banReason}` : ''}
            </dd>
          </>
        )}
        {u.wallets.map((wallet) => (
          <span key={wallet.seasonId} style={{ display: 'contents' }}>
            <dt>Wallet {wallet.seasonId.slice(-5)}</dt>
            <dd className="num">
              {fmtPoints(wallet.balance)} pts · {fmtPoints(wallet.inOpenBets)} in open bets
            </dd>
          </span>
        ))}
      </dl>
      <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
        <Field label="Action">
          <select
            className="select"
            data-testid="admin-points-kind"
            value={kind}
            onChange={(e) => setKind(pickOption(POINT_KINDS, e.target.value, 'PENALTY'))}
          >
            {POINT_KINDS.map((option) => (
              <option key={option} value={option}>
                {POINT_KIND_LABEL[option]}
              </option>
            ))}
          </select>
        </Field>
        <Input
          label="Points"
          type="number"
          min={1}
          step={1}
          data-testid="admin-points-amount"
          value={amount}
          onValue={setAmount}
        />
      </div>
      <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
        <Input
          label="Reason (shown to the user)"
          data-testid="admin-points-reason"
          maxLength={200}
          value={reason}
          onValue={setReason}
        />
        <button
          className={`btn${kind === 'PENALTY' ? ' danger' : ''}`}
          data-testid="admin-points-submit"
          onClick={() => void adjust()}
          disabled={!Number.isInteger(Number(amount)) || Number(amount) < 1 || !reason.trim()}
        >
          {kind === 'PENALTY' ? 'Apply penalty' : 'Grant bonus'}
        </button>
      </div>
      <div className="form-grid" style={{ gridTemplateColumns: '1fr auto' }}>
        <Input label="Ban reason" value={banReason} onValue={setBanReason} />
        <button className={u.bannedAt ? 'btn' : 'btn danger'} onClick={() => void ban(!u.bannedAt)}>
          {u.bannedAt ? 'Unban' : 'Ban user'}
        </button>
      </div>
      <ResultNotice result={result} testId="admin-user-result" />
      <h3>Ledger</h3>
      <Table rows={ledger.data?.items.slice(0, 60)} empty="No entries." maxHeight={260}>
        {(entry) => (
          <tr key={entry.entryId}>
            <td className="small">{fmtDateTime(entry.createdAt)}</td>
            <td className="small">
              {entry.type}
              {entry.note && <div className="tiny muted">{entry.note}</div>}
            </td>
            <td className="right num">{fmtSigned(entry.amount)}</td>
            <td className="right num muted">{fmtPoints(entry.balanceAfter)}</td>
          </tr>
        )}
      </Table>
    </div>
  );
}

type UserRow = { userId: string; displayName: string; role: string; bannedAt: string | null; createdAt: string };

function Users() {
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const users = useAsync(() => api<{ items: UserRow[] }>(`/v1/admin/users${qs({ q: search })}`), [search]);
  return (
    <div className="admin-grid">
      <Card title="Users">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(q);
          }}
        >
          <input
            className="input"
            style={{ flex: 1 }}
            placeholder="Name or user id"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            data-testid="admin-user-search"
          />
          <button className="btn" type="submit">
            Search
          </button>
        </form>
        {users.error ? <ErrorNotice error={users.error} /> : null}
        <Table rows={users.data?.items} empty="No users found." maxHeight={420}>
          {(user) => (
            <tr
              key={user.userId}
              className={selected === user.userId ? 'me' : ''}
              style={{ cursor: 'pointer' }}
              onClick={() => setSelected(user.userId)}
              data-testid="admin-user-row"
            >
              <td>
                <b>{user.displayName}</b>
                <div className="tiny muted mono">{user.userId}</div>
              </td>
              <td>
                <RoleChips user={user} />
              </td>
              <td className="small muted">{fmtDateTime(user.createdAt)}</td>
            </tr>
          )}
        </Table>
      </Card>
      <Card title="User detail">
        {selected ? (
          <UserDetail key={selected} userId={selected} onChanged={users.reload} />
        ) : (
          <div className="small muted">Select a user.</div>
        )}
      </Card>
    </div>
  );
}

type DlqItem = {
  id: string;
  consumer: string;
  topic: string;
  partition: number;
  offset: string;
  eventType: string | null;
  error: string;
  createdAt: string;
  replayedAt: string | null;
};
type AuditItem = {
  id: string;
  adminUserId: string;
  adminName: string | null;
  action: string;
  targetType: string;
  targetId: string;
  before: unknown;
  after: unknown;
  reason: string | null;
  createdAt: string;
};

function Ops() {
  const dlq = useAsync(() => api<{ items: DlqItem[] }>('/v1/admin/dlq'), []);
  const audit = usePaged((cursor) => api<Page<AuditItem>>(`/v1/admin/audit${qs({ cursor, limit: 30 })}`), []);
  const replay = async (id: string) => {
    try {
      await api(`/v1/admin/dlq/${id}/replay`, { method: 'POST' });
      toast('Message replayed.', 'success');
      dlq.reload();
    } catch (error) {
      toast(friendlyError(error), 'error');
    }
  };
  return (
    <div className="stack" style={{ gap: 16 }}>
      <Card
        title="Dead-letter queue"
        hint="Messages a consumer could not process. Replay re-publishes the original payload."
      >
        {dlq.error ? <ErrorNotice error={dlq.error} /> : null}
        <Table
          rows={dlq.data?.items}
          empty="The DLQ is empty."
          head={
            <>
              <th>When</th>
              <th>Consumer / topic</th>
              <th>Event</th>
              <th>Error</th>
              <th aria-label="Actions" />
            </>
          }
        >
          {(item) => (
            <tr key={item.id} data-testid="admin-dlq-row">
              <td className="small">{fmtDateTime(item.createdAt)}</td>
              <td className="small">
                {item.consumer}
                <div className="tiny muted">
                  {item.topic}#{item.partition}@{item.offset}
                </div>
              </td>
              <td className="small">{item.eventType ?? '—'}</td>
              <td className="small" style={{ maxWidth: 360, overflowWrap: 'anywhere' }}>
                {item.error}
              </td>
              <td className="right">
                {item.replayedAt ? (
                  <span className="chip grey">replayed</span>
                ) : (
                  <button className="btn small" onClick={() => void replay(item.id)}>
                    Replay
                  </button>
                )}
              </td>
            </tr>
          )}
        </Table>
      </Card>
      <Card title="Audit log">
        {audit.error ? <ErrorNotice error={audit.error} /> : null}
        <Table
          rows={audit.loading && !audit.items.length ? undefined : audit.items}
          empty={<Empty>No admin actions yet.</Empty>}
          head={
            <>
              <th>When</th>
              <th>Admin</th>
              <th>Action</th>
              <th>Target</th>
              <th>Change</th>
            </>
          }
        >
          {(item) => (
            <tr key={item.id} data-testid="admin-audit-row">
              <td className="small">{fmtDateTime(item.createdAt)}</td>
              <td className="small">{item.adminName ?? item.adminUserId}</td>
              <td>
                <span className="chip">{item.action}</span>
              </td>
              <td className="small mono">
                {item.targetType}:{item.targetId}
              </td>
              <td className="small">
                {item.reason && <div>{item.reason}</div>}
                <details className="json">
                  <summary>before / after</summary>
                  <pre>{JSON.stringify({ before: item.before, after: item.after }, null, 2)}</pre>
                </details>
              </td>
            </tr>
          )}
        </Table>
        <Pager hasMore={audit.hasMore} loading={audit.loading} onMore={audit.loadMore} />
      </Card>
    </div>
  );
}

const TABS = [
  ['races', 'Races'],
  ['markets', 'Markets'],
  ['programme', 'Programme'],
  ['seasons', 'Seasons'],
  ['users', 'Users'],
  ['ops', 'DLQ & audit'],
] as const;

export function AdminPage() {
  const session = useSession();
  const { query } = useLocation();
  const tab = TABS.find(([id]) => id === query.get('tab'))?.[0] ?? 'races';
  if (session.status === 'loading') return <Loading />;
  if (!session.user) return <SignInPrompt message="Sign in as an administrator." />;
  if (session.user.role !== 'ADMIN') {
    return (
      <div className="card empty">
        <h2>Admins only</h2>
        <p>Your account does not have the ADMIN role.</p>
      </div>
    );
  }
  return (
    <div className="stack" style={{ gap: 16 }}>
      <PageHead
        flush
        eyebrow="Operations"
        title="Admin"
        text="Every write is audited. Sealed scripts stay sealed until a race finishes, for admins too."
      />
      <Tabs options={TABS} value={tab} onChange={(id) => setQuery({ tab: id === 'races' ? null : id })} />
      {tab === 'races' && (
        <div className="admin-grid">
          <ScheduleRace />
          <CancelRace />
          <UpcomingRaces />
        </div>
      )}
      {tab === 'markets' && (
        <div className="stack" style={{ gap: 16 }}>
          <div className="admin-grid">
            <MarketControl />
          </div>
          <Templates />
        </div>
      )}
      {tab === 'programme' && (
        <JsonEditor
          title="Race programme"
          hint="racesPerHour, classMix.slots, speciesRotation, horizonHours, recoveryMinutes per class. Saving creates a new version."
          load={programmeLoad}
          save={programmeSave}
          transform={stripProgramme}
        />
      )}
      {tab === 'seasons' && <Seasons />}
      {tab === 'users' && <Users />}
      {tab === 'ops' && <Ops />}
    </div>
  );
}
