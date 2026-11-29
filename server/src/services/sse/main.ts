import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Envelope } from '../../gen/ars/v1/events.ts';
import { sha256 } from '../../lib/crypto.ts';
import { many, one, type Pool, type Queryable } from '../../lib/db.ts';
import { found, pathId, Router } from '../../lib/http.ts';
import { runConsumer, Topics, type PayloadOf } from '../../lib/kafka.ts';
import { errorFields, log } from '../../lib/log.ts';
import type { Redis } from '../../lib/redis.ts';
import { instruments } from '../../lib/instruments.ts';
import { bootstrap, dispatch, type Handlers } from '../../lib/runtime.ts';
import { gauge } from '../../lib/telemetry.ts';
import { betsOnRace, loadBet } from '../../read/bets.ts';
import { issueQuoteFrom, prefetchSource, type LegRow } from '../../read/cashout.ts';
import { loadMarket, marketsForRace } from '../../read/markets.ts';
import { liveState, loadRace } from '../../read/races.ts';

type Sink = { write(chunk: string | Buffer): unknown; end(): unknown };

export type Connection = { id: string; raceId: string; userId: string | null; res: Sink; lastCashout: number };

function addTo<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  map.set(key, (map.get(key) ?? new Set()).add(value));
}

function removeFrom<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  set?.delete(value);
  if (set?.size === 0) map.delete(key);
}

export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const PING_FRAME = Buffer.from(sseFrame('ping', {}));

export class Fanout {
  byRace = new Map<string, Set<Connection>>();
  byUser = new Map<string, Set<Connection>>();

  all(): Connection[] {
    return [...this.byRace.values()].flatMap((connections) => Array.from(connections));
  }

  send(connection: Connection, event: string, data: unknown): void {
    connection.res.write(sseFrame(event, data));
    instruments.sseEvents().add(1, { event });
  }

  broadcast(raceId: string, event: string, data: unknown): void {
    const connections = this.byRace.get(raceId);
    if (!connections?.size) return;
    const frame = Buffer.from(sseFrame(event, data));
    for (const connection of connections) connection.res.write(frame);
    instruments.sseEvents().add(connections.size, { event });
  }

  pingAll(): void {
    let count = 0;
    for (const connections of this.byRace.values())
      for (const connection of connections) {
        connection.res.write(PING_FRAME);
        count += 1;
      }
    if (count > 0) instruments.sseEvents().add(count, { event: 'ping' });
  }

  watching(raceId: string): boolean {
    return (this.byRace.get(raceId)?.size ?? 0) > 0;
  }

  add(connection: Connection): void {
    addTo(this.byRace, connection.raceId, connection);
    if (connection.userId) addTo(this.byUser, connection.userId, connection);
  }

  remove(connection: Connection): void {
    removeFrom(this.byRace, connection.raceId, connection);
    if (connection.userId) removeFrom(this.byUser, connection.userId, connection);
  }
}

type CashoutRun = { pending: boolean; done: Promise<void> };

type OpenBet = { userId: string; betId: string; stake: number; legs: LegRow[] };

export async function openBetsOnRace(db: Queryable, userIds: readonly string[], raceId: string): Promise<OpenBet[]> {
  const rows = await many<LegRow & { user_id: string; bet_id: string; stake: number | string }>(
    db,
    `SELECT l.*, b.stake FROM betting.bets b JOIN betting.bet_legs l USING (user_id, bet_id)
     WHERE b.user_id = ANY($1::bigint[]) AND b.status = 'ACCEPTED'
       AND EXISTS (SELECT 1 FROM betting.bet_legs x WHERE x.user_id = b.user_id AND x.bet_id = b.bet_id AND x.race_id = $2)
     ORDER BY l.user_id, l.bet_id, l.leg_no`,
    [userIds, raceId],
  );
  const bets = new Map<string, OpenBet>();
  for (const { stake, ...leg } of rows) {
    const key = `${leg.user_id}:${leg.bet_id}`;
    const bet = bets.get(key) ?? {
      userId: leg.user_id,
      betId: leg.bet_id,
      stake: Number(stake),
      legs: [],
    };
    bet.legs.push(leg);
    bets.set(key, bet);
  }
  return [...bets.values()];
}

export class Gateway extends Fanout {
  pool: Pool;
  redis: Redis;
  cashoutRuns = new Map<string, CashoutRun>();

  constructor(pool: Pool, redis: Redis) {
    super();
    this.pool = pool;
    this.redis = redis;
  }

