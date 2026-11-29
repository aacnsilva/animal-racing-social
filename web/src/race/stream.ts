import { publishBet, publishCashoutRejected, refreshWallet, toast, unreadStore } from '../lib/app';
import type { Bet, Market, Notification, Race, RaceTick, Selection, TickEvent } from '../lib/types';
import { notificationText, str } from '../lib/notifications';

type CashoutLive = { amount: number; quoteId: string; expiresAtTick: number | null; at: number };
export type FeedItem = { seq: number; tick: number; event: TickEvent };
export type Connection = 'connecting' | 'open' | 'reconnecting';

type RaceStreamState = {
  race: Race | null;
  tick: RaceTick | null;
  markets: Market[];
  myBets: Bet[];
  cashouts: Record<string, CashoutLive>;
  feed: FeedItem[];
  connection: Connection;
  snapshotSeq: number;
  resultVersion: number;
  lastLap: StreamEvents['race.lap'] | null;
};

type TickListener = (tick: RaceTick | null, kind: 'snapshot' | 'tick') => void;

const TYPE_ORDER: Record<string, number> = {
  FINISH_POSITION: 1,
  TOP_N: 2,
  AGAINST_FINISH_POSITION: 3,
  AGAINST_TOP_N: 4,
  LEADER_AT_LAP: 5,
  TRICAST: 6,
};
const paramKey = (market: Market) => market.params.position ?? market.params.n ?? market.params.lap ?? 0;

type StreamEvents = {
  snapshot: { race: Race; tick: RaceTick | null; markets: Market[]; myBets: Bet[] };
  'race.lifecycle': { status: Race['status']; at: string; order?: string[]; reason?: string };
  'race.tick': RaceTick;
  'race.lap': { lap: number; leaderEntrantId: string; standings: string[] };
  'market.opened': Market;
  'market.price': { marketId: string; priceVersion: number; tick: number; selections: Selection[] };
  'market.suspended': { marketId: string };
  'market.resumed': { marketId: string; priceVersion?: number };
  'market.closed': { marketId: string };
  'market.resulted': { marketId: string; winning: string[]; order: string[] };
  'market.voided': { marketId: string };
  'bet.updated': Bet;
  'cashout.updated': { betId: string; amount: number; quoteId: string; expiresAtTick: number | null };
  notification: { notification: Notification; unreadCount: number | null };
};

function sortMarkets(markets: Market[]): Market[] {
  return markets.toSorted((a, b) => (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9) || paramKey(a) - paramKey(b));
}

const BACKOFF = [500, 1000, 2000, 5000];
const FEED_LIMIT = 80;
const BATCH_FLUSH_MS = 100;

export class RaceStream {
  readonly raceId: string;
  state: RaceStreamState;
  private es: EventSource | null = null;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private lastEventAt = 0;
  private stopped = false;
  private feedSeq = 0;
  private listeners = new Set<() => void>();
  private tickListeners = new Set<TickListener>();

  constructor(raceId: string) {
    this.raceId = raceId;
    this.state = {
      race: null,
      tick: null,
      markets: [],
      myBets: [],
      cashouts: {},
      feed: [],
      connection: 'connecting',
      snapshotSeq: 0,
      resultVersion: 0,
      lastLap: null,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): RaceStreamState => this.state;

  onTick(listener: TickListener): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
  }

  private flush = (): void => {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    for (const listener of this.listeners) listener();
  };

