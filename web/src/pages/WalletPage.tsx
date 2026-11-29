import { useEffect, useState } from 'react';
import { LifesaverTile } from '../components/Lifesaver';
import { Loading, PagedList, PageHead, SignInPrompt, StatTile } from '../components/ui';
import { api, qs, useSession } from '../lib/api';
import {
  claimDaily,
  dailyStore,
  refreshDaily,
  refreshLifesaver,
  refreshWallet,
  rescueStore,
  seasonStore,
  walletStore,
} from '../lib/app';
import { ledgerTone } from '../lib/betDisplay';
import { fmtCountdown, fmtDateTime, fmtPoints, fmtSigned } from '../lib/format';
import { useNow, usePaged, useStore } from '../lib/hooks';
import type { LedgerEntry, Page } from '../lib/types';

const LEDGER_LABEL: Record<string, string> = {
  SIGNUP_GRANT: 'Season grant',
  SEASON_GRANT: 'Season grant',
  DAILY_GRANT: 'Daily reward',
  LIFESAVER: 'Lifesaver',
  BET_STAKE: 'Stake',
  BET_PAYOUT: 'Payout',
  BET_REFUND: 'Refund',
  CASHOUT: 'Cash-out',
  ADMIN_ADJUST: 'Adjustment',
  ADMIN_BONUS: 'Bonus',
  ADMIN_PENALTY: 'Penalty',
};

export function WalletPage() {
  const session = useSession();
  const wallet = useStore(walletStore);
  const daily = useStore(dailyStore);
  const season = useStore(seasonStore);
  const now = useNow(1000);
  const [claiming, setClaiming] = useState(false);
  const { rescues } = useStore(rescueStore);
  const authed = session.status === 'authed';
  const ledger = usePaged(
    (cursor) =>
      authed
        ? api<Page<LedgerEntry>>(`/v1/me/wallet/ledger${qs({ cursor, limit: 25 })}`)
        : Promise.resolve({ items: [], nextCursor: null }),
    [authed, rescues],
  );

  useEffect(() => {
    if (!authed) return;
    refreshWallet(0);
    void refreshDaily();
    void refreshLifesaver();
  }, [authed]);

  if (session.status === 'loading') return <Loading />;
  if (!authed) return <SignInPrompt message="Sign in to see your wallet." />;

  const claim = async () => {
    setClaiming(true);
    if (await claimDaily()) ledger.reload();
    setClaiming(false);
  };

  return (
    <div className="stack" style={{ gap: 18 }}>
      <PageHead
        flush
        eyebrow={season ? season.name : 'Wallet'}
        title="Wallet"
        text="Points are fictional and have no cash value. Your season balance is rebuilt from an append-only ledger."
      />
      <div className="tiles">
        <StatTile
          label="Balance"
          className="feature"
          value={
            <>
              <span data-testid="wallet-balance">{wallet ? String(Math.round(wallet.balance)) : ''}</span>
              <span className="small muted"> pts</span>
            </>
          }
        />
        <StatTile label="In open bets" value={wallet ? fmtPoints(wallet.inOpenBets) : '—'} />
        <StatTile
          label="Leaderboard score"
          value={wallet ? fmtPoints(wallet.rankScore) : '—'}
          note="balance + stakes in open bets"
        />
        <StatTile label="Daily reward">
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn reward" disabled={!daily?.claimable || claiming} onClick={() => void claim()}>
              {daily?.claimable
                ? `Claim +${daily.amount}`
                : daily
                  ? `Next in ${fmtCountdown(Date.parse(daily.nextClaimAt) - now)}`
                  : '…'}
            </button>
          </div>
          {daily && (
            <div className="tiny muted" style={{ marginTop: 6 }}>
              Streak {daily.streak} day{daily.streak === 1 ? '' : 's'} · best {daily.bestStreak}
            </div>
          )}
        </StatTile>
        <LifesaverTile />
      </div>
      <section className="card flush">
        <div className="card-head" style={{ padding: '14px 16px 0' }}>
          <h2>Ledger</h2>
        </div>
        <PagedList paged={ledger} empty="No ledger entries yet.">
          {(entries) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Type</th>
                    <th className="right">Amount</th>
                    <th className="right">Balance</th>
                    <th className="hide-sm">Reference</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr
                      key={entry.entryId}
                      data-testid="ledger-row"
                      data-type={entry.type}
                      className={`ledger-${ledgerTone(entry.amount)}`}
                    >
                      <td className="small">{fmtDateTime(entry.createdAt)}</td>
                      <td>
                        <span className={`chip ${ledgerTone(entry.amount)}`}>
                          {LEDGER_LABEL[entry.type] ?? entry.type}
                        </span>
                        {entry.note && (
                          <div className="tiny muted" data-testid="ledger-note">
                            {entry.note}
                          </div>
                        )}
                      </td>
                      <td
                        className="right num"
                        style={{
                          color: ledgerTone(entry.amount) === 'green' ? 'var(--turf)' : 'var(--danger)',
                          fontWeight: 800,
                        }}
                      >
                        {fmtSigned(entry.amount)}
                      </td>
                      <td className="right num">{fmtPoints(entry.balanceAfter)}</td>
                      <td className="mono tiny muted hide-sm">{entry.refId}</td>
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
