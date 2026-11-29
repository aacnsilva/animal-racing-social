# Implicit invariants audit

Audit date: 2026-11-28, against `main` at `3584f0d`.

The audit lists the invariants the code relies on without stating them, and gives each one a status:

- **PROVEN**: an argument from the code, plus a machine check where noted.
- **COUNTEREXAMPLE**: a concrete input or interleaving that breaks the invariant, run against the real code unless marked _trace only_.

Reproducers live in [`invariants-repro/`](invariants-repro). See [How to run the reproducers](#how-to-run-the-reproducers).

## Summary of counterexamples

| #   | Invariant                                                      | Severity | Reproducer                                   |
| --- | -------------------------------------------------------------- | -------- | -------------------------------------------- |
| W5  | Every debited (ACCEPTED) bet is eventually settled             | High     | `settlement-race.ts`                         |
| E13 | Tricast prices carry the house margin under the engine's model | High     | `engine-repro tricast` + `tricast-ev.ts`     |
| E12 | Every offered price has bettor EV ≤ 1 under the model          | Medium   | `engine-repro outsider`, `engine-repro live` |
| B1  | A locked price is a price the book actually offered            | Medium   | `pricing-checks.ts`                          |
| W1  | `wallet.balance = Σ ledger.amount`                             | Medium   | `wallet-precision.ts`                        |
| A3  | An arcade room always has a host who is in the room            | Medium   | `arcade-host.ts`                             |
| W6  | Lifesaver `PENALIZED` ⇔ the last applied move was a penalty    | Low      | `lifesaver-order.ts`                         |
| E14 | Every venue the admin API accepts is valid for the engine      | Low      | `engine-repro venue`                         |
| A2  | Arcade finish order reflects the race                          | Low      | `arcade-finish.ts`                           |
| E10 | Pre-race odds are reproducible from the seed                   | Info     | `engine-repro threads`                       |
| S1  | `rank_score` reflects the latest wallet state                  | Low      | _trace only_                                 |
| B7  | Cash-out `Idempotency-Key` replays instead of failing          | Low      | _trace only_                                 |
| M2  | In-running markets close at their cutoff tick                  | Low      | _trace only_                                 |

## Remediation

Fixed on 2026-11-29. Rerun against the fixes, every reproducer below now shows the invariant holding. The DB-backed regression tests in `server/test/db/invariants.db.test.ts` run when `TEST_DATABASE_URL` points at a disposable database with the migrations applied. They truncate tables, and they are skipped otherwise.

| #   | Fix                                                                                                                                                                                                                                                                                                                                               | Regression tests                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| W5  | `processBet` takes a shared advisory lock per race (`lib/resultLock.ts`), then re-reads its markets in the accepting transaction. `resultMarket`/`voidMarket` take the exclusive lock first. A bet whose market resulted or voided during the debit is rejected `MARKET_CLOSED`, and the wallet refunds the stake when it consumes `betRejected`. | `invariants.db.test.ts` (W5 ×3)                                                                                                            |
| E13 | The odds engine counts the joint top-3 order in the same Monte Carlo pass (`ProbabilityTable::trifecta`) and publishes it per tricast selection (`orders`, stored in `market.selections.tricast_orders`). Tricast `p = max(joint, Harville)`. Harville is normalised and splits a stage evenly when the remaining runners never won.              | `trifecta_joint_distribution_matches_the_position_marginals`, `*_e13` (Rust), `pricing.test.ts`, `betting.property.test.ts` (E13)          |
| E12 | `price()` / `priceFromProbability()` fall back to the largest whole-cent price with `p · price ≤ 1`, never below 1.00. Prices with `p ≤ 1/1.01` at the shipped margin are unchanged. The shared grid hash is now `99eb3503…772d44` from both languages.                                                                                           | `near_certain_selections_never_price_above_fair_e12`, `offered_prices_keep_the_house_edge_for_any_margin_e12`, `pricing.test.ts` (E11/E12) |
| B1  | `decidePrice` always locks the current offer. The client's `acceptedPrice` is only used for the tolerance check.                                                                                                                                                                                                                                  | `acceptance.test.ts`, `betting.property.test.ts` (B1)                                                                                      |
| W1  | The ledger reads balances as text and does wallet arithmetic in `BigInt`. It refuses a change that would pass `BIGINT`.                                                                                                                                                                                                                           | `wallet.test.ts`, `invariants.db.test.ts` (W1)                                                                                             |
| A3  | `Room.join` and `Room.leave` hand the host to the lowest-slot connected player whenever the host is not connected.                                                                                                                                                                                                                                | `arcade.property.test.ts` (A3)                                                                                                             |
| W6  | The lifesaver's last move is ordered by `entry_id DESC` only.                                                                                                                                                                                                                                                                                     | `invariants.db.test.ts` (W6)                                                                                                               |
| E14 | `parseVenue` rejects curve angles `≤ 0`, as `venue.rs` does.                                                                                                                                                                                                                                                                                      | `admin.test.ts` (E14)                                                                                                                      |
| B7  | The cash-out route replays an existing cash-out with the same key, before and after the insert's unique violation. Cash-out replies use their own Redis namespace.                                                                                                                                                                                | `invariants.db.test.ts` (B7), `admin.test.ts` (B7)                                                                                         |

Tricast residual: on the four `engine-repro tricast` fields, the largest bettor EV over orders seen at least 200 times in 20 000 independent runs is 1.01–1.13, down from 2.33. It only occurs on orders near 1% probability. That is the sampling error between the 5 000-run pricing table and the independent estimate, the same error every Monte Carlo-priced market carries.

## Rust engine and provable fairness

### E1 RNG output ranges: PROVEN

`Stream::uniform` returns `(u64 >> 11) · 2⁻⁵³ ∈ [0, 1 − 2⁻⁵³]` (`engine/crates/race-engine-core/src/rng.rs:24`). So `exponential = −ln(1 − u)` takes `ln` of a value in `[2⁻⁵³, 1]` and is finite. `normal` only uses pairs with `0 < r² < 1`, so `ln(r²)/r²` is finite. `below(b)` is in `[0, b)`, with a modulo bias of at most `b/2⁶⁴`.

### E2 Independent per-entrant streams: PROVEN

`SeededStreams::new` (`rng.rs:75`) gives the incident stream ChaCha20 stream 0 and entrant `i` stream `i + 1`, all from the same 256-bit seed. ChaCha streams with different stream ids share no keystream blocks, so one entrant's draws never move another entrant's sequence.

### E3 Script determinism and finiteness: PROVEN (machine-checked sample)

`simulate` (`simulate.rs:13`) is a pure function of `(params, venue, inputs, seed)`: no clock, no thread scheduling, `libm` for transcendental functions, and `round2` maps `−0.0` to `0.0` (`script.rs:16`). `Num` serialises a non-finite value as JSON `null`, and that would fail to deserialise in `verify_script_bytes`, so the self-verification round trip also checks that every value is finite. `engine-repro extreme` runs this round trip on 48 boundary-stat races (velocity and acceleration ∈ {0.001, 999.999}, stamina ∈ {0, 100}, consistency ∈ {0, 1}, three venues): 0 failures. The existing `golden`/`determinism` tests also pass.

### E4 At most one sealed seed per race: PROVEN

`seal` (`engine/services/race-engine/src/worker.rs:400`) runs `UPDATE racing.races SET seed_hash…, script_hash… WHERE race_id = $1 AND seed_hash IS NULL AND script_hash IS NULL` and inserts into `sealed.race_scripts` (PK `race_id`) in the same transaction. Under READ COMMITTED a concurrent second UPDATE waits on the row lock and re-checks the predicate against the committed row, so it updates 0 rows and takes the `Ok(None)` republish path.

### E5 The seed and script stay secret until the final tick: PROVEN

The only code that writes `racing.races.seed` is `finish` (`engine/services/race-broadcaster/src/race.rs:417`), which runs after the tick loop and is guarded by `status = 'LIVE'`. `db/grants.sql:16-17` revokes schema `sealed` from every service role. It then grants `ars_race_engine` only `INSERT` plus `SELECT (race_id, sealed_at)`, and grants `ars_broadcaster` access. The API serves `/script` only for `FINISHED`/`SETTLED` races (`server/src/services/api/races.ts:22`). The odds engine never reads `sealed` and conditions only on revealed tick state (`outcome.rs:116`).

### E6 Sealed blobs are bound to their race: PROVEN

AES-256-GCM uses AAD = `race_id` and a fresh random 96-bit nonce for each seal (`engine/crates/ars-infra/src/sealing.rs:72`). Moving a blob to another race or flipping any bit fails authentication (unit test `seals_and_opens_with_race_id_as_aad`). The nonce-collision probability stays negligible up to about 2³² seals.

### E7 The commitment is checked against the published hashes: PROVEN, with one caveat

The browser verifier compares `sha256(seed)` and `sha256(script)` with the `seedHash`/`scriptHash` published before betting opened (`web/src/race/RaceResult.tsx:52`). Caveat: the `race-engine verify` CLI (`verify.rs:76`) only checks that the script reproduces itself and never compares it with the published commitment, so a user of the CLI has to compare the hashes by hand.

### E8 A regenerated replay equals the sealed script: PROVEN for the scheduler path

After retention, `scriptBytes` re-simulates from `racing.race_entrants` (`races.ts:30`), not from the `GenerateScript` entrants. Both come from the same JS objects in `scheduleRace` (`scheduler/main.ts:146-230`). A `NUMERIC(6,3)` value becomes a JS double, then shortest-repr JSON, then JSONB numeric, then back to the same double, and proto `double` is exact. Latent gap: `input_mismatches` (`worker.rs:215`) does not compare entrants, so a future producer that sends different entrants would break replay verification silently.

### E9 The finish-position table is doubly stochastic: PROVEN (machine-checked)

Each Monte Carlo run adds exactly one count per (entrant, rank) of a permutation (`outcome.rs:300`), so each row and each column sums to `runs`. `engine-repro threads` asserts both sums equal 1 within 1e-9.

### E10 Pre-race odds are reproducible from the seed: COUNTEREXAMPLE (informational)

`estimate_probabilities` gives worker `w` stream `w` and a share that depends on `threads` (`outcome.rs:420-425`), and `threads` comes from `ODDS_THREADS` or the core count (`odds-engine/src/main.rs:62`). Same seed `[9;32]` and 2000 runs: `win(e1) = 0.2455` with 1 thread and `0.2395` with 4 threads. Two runs with the same thread count are identical. This only matters if anyone expects odds to be replayable on different hardware.

### E11 Rust `price()` and TS `priceFromProbability()` are the same function: PROVEN (exhaustive grid)

Both compute `clamp(round(100 / (max(p, 0.5/runs) · (1+m))) / 100, 1.01, 1000)` with the same IEEE operation order. `Math.round` and `f64::round` agree for positive arguments. The SHA-256 over the 10⁶-point grid `p = k/10⁶` is `1826e685…650248` from both `pricing-checks.ts` and `engine-repro grid`.

### E12 House edge on every selection (p · price ≤ 1): COUNTEREXAMPLE, medium

`price` clamps to a 1.01 minimum (`odds-engine/src/pricing.rs:68`, `server/src/domain/pricing.ts:17`). For any `p > 1/1.01 ≈ 0.990099` the offered 1.01 has model EV `p · 1.01 > 1`. Reproduced with the shipped templates:

- Pre-race, ENDURANCE `v_jungle_marathon`: nine prime horses and one aged outsider. `AGAINST_FINISH_POSITION(1)` on the outsider: `p = 1.0000`, price 1.01, EV 1.0100. `AGAINST_TOP_N(3)`: `p = 0.9994`, EV 1.0094.
- In-running (`engine-repro live`): at 50%, 75% and 90% of the race there are 8, 11 and 17 selections at 1.01 with `p ≥ 0.995`.
- Combos multiply the edge: 8 legs at `p = 0.999` give EV 1.0742 per point staked.

### E13 Tricast prices carry the margin: COUNTEREXAMPLE, high

Tricast probability is Harville over the stored win probabilities (`server/src/domain/pricing.ts:20`). The odds engine floors each win probability at `0.5/runs` before storing it, so the stored vector can sum to more than 1. Harville also assumes the winner is drawn first and the rest renormalised, which badly underestimates how often an outsider finishes third behind two dominant runners. Six horses on `v_jungle_marathon`: two prime, four near the retirement floor. Stored win probabilities are `[0.5262, 0.4728, 0.0001, 0.0002, 0.0004, 0.0004]`. The real engine (20 000 `simulate_from` runs) finishes `e1 e2 e3` 12.87% of the time. The quote route prices it at **18.14** (Harville p = 0.0525), so bettor EV is **2.33**. `e1 e2 e4` gives EV 1.31. In the degenerate case, `a + b ≥ 1` (two runners won every run, e.g. 0.6 + 0.4) makes `harvilleProbability` return 0, so the price hits the **1000** cap even though the true probability is around 0.15.

### E14 Admin-accepted venues are valid for the engine: COUNTEREXAMPLE, low

`parseVenue` accepts a curve `angle ∈ [−360, 360]` and computes the lap length with `|angle|` (`server/src/services/api/admin.ts:88`). The engine requires `angle > 0` (`venue.rs:71`). A venue published with `angle: -90` or `0` becomes `ACTIVE`. Every race the scheduler picks there then fails in `raceEngine.plan`: the horizon fill skips it, and an admin-scheduled race goes to the DLQ.

### E15 Field size and lanes: PROVEN

`pickEntrants` returns at most `min(size, 10)` animals (`scheduler/main.ts:104`). `insertVenue` always writes `lanes = 10` (`admin.ts:125`), and `validate_entrants` rejects more entrants than lanes, duplicate lanes and duplicate ids (`inputs.rs:85`). `entrantNumber` therefore always sees `e1…e10`.

## Wallet ledger

### W1 Conservation: `balance = Σ amount`: COUNTEREXAMPLE, medium

`applyChange` adds balances as JS `Number`s (`server/src/services/wallet/ledger.ts:103`), and `Number(row.balance)` also loses precision above 2⁵³. Nothing caps balances: `seasonInput` has no maximum for `startingGrant` (`admin.ts:153`), and `/internal/adjust` accepts any safe integer. A season with `starting_grant = 9007199254740991` followed by a daily grant of 50 stores `balance = 9007199254741040` while the ledger sums to `9007199254741041`. `RECONCILIATION_SQL` reports `mismatched: 1, balance_drift: 1`. Without admin action, two capped payouts (`MAX_POINTS` each) cross 2⁵³ the same way. About 1000 of them would pass `BIGINT` max and make the wallet consumer fail.

### W2 `(user_id, type, ref_id)` idempotency: PROVEN, with one latent gap

The duplicate check runs while `wallet.wallets` is locked with `FOR UPDATE`, backed by the unique index. Latent gap: `appendEntry` uses `ON CONFLICT DO NOTHING` after the balance `UPDATE`, so a refId reused in another season of the same user would move the balance without writing a ledger row. No current scheme can do that: bet ids are globally unique, the daily key is serialised by `daily_rewards FOR UPDATE`, and lifesaver and admin keys embed the season or audit id.

### W3 The ledger is append-only: PROVEN (code level)

No code issues `UPDATE` or `DELETE` on `wallet.ledger_entries`. The database does not enforce it: `ars_wallet` holds `DELETE`.

### W4 Each bet closes at most once, so open stake is conserved: PROVEN

Every closing transition requires `status = 'ACCEPTED'` while holding the bet row lock: settlement singles (`settlement/main.ts:73`), combo aggregation (`SELECT … FOR UPDATE`, `combo-aggregator/main.ts:12`) and cash-out (`bet-worker/main.ts:232`). Under READ COMMITTED the second writer re-checks the predicate and updates 0 rows. So at most one of `betSettled` or `betCashedOut` is emitted per bet, the wallet dedupes replays by `(type, refId)`, and each bet's `open_stake` contribution is released exactly once.

### W5 Every ACCEPTED bet is eventually settled: COUNTEREXAMPLE, high

Settlement scans legs only once per `marketResulted`, filtered on `b.status IN ('ACCEPTED','CASHED_OUT')` (`settlement/main.ts:43`). `processBet` checks the market in `legDecision`, then calls the wallet over HTTP, then commits `ACCEPTED` without re-checking the market (`bet-worker/main.ts:118-142`). Trace, run against the real `processBet` and the real ledger with a wallet stub that waits 1.5 s:

1. A live single bet on an `OPEN` `LEADER_AT_LAP` market passes `legDecision` (prices locked).
2. While the debit is in flight, the market goes `CLOSED` and then `RESULTED`. The settlement leg query (read from `settlement/main.ts` at runtime) returns **0 legs** because the bet is still `PENDING`.
3. The debit returns, and the bet becomes `ACCEPTED`.

Final state: bet `ACCEPTED`, leg `OPEN`, market `RESULTED`, wallet `balance 900, open_stake 100`. Nothing ever settles it. The stake stays locked, and the user can never claim a lifesaver because the state stays `WAITING_ON_BETS`. The real window is debit latency compared with the close→result gap (6 ticks, 3 s, for `LEADER_AT_LAP`). Only the `ars.legs.unsettled_on_finished_races` gauge would notice.

### W6 The lifesaver `PENALIZED` rule follows application order: COUNTEREXAMPLE, low

`current()` takes the last non-zero move with `ORDER BY created_at DESC, entry_id DESC` (`wallet/lifesaver.ts:32`). `created_at` is the transaction _start_ time, not the order in which changes were applied. Interleaving: the penalty transaction begins, a daily-grant transaction begins later but takes the wallet lock first and commits, then the penalty takes the whole 1050 balance. The ledger order is grant then penalty, but the grant has the later `created_at`, so the status is `READY` and a 500-point lifesaver can be claimed against a wallet that a penalty emptied. Ordering by `entry_id` would be correct: ids are monotone per process and generated after the lock.

### W7 A penalty never drives the balance negative: PROVEN

`adminPointsDelta = −min(amount, max(balance, 0))`, computed from the balance read under the lock (`domain/adminPoints.ts:10`).

### W8 The daily grant is paid once per UTC day: PROVEN

`daily_rewards … FOR UPDATE`, the `last_claim_day` check and refId `${userId}:${day}` (`wallet/main.ts:117-133`).

## Betting, settlement and cash-out

### B1 Locked price ∈ offered prices: COUNTEREXAMPLE, medium

Pre-race, policy `NONE` uses tolerance 0 and accepts when `|current − accepted| < 0.005`, but it locks the **client-supplied** `acceptedPrice` (`domain/acceptance.ts:17`). `acceptedPrice` is any number ≥ 1 (`betting.ts:303`), and the database keeps 4 decimals. Offered 1000 with claimed 1000.0049 locks 1000.0049: a 1 000 000 stake pays 1 000 004 900 instead of 1 000 000 000, which also gets past the 1000 price cap. On 1.01 selections, 1.0149 adds about 0.5% EV, on top of E12.

### B2 Combo shape: PROVEN

`comboViolation` (distinct races, one season, ≤ `COMBO_MAX_LEGS`) is backed by `UNIQUE (user_id, bet_id, race_id)` and `CHECK (leg_count BETWEEN 1 AND 8)`. Latent gap: setting `COMBO_MAX_LEGS` above 8 turns the check into a 500 from the database.

### B3 `foldCombo` semantics: PROVEN (exhaustive)

Every status vector of 2–8 legs × prices {1.01, 2.37, 1000} × stakes {1, 7, 100, 2⁵³−1}, 1 048 512 cases: any LOST pays 0, any OPEN waits, all VOID refunds the stake, and otherwise the payout is a safe integer with `stake ≤ payout ≤ MAX_SAFE_INTEGER`.

### B4 A win never pays below the stake: PROVEN

Locked prices are ≥ 1.005: `current ≥ 1.01` and the `NONE` window is ±0.005. `payoutFor = floor(stake · price + 1e-9)`, capped at `MAX_SAFE_INTEGER`.

### B5 Cash-out bounds: PROVEN

`cashOutAmount = floor(stake · ΠL · Πp · (1 − m))` with `p ∈ [0, 1]` and `m ≥ 0`, so it lies in `[0, capped max payout]`. 200 000 sampled cases pass.

### B6 At most one accepted cash-out per bet: PROVEN

The partial unique index `(user_id, bet_id) WHERE status = 'ACCEPTED'` plus the bet status guard. _Pending_ uniqueness is check-then-insert (`betting.ts:414`) and not enforced. That is harmless: the second cash-out is rejected `ALREADY_SETTLED`.

### B7 Cash-out idempotency: COUNTEREXAMPLE, _trace only_, low

The cash-out route never looks up an existing row by key, unlike bets (`existingByKey`). Two concurrent POSTs with the same key both miss Redis, and the second hits `UNIQUE (user_id, idempotency_key)` and gets a 500 instead of a replay. Bets and cash-outs also share the Redis key namespace `idem:${userId}:${key}`.

## Markets

### M1 Terminal market states are never left: PROVEN

Every transition into or out of a state either carries a status guard in its `UPDATE`, or its caller selected the row `FOR UPDATE` with `status NOT IN ('RESULTED','VOID')` or `= 'PENDING'` (`market-manager/main.ts:112-600`).

### M2 In-running markets close at their cutoff tick: COUNTEREXAMPLE, _trace only_, low

When the broadcaster resumes (or starts more than 10 ticks late) it publishes only `lapCompleted` for the skipped ticks, not `raceTick` (`race.rs:286-311`). `shouldCloseInRunning` only runs on ticks, so a market whose cutoff fell inside the gap stays `OPEN` until the first tick after the resume.

### M3 Template expansion: PROVEN

In-running markets get `closesAtLap ≥ 2` or become pre-race (`closes.at = LOCK`) under the half-race and checkpoint rules (`domain/markets.ts:52-153`). Note: `lapsBeforeEnd ≥ laps − 1` gives `closesAtLap = 1`. Such a market opens at start and closes on the first tick.

## Arcade

### A1 Finish-time clamp: PROVEN (swept)

`finishMs = round(min(elapsed, max(elapsed − 3000, claimed)))` with integer `elapsed` (`domain/arcade.ts:278`), so `elapsed − finishMs ∈ [0, 3000]`. A sweep over claims including ±1e9, NaN and ∞ observed exactly `[0, 3000]`.

### A2 The finish order cannot be forged: COUNTEREXAMPLE, low (by design)

Any racer can send `finish` once `elapsed ≥ 12 000 · laps` ms, on any track. Three laps finished at 36 s gives `finishMs = 33 000`.

### A3 The host is a member of the room: COUNTEREXAMPLE, medium

`leave` deletes a lobby player and only reassigns the host if someone is still connected. `join` never reassigns the host (`domain/arcade.ts:152`). Trace: A creates a room and disconnects, and B joins within 30 s with the code. Now `players = [B]`, `hostId = A`, so `start` and `config` return `FORBIDDEN`. The room never expires because it is not empty: still alive and stuck in `LOBBY` after 10 minutes.

### A4 Slots and capacity: PROVEN

`freeSlot` returns the lowest free slot in `[0, 10)`. Every path that adds a player or changes the config calls `clampBots`, so `players + bots ≤ 10`.

### A5 Token types cannot be confused: PROVEN

All tokens are HS256 with one secret, but their required claims are disjoint. An access token needs `sub` and `role ∈ {USER, ADMIN}` (`api/context.ts:20`). An arcade ticket needs `aud = 'arcade'` and `name` (`arcade/hub.ts:55`). A link token needs a string `v`, and the OAuth state needs an object `v`. None of these tokens carries another type's required claim. `verifyJwt` compares in constant time, pins `alg`, and enforces `exp`.

## Infrastructure

### I1 Snowflake ids are unique: PROVEN within a process, conditional across processes

`newId` never lets the millisecond go backwards, and when the 7-bit sequence wraps it moves to `lastMs + 1` (`lib/ids.ts:9-18`). Across processes, uniqueness needs distinct `NODE_ID` values. Compose sets 1–9, but an unset `NODE_ID` falls back to `randomInt(32)`, which gives a 1/32 chance of a node collision for each pair of processes.

### O1 Per-wallet event order: PROVEN

The outbox drains by `outbox_id` (BIGSERIAL), which is not commit order in general. For one wallet, though, the id is assigned after the `FOR UPDATE` lock, so assignment order equals commit order. Elsewhere, per-key order only holds when transactions are serialised the same way.

### S1 `rank_score` freshness: COUNTEREXAMPLE, _trace only_, low

`onBalance` writes `balanceAfter + openStakeAfter` with no dedupe and no version check (`season/main.ts:206`). Replaying an old `ledgerEntryAppended` from the DLQ moves the balance board back until the next ledger entry.

## How to run the reproducers

TypeScript reproducers need `npm ci` in `server/`. The database ones need a Postgres with `db/migrations/*.sql` applied, each file in its own transaction (`psql -1 -f`), at `REPRO_DATABASE_URL`, which defaults to `postgres://postgres@127.0.0.1:55432/ars`. Each script **truncates the tables it uses**, so never point it at a real database.

```bash
cd docs/audits/invariants-repro
node wallet-precision.ts
node lifesaver-order.ts
node settlement-race.ts
node arcade-host.ts
node arcade-finish.ts
node tricast-ev.ts
node pricing-checks.ts
cd engine-repro
cargo run --release
cargo run --release -- live
cargo run --release -- outsider
cargo run --release -- tricast
cargo run --release -- grid
cd ../../../../server
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55432/ars node --test test/db/invariants.db.test.ts
```

`engine-repro` links the real `race-engine-core` and includes the odds engine's `pricing.rs` source directly. It is a standalone crate, so `cargo` in `engine/` does not build it.
