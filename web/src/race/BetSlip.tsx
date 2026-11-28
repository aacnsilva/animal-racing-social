import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Field, Lane, Notice, PolicySelect, SignInButtons } from '../components/ui';
import { api, useSession } from '../lib/api';
import { onBet, refreshWallet, toast, walletStore, watchBet } from '../lib/app';
import { addComboLeg } from '../lib/combo';
import { uuid } from '../lib/crypto';
import { betOutcome, blockedOutcome, outcomeTone, type Outcome } from '../lib/bets';
import { errorCode, friendlyError } from '../lib/errors';
import { fmtPoints, fmtPrice, fmtTime, marketLabel } from '../lib/format';
import { useStore } from '../lib/hooks';
import type { Bet, BetSelection, Market, MarketType, PricePolicy, Race } from '../lib/types';

export type SlipSelection = {
  marketId: string;
  marketType: MarketType;
  marketParams: Record<string, number>;
  selection: BetSelection;
  label: string;
  lane: number | null;
  price: number;
  priceVersion: number;
};

const QUICK = [10, 50, 100, 500];
const SUCCESS_HOLD_MS = 1600;
const SUCCESS_LEAVE_MS = 320;
const CONFETTI = Array.from({ length: 14 }, (_, i) => i);

const MARKET_STATE: Record<string, string> = {
  PENDING: 'This market is not open yet.',
  SUSPENDED: 'This market is suspended right now.',
  CLOSED: 'This market has closed.',
  RESULTED: 'This market has been resulted.',
  VOID: 'This market was voided.',
};

