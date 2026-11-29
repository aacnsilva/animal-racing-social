import type { ReactNode } from 'react';
import type { Paged } from '../lib/hooks';
import { ApiError, login, useSession } from '../lib/api';
import { friendlyError } from '../lib/errors';
import { fmtStat, formClass, pickOption, PRICE_POLICIES, STAT_KEYS, STAT_LABEL, statPct } from '../lib/format';
import { laneColor, laneText } from '../lib/track';
import type { Frame, PodiumTier, PricePolicy, ProviderId, Stats } from '../lib/types';

export function Lane({ lane, small }: { lane: number; small?: boolean }) {
  return (
    <span
      className={`lane${small ? ' sm' : ''}`}
      style={{ background: laneColor(lane), color: laneText(lane) }}
      title={`Lane ${lane}`}
    >
      {lane}
    </span>
  );
}

export function RaceStatus({ status, testId = true }: { status: string; testId?: boolean }) {
  return (
    <span className={`status status-${status}`} data-testid={testId ? 'race-status' : undefined}>
      {status}
    </span>
  );
}

export function Form({ last5 }: { last5: string[] }) {
  if (!last5?.length) return <span className="muted small">no form</span>;
  return (
    <span className="form" title="Last five, most recent first">
      {last5
        .map((entry, ago) => ({ entry, ago }))
        .map(({ entry, ago }) => (
          <span key={ago} className={formClass(entry)}>
            {entry}
          </span>
        ))}
    </span>
  );
}

export function StatBars({ stats, compare }: { stats: Stats; compare?: Stats }) {
  const keys = STAT_KEYS;
  return (
    <div className="statbars">
      {keys.map((key) => (
        <StatLine key={key} k={key} value={stats[key]} compare={compare?.[key]} />
      ))}
    </div>
  );
}

function StatLine({ k, value, compare }: { k: keyof Stats; value: number; compare?: number }) {
  return (
    <>
      <span className="muted">{STAT_LABEL[k]}</span>
      <span className="statbar" title={compare !== undefined ? `base ${fmtStat(k, compare)}` : undefined}>
        <i style={{ width: `${Math.round(statPct(k, value) * 100)}%` }} />
      </span>
      <span className="num">{fmtStat(k, value)}</span>
    </>
  );
}

export function Spinner() {
  return <span className="spinner" aria-label="Loading" />;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="loading">
      <Spinner /> <span style={{ marginLeft: 8 }}>{label}</span>
    </div>
  );
}

export function Notice({
  tone,
  code,
  testId,
  children,
}: {
  tone: string;
  code?: string | null;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={`notice ${tone}`} data-testid={testId}>
      {children}
      {code && <span className="code">{code}</span>}
    </div>
  );
}

export function PageHead({
  eyebrow,
  title,
  text,
  flush,
  children,
}: {
  eyebrow: ReactNode;
  title: ReactNode;
  text?: ReactNode;
  flush?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="page-head" style={flush ? { marginBottom: 0 } : undefined}>
      <div>
        <div className="eyebrow">{eyebrow}</div>
        <h1 className="row">{title}</h1>
        {text && <p>{text}</p>}
      </div>
      {children}
    </div>
  );
}