  async userFromCookie(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    const row = await one(
      this.pool,
      `SELECT t.user_id FROM identity.refresh_tokens t JOIN identity.users u USING (user_id)
       WHERE t.token_hash = $1 AND t.expires_at > now() AND (t.revoked_at IS NULL OR t.revoked_at > now() - interval '30 seconds') AND u.banned_at IS NULL`,
      [sha256(token)],
    );
    return row?.user_id ?? null;
  }

  async snapshot(raceId: string, userId: string | null) {
    const race = await loadRace(this.pool, this.redis, raceId);
    if (!race) return null;
    const live = race.status === 'LIVE' ? await liveState(this.redis, raceId) : null;
    return {
      race,
      tick: live ? { tick: live.tick, lap: live.lap, entrants: live.entrants, events: live.events ?? [] } : null,
      markets: await marketsForRace(this.pool, this.redis, raceId),
      myBets: userId ? await betsOnRace(this.pool, userId, raceId) : [],
    };
  }

  async pushBet(userId: string, betId: string): Promise<void> {
    const connections = this.byUser.get(userId);
    if (!connections?.size) return;
    const bet = await loadBet(this.pool, userId, betId);
    if (!bet) return;
    const races = new Set(bet.legs.map((leg) => leg.raceId));
    for (const connection of connections) if (races.has(connection.raceId)) this.send(connection, 'bet.updated', bet);
  }

  async pushCashouts(raceId: string): Promise<void> {
    const now = Date.now();
    const due = new Map<string, Connection[]>();
    for (const connection of this.byRace.get(raceId) ?? []) {
      if (!connection.userId || now - connection.lastCashout < 1000) continue;
      connection.lastCashout = now;
      due.set(connection.userId, [...(due.get(connection.userId) ?? []), connection]);
    }
    if (due.size === 0) return;
    const bets = await openBetsOnRace(this.pool, [...due.keys()], raceId);
    if (bets.length === 0) return;
    const source = await prefetchSource(
      this.redis,
      this.pool,
      bets.map((bet) => bet.legs),
    );
    await Promise.all(
      bets.map(async (bet) => {
        const result = await issueQuoteFrom(this.redis, source, bet, bet.legs);
        if (!result.ok) return;
        for (const connection of due.get(bet.userId) ?? [])
          this.send(connection, 'cashout.updated', {
            betId: bet.betId,
            amount: result.quote.amount,
            quoteId: result.quote.quoteId,
            expiresAtTick: result.quote.expiresAtTick,
          });
      }),
    );
  }

  scheduleCashouts(raceId: string): void {
    const run = this.cashoutRuns.get(raceId);
    if (run) {
      run.pending = true;
      return;
    }
    const next: CashoutRun = { pending: false, done: Promise.resolve() };
    this.cashoutRuns.set(raceId, next);
    next.done = this.drainCashouts(raceId, next);
  }

  async cashoutsIdle(): Promise<void> {
    while (this.cashoutRuns.size > 0) await Promise.all([...this.cashoutRuns.values()].map((run) => run.done));
  }

  async drainCashouts(raceId: string, run: CashoutRun): Promise<void> {
    try {
      do {
        run.pending = false;
        await this.pushCashouts(raceId).catch((error: unknown) =>
          log.warn('sse cash-out quotes failed', { raceId, ...errorFields(error) }),
        );
      } while (run.pending);
    } finally {
      this.cashoutRuns.delete(raceId);
    }
  }

  relay<T extends { raceId: string }>(event: string, pick: (value: T, envelope: Envelope) => unknown) {
    return async (value: T, envelope: Envelope) => {
      if (this.watching(value.raceId)) this.broadcast(value.raceId, event, await pick(value, envelope));
    };
  }

  status<T extends { raceId: string }>(status: string, extra: (value: T) => object = () => ({})) {
    return this.relay<T>('race.lifecycle', (value, envelope) => ({ status, at: envelope.occurredAt, ...extra(value) }));
  }

  async notify(value: PayloadOf<'notificationCreated'>): Promise<void> {
    const connections = this.byUser.get(value.userId);
    if (!connections?.size) return;
    const unread = await one(
      this.pool,
      'SELECT count(*)::int AS n FROM notification.notifications WHERE user_id = $1 AND read_at IS NULL',
      [value.userId],
    ).catch(() => null);
    const notification = {
      id: value.notificationId,
      type: value.type,
      payload: JSON.parse(value.payloadJson || '{}'),
      createdAt: value.createdAt,
      readAt: null,
    };
    for (const connection of connections)
      this.send(connection, 'notification', { notification, unreadCount: unread?.n ?? null });
  }

