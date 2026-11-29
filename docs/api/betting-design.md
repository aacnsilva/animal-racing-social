# Betting & Racing Design (v1)

Design for the racing engine and betting API. Spec origin: issue #1.
Machine-readable contracts live next to this file:

- [`openapi.yaml`](./openapi.yaml): REST API
- [`events.md`](./events.md): Kafka topics and event schemas

> All amounts are **fictional points**. "Cash-out" means settling a bet early
> for points; nothing has real-money value.

## 1. Principles

1. **The script is secret, the clock is public.** A race is fully simulated
   before it starts and the script is sealed. Only the Race Broadcaster reads
   it, releasing one tick at a time on wall-clock time. Nothing else (clients,
   odds engine, cash-out) ever sees future ticks.
2. **Provably fair.** `seedHash` and `scriptHash` are published when the race is
   scheduled. Seed and full script are revealed at `FINISHED`, so anyone can
   re-run the engine and verify.
3. **Everything is a market.** Win, positions, podium, tricast and live lap bets
   all share one `Market → Selection → Bet` model.
4. **Odds from revealed state only.** The Odds Engine runs its own Monte Carlo
   from current positions, stamina and public stats, never from the script.
5. **Ledger, not balance.** Wallet balance = sum of immutable ledger entries.
   Every entry is keyed by a unique business id (`betId`, …), so replayed
   events are harmless.
6. **Live actions are delayed.** In-running bets and cash-outs are accepted
   asynchronously after a short delay (`acceptDelayTicks`, default 2) and
   re-checked against the price at that moment.

## 2. Services

```
Scheduler ──► Race Engine ──(sealed script)──► Script Store
                                                   │
                                Race Broadcaster ◄─┘   (one loop per live race)
                                       │ race.ticks
            ┌──────────────┬───────────┼──────────────┬─────────────┐
       Odds Engine    Market Manager   Settlement     SSE Gateway   Stable (aging)
            │ market.events   │            │ bet.events     │
            └───────► Bet Service ◄────────┘          Browser (three.js)
                          │
                       Wallet (ledger)
```

| Service          | Responsibility                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| Scheduler        | Owns the daily race programme; picks entrants; triggers script generation before each race.                 |
| Race Engine      | Chooses track/laps for a target duration, simulates, seals the script. Stateless.                           |
| Race Broadcaster | Publishes `RaceTick` at `startAt + tick × tickMs`. Many races run concurrently, one partition key per race. |
| Odds Engine      | On each tick: Monte Carlo rest-of-race from revealed state → prices for every open market.                  |
| Market Manager   | Opens/suspends/closes markets on race progress (e.g. closes `LEADER_AT_LAP` laps before checkpoints).       |
| Bet Service      | Validates bets and cash-outs, applies acceptance delay, reserves stake.                                     |
| Settlement       | Results markets on `LapCompleted` / `RaceFinished`; emits `BetSettled`.                                     |
| Wallet           | Consumes bet events, writes ledger entries.                                                                 |
| Stable           | Animal lifecycle: aging, form history, retirement, new recruits.                                            |
| SSE Gateway      | Fans `race.ticks` + `market.events` + user's `bet.events` to browsers.                                      |

## 3. Race lifecycle

```
SCHEDULED ─► OPEN ─► LOCKED ─► LIVE ─► FINISHED ─► SETTLED
 (entrants,   (pre-race   (startAt−60s:   (ticks, in-running   (seed+script   (all markets
  script       markets)    pre-race        markets, cash-out)   revealed)      resulted)
  sealed)                  bets closed)
```

- The script is generated and sealed **at scheduling**, so `seedHash` /
  `scriptHash` are committed before the first bet is accepted.
- Pre-race betting is open from scheduling until **`startAt − 60 s`**
  (`LOCKED`). In-running markets and cash-out open at `startAt`.
- Scheduling horizon is config (`SCHEDULE_HORIZON_HOURS`, default 24); the
  race card is visible that far ahead.
- Multiple races may be `LIVE` simultaneously.

### Finish order: no ties, ever

