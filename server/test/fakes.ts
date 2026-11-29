import type { Pool } from '../src/lib/db.ts';
import type { Redis } from '../src/lib/redis.ts';

export type FakeMarket = {
  market_id: string;
  race_id: string;
  type: string;
  status: string;
  position: number | null;
  price_version: number;
};
export type FakeRace = { race_id: string; status: string; tick_ms: number };
export type FakeSelection = {
  market_id: string;
  selection_id: string;
  entrant_id: number;
  price: number;
  probability: number;
};
export type FakeBet = { user_id: string; bet_id: string; status: string; stake: string };
export type FakeLeg = {
  user_id: string;
  bet_id: string;
  leg_no: number;
  market_id: string;
  race_id: string;
  entrant_id: number | null;
  tricast_order: number[] | null;
  locked_price: number | null;
  accepted_price: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'VOID';
};

type Result = { rows: Record<string, unknown>[]; rowCount: number };

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

const result = (rows: Record<string, unknown>[]): Result => ({ rows, rowCount: rows.length });

export class FakeDb {
  markets: FakeMarket[] = [];
  races: FakeRace[] = [];
  selections: FakeSelection[] = [];
  bets: FakeBet[] = [];
  legs: FakeLeg[] = [];
  log: string[] = [];

  isWin(market: FakeMarket): boolean {
    return market.type === 'FINISH_POSITION' && market.position === 1;
  }

  joined(market: FakeMarket) {
    const race = this.races.find((row) => row.race_id === market.race_id);
    if (!race) return null;
    return { ...market, race_status: race.status, tick_ms: race.tick_ms, is_win: this.isWin(market) };
  }

  selectionsOf(marketIds: readonly string[]) {
    return this.selections
      .filter((row) => marketIds.includes(row.market_id))
      .toSorted((a, b) => Number(a.market_id) - Number(b.market_id) || a.entrant_id - b.entrant_id);
  }

  async query(sql: string, params: unknown[] = []): Promise<Result> {
    await Promise.resolve();
    this.log.push(sql);
    const [first, second] = params;
    const market = (id: unknown) => this.markets.find((row) => row.market_id === String(id));
    if (sql.includes('AS is_win')) {
      const marketIds = ids(first);
      const raceIds = ids(second);
      return result(
        this.markets
          .filter((row) => marketIds.includes(row.market_id) || (raceIds.includes(row.race_id) && this.isWin(row)))
          .flatMap((row) => this.joined(row) ?? []),
      );
    }
    if (sql.includes('JOIN racing.races r USING (race_id) WHERE m.market_id = $1')) {
      const row = market(first);
      const joined = row ? this.joined(row) : null;
      return result(joined ? [joined] : []);
    }
    if (sql.includes("WHERE race_id = $1 AND type = 'FINISH_POSITION'"))
      return result(this.markets.filter((row) => row.race_id === String(first) && this.isWin(row)));
    if (sql.startsWith('SELECT status FROM market.markets WHERE market_id = $1')) {
      const row = market(first);
      return result(row ? [{ status: row.status }] : []);
    }
    if (sql.startsWith('SELECT price_version FROM market.markets WHERE market_id = $1')) {
      const row = market(first);
      return result(row ? [{ price_version: row.price_version }] : []);
    }
    if (sql.startsWith('SELECT market_id, price_version FROM market.markets WHERE market_id = ANY')) {
      const wanted = ids(first);
      return result(
        this.markets
          .filter((row) => wanted.includes(row.market_id))
          .map(({ market_id, price_version }) => ({ market_id, price_version })),
      );
    }
    if (sql.includes('FROM market.selections WHERE market_id = ANY')) return result(this.selectionsOf(ids(first)));
    if (sql.includes('FROM market.selections WHERE market_id = $1')) return result(this.selectionsOf([String(first)]));
    if (sql.startsWith('SELECT l.*, b.stake')) {
      const users = ids(first);
      const onRace = (bet: FakeBet) =>
        this.legs.some((leg) => leg.user_id === bet.user_id && leg.bet_id === bet.bet_id && leg.race_id === second);
      const open = this.bets.filter((bet) => users.includes(bet.user_id) && bet.status === 'ACCEPTED' && onRace(bet));
      return result(
        open
          .flatMap((bet) =>
            this.legs
              .filter((leg) => leg.user_id === bet.user_id && leg.bet_id === bet.bet_id)
              .map((leg) => Object.assign({ stake: bet.stake }, leg)),
          )
          .toSorted(
            (a, b) =>
              Number(a.user_id) - Number(b.user_id) || Number(a.bet_id) - Number(b.bet_id) || a.leg_no - b.leg_no,
          ),
      );
    }
    if (sql.startsWith('SELECT * FROM betting.bet_legs WHERE user_id = $1 AND bet_id = $2'))
      return result(
        this.legs
          .filter((leg) => leg.user_id === String(first) && leg.bet_id === String(second))
          .toSorted((a, b) => a.leg_no - b.leg_no),
      );
    throw new Error(`unexpected query: ${sql}`);
  }

  pool(): Pool {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { query: (sql: string, params?: unknown[]) => this.query(sql, params) } as unknown as Pool;
  }
}

export class FakeRedis {
  hashes = new Map<string, Record<string, string>>();
  strings = new Map<string, string>();
  calls: string[] = [];

  client(): Redis {
    const fake = {
      hGetAll: async (key: string) => {
        this.calls.push(`hGetAll ${key}`);
        return this.hashes.get(key) ?? {};
      },
      mGet: async (keys: string[]) => {
        this.calls.push(`mGet ${keys.join(',')}`);
        return keys.map((key) => this.strings.get(key) ?? null);
      },
      get: async (key: string) => {
        this.calls.push(`get ${key}`);
        return this.strings.get(key) ?? null;
      },
      set: async (key: string, value: string) => {
        this.calls.push(`set ${key}`);
        this.strings.set(key, value);
        return 'OK';
      },
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return fake as unknown as Redis;
  }
}