export function Panel({
  title,
  note,
  aside,
  className,
  h3,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  aside?: ReactNode;
  className?: string;
  h3?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={className ? `card ${className}` : 'card'}>
      <div className="card-head">
        {h3 ? <h3>{title}</h3> : <h2>{title}</h2>}
        {note && <span className="small muted">{note}</span>}
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Tabs<T extends string>({
  options,
  value,
  onChange,
  label,
  className,
}: {
  options: readonly (readonly [T, ReactNode, string?])[];
  value: T;
  onChange: (value: T) => void;
  label?: string;
  className?: string;
}) {
  return (
    <div className={className ? `tabs ${className}` : 'tabs'} role={label && 'group'} aria-label={label}>
      {options.map(([id, text, testId]) => (
        <button
          key={id}
          type="button"
          className={value === id ? 'active' : ''}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          data-testid={testId}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function StatTile({
  label,
  value,
  note,
  className,
  children,
}: {
  label: string;
  value?: ReactNode;
  note?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={className ? `stat-tile ${className}` : 'stat-tile'}>
      <div className="label">{label}</div>
      {value !== undefined && <div className="value">{value}</div>}
      {note && <div className="tiny muted">{note}</div>}
      {children}
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function PolicySelect({
  value,
  onChange,
  testId,
}: {
  value: PricePolicy;
  onChange: (value: PricePolicy) => void;
  testId?: string;
}) {
  return (
    <select
      className="select"
      data-testid={testId}
      value={value}
      onChange={(e) => onChange(pickOption(PRICE_POLICIES, e.target.value, 'NONE'))}
    >
      <option value="NONE">Small changes only</option>
      <option value="BETTER">Better or small drops</option>
      <option value="ANY">Any price</option>
    </select>
  );
}

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div className="notice error row wrap">
      <span>
        {friendlyError(error)}
        {error instanceof ApiError && error.code && <span className="code">{error.code}</span>}
      </span>
      {onRetry && (
        <button className="btn small" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <label className="switch">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <i />
    </label>
  );
}

export function ProviderIcon({ provider }: { provider: ProviderId }) {
  if (provider === 'github') {
    return (
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 48 48" aria-hidden>
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"
      />
    </svg>
  );
}

const PROVIDER_NAMES = [
  ['google', 'Google'],
  ['github', 'GitHub'],
] as const;

export function SignInButtons({
  small,
  redirect,
  label,
  compact,
}: {
  small?: boolean;
  redirect?: string;
  label?: (name: string) => string;
  compact?: boolean;
}) {
  return PROVIDER_NAMES.map(([provider, name]) => (
    <button
      key={provider}
      className={small ? 'btn small provider-btn' : 'btn provider-btn'}
      data-testid={compact ? `login-${provider}` : undefined}
      onClick={() => login(provider, redirect)}
    >
      <ProviderIcon provider={provider} />{' '}
      {compact ? <span className="hide-sm">{name}</span> : label ? label(name) : name}
    </button>
  ));
}

export function SignInPrompt({ message = 'Sign in to continue.' }: { message?: string }) {
  const session = useSession();
  if (session.status === 'loading') return <Loading />;
  return (
    <div className="card stack" style={{ alignItems: 'center', textAlign: 'center', padding: 32 }}>
      <div style={{ fontSize: '2rem' }}>🏇</div>
      <h3>{message}</h3>
      <p className="muted small" style={{ margin: 0 }}>
        Points only, no real money. Every new racer gets the season grant to play with.
      </p>
      <div className="row">
        <SignInButtons label={(name) => `Continue with ${name}`} />
      </div>
    </div>
  );
}

export const TIER_LABEL: Record<PodiumTier, string> = { gold: 'Champion', silver: 'Runner-up', bronze: 'Third place' };
export const TIER_PLACE: Record<PodiumTier, string> = { gold: '1st', silver: '2nd', bronze: '3rd' };

export function Avatar({
  name,
  url,
  frame,
  size,
}: {
  name: string;
  url?: string | null;
  frame?: Frame | null;
  size?: 'lg';
}) {
  const face = (
    <span className={`avatar${size ? ` ${size}` : ''}`}>
      {url ? <img src={url} alt="" referrerPolicy="no-referrer" /> : (name || '?').slice(0, 1).toUpperCase()}
    </span>
  );
  if (!frame) return face;
  return (
    <span
      className={`avatar-frame tier-${frame.tier}${size ? ` ${size}` : ''}`}
      title={`${TIER_LABEL[frame.tier]} · ${frame.seasonName}`}
      data-testid="avatar-frame"
      data-tier={frame.tier}
    >
      <i className="avatar-ring" aria-hidden />
      {face}
      <b className="avatar-medal" aria-label={`${TIER_PLACE[frame.tier]} place in ${frame.seasonName}`}>
        {frame.rank}
      </b>
    </span>
  );
}

export function Medal({ tier, size = 44 }: { tier: PodiumTier; size?: number }) {
  return (
    <svg className={`medal tier-${tier}`} viewBox="0 0 48 56" width={size} height={(size * 56) / 48} aria-hidden>
      <path d="M12 0h9l5 18h-9zM36 0h-9l-5 18h9z" className="medal-ribbon" />
      <circle cx="24" cy="34" r="18" className="medal-disc" />
      <circle cx="24" cy="34" r="13.5" className="medal-inner" />
      <text x="24" y="39.5" textAnchor="middle" className="medal-num">
        {tier === 'gold' ? 1 : tier === 'silver' ? 2 : 3}
      </text>
    </svg>
  );
}

export function Pager({ hasMore, loading, onMore }: { hasMore: boolean; loading: boolean; onMore: () => void }) {
  if (!hasMore) return null;
  return (
    <div className="pager">
      <button className="btn" onClick={onMore} disabled={loading}>
        {loading ? <Spinner /> : null} Load more
      </button>
    </div>
  );
}

export function PagedList<T>({
  paged,
  empty,
  loadingLabel,
  children,
}: {
  paged: Paged<T>;
  empty: ReactNode;
  loadingLabel?: string;
  children: (items: T[]) => ReactNode;
}) {
  return (
    <>
      {paged.error ? <ErrorNotice error={paged.error} onRetry={paged.reload} /> : null}
      {paged.loading && !paged.items.length ? (
        <Loading label={loadingLabel} />
      ) : paged.items.length ? (
        children(paged.items)
      ) : (
        <Empty>{empty}</Empty>
      )}
      <Pager hasMore={paged.hasMore} loading={paged.loading} onMore={paged.loadMore} />
    </>
  );
}

export function Logo() {
  return (
    <svg viewBox="0 0 40 40" width="34" height="34" aria-hidden>
      <defs>
        <linearGradient id="lg" x1="0" x2="1" y1="0" y2="1">
          <stop offset="0" stopColor="#ffc53d" />
          <stop offset="1" stopColor="#ff4d2e" />
        </linearGradient>
        <pattern id="lg-check" width="4" height="4" patternUnits="userSpaceOnUse">
          <rect width="2" height="2" fill="#f4f6f8" />
          <rect x="2" y="2" width="2" height="2" fill="#f4f6f8" />
        </pattern>
      </defs>
      <rect x="2" y="2" width="36" height="36" rx="7" fill="#0d1116" stroke="#2c3440" />
      <rect x="27" y="5" width="8" height="8" rx="1" fill="url(#lg-check)" opacity="0.9" />
      <path d="M7 28c4-10 10-15 24-15" stroke="url(#lg)" strokeWidth="4.2" fill="none" strokeLinecap="round" />
      <path
        d="M7 33c5-7 11-10 24-10"
        stroke="#2ee59d"
        strokeWidth="2.4"
        fill="none"
        strokeLinecap="round"
        opacity="0.85"
      />
    </svg>
  );
}
