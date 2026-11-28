import { useEffect } from 'react';
import { BetCard } from '../components/BetCard';
import { Loading, PagedList, PageHead, SignInPrompt, Tabs } from '../components/ui';
import { api, qs, useSession } from '../lib/api';
import { onBet } from '../lib/app';
import { usePaged } from '../lib/hooks';
import { useRaceInfos } from '../lib/raceCache';
import { Link, setQuery, useLocation } from '../lib/router';
import type { Bet, Page } from '../lib/types';

export function MyBetsPage() {
  const session = useSession();
  const { query } = useLocation();
  const tab = query.get('tab') === 'settled' ? 'settled' : 'open';
  const authed = session.status === 'authed';
  const paged = usePaged(
    (cursor) =>
      authed
        ? api<Page<Bet>>(`/v1/me/bets${qs({ status: tab === 'open' ? 'OPEN' : 'SETTLED', cursor, limit: 20 })}`)
        : Promise.resolve({ items: [], nextCursor: null }),
    [tab, authed],
  );
  const { items, reload } = paged;
  const races = useRaceInfos(items.flatMap((bet) => bet.legs.map((leg) => leg.raceId)));

  useEffect(
    () =>
      onBet((bet) => {
        if (items.some((b) => b.id === bet.id && b.status !== bet.status)) reload();
      }),
    [items, reload],
  );

  if (session.status === 'loading') return <Loading />;
  if (!authed) return <SignInPrompt message="Sign in to see your bets." />;

  return (
    <div>
      <PageHead
        eyebrow="Betting"
        title="My bets"
        text="Singles and combos for the current and past seasons. Open bets can be cashed out while their markets trade."
      >
        <Tabs
          options={[
            ['open', 'Open'],
            ['settled', 'Settled'],
          ]}
          value={tab}
          onChange={(next) => setQuery({ tab: next === 'open' ? null : next })}
        />
      </PageHead>
      <PagedList
        paged={paged}
        empty={
          <>
            {tab === 'open' ? 'No open bets. ' : 'Nothing settled yet. '}
            <Link to="/" className="link">
              Find a race
            </Link>
          </>
        }
      >
        {(bets) => (
          <div className="cards bet-cards">
            {bets.map((bet) => (
              <BetCard key={bet.id} bet={bet} races={races} cashout="manual" />
            ))}
          </div>
        )}
      </PagedList>
    </div>
  );
}