  private set(patch: Partial<RaceStreamState>, batch = false): void {
    this.state = { ...this.state, ...patch };
    this.dirty = true;
    if (!batch) {
      this.flush();
      return;
    }
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(this.flush, BATCH_FLUSH_MS);
    }
  }

  seed(race: Race, markets: Market[] | null, myBets: Bet[] | null): void {
    if (this.state.snapshotSeq > 0) return;
    this.set({
      race,
      markets: markets ? sortMarkets(markets) : this.state.markets,
      myBets: myBets ?? this.state.myBets,
    });
  }

  seedBets(myBets: Bet[]): void {
    if (this.state.snapshotSeq > 0 || this.state.myBets.length > 0) return;
    this.set({ myBets });
  }

  mergeRace(race: Race): void {
    const current = this.state.race;
    if (!current || current.id !== race.id) return;
    this.set({ race: { ...race, status: current.status === 'SETTLED' ? current.status : race.status } });
  }

  upsertBet(bet: Bet): void {
    if (!bet.legs.some((leg) => leg.raceId === this.raceId)) return;
    const others = this.state.myBets.filter((b) => b.id !== bet.id);
    const cashouts = { ...this.state.cashouts };
    if (bet.status !== 'ACCEPTED') delete cashouts[bet.id];
    this.set({ myBets: [bet, ...others].toSorted((a, b) => b.requestedAt.localeCompare(a.requestedAt)), cashouts });
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (this.es && Date.now() - this.lastEventAt > 35_000) {
        this.es.close();
        this.es = null;
        this.scheduleReconnect();
      }
    }, 5000);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.dirty = false;
    clearInterval(this.watchdog);
    this.es?.close();
    this.es = null;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
    this.attempt += 1;
    this.set({ connection: 'reconnecting' });
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.state.connection !== 'reconnecting') this.set({ connection: 'connecting' });
    const es = new EventSource(`/v1/races/${encodeURIComponent(this.raceId)}/stream`);
    this.es = es;
    this.lastEventAt = Date.now();
    const on = <K extends keyof StreamEvents>(name: K, handler: (data: StreamEvents[K]) => void) => {
      es.addEventListener(name, (event) => {
        if (this.es !== es) return;
        this.lastEventAt = Date.now();
        let data: StreamEvents[K];
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        handler(data);
      });
    };
    on('snapshot', (data) => this.onSnapshot(data));
    on('race.lifecycle', (data) => this.onLifecycle(data));
    on('race.tick', (data) => this.onRaceTick(data));
    on('race.lap', (data) => this.set({ lastLap: data }));
    on('market.opened', (data) => this.onMarketOpened(data));
    on('market.price', (data) => this.onPrice(data));
    on('market.suspended', (data) => this.patchMarket(data.marketId, { status: 'SUSPENDED' }, true));
    on('market.resumed', (data) =>
      this.patchMarket(
        data.marketId,
        data.priceVersion
          ? {
              status: 'OPEN',
              priceVersion: Math.max(data.priceVersion, this.marketById(data.marketId)?.priceVersion ?? 0),
            }
          : { status: 'OPEN' },
        true,
      ),
    );
    on('market.closed', (data) => this.patchMarket(data.marketId, { status: 'CLOSED' }, true));
    on('market.resulted', (data) => {
      const markets = this.marketById(data.marketId)
        ? this.state.markets.map((market) =>
            market.id === data.marketId
              ? {
                  ...market,
                  status: 'RESULTED' as const,
                  result: { winning: data.winning ?? [], order: data.order ?? [] },
                }
              : market,
          )
        : this.state.markets;
      this.set({ markets, resultVersion: this.state.resultVersion + 1 }, true);
    });
    on('market.voided', (data) => this.patchMarket(data.marketId, { status: 'VOID' }, true));
    on('bet.updated', (bet) => {
      this.upsertBet(bet);
      publishBet(bet);
    });
    on('cashout.updated', (data) => {
      this.set({ cashouts: { ...this.state.cashouts, [data.betId]: { ...data, at: Date.now() } } }, true);
    });
    on('notification', (data) => {
      if (typeof data.unreadCount === 'number') unreadStore.set(data.unreadCount);
      else unreadStore.set((n) => n + 1);
      toast(
        notificationText(data.notification),
        data.notification.type === 'BET_WON' || data.notification.type === 'CASHOUT_DONE' ? 'success' : 'info',
      );
      if (/^(BET_|CASHOUT_)/.test(data.notification.type)) refreshWallet(200);
      if (data.notification.type === 'CASHOUT_REJECTED')
        publishCashoutRejected(str(data.notification.payload?.betId), str(data.notification.payload?.reason));
    });
    es.addEventListener('error', () => {
      if (this.es !== es) return;
      es.close();
      this.es = null;
      this.scheduleReconnect();
    });
  }

  private marketById(id: string): Market | undefined {
    return this.state.markets.find((market) => market.id === id);
  }

  private onSnapshot(data: StreamEvents['snapshot']): void {
    this.attempt = 0;
    const feed: FeedItem[] = (data.tick?.events ?? []).map((event) => ({
      seq: ++this.feedSeq,
      tick: data.tick!.tick,
      event,
    }));
    this.set({
      race: data.race,
      tick: data.tick,
      markets: sortMarkets(data.markets ?? []),
      myBets: data.myBets ?? [],
      cashouts: {},
      feed,
      connection: 'open',
      snapshotSeq: this.state.snapshotSeq + 1,
      resultVersion: this.state.resultVersion + 1,
      lastLap: null,
    });
    for (const listener of this.tickListeners) listener(data.tick, 'snapshot');
  }

  private onLifecycle(data: StreamEvents['race.lifecycle']): void {
    const race = this.state.race;
    if (!race) return;
    const next: Race = { ...race, status: data.status };
    if (data.status === 'LIVE') next.startedAt = race.startedAt ?? data.at;
    if (data.status === 'FINISHED') {
      next.finishedAt = data.at;
      if (data.order?.length) next.result = data.order;
    }
    if (data.status === 'CANCELLED') next.cancelledReason = data.reason ?? race.cancelledReason ?? 'CANCELLED';
    this.set({ race: next, resultVersion: this.state.resultVersion + 1 });
  }

  private onRaceTick(tick: RaceTick): void {
    if (this.state.tick && tick.tick <= this.state.tick.tick) return;
    const race = this.state.race;
    const nextRace = race
      ? {
          ...race,
          status:
            race.status === 'LOCKED' || race.status === 'OPEN' || race.status === 'SCHEDULED'
              ? ('LIVE' as const)
              : race.status,
          currentTick: tick.tick,
          currentLap: tick.lap,
        }
      : race;
    const added = (tick.events ?? []).map((event) => ({ seq: ++this.feedSeq, tick: tick.tick, event }));
    const feed = added.length ? [...this.state.feed, ...added].slice(-FEED_LIMIT) : this.state.feed;
    this.set({ tick, race: nextRace, feed });
    for (const listener of this.tickListeners) listener(tick, 'tick');
  }

  private onMarketOpened(market: Market): void {
    if (!market) return;
    const others = this.state.markets.filter((m) => m.id !== market.id);
    this.set({ markets: sortMarkets([...others, market]) });
  }

  private onPrice(data: StreamEvents['market.price']): void {
    const market = this.marketById(data.marketId);
    if (!market || data.priceVersion < market.priceVersion) return;
    this.patchMarket(
      data.marketId,
      {
        priceVersion: data.priceVersion,
        selections: data.selections ?? market.selections,
      },
      true,
    );
  }

  private patchMarket(marketId: string, patch: Partial<Market>, batch = false): void {
    if (!this.marketById(marketId)) return;
    this.set(
      {
        markets: this.state.markets.map((market) => (market.id === marketId ? { ...market, ...patch } : market)),
      },
      batch,
    );
  }
}