export function BetSlip({
  race,
  markets,
  slip,
  bettingOpen,
  onClose,
  onPlaced,
  onRequote,
}: {
  race: Race;
  markets: Market[];
  slip: SlipSelection;
  bettingOpen: boolean;
  onClose: () => void;
  onPlaced: (bet: Bet) => void;
  onRequote: (slip: SlipSelection) => void;
}) {
  const session = useSession();
  const wallet = useStore(walletStore);
  const [stake, setStake] = useState('');
  const [policy, setPolicy] = useState<PricePolicy>('NONE');
  const [status, setStatus] = useState<Outcome | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const stopWatch = useRef<(() => void) | null>(null);
  const slipKey = `${slip.marketId}:${'order' in slip.selection ? slip.selection.order.join('>') : slip.selection.entrantId}`;

  const [trackedSlipKey, setTrackedSlipKey] = useState(slipKey);
  if (trackedSlipKey !== slipKey) {
    setTrackedSlipKey(slipKey);
    setStatus(null);
    setPendingKey(null);
  }

  useEffect(() => () => stopWatch.current?.(), []);

  const succeeded = status?.kind === 'accepted';
  const [leaving, setLeaving] = useState(false);
  const [trackedSucceeded, setTrackedSucceeded] = useState(succeeded);
  if (trackedSucceeded !== succeeded) {
    setTrackedSucceeded(succeeded);
    setLeaving(false);
  }
  const close = useEffectEvent(() => onClose());
  useEffect(() => {
    if (!succeeded) return undefined;
    const leave = window.setTimeout(() => setLeaving(true), SUCCESS_HOLD_MS);
    const done = window.setTimeout(() => close(), SUCCESS_HOLD_MS + SUCCESS_LEAVE_MS);
    return () => {
      window.clearTimeout(leave);
      window.clearTimeout(done);
    };
  }, [succeeded]);

  const watchedId = status?.betId;
  useEffect(
    () =>
      onBet((bet) => {
        if (bet.id !== watchedId) return;
        setStatus(betOutcome(bet, 'Bet', 'pending'));
        if (bet.status !== 'PENDING') refreshWallet();
      }),
    [watchedId],
  );

  const market = markets.find((m) => m.id === slip.marketId);
  let price = slip.price;
  let priceVersion = slip.priceVersion;
  if (market && 'entrantId' in slip.selection) {
    const entrantId = slip.selection.entrantId;
    const current = market.selections.find((s) => s.entrantId === entrantId);
    if (current) {
      price = current.price;
      priceVersion = market.priceVersion;
    }
  }

  const requoteKey =
    market && 'order' in slip.selection && market.priceVersion > slip.priceVersion && market.status === 'OPEN'
      ? `${slipKey}@${market.priceVersion}`
      : null;

  const fetchRequote = useEffectEvent(async () => {
    if (!market || !('order' in slip.selection)) return undefined;
    const quote = await api<{ price: number; priceVersion: number }>(`/v1/markets/${market.id}/quotes`, {
      method: 'POST',
      body: { order: slip.selection.order },
    });
    return () => onRequote({ ...slip, price: quote.price, priceVersion: quote.priceVersion });
  });

  useEffect(() => {
    if (requoteKey === null) return undefined;
    let cancelled = false;
    const execute = async () => {
      try {
        const apply = await fetchRequote();
        if (!cancelled) apply?.();
      } catch {
        return;
      }
    };
    void execute();
    return () => {
      cancelled = true;
    };
  }, [requoteKey]);

  const moved = slip.price !== price;

  const stakeNumber = Number(stake);
  const stakeValid = stake !== '' && Number.isInteger(stakeNumber) && stakeNumber >= 1;
  const marketOpen = market?.status === 'OPEN';
  const authed = session.status === 'authed';

  const place = async () => {
    const blocked = blockedOutcome(authed, stakeValid);
    if (blocked) return setStatus(blocked);
    const key = pendingKey ?? uuid();
    setPendingKey(key);
    setStatus({ kind: 'placing', message: 'Placing bet…' });
    try {
      const bet = await api<Bet>(`/v1/markets/${slip.marketId}/bets`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: {
          selection: slip.selection,
          stake: stakeNumber,
          acceptedPrice: price,
          priceVersion,
          acceptPriceChanges: policy,
        },
      });
      setPendingKey(null);
      onPlaced(bet);
      setStatus(betOutcome(bet, 'Bet', 'pending'));
      if (bet.status === 'PENDING') {
        stopWatch.current?.();
        stopWatch.current = watchBet(bet.id, (b) => b.status !== 'PENDING');
      } else refreshWallet();
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'NETWORK_ERROR') setPendingKey(null);
      setStatus({ kind: 'error', code, message: friendlyError(error) });
    }
  };

  const addToCombo = () => {
    const result = addComboLeg({
      raceId: race.id,
      raceLabel: `${fmtTime(race.startAt)} ${race.venueName}`,
      marketId: slip.marketId,
      marketType: slip.marketType,
      marketParams: slip.marketParams,
      selection: slip.selection,
      selectionLabel: slip.label,
      price,
      priceVersion,
    });
    toast(
      result === 'duplicate'
        ? 'Already in your combo.'
        : result === 'replaced'
          ? 'Combo leg updated.'
          : 'Added to combo slip.',
      'success',
      2500,
    );
  };

  return (
    <section
      className={`slip floating${succeeded ? ' succeeded' : ''}${leaving ? ' leaving' : ''}`}
      data-testid="bet-slip"
    >
      {succeeded && (
        <output className="slip-success" data-testid="bet-slip-success">
          <div className="slip-confetti" aria-hidden="true">
            {CONFETTI.map((i) => (
              <i key={i} style={{ rotate: `${i * 25.7}deg` }} />
            ))}
          </div>
          <svg className="slip-check" viewBox="0 0 52 52" aria-hidden="true">
            <circle cx="26" cy="26" r="23" />
            <path d="M15 27l7 7 15-16" />
          </svg>
          <b>Bet placed!</b>
          <span className="small">{status?.message}</span>
        </output>
      )}
      <div className="slip-head">
        <h3>Bet slip</h3>
        <button className="btn ghost small" onClick={onClose} aria-label="Close bet slip">
          ✕
        </button>
      </div>
      <div className="slip-sel">
        {slip.lane !== null && <Lane lane={slip.lane} />}
        <div className="what">
          <b>{slip.label}</b>
          <span className="tiny muted">
            {marketLabel(slip.marketType, slip.marketParams)} · {race.venueName}
          </span>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="slip-price">{fmtPrice(price)}</div>
          {moved && <div className="tiny muted">was {fmtPrice(slip.price)}</div>}
        </div>
      </div>
      {!marketOpen && market && (
        <div className="notice warn small">{MARKET_STATE[market.status] ?? 'This market is not open.'}</div>
      )}
      {marketOpen && !bettingOpen && <div className="notice warn small">Betting is closed for this race.</div>}
      <div className="stake-row">
        <Field label="Stake (pts)">
          <input
            className="input num"
            data-testid="stake-input"
            inputMode="numeric"
            placeholder="0"
            value={stake}
            onChange={(e) => setStake(e.target.value.replace(/[^0-9]/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void place();
            }}
          />
        </Field>
        <Field label="If price changes">
          <PolicySelect value={policy} onChange={setPolicy} testId="accept-changes-select" />
        </Field>
      </div>
      <div className="quick-stakes">
        {QUICK.map((amount) => (
          <button key={amount} className="btn small" onClick={() => setStake(String((Number(stake) || 0) + amount))}>
            +{amount}
          </button>
        ))}
        {wallet && (
          <button className="btn small" onClick={() => setStake(String(Math.floor(wallet.balance)))} title="All in">
            Max
          </button>
        )}
      </div>
      <div className="returns">
        <span>Potential return</span>
        <b>{stakeValid ? `${fmtPoints(Math.floor(stakeNumber * price))} pts` : '—'}</b>
      </div>
      <div className="row">
        <button
          className="btn primary"
          style={{ flex: 1 }}
          data-testid="place-bet"
          onClick={() => void place()}
          disabled={status?.kind === 'placing'}
        >
          Place bet
        </button>
        <button
          className="btn"
          data-testid="add-to-combo"
          onClick={addToCombo}
          title="Add this selection to a multi-race combo"
        >
          + Combo
        </button>
      </div>
      {!authed && (
        <div className="row">
          <SignInButtons small label={() => 'Sign in'} />
        </div>
      )}
      {status && (
        <Notice tone={outcomeTone(status.kind)} code={status.code} testId="bet-slip-message">
          {status.message}
        </Notice>
      )}
      <div className="tiny muted">Fictional points only. No real money, ever.</div>
    </section>
  );
}