  handlers(): Handlers {
    const bet = ({ userId, betId }: { userId: string; betId: string }) => this.pushBet(userId, betId);
    return {
      raceOpened: this.status('OPEN'),
      raceLocked: this.status('LOCKED'),
      raceStarted: this.status('LIVE'),
      raceSettled: this.status('SETTLED'),
      raceFinished: this.status<PayloadOf<'raceFinished'>>('FINISHED', ({ order }) => ({ order })),
      raceCancelled: this.status<PayloadOf<'raceCancelled'>>('CANCELLED', ({ reason }) => ({ reason })),
      raceTick: this.relay('race.tick', ({ tick, lap, entrants, events }) => ({ tick, lap, entrants, events })),
      lapCompleted: this.relay('race.lap', ({ lap, leaderEntrantId, standings }) => ({
        lap,
        leaderEntrantId,
        standings,
      })),
      marketOpened: this.relay('market.opened', ({ marketId }) => loadMarket(this.pool, this.redis, marketId)),
      priceUpdated: async ({ raceId, marketId, priceVersion, tick, selections }) => {
        if (!this.watching(raceId)) return;
        this.broadcast(raceId, 'market.price', { marketId, priceVersion, tick, selections });
        this.scheduleCashouts(raceId);
      },
      marketSuspended: this.relay('market.suspended', ({ marketId, tick, reason }) => ({ marketId, tick, reason })),
      marketResumed: this.relay('market.resumed', ({ marketId, tick, priceVersion }) => ({
        marketId,
        tick,
        priceVersion,
      })),
      marketClosed: this.relay('market.closed', ({ marketId, tick }) => ({ marketId, tick })),
      marketResulted: this.relay('market.resulted', ({ marketId, winning, order }) => ({ marketId, winning, order })),
      marketVoided: this.relay('market.voided', ({ marketId, reason }) => ({ marketId, reason })),
      betAccepted: bet,
      betRejected: bet,
      betSettled: bet,
      betCashedOut: bet,
      cashOutRejected: bet,
      legSettled: bet,
      notificationCreated: (value) => this.notify(value),
    };
  }
}

export async function start(): Promise<void> {
  const runtime = await bootstrap('sse', { health: false });
  const gateway = new Gateway(runtime.pool, runtime.redis);
  gauge('ars.sse.connections', 'Open race streams', '', async () => {
    const connections = gateway.all();
    const users = connections.filter((connection) => connection.userId).length;
    return [
      { value: users, attributes: { auth: 'user' } },
      { value: connections.length - users, attributes: { auth: 'anonymous' } },
    ];
  });
  const router = new Router()
    .get('/healthz', async () => ({ ok: true, connections: gateway.all().length }))
    .get('/v1/races/:raceId/stream', async (ctx) => {
      const raceId = pathId(ctx, 'raceId');
      const userId = await gateway.userFromCookie(ctx.cookies.ars_refresh);
      const snapshot = found(await gateway.snapshot(raceId, userId), 'Unknown race');
      ctx.res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      ctx.res.flushHeaders();
      const connection: Connection = { id: randomUUID(), raceId, userId, res: ctx.res, lastCashout: 0 };
      gateway.send(connection, 'snapshot', snapshot);
      gateway.add(connection);
      ctx.req.on('close', () => gateway.remove(connection));
      return undefined;
    });
  const server = runtime.serve(router, 3001);
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  const ping = setInterval(() => gateway.pingAll(), 15_000);
  runtime.onStop(() => {
    clearInterval(ping);
    for (const connection of gateway.all()) connection.res.end();
  });
  const handle = dispatch(gateway.handlers());
  runtime.consumers.push(
    await runConsumer({
      kafka: runtime.kafka,
      groupId: `sse-${hostname()}-${randomUUID().slice(0, 8)}`,
      topics: [
        Topics.raceLifecycle,
        Topics.raceTicks,
        Topics.marketEvents,
        Topics.betEvents,
        Topics.notificationEvents,
      ],
      fromBeginning: false,
      concurrency: 6,
      attempts: 1,
      traced: false,
      handler: async (envelope, meta) => {
        try {
          await handle(envelope, meta);
        } catch (error) {
          log.warn('sse fan-out failed', { type: envelope.type, ...errorFields(error) });
        }
      },
    }),
  );
}