Finish order is decided by exact crossing time, interpolated inside the
tick (`t = tick + (lineDist − dist₀)/(dist₁ − dist₀)`). If two crossing times
are bit-for-bit equal, the engine breaks the tie with the race's incident
RNG stream ("photo finish", emitted as a `PHOTO_FINISH` event). The same
rule applies to `LEADER_AT_LAP` checkpoints. Settlement never handles dead heats.

### Duration

- Fixed tick rate: **`tickMs = 500`**.
- Target duration **120–600 s** → 240–1200 ticks.
- The engine chooses `laps` and `trackLength` per race class; exact finish tick
  is only known after simulation and is **never published** before the race
  ends (it would leak the winner's pace). Public metadata shows `laps` and
  `estimatedDurationSec`.

| Class     | Laps  | Approx. duration |
| --------- | ----- | ---------------- |
| SPRINT    | 3–4   | 2–3 min          |
| STANDARD  | 6–8   | ~5 min           |
| ENDURANCE | 12–15 | up to 10 min     |

### Venues

- **12 fixed venues: 4 per class** (SPRINT, STANDARD, ENDURANCE). The
  Scheduler picks one at random when it schedules a race; the venue is public
  from `SCHEDULED` onward.
- A venue is versioned static data shared by engine and client:

```jsonc
{
  "id": "v_dune_loop",
  "version": 3,
  "class": "STANDARD",
  "lanes": 8,
  "lapLength": 520,
  "lapsRange": [6, 8],
  "surface": "SAND",
  "segments": [
    { "type": "STRAIGHT", "length": 140 },
    { "type": "CURVE", "radius": 45, "angle": 180 },
    { "type": "UPHILL", "length": 60, "grade": 0.08 },
    { "type": "STRAIGHT", "length": 90 },
    { "type": "CURVE", "radius": 35, "angle": 180 },
  ],
  "assets": { "model": "venues/dune_loop/v3.glb" },
}
```

- **Races are single-species.** Entrants are always the same species. Venues
  belong to a habitat (derived from the surface): terrain venues are shared by
  horses and giraffes, aquatic venues by sharks and octopuses, and each species
  has its own surface/segment affinities.

Draft venue roster:

| Class     | Venue           | Surface | Character                             |
| --------- | --------------- | ------- | ------------------------------------- |
| SPRINT    | Meadow Dash     | GRASS   | Flat, one gentle curve, pure speed    |
| SPRINT    | Dune Drag       | SAND    | Straight sand strip, stamina tax      |
| SPRINT    | Frost Strip     | ICE     | Short, slippery curves (stumble risk) |
| SPRINT    | Canyon Chute    | DIRT    | Downhill start, uphill finish         |
| STANDARD  | Dune Loop       | SAND    | Classic oval with a hill              |
| STANDARD  | Riverside Oval  | GRASS   | Wide, balanced, the "neutral" venue   |
| STANDARD  | Mudflat Ring    | MUD     | Heavy going, favours stamina          |
| STANDARD  | Hairpin Hollow  | DIRT    | Tight hairpins, favours acceleration  |
| ENDURANCE | Summit Circuit  | DIRT    | Long climbs and descents              |
| ENDURANCE | Glacier Grand   | ICE     | Long laps, consistency matters        |
| ENDURANCE | Jungle Marathon | MUD     | Mixed terrain, attrition race         |
| ENDURANCE | Coastal Classic | SAND    | Long straights, wind-swept sand       |

Aquatic venues: two swimming pools, two aquariums and two open-sea courses.

| Class     | Venue          | Surface  | Character                                  |
| --------- | -------------- | -------- | ------------------------------------------ |
| SPRINT    | Lido Sprint    | POOL     | Outdoor lido, clean lanes, sweeping turns  |
| SPRINT    | Reef Tank Rush | AQUARIUM | Reef tank, four tight corners by the glass |
| STANDARD  | Harbour Swell  | OPEN_SEA | Down into the swell and back up every lap  |
| STANDARD  | Olympic Pool   | POOL     | Long racing lanes, tight turns at each end |
| ENDURANCE | Grand Aquarium | AQUARIUM | Winding laps around the rockwork           |
| ENDURANCE | Open Sea Grand | OPEN_SEA | Long laps between buoys, stamina decides   |

- The engine simulates in 1D (`dist`, `lane`) and looks up the segment at each
  distance for modifiers (curves penalize velocity, uphill drains stamina,
  surface favors certain species).
- The client builds three.js geometry from the same `segments` (plus the
  decorative `.glb`), so positions always match.
- **Laps are chosen per race** within `lapsRange` to hit the class's target
  duration; the venue's lap length is fixed.
- Venues are versioned: a race records `venueId + venueVersion`, so replays
  and seed verification stay valid after a venue is edited.
- Venue-specific form is tracked (wins/podiums per venue) and shown with the
  animal's stats ("course specialist").

### Race script (private until FINISHED)

```jsonc
{
  "raceId": "r_…",
  "seed": "…",
  "tickMs": 500,
  "track": { "length": 400, "laps": 7, "shape": "oval" },
  "ticks": [
    {
      "tick": 0,
      "lap": 1,
      "entrants": [{ "id": "e1", "dist": 0.0, "lane": 2, "speed": 0, "staminaPct": 100, "state": "RUNNING" }],
      "events": [],
    },
  ],
}
```

`state`: `RUNNING | SPRINTING | TIRED | STUMBLED | FINISHED`.
`events`: `OVERTAKE{a,b}`, `STUMBLE{id}`, `SPRINT{id}`, `LAP{id,lap}`, `FINISH{id,pos}`.

The browser buffers ~1 tick and interpolates `dist`/`lane` for 60 fps three.js
rendering; `state` selects animation clips and `events` drive camera cuts and
sound. Late joiners fetch revealed ticks via `GET /races/{id}/ticks`.

## 4. Animals, aging and history

All stats are public.

```
Animal { id, name, species, bornAt, ageRaces, status: ACTIVE|RETIRED,
         base: { velocity, stamina, acceleration, consistency },
         current: { … }   // base × ageFactor
}
```

- **Age is calendar-driven: 1 real day = 1 animal week** (≈ 52 days = 1 animal
  year). The Stable runs a daily job that advances every active animal and
  emits `AnimalAged`. Racing does not age an animal (but may add fatigue later).
- **ageFactor** follows a per-species curve: rises to a peak (prime), then
  declines. Species have different curves (ants peak fast and fade fast;
  tortoises the opposite). Example: a horse is a ROOKIE for its first ~3 animal
  years (~150 days), PRIME until ~8 (~420 days), then VETERAN.
- Ages shown in the UI as animal years/weeks (`ageWeeks`), so players feel it.
- **Retirement** when `current` falls below a species threshold or max age; the
  Stable recruits a new randomized animal to keep rosters full
  (`AnimalRetired`, `AnimalRecruited` events, which also make good social content).
- **Stats are snapshotted** onto the entrant at scheduling time. A race and its
  bets are always judged on the stats shown when betting opened.
- **History**: every finished race appends a `RaceResult` row per animal
  (position, time, lap leaders, stats snapshot). Exposed as form
  (`last5: [1,3,2,6,1]`), win %, podium %, and per-class records.

The Odds Engine's pre-race prices use current stats; form is informational
(and can later feed a small "form" adjustment).

## 5. Markets

| Type                      | Params              | Selection             | Window                                                                                                                  |
| ------------------------- | ------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `FINISH_POSITION`         | `position: 1\|2\|3` | entrant               | OPEN → closes one lap before half distance (pre-race only for SPRINT)                                                   |
| `TOP_N`                   | `n: 3`              | entrant               | same as `FINISH_POSITION`                                                                                               |
| `AGAINST_FINISH_POSITION` | `position: 1\|2\|3` | entrant               | OPEN only (pre-race)                                                                                                    |
| `AGAINST_TOP_N`           | `n: 3`              | entrant               | OPEN only (pre-race)                                                                                                    |
| `TRICAST`                 | —                   | exact `[1st,2nd,3rd]` | OPEN only (pre-race)                                                                                                    |
| `LEADER_AT_LAP`           | `lap: k`            | entrant               | opens with the race; closes when the leader starts lap `k - lapsBeforeCheckpoint` (at lock if that is lap 1 or earlier) |

`FINISH_POSITION{position:1}` is the plain win market.
Against markets (`AGAINST_*`) back an entrant to miss the target: an
`AGAINST_FINISH_POSITION{position:1}` selection wins when that entrant does not
win, and `AGAINST_TOP_N{n:3}` when it does not finish in the top 3. They are
priced from the complement (`1 − p`) of the same Monte Carlo table, so short
prices are normal. Any entrant outside the target, including one that does not
finish, wins the against selection. If the underlying market has no result, the
against market is voided too.
`LEADER_AT_LAP` markets are generated from the lap count (every 2–3 laps, never
the final lap) and are **not offered for SPRINT** races.

### Market templates (configurable)

Which markets a race gets comes from admin-editable templates per race
class, not code:

```jsonc
{
  "class": "STANDARD",
  "markets": [
    { "type": "FINISH_POSITION", "params": { "position": 1 }, "closes": { "lapsBeforeHalf": 1 } },
    { "type": "FINISH_POSITION", "params": { "position": 2 }, "closes": { "lapsBeforeHalf": 1 } },
    { "type": "FINISH_POSITION", "params": { "position": 3 }, "closes": { "lapsBeforeHalf": 1 } },
    { "type": "TOP_N", "params": { "n": 3 }, "closes": { "lapsBeforeHalf": 1 } },
    { "type": "AGAINST_FINISH_POSITION", "params": { "position": 1 }, "closes": { "at": "LOCK" } },
    { "type": "AGAINST_TOP_N", "params": { "n": 3 }, "closes": { "at": "LOCK" } },
    { "type": "TRICAST", "closes": { "at": "LOCK" } },
    { "type": "LEADER_AT_LAP", "every": 2, "closes": { "lapsBeforeCheckpoint": 1 } },
  ],
}
```

Default: all classes share the same markets; SPRINT omits `LEADER_AT_LAP`.
Win, 2nd, 3rd and top-3 markets close `lapsBeforeHalf` laps before half
distance, when the leader starts lap `⌊laps / 2⌋ − lapsBeforeHalf` (STANDARD and
ENDURANCE use 1: an 8-lap race closes as the leader starts lap 3). A cutoff of
lap 1 or earlier makes the market pre-race only, closing at lock. SPRINT finish
markets are pre-race only (`closes: { at: "LOCK" }`), and against markets
close at lock in every class. The older `lapsBeforeEnd` and `atLap: "last"`
cutoffs are still accepted.
Leader-at-lap markets open with the race and close `lapsBeforeCheckpoint`
laps before their checkpoint (STANDARD 1, ENDURANCE 2): the lap-4 market closes
as the leader starts lap 3. A market whose cutoff is lap 1 or earlier (the
lap-2 market) is pre-race only and closes at lock. The older
`opens: START` + `closes.ticksBeforeCheckpoint` form is still accepted.
Template changes apply to races whose markets are created afterwards. The
scheduler cancels (refunding any bets) and relists upcoming races still on an
older market template or on an engine version the odds engine can no longer
price, so every listed race gets live odds and the current markets.

**Tricast** has N×(N−1)×(N−2) combinations, so it isn't listed; clients request a
quote: `POST /markets/{id}/quotes { order: [a,b,c] }`.

### Market states

`OPEN ⇄ SUSPENDED → CLOSED → RESULTED`. Suspended during sharp events
(stumble, overtake in the top 3) and just before checkpoints.

### Pricing

- Probability `p` from 2k–5k Monte Carlo runs of the remaining race per tick,
  with hidden form, pace and pacing error conditioned on the revealed state
  (`race-engine.md` §3), so `p` matches how often outcomes actually happen.
- `price = 1 / (p × (1 + margin))`, `margin ≈ 5%`, clamped to [1.01, 1000].
  A selection is never offered above fair odds (`p × price ≤ 1`): when 1.01
  would beat the model (`p > 1/1.01`) it is offered at 1.00.
- Every price change bumps the market's `priceVersion`.

## 6. Bets

```
POST /v1/markets/{marketId}/bets   Idempotency-Key: <uuid>
{ "selection": { "entrantId": "e3" } | { "order": ["e3","e1","e5"] },
  "stake": 100,
  "acceptedPrice": 4.20, "priceVersion": 37,
  "acceptPriceChanges": "NONE" | "BETTER" | "ANY" }
→ 202 { betId, status: "PENDING" }
```

- **No stake limits.** Minimum 1 point, maximum = available balance (all-in
  allowed). The balance check and stake debit are one atomic ledger write
  (`SELECT … FOR UPDATE` on the user's wallet row or a conditional insert), so
  concurrent bets across races can't overspend.
- Pre-race (`OPEN` race, until `startAt − 60 s`): validated immediately, delay 0.
- In-running: accepted after `acceptDelayTicks`, re-priced against the then
  current version and the `acceptPriceChanges` policy. Live prices move every
  tick, so in-running bets allow a relative drift of `LIVE_PRICE_TOLERANCE`
  (default 10%): `NONE` accepts the current price within ±10% of the quoted
  one, `BETTER` accepts any longer price or a drop of up to 10%, `ANY` accepts
  any price. The bet locks the price current at acceptance. Pre-race bets keep
  the exact match.
- The Odds Engine reuses one Monte Carlo seed per race (common random numbers),
  so tick-to-tick price moves come from race state rather than sampling noise.
- Cash-out quotes are not invalidated by a price version bump; the worker
  re-values at acceptance and rejects below the user's `minAmount`.
- On accept, stake is debited (`BET_STAKE`). Price is **locked** at acceptance.

Bet states: `PENDING → ACCEPTED → (WON | LOST | VOID | CASHED_OUT)` or `PENDING → REJECTED`.

## 6a. Combo bets (multi-race accumulators)

One bet with **2–N legs, each on a different race**. It wins only if every
leg wins; the price is the product of the leg prices, so the payout grows with
the risk.

```
POST /v1/bets/combos   Idempotency-Key: <uuid>
{ "legs": [
    { "marketId": "m_r1_win", "selection": { "entrantId": "e3" }, "acceptedPrice": 3.10, "priceVersion": 12 },
    { "marketId": "m_r2_top3", "selection": { "entrantId": "e7" }, "acceptedPrice": 1.80, "priceVersion": 40 }
  ],
  "stake": 200,
  "acceptPriceChanges": "NONE" }
→ 202 { betId, type: "COMBO", status: "PENDING", combinedPrice: 5.58 }

POST /v1/bets/combos/quote  { legs[] }   → { combinedPrice, legs[{price, priceVersion}] }
```

Rules:

- **Legs** (2 to `COMBO_MAX_LEGS`, config, default **8**) must be on **different races** in the
  **same season**. Any market type is allowed, including tricast and
  live markets.
- **Price** = `Π leg.lockedPrice`, locked at acceptance. **No combo bonus.**
- **Same-race legs are blocked** (`COMBO_SAME_RACE`): outcomes in one race are
  correlated, so multiplying prices would overpay. Possible later as a
  separately priced same-race product.
- **Acceptance**: if every leg is pre-race, it's accepted immediately. If any leg
  is in-running, the whole combo waits the live acceptance delay, and every
  leg is re-checked against its current `priceVersion` and the
  `acceptPriceChanges` policy. One rejected leg rejects the combo.
- **Settlement** per leg, as each market results:
  - leg LOST → combo LOST immediately (remaining legs are not needed);
  - leg WON → continue;
  - leg VOID (race cancelled) → leg price becomes 1.00, combo continues
    (a combo left with a single leg settles like a single);
  - all legs WON → payout `stake × Π lockedPrice` (void legs = 1.00).
- **Cash-out** (full only), while not lost:
  `fair = stake × Π lockedPrice × Π pNow(unsettled legs)`, minus the cash-out
  margin. `pNow` for a race not yet started is its current pre-race probability.
  Quotes expire on the next reprice of **any** unsettled leg.
- **Leaderboards**: a combo counts as one settled bet.

Implementation:

- A combo spans partitions, so it doesn't use the race-keyed bet pipeline.
  `bet.commands` for combos are keyed by `betId`; the acceptance worker
  reads leg prices from the Redis price cache (`price:{marketId}` →
  `{version, selections}`), which the Odds Engine updates alongside
  `PriceUpdated`.
- Settlement emits `LegSettled{betId, legId, outcome}` (key `betId`); a
  **Combo Aggregator** consumer folds legs into `BetSettled`. That's a small
  saga, and a nice showcase for the event-driven part of the portfolio.
- Data model: every bet has `legs[]`; a single is a bet with one leg
  (`type: SINGLE | COMBO`), so history, cash-out and the ledger share one path.

## 7. Cash-out (full only)

Value of an accepted, unsettled bet:

```
pNow      = odds engine's current probability that the bet wins
fair      = stake × lockedPrice × pNow
cashOut   = floor(fair × (1 − cashOutMargin))      // cashOutMargin ≈ 5%
```

(For single selections this is ≈ `stake × lockedPrice / currentPrice`.)

```
GET  /v1/bets/{betId}/cashout          → { amount, quoteId, priceVersion, expiresAtTick }
POST /v1/bets/{betId}/cashout          Idempotency-Key
     { quoteId, minAmount }            → 202 PENDING → CASHED_OUT | REJECTED
```

- Full cash-out only: the bet is closed entirely.
- Same acceptance delay as live bets; rejected if the value drops below
  `minAmount`, the market is suspended, or the bet has settled.
- Live cash-out values are pushed over SSE (`cashout.updated`) for the
  user's open bets.

## 8. Wallet

Ledger entry types: `SIGNUP_GRANT`, `DAILY_GRANT`, `BET_STAKE (−)`,
`BET_PAYOUT (+)`, `BET_REFUND (+, void)`, `CASHOUT (+)`.
Unique constraint `(type, refId)` makes every consumer idempotent.
Amounts: **`SEASON_GRANT` = 1 000** points at season start (and on signup
mid-season); **`DAILY_GRANT` = 50** points per day after that.
Because all-in is allowed, `DAILY_GRANT` is the safety net that gets busted
players back in the game. On top of that, a busted player (balance 0, no open
bets) gets a free **`LIFESAVER` = 500** points every time (unlimited); paid lifesavers
are on the roadmap (see `platform.md` §3a).

## 8a. Seasons & leaderboards

- A **season** is a fixed calendar window (default 4 weeks) with status
  `UPCOMING | ACTIVE | ENDED`. Every ledger entry carries `seasonId`.
- **No race spans two seasons.** The Scheduler's last race of a season
  starts at `endsAt − 1 h`, so every bet is placed and settled inside one season.
- At season start each user gets a fresh season wallet (`SEASON_GRANT`);
  the previous season's balance is frozen as its final score.
- **Leaderboard** (per season) counts **settled bets only**. Open bets are
  ignored: `rankScore = balance + stakes currently in open bets`, so placing a
  bet doesn't move you until it settles (won, lost or cashed out).
  Secondary boards: biggest single payout, best ROI and longest win streak.
  ROI and streak boards need **≥ 20 settled bets** to rank.
- Implemented as a Kafka consumer of `wallet.events` / `bet.events` that
  maintains Redis sorted sets (`lb:{seasonId}:balance`, …). Postgres is the
  source of truth; Redis can be rebuilt by replaying the topics.
- Season end emits `SeasonEnded{seasonId, top[]}`, which the social feed can
  turn into champion posts.

## 9. Concurrency & partitioning

- Many concurrent races. All race-scoped topics are keyed by `raceId`, so a
  race's ticks, prices and bet commands are totally ordered on one partition.
- `bet.events` is keyed by `userId` so a user's wallet updates are ordered.
- Bet Service and Odds Engine are partition-assigned consumers; scaling = more
  partitions + instances. On a single 4 GB VPS: 6 partitions per topic, one
  instance each.
- Broadcaster leadership per race via Kafka consumer group on
  `race.lifecycle` (one owner per partition); on failover the new owner resumes
  from the last published tick using wall-clock time.
