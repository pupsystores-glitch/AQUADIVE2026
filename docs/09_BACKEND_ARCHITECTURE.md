# BACKEND ARCHITECTURE — Phase 8 (Multiplayer Backend)

**P8-0 PROPOSAL — DOCUMENTATION ONLY — NOT APPROVED — PHASE 8 NOT STARTED.**

> **⚠ P8-0E POST-REVIEW CORRECTIONS (2026-11-18): READ §34 FIRST.** The independent review `docs/20_P8-0_REVIEW_AND_EA_PRELIMINARY.md` found errors in this proposal. The most serious is that E-RISK-1 is understated by about 18×. **The original P8-0 text below is preserved unchanged as the historical record.** Each affected passage carries a short "▶ P8-0E" pointer to §34. §34 separates **corrected facts** (verified by the review) from **recommendations** (binding only on the owner's authorization). §35 prepares the P8-1 owner-approval table. **None of the 21 owner decisions OD-1 … OD-21 (§31.3) is approved.** **Owner directive (2026-11-18):** the existing economic model is **not approved for real-money operation**. AQUADIVE stays **play-money only** until a separately authorized economic redesign, independent verification and the applicable compliance reviews are complete.

- **Date:** 2026-11-18
- **Authorization:** the owner's P8-0 instruction of 2026-11-18. P8-0 is an explicit, documentation-only exception: Phase 8 *planning* may happen while the Phase 7 close-out gates stay open. It does not authorize any Phase 8 implementation.
- **Phase status, unchanged by this document:** Phase 7 is **IN PROGRESS** (TASK 008 active; P7-C not authorized; see `docs/19_PHASE7_CLOSEOUT_READINESS.md`). No Phase 7 gate is waived or completed by P8-0. Phase 8 is **not started**. Phase 2 stays **In Progress**: this document drafts its remaining "server protocol design" portion, and that portion counts as delivered only after the owner accepts it.
- **Scope:** architecture, contracts and a milestone plan for the Phase 8 server-authoritative multiplayer backend. It changes no source file, dependency, build configuration or deployment configuration.
- **Basis:** `AGENTS.md`; every document in `/docs` (00–08, 14–19, 99); the engine source in `src/engine` (`rng.ts`, `round-authority.ts`, `simulation.ts`, `state-machine.ts`, `game-engine.ts`, `domain/*`); `src/shared` (`stake.ts`, `world.ts`); `src/network/README.md`; `src/ui/session.ts` and the wallet-store contract (docs/07 §10, §23); `package.json`, `vite.config.ts`, `bunfig.toml`, `.lovable/`, `src/lib/lovable-error-reporting.ts`. Repository state verified at `HEAD` = `01b061e` (see §33).

Companion contracts, all binding and unchanged: `docs/05_RENDERING_ARCHITECTURE.md` (renderer), `docs/06_ENGINE_ARCHITECTURE.md` (engine; §11 RNG boundary, §14 snapshots, §16 backend contract and §17 multiplayer readiness are this document's starting point), `docs/07_UI_ARCHITECTURE.md` (session, stores, M1 money integrity in §23), `docs/08_AUDIO_FX_ARCHITECTURE.md` (Phase 7).

---

## 0. How to read this document

### 0.1 Decision classes

Every decision below carries one of three labels. Nothing is in force because it appears here.

| Label | Meaning |
|---|---|
| **APPROVED** | Already decided by the owner and recorded elsewhere (cited). Restated, not re-decided. |
| **RECOMMENDED** | This document's proposal. Becomes binding only when the owner approves this document or the milestone that uses it. |
| **OWNER DECISION (OD-n)** | Cannot be settled by engineering judgment. Listed with options and a recommendation in §31. Work that depends on it is blocked until it is answered. |

### 0.2 Evidence labels

- **Verified (code)** — read from the source at `01b061e` during P8-0.
- **Verified (calc)** — computed during P8-0 with a standalone script outside the repository (no repo change). The script restates the code's formulas; it does not import the engine.
- **Recorded** — written in the official records before P8-0 (doc and section cited).
- **Unverified** — an assumption or target. Every performance number in §28 is a target, not a measurement.

### 0.3 Naming

Phase 8 milestones are named **P8-1 … P8-14** to avoid collisions with the money-integrity tasks **M1** / **M2** (docs/07 §23) and with the "blueprint milestones M2 / M4 / M5" quoted in `src/network/README.md` and `src/shared/README.md`. Those blueprint milestones come from TASK 002's chat-delivered blueprint, which was never persisted to `/docs` (docs/15, TASK 002). Where this document conflicts with those README references, this document is the proposal of record; the READMEs are corrected only in the milestone that touches those folders.

### 0.4 Non-claims

This document does **not** claim that AQUADIVE is licensed, certified, audited, compliant or ready for real-money operation. It does not state a target RTP and does not choose one. It does not choose a business model. Real-money operation requires separate legal, regulatory, compliance and independent RNG/game certification work, outside engineering (§30).

---

## 1. Executive summary

**What Phase 8 builds (proposed).** One Node.js service (Fastify + native WebSocket) that runs **one global AQUADIVE round** at a time, decides every outcome itself, accepts and settles every bet itself, and records every financial fact in a **PostgreSQL double-entry ledger in integer minor units**. Clients become **replicas**: they render the round and submit commands; they never decide a multiplier, a crash, a jackpot, a chest or a payout.

**What is reused.** The engine was designed for this (docs/06 §16). Its domain functions (outcome distributions, multiplier curve, descent, creature tables, tuning) and its deterministic fixed-tick simulation run **unchanged** on the server through the public `GameEngine` facade, with two server-side implementations of existing interfaces: a seeded `Rng` and a seeded `RoundAuthority`. No engine, domain or settlement file needs to change for the server to *decide* rounds (§10.2).

> ▶ **P8-0E C10 (§34.10):** true at runtime, with limits. A RoundScript also depends on how the engine is constructed and advanced, a server type-check pulls in DOM types through one `import type`, and OD-10b is unnecessary.

**What does not carry over unchanged — two contract gaps found by P8-0.**

1. **Client replica mode needs an engine change.** `RoundAuthority` is synchronous and is called at the transition (`sampleCrashPoint()` at entry(diving), `state-machine.ts:324`). A client cannot be handed the crash point at dive start without disclosing it. docs/06 §16's "swap two injected modules" is therefore true for the *server*, but not sufficient for the *client*: replica mode needs an owner-approved engine freeze exception (proposed **E-X8**, §27.3).
2. **The world stream is outcome-relevant.** Goldfish (world stream) add up to +0.4 to the multiplier and speed the descent (`simulation.ts:126-162`). Whether a round crashes or reaches the sea floor, and the multiplier at any cashout tick, depend on the world seed as well as the crash point. The provably-fair commitment must therefore cover **both** streams (§16).

> ▶ **P8-0E C11 (§34.11):** the replica-mode gap is larger than item 1 states. Under W-A it also reaches `simulation.ts`, and E-X8 is not ready. **P8-0E C3 (§34.3):** item 2 is confirmed and quantified. Overall, goldfish *raise* the floor probability (0.1544 → 0.1612).

**The open economic risk.** A conservative calculation from the code (§17.2) shows that a player who never cashes out reaches the sea floor in at least ≈ 14.5 % of rounds and is then paid at least 50× the stake. That alone implies an expected return of **at least ≈ 7.26× the stake for that strategy**, before the jackpot and chest averages are applied. This is recorded as **OPEN HIGH-PRIORITY RISK E-RISK-1**. No RTP is asserted or chosen here; a separate economy-analysis task (**E-A**, §17.4) is proposed. **No real-value operation is possible before E-A is completed and an economic model is approved.**

> ▶ **P8-0E C1 (§34.1) — CORRECTED MAGNITUDE.** The "≥ ≈ 7.26×" bound is true but materially understated. Under the uniform-RNG model A0 and the current tuning, the never-cash-out return is **≥ 117.4× (rigorous lower bound)**, **≈ 130.5× (estimate, 2.4 M real-engine paths)**, and **130.35× ± 0.77 end to end (1.2 M real-engine rounds)**. P(floor) ≈ 16.12 %. Severity: **Critical** for anything of value. Owner directive 2026-11-18: play money only.

**Recommended first implementation.** Play-money only; one region; one active round authority with a fenced standby; identity and wallet behind ports so that both business models (independent platform, B2B operator integration) stay open without being built (§4). Protocol and a money-free server skeleton come first; money comes only after the round loop, the protocol and the provably-fair module are proven (§29).

---

## 2. Starting point — what exists today

### 2.1 Contracts the backend inherits (APPROVED, recorded)

| Contract | Where | What it gives Phase 8 |
|---|---|---|
| Determinism: `state(n+1) = f(state(n), commands, rngDraws)` | docs/06 §7 | Server-side precompute, replay, dispute audit, verification |
| Fixed 60 Hz tick, simulation clock only | docs/06 §7–§8 | Tick-indexed timing authority (§11) |
| Two RNG streams, `outcome` and `world` | docs/06 §11; `src/engine/rng.ts` | Separate commitment and disclosure per stream |
| `RoundAuthority` seam (`sampleCrashPoint`, `sampleJackpot`, `rollBonusChests`) | docs/06 §16; `src/engine/round-authority.ts` | Server outcome source without touching the state machine |
| Commands are the future protocol messages | docs/06 §13 | `placeBet {slot, amount}`, `cashOut {slot}`, `pickChest {chestId}` |
| Edge-triggered events, post-tick dispatch | docs/06 §12 | Server event stream ⇄ protocol messages 1:1 |
| Snapshot secrecy classes (AuthoritySnapshot / PublicSnapshot) | docs/06 §14 | Public vs private snapshot contracts (§12) |
| Money never enters the engine | docs/06 §3 | Settlement moves server-side without engine change |
| Valid stake = positive whole cents (`isValidStake`) | `src/shared/stake.ts`; E-X2 | Server-side stake predicate, reused |
| Payouts rounded **down**, exact arithmetic (M1-D13) | docs/07 §23.13, §23.16 | Server payout rule |
| Non-finite / negative multipliers never credit (M1-D14) | docs/07 §23.17 | Server settlement guard |
| Wallet guards are tripwires, not authentication | docs/07 §23.15 | The real boundary is the server (this document) |
| Dual Bet: two slots, per-slot settlement, one chest pick per round | docs/06 §13.2; docs/07 §23.17 | Server bet identity `(round, player, slot)` |
| E-X1 is local-only; the server must run the bonus phase on its own schedule | docs/06 §5 | Global bonus schedule (§15.3) |

### 2.2 Known limitations that become server requirements (Recorded, docs/07 §23.15)

| ID | Limitation today | Phase 8 requirement |
|---|---|---|
| V4 | `events.emit` is public; forged finite events move money locally | Server is the only source of settlement; clients never send events |
| V5 | Live references from `getPublicState()` | Server serializes copies; never hands engine objects to transport |
| V6 | `restore()` unvalidated; wallet not in snapshot | Clients receive validated snapshots; wallet state arrives separately from the server |
| V7 | Authority outputs unvalidated | Server-side multiplier contract: finite, ≥ 1, ≤ named caps (§18.5) |
| — | `snapshot()` exposes `crashAt` | Server sends only PublicSnapshots (§12) |
| — | `advance(NaN)` freezes the engine | Server driver passes only the constant `TICK_SECONDS` (§10.3) |
| L2 | Affordability cannot be engine-enforced | Server ledger enforces affordability atomically (§19) |
| L6 / M2 | Float ledger | Integer minor units in PostgreSQL (§19) |

### 2.3 Facts read from the code (Verified, code)

- Crash point: `r < 0.03 → 1.0`, else `max(1.01, min(0.99 / (1 − u), 200))` — `src/engine/domain/outcomes.ts:21-29`. One or two outcome draws.
- Jackpot: bands 50 % → 50–100×, 35 % → 100–200×, 15 % → 200–500×, `toFixed(2)` — `outcomes.ts:33-40`. Two draws.
- Chests: per chest `r < 0.6 → 1–3×`, `< 0.92 → 3–10×`, else `10–50×`, `toFixed(2)` — `outcomes.ts:42-54`. Six draws.
- Final bonus multiplier: `+(jackpot × chest).toFixed(2)` — `state-machine.ts:302`.
- Multiplier curve `m(t) = e^(0.085·t)` — `domain/multiplier.ts`. Boost adds `boost × 0.4`, boost ∈ [0, 1] — `simulation.ts:126-131`, `domain/tuning.ts`.
- Crash check `m ≥ crashAt` happens **after** the boost bonus is added and **before** descent — `simulation.ts:133-134`. Goldfish therefore make the multiplier reach `crashAt` earlier in time.
- Descent speed `(120 + min(520, m^0.95 · 28)) × (1 + 0.8 · boost)` px/s; sea floor at `CHAIN_MAX_DEPTH` = 4200 — `simulation.ts:137-139`, `src/shared/world.ts`.
- Creature spawning and kinds draw from the world stream, six draws per creature plus one jitter draw — `domain/creatures.ts`, `simulation.ts:141-145`. Goldfish probability is 4 % per creature in every depth band.
- The engine holds **one local participant with two slots** (`participants: [slot 0, slot 1]`, docs/06 §13.2). It has no notion of other players.

### 2.4 Repository and tooling facts relevant to Phase 8 (Verified)

- One package at the repository root (`package.json` name `tanstack_start_ts`), TanStack Start + Vite 8 + React 19. **Two lockfiles** are tracked: `package-lock.json` and `bun.lock` (plus `bunfig.toml`). This is a pre-existing ambiguity about the package manager (OD-3).
- `zod` 3.24 is already a runtime dependency: the protocol schemas need **no new dependency** (§9.1).
- `vitest` 4 is the test runner; Vitest must be run from PowerShell on this machine (recorded tooling note).
- `src/server.ts` is the TanStack Start SSR entry (built by Nitro, default target Cloudflare per the comment in `vite.config.ts`). It is **not** a game server and must not become one (§26).

---

## 3. Phase 8 MVP scope and non-goals (RECOMMENDED)

> ▶ **D-0 (owner, 2026-11-27; recorded in docs/04 "Product Decisions"):** Classic V1.0 must be a complete, server-authoritative, online multiplayer, play-money-only game; the local Classic is a development baseline; Endless V2 may not be developed before Classic V1.0 is completed and approved. D-0 approves the product target only: the list in §3.1 stays RECOMMENDED, OD-1 … OD-21 keep their recorded status, and every milestone in §29 keeps its own authorization gate.

### 3.1 MVP scope

1. One global round loop, server-authoritative, running the existing engine headless.
2. Protocol v1 over native WebSocket: handshake, versioning, round events, public snapshots, private player state, commands, acknowledgements, errors.
3. Spectating without an account.
4. Accounts and authentication for **play-money** credits (exact identity model: OD-13).
5. PostgreSQL double-entry ledger in integer minor units, play-money currency only (OD-2, OD-15).
6. Bets (Dual Bet: two slots), manual cashout, crash loss, sea-floor jackpot auto-cash, global bonus chest phase, settlement.
7. Provably-fair commitment and post-round verification, including a public verification endpoint and a reference verifier.
8. Reconnect and resynchronization, including mid-round join.
9. Single active round authority with lease + fencing; deterministic, audited recovery.
10. Structured logs, metrics, health/readiness endpoints, an append-only audit trail.
11. The client keeps **local mode** as the default until each network milestone is accepted (§27).

### 3.2 Non-goals for Phase 8 (explicit)

- **Real-money operation** of any kind: deposits, withdrawals, payment providers, KYC/AML, responsible-gambling tooling, jurisdiction licensing (§30). Blocked by E-RISK-1 regardless.
- Any change to outcome distributions, the multiplier curve, tuning or RTP (E-A is separate, §17.4).
- B2B operator integration (designed as a port only, §4).
- Admin panel (Phase 9). Phase 8 exposes only the operational endpoints in §23.
- Multiple games, multiple concurrent rounds, tournaments, chat, achievements, leaderboards, auto-cashout.
- Horizontal scale beyond one active authority; multi-region.
- Microservices, Kubernetes, service mesh.
- Lovable removal (separate track, §26).
- Binary wire formats (JSON first; binary only if measured necessary, §8.10).

---

## 4. Business model alternatives (analysis; OD-1 — not chosen)

### 4.1 The two models

**A. Independent platform.** AQUADIVE owns user accounts, authentication and an internal wallet. Players hold balances with AQUADIVE.

**B. B2B casino integration.** AQUADIVE is a game provider. Operators (casinos) authenticate players and own the wallet; AQUADIVE calls the operator's wallet API to debit stakes and credit wins ("seamless wallet"), or receives transferred funds ("transfer wallet").

### 4.2 Comparison

| Dimension | A — Independent platform | B — B2B operator integration |
|---|---|---|
| **Architecture** | Identity, wallet, payments, back-office all in-house. One ledger is the money source of truth | Game server + round engine + operator gateway. The operator's wallet is the money source of truth; AQUADIVE keeps a *mirror* ledger of game transactions for reconciliation |
| **Authentication** | Own accounts: passwords/OAuth, sessions, MFA, account recovery, abuse handling | Launch token from the operator (per session), validated against the operator; no AQUADIVE passwords. Per-operator trust configuration |
| **Wallet responsibility** | AQUADIVE holds player funds (with real money: safeguarding, segregation, audits) | Operator holds funds. AQUADIVE must never double-debit or lose a credit across an unreliable network |
| **Settlement** | Local ACID transaction: debit, credit, escrow in one PostgreSQL transaction | Distributed: each bet = remote debit call; each win = remote credit call; rollbacks; retries with idempotent transaction IDs; reconciliation reports. Bet acceptance latency includes the operator's API |
| **Security** | Full surface: credential storage, account takeover, payments fraud, multi-accounting | Smaller identity surface; new surface: operator API credentials, request signing, per-operator isolation, replay of operator callbacks |
| **Legal / compliance** | Heaviest: AQUADIVE is the gambling operator (licence per jurisdiction, KYC/AML, RG, data protection, payments) | Game-supplier obligations: supplier licensing in many jurisdictions, game and RNG certification, per-operator contractual requirements. Operator handles player KYC/payments |
| **Integration cost** | High one-time platform cost; no per-partner cost | Moderate core cost; **recurring per-operator cost** (each operator or aggregator API differs); certification per market |
| **Scalability** | Scales with own player base; marketing cost | Scales through partners' traffic; spiky multi-tenant load |
| **White-label** | Natural for "skins" of one platform | Natural: per-operator branding, currency, limits, language (docs/07 §18 skin surface: strings + theme + `EngineConfig`) |

### 4.3 Recommendation (RECOMMENDED; the choice itself is OD-1)

**Build neither fully. Build the round authority once, and put identity and money behind two ports:**

```
IdentityPort  — authenticate(session credential) → PlayerContext { playerId, tenantId, currency, limits }
WalletPort    — reserveStake(betId, amount) / settleWin(betId, amount) / settleLoss(betId) / voidBet(betId)
                every call idempotent on a deterministic transaction id
```

- **Phase 8 implements exactly one adapter for each:** `InternalIdentity` (play-money accounts or guests, OD-13) and `InternalLedgerWallet` (PostgreSQL double-entry, play-money currency).
- **The round authority never calls the database or an operator directly.** It produces decisions; the settlement service applies them through the `WalletPort`. This keeps model B possible: a future `OperatorSeamlessWallet` adapter replaces the local transaction with remote calls plus an outbox (§20.5), without changing the round loop.
- `tenantId` exists in the schema from day one (one tenant, `default`). This is the only multi-tenant cost paid now; it is what makes white-label and operator separation cheap later.
- What is **not** built: payments, KYC, operator adapters, per-tenant configuration UI.

Why this is not over-engineering: the ports are two small interfaces with one implementation each, and they are needed anyway to test the round loop without a database. Why it preserves flexibility: model A adds payment and KYC modules beside `InternalLedgerWallet`; model B adds an operator adapter. Neither requires reopening the round, protocol or ledger design.

**Consequence of OD-1 on the plan:** P8-1 … P8-11 are identical under A and B. The choice must be made before any real-value milestone (none is in Phase 8).

---

## 5. System architecture (RECOMMENDED)

### 5.1 Process model: one service, modular inside

```
                ┌──────────────────────── aquadive-server (Node.js 22 LTS, one process) ───────────────────────┐
 browser ──WSS──▶ Gateway module        Round module                Settlement module         Persistence    │
 (client)       │  ws connections ─────▶ RoundOrchestrator ─decide─▶ SettlementService ──tx──▶ PostgreSQL   │
                │  auth, rate limit      (engine, headless)          WalletPort (internal)      (source of    │
 browser ──HTTPS▶ HTTP API (Fastify)     ProvablyFair (seeds)        BetBook                    truth)        │
                │  /health /ready        LeaseKeeper (fencing) ──────────────────────────────────▶            │
                │  /auth /verify         Clock (monotonic)                                                    │
                │  /rounds/:id                                       Outbox dispatcher ──▶ (Redis, later)     │
                └──────────────────────────────────────────────────────────────────────────────────────────────┘
                   standby instance: same binary, LeaseKeeper waiting; gateway may serve read-only/spectators
```

- **One deployable service** with internal modules and enforced import boundaries (§6.3). Modules: `gateway`, `http`, `round`, `fairness`, `settlement`, `ledger`, `identity`, `persistence`, `ops`.
- **One active round authority per game instance** (game = AQUADIVE, one global round). A standby process runs the same binary and takes over only through the lease protocol (§21).
- **Why not microservices now (RECOMMENDED: no).** The money-critical path is bet → ledger → acknowledgement inside one round tick. Splitting gateway, round and wallet into services adds network hops, partial failure modes and distributed transactions to exactly the path that must be atomic, for a load one process handles. The module boundaries in §6.3 are drawn so that the gateway can later be split out (horizontal WebSocket fan-out, §22) and the wallet can be replaced by an operator adapter (§4) — the two splits with a real trigger. Trigger to split: measured gateway CPU or connection limits (§28), not anticipation.

### 5.2 Request paths

| Path | Flow | Durability before acknowledgement |
|---|---|---|
| Spectate | client ⇄ gateway ⇄ round (broadcast) | None needed |
| Place bet | client → gateway (validate, auth, rate limit) → round (phase check at receipt tick) → settlement (ledger tx) → round (accept) → client ack | Ledger transaction committed |
| Cash out | client → gateway → round (decide tick + multiplier at receipt) → settlement (ledger tx) → client ack | Cashout row + ledger entries committed |
| Crash / floor / bonus | round → settlement (batch tx) → broadcast | Round result row committed before `round.ended` |
| Verify | HTTP GET → persistence (revealed seeds only) | Read-only |

### 5.3 Technology (RECOMMENDED; each new dependency is OD-4/milestone-gated)

| Concern | Recommendation | Note |
|---|---|---|
| Runtime | Node.js 22 LTS | Same JS engine family as Chrome (V8) for the reference verifier (§16.9) |
| HTTP | Fastify 5 | Schema-first, pino logging built in, low overhead |
| WebSocket | `@fastify/websocket` (wraps `ws`) | Native protocol; §7 |
| Validation | `zod` (already a dependency) | Shared client/server schemas |
| PostgreSQL client | `pg` (node-postgres) with explicit transactions; SQL migrations as plain files | No ORM for the ledger: every statement must be reviewable |
| Redis | `ioredis` — **only from P8-12**, if needed | §22 |
| Crypto | Node `crypto` (HMAC-SHA256, SHA-256, `randomBytes`) | No third-party crypto |
| Passwords (if model A accounts) | Argon2id (`argon2` package) | OD-13 |
| Tests | Vitest (existing); real PostgreSQL in CI | §28 |

No package is added by P8-0.

---

## 6. Monorepo and package boundaries (RECOMMENDED; layout is OD-3)

### 6.1 Constraint

The repository is a Lovable-connected single package at the root. Lovable expects the web app at the root and syncs the connected branch (AGENTS.md). `package.json`, the lockfiles, `vite.config.ts` and `AGENTS.md` must not change in P8-0, and any later change to them is an owner decision with a Lovable compatibility check.

_Status note (2026-12-01, documentation reconciliation): this constraint describes the repository at P8-0. Since commit `0442835` (2026-11-30, pushed) the Lovable build wrapper, error reporter, meta tags, `bun.lock`, `bunfig.toml`, `.lovable/` and `AGENTS.md` are removed; hosting and GitHub-permission items remain open. See §26.3 and §51._

### 6.2 Target layout (staged)

**Stage S1 — no root change (recommended start, P8-1 … P8-11).**

```
/                          ← web app, unchanged (Lovable root)
├── src/
│   ├── engine/            ← unchanged; consumed by the server through its facade + domain
│   ├── shared/            ← dependency floor; unchanged except protocol-adjacent additions by approval
│   ├── protocol/          ← NEW (P8-1): wire types, zod schemas, codec, error codes, version constants
│   ├── fairness/          ← NEW (P8-3): pure seed derivation, SeededRng, SeededRoundAuthority, verifier
│   ├── network/           ← WsRoundService, replica adapters (P8-6); README already reserves this
│   └── ui/ …              ← unchanged until P8-6/P8-10
└── server/                ← NEW (P8-2): own package.json + lockfile, own tsconfig, own build
    ├── src/{gateway,http,round,settlement,ledger,identity,persistence,ops}/
    ├── migrations/        ← plain SQL, numbered
    └── test/
```

- `server/` is an **independent package**, not a workspace member, so the root `package.json` and lockfiles stay untouched. It consumes `src/engine`, `src/shared`, `src/protocol` and `src/fairness` by path (TypeScript `paths` in `server/tsconfig.json` mapping `@/*` → `../src/*`) and bundles them in its own build.
- `src/protocol` and `src/fairness` live under `src/` because both the client and the server import them and both must be pure (no Node, no DOM imports).

**Stage S2 — workspaces (after the Lovable independence decision, OD-17).** Move `src/engine`, `src/shared`, `src/protocol`, `src/fairness` into `packages/game-core`, `packages/protocol`, `packages/fairness`; the web app into `apps/web`; the server into `apps/server`. This is a mechanical move with its own commit and needs a root `package.json` change, so it is deferred.

### 6.3 Import rules (enforceable by lint in P8-2)

| Module | May import | Must not import |
|---|---|---|
| `src/protocol` | `src/shared`, `zod` | engine internals, `src/ui`, React, DOM, Node |
| `src/fairness` | `src/engine` facade types + `Rng`/`RoundAuthority` interfaces + `domain/outcomes` (read-only use), `src/shared` | Node `crypto` directly (crypto is injected, §16.6), DOM |
| `server/src/round` | engine facade, `src/fairness`, `src/protocol` types | `pg`, `ledger`, gateway sockets |
| `server/src/settlement` | `ledger` via `WalletPort`, `src/protocol` types | engine, sockets |
| `server/src/ledger` | `pg` | engine, round, gateway |
| `server/src/gateway` | `src/protocol`, round/settlement **interfaces** | `pg`, engine internals |
| client `src/ui`, `src/network` | `src/protocol`, `src/fairness` (verifier only) | `server/` (never) |

The server importing `src/engine/domain/*` crosses docs/06 §4's "facade is the only public surface" rule. Only `src/fairness` needs it (to bind `sampleCrashPoint`, `sampleJackpot`, `rollBonusChests` to per-purpose streams, §16.5). **OD-10b:** either approve this read-only use, or export these three functions (or a `createRoundAuthority(rngs)` factory) from the engine facade in a one-line freeze exception. Recommended: the facade export (keeps §4's rule intact).

> ▶ **P8-0E C10 (§34.10):** OD-10b is unnecessary. Three facade-exported `LocalRoundAuthority` instances, each over its own seeded stream, give the same per-purpose separation with no domain import and no facade change. Withdrawing OD-10b / E-X9 is a recommendation for the owner.

### 6.4 Code reuse summary

| Reused unchanged | Added beside it | Changed only by an owner-approved exception |
|---|---|---|
| `domain/*`, `simulation.ts`, `state-machine.ts`, `game-engine.ts`, `events.ts`, `commands.ts`, `rng.ts` interface, `round-authority.ts` interface, `src/shared/stake.ts`, `world.ts` | `SeededRng`, `SeededRoundAuthority`, `RoundScript` precompute, server driver, protocol schemas | Client replica mode (E-X8, §27.3); facade export of outcome functions (OD-10b) |

> ▶ **P8-0E C10, C11 (§34.10, §34.11):** the "changed only by exception" column is incomplete. A server `tsc` meets `state-machine.ts:44` (`import type { Phase } from "@/rendering/scene-renderer"`). E-X8 under W-A also reaches `simulation.ts`. The OD-10b entry is unnecessary.

---

## 7. Transport: native WebSocket versus Socket.io (RECOMMENDED: native)

| Criterion | Native WebSocket (`ws` via `@fastify/websocket`) | Socket.io |
|---|---|---|
| Wire protocol | RFC 6455 only; our own versioned envelope | Engine.IO + Socket.IO framing on top; client must use the Socket.io client |
| Fallbacks | None (all target browsers support WebSocket) | HTTP long-polling fallback — unnecessary, and it complicates sticky sessions |
| Rooms / broadcast | Implemented by us (one global round: trivial) | Built in |
| Acknowledgements | Implemented by us (`reqId` → `ack`, needed anyway for idempotency) | Built in, but not idempotent across reconnects |
| Reconnect | Implemented by us with resync semantics we control | Built in, but its buffering can replay stale commands after reconnect — dangerous for cashouts |
| Bundle size (client) | 0 (browser API) | ≈ 10–15 kB min+gz client library |
| Horizontal scale | Our own fan-out (Redis pub/sub or direct, §22) | Redis adapter available |
| Performance | Lower overhead; path to `uWebSockets.js` if measured necessary | Extra framing and allocations |
| Interop | Any client, any language, load-testing tools speak it directly | Requires Socket.io-aware tools |
| Security review | Smaller surface | Larger surface (polling transport, adapter) |

**Recommendation: native WebSocket.** The features Socket.io adds are either unnecessary (fallbacks, rooms for a single global round) or must be re-implemented with stricter semantics anyway (idempotent acknowledgements, resync after reconnect). Its automatic buffering of emits during a disconnect is a hazard for a crash game: a buffered `cashOut` delivered seconds later must be judged at its server receipt time, which is what our protocol does explicitly.

---

## 8. Protocol v1 (RECOMMENDED; the remaining Phase 2 "server protocol design" portion)

### 8.1 Principles

1. **Server-authoritative.** Client messages are *requests*; the server answers with an acknowledgement and broadcasts facts. A client never sends an event, a multiplier, a payout, a balance, a timestamp the server trusts, or an outcome.
2. **Commands keep the engine's shapes** (docs/06 §13): `placeBet {slot, amount}`, `cashOut {slot}`, `pickChest {chestId}`, with an added request id, round id and integer amount.
3. **Event names correspond 1:1 to engine events** (docs/06 §16).
4. **Money on the wire is integer minor units as a decimal string** (`"amountMinor": "1250"`). Never a float, never a JSON number for money (JSON numbers lose integers above 2^53 and invite float parsing).
5. **Multipliers on the wire are decimal strings** produced by one shared formatter, plus the authoritative tick. Display multipliers are derived on the client from the shared curve; *settlement* multipliers are only ever server-sent.
6. **Every message is validated by a zod schema** at both ends; unknown message types are rejected; unknown fields are rejected (`.strict()`).
7. **Versioned from the first byte.**

### 8.2 Envelope

```jsonc
// every frame is one UTF-8 JSON object
{
  "v": 1,                 // protocol major version (integer)
  "t": "bet.place",       // message type (namespace.verb)
  "id": "01JD…",          // client: request id (ULID/UUIDv4), required on commands; server: message id
  "seq": 1842,            // server → client only: per-connection sequence, strictly increasing
  "ts": "1731940000123",  // server → client only: server wall-clock ms (informational; never trusted back)
  "p": { … }              // payload, schema per type
}
```

- Max frame size: **4 KiB** client → server, **64 KiB** server → client (snapshots). Larger frames close the connection with code 1009.
- `seq` lets the client detect gaps (§13.3).

> ▶ **P8-0E C12 (§34.12):** `id` means a request id from the client and a message id from the server, while responses repeat `reqId` in the payload. A separate envelope correlation field (`re`) is recommended. §8.1 item 6 ("unknown fields rejected" at both ends) conflicts with §8.3's additive rule. Recommended: strict server inbound, tolerant client decoding.

### 8.3 Version negotiation

- The client sends `hello { protocol: { min: 1, max: 1 }, client: { build, platform } }` as its first frame, within 5 s of connect.
- The server answers `welcome { protocol: 1, … }` or `error { code: "PROTOCOL_UNSUPPORTED", supported: {min, max} }` and closes with 4001.
- **Compatibility rule:** within a major version, the server may add optional payload fields and new message types only behind a client-announced capability (`hello.capabilities: ["x"]`); the client ignores message types it did not request. A breaking change bumps `v`; the server supports `v` and `v−1` during a documented deprecation window (OD-default: 30 days).
- The protocol version is independent of the engine snapshot schema version (`SNAPSHOT_SCHEMA_VERSION` = 3) and of the fairness scheme version (`fv`, §16).

### 8.4 Connection lifecycle

```
connect (WSS, Origin checked) → hello → [auth.resume | anonymous] → welcome{snapshot}
  → steady state (broadcasts + commands) → ping/pong every 10 s → close
server close codes: 1000 normal · 1001 going away (deploy, includes retryAfterMs) · 1008 policy · 1009 too big
                    4001 protocol unsupported · 4003 auth failed/expired · 4008 rate limited · 4009 superseded (newer session)
```

- **One active authenticated session per player** (OD-default). A new login supersedes the old connection (4009). Spectator connections are unlimited per IP up to the rate limits (§9.5).

### 8.5 Client → server messages

| Type | Payload | Phase rule (server receipt tick) | Ack |
|---|---|---|---|
| `hello` | `{protocol:{min,max}, client:{build, platform}, capabilities?: string[]}` | any | `welcome` / `error` |
| `auth.resume` | `{ticket}` (one-time WS ticket, §9.3) | any | `auth.ok {player}` / `error AUTH_*` |
| `bet.place` | `{roundId, slot: 0\|1, amountMinor, currency}` | betting phase of `roundId` | `bet.accepted` / `bet.rejected` |
| `bet.cashout` | `{roundId, slot: 0\|1}` | diving phase of `roundId` | `bet.cashedOut` / `bet.rejected` |
| `bonus.pick` | `{roundId, chestId: 0\|1\|2}` | bonus pick window of `roundId`, eligible player | `bonus.pickAccepted` / `bonus.pickRejected` |
| `sync.request` | `{lastSeq?, roundId?}` | any | `sync.snapshot` |
| `ping` | `{clientTs}` (client's own clock, echoed only) | any | `pong` |

Not in v1 (OD-19): bet cancellation, auto-cashout, chat. Bet cancellation does not exist in the engine (no cancel command, docs/07 §23.12 F1) and is excluded by default.

### 8.6 Server → client messages

**Public (broadcast to every connection):**

| Type | Payload (abridged) | Sent |
|---|---|---|
| `welcome` | `{protocol, serverTime, sessionId, player?: PlayerPrivateState, snapshot: PublicSnapshot, tickHz: 60}` | after `hello` |
| `round.betting` | `{roundId, roundNumber, commitment: {fv, chainIndex, hash}, opensAtTick, closesAt (server ms), bettingMs}` | entry(betting) |
| `round.dive` | `{roundId, startServerMs, startTick, world: WorldDisclosure}` | entry(diving) |
| `round.world` | `{roundId, fromTick, creatures: CreatureDTO[]}` | ahead of need, if OD-5 = stream (§16.7) |
| `round.sync` | `{roundId, tick, multiplier, boost, worldY}` | 10 Hz while diving (OD-default) |
| `round.boost` | `{roundId, tick, creatureId}` | on goldfish consumption (server fact) |
| `round.crashed` | `{roundId, tick, multiplier}` | entry(crashed) |
| `round.impact` | `{roundId, tick, jackpotMultiplier}` | entry(impact) |
| `round.bonus` | `{roundId, pickClosesAtServerMs, pickWindowMs}` | entry(bonus) — **chest values are not sent** |
| `round.chests` | `{roundId, chests: [m0, m1, m2]}` | when the pick window closes (§15.4) |
| `round.ended` | `{roundId, outcome: "crash"\|"jackpot", terminalTick, crashMultiplier?, jackpot?, chests?, reveal: {serverSeed, worldSeed, …}}` | after the round result is committed |
| `feed.bets` | `{roundId, entries: [{alias, slot, amountMinor, cashoutMultiplier?}]}` | batched ≤ 4 Hz, capped list (privacy: alias only) |
| `server.notice` | `{kind: "drain"\|"maintenance", retryAfterMs?}` | before planned shutdown |

> ▶ **P8-0E C7, C8 (§34.7, §34.8):** `welcome` is listed above as a public broadcast, but it carries `PlayerPrivateState`. It is a **session** message. `sync.snapshot` (the answer to `sync.request`, §8.5), `auth.ok` and `pong` are used but never defined here. All of them are session messages.

**Private (to the owning player only):**

| Type | Payload |
|---|---|
| `bet.accepted` | `{reqId, betId, roundId, slot, amountMinor, balanceMinor}` |
| `bet.rejected` | `{reqId, roundId, slot, code}` |
| `bet.cashedOut` | `{reqId, betId, roundId, slot, tick, multiplier, payoutMinor, balanceMinor}` |
| `bet.lost` | `{betId, roundId, slot}` |
| `bet.jackpot` | `{betId, roundId, slot, jackpotMultiplier, bonusEligible: true}` |
| `bonus.pickAccepted` / `bonus.pickRejected` | `{reqId, roundId, chestId}` / `{reqId, roundId, code}` |
| `bet.settled` | `{betId, roundId, slot, finalMultiplier, payoutMinor, balanceMinor}` |
| `wallet.balance` | `{balanceMinor, currency, ledgerSeq}` |
| `error` | `{reqId?, code, retryable}` |

### 8.7 Error and rejection codes (stable strings; never user-facing text)

Engine-compatible: `not-in-betting`, `already-participating`, `invalid-amount`, `invalid-slot`, `not-diving`, `not-participating`, `already-cashed-out`, `not-bonus-eligible` (docs/06 §12–§13.2). Server additions: `ROUND_MISMATCH`, `INSUFFICIENT_FUNDS`, `STAKE_LIMIT`, `ROUND_EXPOSURE_LIMIT`, `DUPLICATE_REQUEST` (returns the original result), `RATE_LIMITED`, `AUTH_REQUIRED`, `AUTH_EXPIRED`, `PROTOCOL_UNSUPPORTED`, `MALFORMED`, `SERVER_BUSY`, `ROUND_VOIDED`, `INTERNAL`. Wording stays in `src/ui/strings.ts` (docs/07 §14).

> ▶ **P8-0E C9, C12 (§34.9, §34.12):** `DUPLICATE_REQUEST` is listed as an error but defined as success (remove it). The engine codes `not-in-bonus` and `chest-already-picked` are missing (FACT, `state-machine.ts`). The two naming styles (kebab-case engine codes, SCREAMING_CASE server codes) need one style.

### 8.8 Example sequence (one jackpot round, one player, two slots)

```
S→ round.betting {roundId: R, commitment: {fv:1, chainIndex: 9_999_812, hash: "ab…"}}
C→ bet.place {id: q1, roundId: R, slot: 0, amountMinor: "500", currency: "AQC"}
S→ bet.accepted {reqId: q1, betId: B0, balanceMinor: "99500"}
C→ bet.place {id: q2, roundId: R, slot: 1, amountMinor: "200", currency: "AQC"}
S→ bet.accepted {reqId: q2, betId: B1, balanceMinor: "99300"}
S→ round.dive {roundId: R, startTick: 0, world: {…}}
S→ round.sync ×N (10 Hz)
C→ bet.cashout {id: q3, roundId: R, slot: 1}
S→ bet.cashedOut {reqId: q3, betId: B1, tick: 912, multiplier: "3.6411", payoutMinor: "728", balanceMinor: "100028"}
S→ round.impact {tick: 1206, jackpotMultiplier: "142.18"}
S→ bet.jackpot {betId: B0, bonusEligible: true}
S→ round.bonus {pickClosesAtServerMs: …, pickWindowMs: 6000}
C→ bonus.pick {id: q4, roundId: R, chestId: 2}
S→ bonus.pickAccepted {reqId: q4}
S→ round.chests {chests: ["2.31", "7.04", "1.12"]}
S→ bet.settled {betId: B0, finalMultiplier: "159.24", payoutMinor: "79620", balanceMinor: "179648"}
S→ round.ended {outcome: "jackpot", reveal: {serverSeed: "…", worldSeed: "…"}}
```

(Values illustrative. The settlement multiplier precision and rounding are OD-7.)

### 8.9 Sequencing and ordering guarantees

- Per connection, server messages are delivered in `seq` order (single socket, TCP).
- Within a round, public facts are emitted in engine order: `round.betting` < `round.dive` < (`round.crashed` | `round.impact` < `round.bonus` < `round.chests`) < `round.ended`.
- A private `bet.*` message for a decision taken at tick *k* is sent after the public `round.sync` for tick ≥ *k−1* and before `round.ended`.
- `round.ended` is sent only after the round's settlement transaction has committed (§18.3).

### 8.10 Encoding and bandwidth (Unverified estimates)

JSON, permessage-deflate **off** by default (CPU and compression-oracle concerns; enable only after measurement). Estimated steady-state per spectator while diving: 10 × `round.sync` (~90 B) + feed batches ≈ 1–3 kB/s. A binary codec is a later, measured optimization behind the same schemas.

---

## 9. Message validation and authentication (RECOMMENDED)

### 9.1 Validation pipeline (gateway, before any module sees a message)

1. Frame size ≤ 4 KiB; UTF-8; `JSON.parse` in a try/catch; reject depth > 4.
2. Envelope schema (`v`, `t`, `id`, `p`), `.strict()`.
3. Per-type payload schema (zod, from `src/protocol`). `amountMinor` must match `^[1-9][0-9]{0,15}$` (positive integer, ≤ 16 digits) and is parsed with `BigInt`.
4. Semantic checks that need no state: `slot ∈ {0,1}`, `chestId ∈ {0,1,2}`, currency allowed for the tenant.
5. Authentication state: money commands require an authenticated session.
6. Rate limit (§9.5).
7. Only then is a typed command handed to the round module, stamped with the **server receipt time** (monotonic, §11.1) and the player context.

The engine's own validation (E-X2 `isValidStake` on the major-unit amount derived from `amountMinor`, phase guards) runs again inside the round module. Defence in depth: the gateway's checks never replace the engine's.

> ▶ **P8-0E C9 (§34.9):** the money pattern `^[1-9][0-9]{0,15}$` cannot express zero (payouts, balances), and it is narrower than PostgreSQL `BIGINT`.

### 9.2 Identity models (OD-13)

| Option | Description | Fit |
|---|---|---|
| I-1 Guest (device-bound play-money) | Anonymous account created on first visit, token in an `HttpOnly` cookie | Lowest friction; no recovery; abuse via account farming |
| I-2 Email + password | Argon2id hashes, email verification, reset flow | Model A; more surface |
| I-3 OAuth / OIDC (Google, Apple) | Delegated identity | Model A; less credential risk |
| I-4 Operator launch token | B2B; validated against operator | Model B (later) |

Recommended for Phase 8: **I-1 plus I-3**, behind `IdentityPort`; I-2 only if required. I-4 is a later adapter.

### 9.3 Session and WebSocket authentication

- HTTP login issues a server-side session (opaque 256-bit token, stored **hashed** in PostgreSQL, `HttpOnly; Secure; SameSite=Lax` cookie, 24 h idle / 7 d absolute).
- **WebSocket ticket:** the client calls `POST /ws-ticket` (cookie-authenticated, CSRF-protected), receives a one-time, 30-second, single-use ticket, and sends it in `auth.resume` over the open socket. Tokens never appear in URLs (no query-string tokens: they leak into logs and proxies).
- The `Origin` header is checked against an allow-list at upgrade (cross-site WebSocket hijacking).
- Session revocation closes live sockets (4003) within 1 s.
- No JWTs in Phase 8 (revocation and key rotation cost; opaque sessions are simpler and sufficient for one service). Revisit if gateways split out.

### 9.4 Authorization

- Spectators: receive public messages only.
- Players: may only act on their own bets; `betId`/`playerId` are never taken from the client.
- Ops endpoints (§23) on a separate port/interface, not exposed publicly, authenticated by mTLS or a network policy (OD-4).

### 9.5 Rate limits (initial, RECOMMENDED; tune after load tests)

| Scope | Limit | On exceed |
|---|---|---|
| New connections per IP | 20 / min | HTTP 429 at upgrade |
| Frames per connection | 30 / s burst 60 | `RATE_LIMITED`, then close 4008 |
| `bet.place` per player per round | 2 accepted + 10 attempts | `RATE_LIMITED` |
| `bet.cashout` per slot per round | 5 attempts (first valid wins) | ignored after acceptance |
| `/ws-ticket` per session | 10 / min | 429 |
| Unauthenticated `hello` timeout | 5 s | close 1008 |

In P8 MVP (single process) limits live in memory; with multiple gateways they move to Redis (§22).

---

## 10. Server-authoritative round lifecycle (RECOMMENDED)

### 10.1 Components

- **`RoundOrchestrator`** — owns the global timeline: betting window, dive, terminal transition, bonus pick window, settlement barrier, next round. It is the server's only writer of round state.
- **`RoundScript`** — the precomputed, secret, deterministic run of one round (§10.2).
- **`BetBook`** — the round's bets for **all** players and both slots, keyed `(roundId, playerId, slot)`. Lives beside the engine because the engine holds only one local participant (§2.3).
- **`SettlementService`** — turns orchestrator decisions into ledger transactions via `WalletPort`.
- **`FairnessService`** — seeds, commitments, reveals (§16).

### 10.2 Engine reuse on the server: the precomputed `RoundScript`

A round's outcome is a pure function of its seeds: no player command influences the world (cashouts flip a flag; they do not change the simulation, docs/06 §5 "manual cashout is not a transition"). Therefore:

1. At round creation, the server builds a fresh `GameEngine` with `world = SeededRng(worldSeed)` and `authority = SeededRoundAuthority(outcomeSeed)` (§16.5), **no participants**.
2. It advances the engine **one tick at a time** with `advance(TICK_SECONDS)` (the only `advance` argument the server ever passes; no wall clock, no `NaN` path) through the betting countdown and the dive until `crashed` or `shipImpact` fires.
3. It records, per dive tick *k*: the tick-authoritative multiplier `m_k` (`getPublicState().multiplier`), boost, `worldY`, and goldfish consumption events; plus `terminalTick`, the outcome kind, `crashAt` or the jackpot, and the three chest values.
4. The script is stored **in memory only** for the live round and is reproducible from the seeds at any time (recovery, audit, verification). Its secret parts are never logged or persisted before reveal (§16.8).

Cost: ≤ 300 betting ticks + ≤ 1290 dive ticks of closed-form math per round (docs/06 §19: "well under 1 ms/tick") — Unverified, to be measured in P8-4 (target: precompute < 50 ms).

**Why precompute rather than run live:** the live loop then cannot diverge from the verifiable record; timing jitter or a slow event loop cannot change an outcome; recovery is "rebuild the script from the seeds"; and verification uses exactly the code that decided the round. The engine is used unchanged through its public facade.

**What the server does not use from the engine:** its local participant slots, its E-X1 local bonus rule, its countdown as the source of wall-clock timing. The orchestrator owns those globally (§10.4).

> ▶ **P8-0E C10 (§34.10):** chests are rolled at entry(bonus), 84 ticks after impact (`state-machine.ts:371-372`). So the precompute must run through entry(bonus), not stop at `shipImpact`. The script is a function of the seeds **and** of the engine's construction and advance pattern, because the dive time base is a floating-point difference of absolute tick times. That reference must be pinned in the fairness specification. Measured cost: ≈ 0.6–0.7 ms per full dive (informational). Creature ids restart at 1 per fresh engine.

### 10.3 Server tick scheduler

- Round time is tick-indexed: dive tick *k* has the scheduled wall instant `T_k = T_dive + k × 16.667 ms` on the **monotonic** clock (`process.hrtime.bigint()`).
- The scheduler wakes on a timer (target 4 ms granularity), computes the current tick from monotonic time, and processes every tick it has passed **in order** — it never drops ticks (unlike the client driver's catch-up cap, which exists for tab-switch behaviour, docs/06 §7).
- Ticks are processed by looking up the `RoundScript`; there is no live simulation step to be late.
- Event-loop lag is measured continuously (§23). If lag exceeds a threshold (OD-default 250 ms), the orchestrator stops accepting new bets for the next round and alerts; an in-flight round continues on schedule because decisions are tick-indexed by receipt time (§11).

> ▶ **P8-0E C6 (§34.6):** outcomes cannot change, but **cashouts can**. Receipt time is captured when JavaScript reads the frame, which comes *after* any event-loop delay (§11.2). Lag near a crash therefore moves cashouts to later boundaries and turns would-be wins into losses. A paused process can also broadcast ticks after it has lost its lease.

### 10.4 Global timeline (default durations from `domain/tuning.ts`; changing any is an owner decision)

```
BETTING   ─ bettingMs = 5000 (BETTING_WINDOW_SECONDS) ─┐
SETTLE-IN ─ barrier ≤ 300 ms: wait for in-flight bet commits (bets received before close) ─┐
DIVING    ─ until terminalTick (script) ─┬─ crash → CRASHED (CRASH_BANNER_MS = 2400) ─┐
                                         └─ floor → IMPACT (SHIP_IMPACT_TO_CHESTS_MS = 1400)
                                                  → BONUS (pick window BONUS_PICK_WINDOW_MS = 6000, global)
                                                  → REVEAL (CHEST_RESULT_TO_IDLE_MS = 2200) ─┤
SETTLE-OUT ─ commit round settlement; then round.ended + seed reveal ─────────────────────────┘
NEXT ROUND ─ new commitment published with round.betting
```

- **SETTLE-IN (new):** a bet received before close is accepted only if its ledger transaction commits before the dive starts. The barrier bounds the wait (OD-default 300 ms); a bet whose commit has not completed by then is rejected `SERVER_BUSY` and its transaction is rolled back or, if it committed late, voided by a compensating transaction (§20.4). This keeps "every accepted bet is debited before the dive" exact.
- **The bonus phase always runs its pick window on the server** when the round reached the floor, regardless of any single player (the E-X1 limitation recorded in docs/06 §5).

### 10.5 Phase gates for commands (server receipt tick decides)

| Command | Accepted iff |
|---|---|
| `bet.place` | `roundId` = current round, phase = BETTING at receipt, receipt ≤ close instant, stake valid, within limits, affordable (ledger) |
| `bet.cashout` | `roundId` current, phase = DIVING, bet open for that slot, receipt boundary tick ≤ `terminalTick` (§11.3) |
| `bonus.pick` | `roundId` current, phase = BONUS, receipt before `pickClosesAt`, player has ≥ 1 eligible slot, no earlier accepted pick |

---

## 11. Crash and cashout timing authority (RECOMMENDED; the latency policy is OD-8)

### 11.1 Clocks

| Clock | Owner | Used for |
|---|---|---|
| Server monotonic (`hrtime`) | Orchestrator | Tick schedule, receipt times, all ordering decisions |
| Server wall (UTC, NTP-disciplined) | Server | Human-readable timestamps, logs, `ts` field. **Never** for ordering |
| Client clock | Client | Display only; offset estimated from `ping`/`pong` |

### 11.2 Receipt time

A command's receipt time is the monotonic instant the gateway finished reading its frame, captured **before** validation, queueing or any `await`. It is recorded with the decision (`receivedMonoNs`, `boundaryTick`).

### 11.3 Cashout ordering rule (mirrors engine delta D4)

The engine applies commands at the next tick boundary, **before** that tick's step, using the last completed tick's multiplier (docs/06 §7.1 D4; `simulation.ts` `multiplier` getter). The server applies the same rule to wall-clock receipt:

- A cashout received in `(T_{k−1}, T_k]` is applied at boundary *k* with multiplier `m_{k−1}`.
- It succeeds iff tick *k−1* was not terminal, i.e. **`k − 1 < terminalTick`**. A cashout whose boundary is the terminal tick itself (`k = terminalTick`) still succeeds at `m_{k−1}`, exactly as the engine would apply a command drained before the crash tick's step.
- On the floor tick, a manual cashout at boundary `terminalTick` is a manual cashout (not bonus-eligible), matching the engine's per-slot rule (docs/06 §13.2).

Ties are impossible to resolve unfairly: two cashouts with the same boundary get the same multiplier; ordering inside a tick does not change any amount.

> ▶ **P8-0E C4 (§34.4):** the rule leaves the **first boundary** (k = 1, before dive tick 1) unspecified. In the engine, a cashout applied there uses `m₀ = 1.00` (the multiplier is reset at entry(diving)), and it **succeeds even in an instant-crash round**. FACT (run): `cashedOut 1`, then `crashed 1`, both on tick 301. Whether the server allows or rejects it is an owner decision.

### 11.4 Latency policy (OD-8)

| Option | Rule | Trade-off |
|---|---|---|
| L-0 (recommended) | Server receipt only; no compensation | Simple, auditable, not manipulable; high-latency players are disadvantaged (industry norm) |
| L-1 | Grace: accept a cashout received ≤ *g* ms after the terminal instant if the client's last acknowledged `round.sync` predates the crash | Fairer feel; manipulable by delaying acks; complicates audit |
| L-2 | Client-timestamped cashouts | **Rejected:** a client clock is attacker-controlled |

### 11.5 Disclosure of the crash

- The crash is first disclosed by `round.crashed`, sent at the terminal tick. `round.sync` cadence, payload size and timing **must not** change before the crash (no "last sync skipped", no earlier flush): the sync stream is generated from the script uniformly up to and including the terminal tick, so its timing carries no information (timing side channel, §24).
- The gateway never knows `terminalTick` in advance; it relays what the orchestrator emits each tick.

### 11.6 Client display synchronization

The client estimates server time offset with an NTP-style filter over `ping`/`pong` (min-RTT sample of the last 8). It extrapolates the displayed multiplier from the shared curve between `round.sync` messages (docs/06 §17) and snaps to server values on each sync. The displayed value is presentation; the settlement value is always the server's `bet.cashedOut.multiplier`.

---

## 12. Public and private snapshot contracts (RECOMMENDED)

### 12.1 Classes (extends docs/06 §14 secrecy classes)

| Class | Audience | Contains | Never contains |
|---|---|---|---|
| **AuthoritySnapshot** | Server memory only | Everything, incl. seeds, `crashAt`, `terminalTick`, jackpot and chest values before disclosure | — |
| **PublicSnapshot** | Every connection | Round id/number, phase, commitment, betting close instant, dive start, current tick, multiplier, boost, `worldY`, disclosed world data (§16.7), disclosed outcome facts (crash multiplier after crash, jackpot after impact, chests after window close), public bet feed summary | `crashAt`, `terminalTick`, unrevealed jackpot/chests, seeds before reveal, other players' identities beyond alias |
| **PlayerPrivateState** | The owning player | Balance, own bets per slot (state, stake, cashout tick/multiplier, eligibility, own pick), pending request ids | Other players' private data |

### 12.2 PublicSnapshot schema (v1, abridged)

```ts
interface PublicSnapshotV1 {
  schema: "public-snapshot"; v: 1;
  roundId: string; roundNumber: string;            // bigint as string
  phase: "betting" | "diving" | "crashed" | "impact" | "bonus" | "reveal";
  commitment: { fv: number; chainIndex: string; hash: string };
  betting?: { closesAtServerMs: string };
  dive?: { startServerMs: string; tick: number; multiplier: string; boost: string; worldY: string };
  world?: WorldDisclosure;                           // §16.7
  crash?: { tick: number; multiplier: string };       // only after crash
  impact?: { tick: number; jackpotMultiplier: string };// only after impact
  bonus?: { pickClosesAtServerMs: string; chests?: [string, string, string] }; // chests only after window
  feed: { players: number; totalStakeMinor: string; recent: FeedEntry[] };
  serverTimeMs: string;
}
```

### 12.3 Relation to the engine snapshot

The client engine's `EngineSnapshot` (schema v3) is **not** sent over the wire. In replica mode the client builds its engine state from a PublicSnapshot plus deterministic world data (§27.3). Keeping the wire schema separate means engine schema bumps do not break the protocol and secrets cannot leak through a forgotten engine field (docs/07 §23.15: `snapshot()` exposes `crashAt`).

### 12.4 Rule: snapshot builders are allow-lists

PublicSnapshots are built field by field from an allow-list and validated by the outbound schema before send; a unit test asserts that a PublicSnapshot built at every phase of a scripted round contains no field outside the schema and no value equal to an undisclosed secret.

---

## 13. Reconnect and synchronization (RECOMMENDED)

### 13.1 Reconnect flow

1. Client reconnects with exponential backoff and jitter (0.5 s → 8 s cap).
2. `hello` → `auth.resume` (new ticket via HTTP; the cookie session survives) → `welcome { snapshot, player }`.
3. The client discards its replica state and rebuilds from the snapshot (docs/06 §17: join-in-progress = restore + render).
4. **Pending requests:** the client re-sends any unacknowledged command **with the same `id`**. The server's idempotency store (§20.1) returns the original result if it was processed, or processes it now **judged at its new receipt time** (a stale cashout is not back-dated).
5. Private state in `welcome.player` is authoritative; the client wallet store replaces its balance and slot state with it (docs/07 §18: server wallet swap = one module).

### 13.2 Mid-round join

A spectator or player joining during a dive receives the PublicSnapshot at the current tick and the world disclosure needed to render (§16.7). They may not bet in the current round (phase rule) but see it correctly from the first frame.

### 13.3 Gap detection

If the client sees a `seq` gap, or no `round.sync` for 2 s while diving, it sends `sync.request` and resumes from the returned snapshot. The server keeps no per-connection replay buffer in Phase 8 (snapshots are cheap; buffers are memory and complexity).

> ▶ **P8-0E C8 (§34.8):** the "returned snapshot" is `sync.snapshot`, which §8.6 never defines. There is no replay buffer, so a private acknowledgement lost in a gap can only be recovered from that reply. It must therefore carry `PlayerPrivateState` for authenticated sessions, as well as the PublicSnapshot.

### 13.4 Server restart

Clients receive `server.notice {drain}` (planned) or a dropped socket (unplanned), and reconnect. Round continuity across authority failure is governed by §21.4.

---

## 14. Dual Bet handling (RECOMMENDED; preserves E-X3 semantics, APPROVED)

- **Bet identity:** `betId` (UUIDv7, server-generated) with the natural unique key `(roundId, playerId, slot)`. A player has at most two bets per round, one per slot.
- Each slot is independent for placement, cashout, crash loss and settlement — as E-X3 and the per-slot wallet amendment (docs/07 §23.17) define locally.
- **Affordability across slots** is exact on the server: each `bet.place` is its own ledger transaction under the player's account row lock (§20.2), so two simultaneous bets can never together exceed the balance. The client's in-flight reservation (docs/07 §8) remains a UX convenience only.
- **Jackpot:** at the floor tick, every open slot is auto-cashed at the jackpot and becomes bonus-eligible (E-X1 per slot).
- **Bonus:** one pick per **player** per round, applied to all of that player's eligible slots (E-X3: one pick per round applies to every eligible slot). Per-slot payouts are computed and rounded separately (per-slot settlement, docs/07 §23.17).
- **Limits:** per-slot stake limits and per-player per-round limits are tenant configuration (OD-12; Q1 remains open).

---

## 15. Goldfish, jackpot and bonus chest handling (RECOMMENDED)

### 15.1 Goldfish

Goldfish placement and consumption are server facts derived from the world stream and the simulation (`simulation.ts:141-158`). They change the multiplier path (+ up to 0.4) and the descent speed, hence the floor-reach tick and every cashout multiplier. They are therefore **outcome-relevant** and covered by the commitment (§16.2). The server emits `round.boost {tick, creatureId}` at consumption so that every client shows the same boost, even if its local float simulation drifts (§16.9).

> ▶ **P8-0E C3 (§34.3):** confirmed and quantified. Goldfish shorten the dive and lower the path maximum, so their net effect is to **raise** P(floor) from 0.1544 to 0.1612. P(floor | world path) ranges over ≈ 0.145 – 0.209.

### 15.2 Jackpot

- Drawn from the outcome stream's `jackpot` purpose (§16.5) at round creation (inside the precompute), disclosed by `round.impact`.
- **Exposure:** a floor round pays every open stake at ≥ 50× and up to 500× × chest (≤ 50×). Round liability is unbounded by design today. A per-round exposure cap or per-bet maximum win is an economic control decided only after E-A (OD-12). Until then the server enforces **only play-money** operation.

### 15.3 Bonus phase (global, replaces the local E-X1 rule on the server)

- Entered only on floor rounds, on the server's schedule, for everyone.
- Pick window = 6 s (`BONUS_PICK_WINDOW_MS`), global.
- Eligibility per slot as in §14. Ineligible players and spectators see the phase but cannot pick.
- **Default on expiry:** chest 0 for players who did not pick (preserves E-X1's default; OD-9 may choose otherwise).

### 15.4 Chest values: one triple per round, revealed after the window (OD-9)

Today the `chestsRevealed` event carries all three values at bonus entry (docs/06 §12); the UI hides them, but the client holds them. In multiplayer this would let any client (or a colluding group) pick the best chest. Recommended rule:

- One chest triple per round (outcome stream `chests` purpose), committed with the round.
- `round.bonus` carries **no values**. Picks are recorded privately during the window.
- At window close, `round.chests` reveals all three values to everyone; each player's settlement uses their own pick.
- Expected value is unchanged by the pick rule (values are i.i.d. and hidden), so this is a security fix, not an economic change. Alternative per-player chest permutations (OD-9 option) are unnecessary once values are hidden until close.

### 15.5 Final multiplier

`finalMultiplier = +(jackpot × chest).toFixed(2)` (`state-machine.ts:302`) is the engine's definition and is reused verbatim. The payout derived from it follows §18.4 and OD-7.

### 15.6 Settlement timing for jackpot bets (OD-20)

Today the client credits the jackpot at impact and the chest delta at the pick (docs/07 §10). Recommended for the server: **one settlement per bet at bonus resolution** using the final multiplier (one credit, one transaction, no partial state across a failure between impact and pick). The UI shows "jackpot locked" at impact. This changes when the balance moves (a presentation change), not how much.

---

## 16. Outcome RNG and provably-fair design (RECOMMENDED; open choices in §16.10)

### 16.1 Investigation of the existing streams (Verified, code)

| Stream | Draw sites | Draws per round | Outcome relevance |
|---|---|---|---|
| `outcome` | `sampleCrashPoint` (entry diving), `sampleJackpot` (entry impact), `rollBonusChests` (entry bonus) | 1–2 + (2 + 6 if floor) | Directly: crash point, jackpot, chests |
| `world` | `rollCreature` (6 draws per creature), spawn jitter (1 per creature) | ≈ 7 × (creatures spawned); creatures spawn every ≈ 43–52 world px up to 900 px ahead | **Indirectly but materially:** goldfish (4 % of creatures) → boost → multiplier path (+ ≤ 0.4) and descent speed → whether the floor is reached, the floor tick, and every cashout multiplier |

Consequences:

1. The outcome stream alone does not determine the round. **Crash vs floor is a function of `crashAt` and the world path**: the floor is reached iff `crashAt` exceeds the maximum multiplier the path attains before tick `terminalTick`. That maximum depends on goldfish timing.
2. Because one sequential `outcome` stream serves three purposes, the crash point's variable draw count (1 or 2) shifts the positions of the jackpot and chest draws. A verifier must replay the exact draw order. Per-purpose sub-streams remove this coupling (§16.5) without changing any distribution.
3. Today both streams are `Math.random` (`rng.ts`): not seedable, not committable, not verifiable — the accepted TASK 001 flaw.

> ▶ **P8-0E C3 (§34.3):** the spawn interval is `52 − 18·U` px, i.e. **34–52 px (mean 43)**, not "≈ 43–52" (`simulation.ts:143-146`, `tuning.ts`). Consequence 1, stated precisely: the floor is reached iff `crashAt` exceeds the path maximum **including the floor tick itself**, because the crash check precedes the floor check within a tick.

### 16.2 Requirements

| # | Requirement |
|---|---|
| F1 | Every bit of randomness that can affect any payout — crash point, jackpot, chests **and the world stream** — is fixed by a commitment published **before** betting opens for that round |
| F2 | No secret (seed or derived value) is disclosed before its disclosure event; the commitment reveals nothing (preimage-resistant) |
| F3 | After the round, anyone can verify: (a) the revealed seed matches the commitment; (b) re-running the reference computation from the seeds reproduces every outcome fact, including the terminal tick and the multiplier at every tick |
| F4 | The server cannot choose seeds round by round after seeing bets (pre-generated chain, §16.3) |
| F5 | Verification does not depend on the client's local RNG or on `Math.random` |
| F6 | All terminal events (crash, impact, chests, settlement) are produced only by the server |
| F7 | Seeds are generated by a CSPRNG, stored encrypted, accessible only to the authority process, rotated by chain |

### 16.3 Scheme: pre-committed reverse hash chain + public salt (recommended; OD-6)

- Generate a 256-bit random `x_N` with a CSPRNG. Compute the chain backwards: `x_{i} = SHA-256(x_{i+1})` for `i = N−1 … 0`.
- **Chain commitment:** publish `x_0` (the *terminating hash*, never used as a round seed), the chain length `N` and the scheme version `fv`, with a timestamp, on the verification page and in `audit_log`, **before** the chain's first round.
- **Use order:** round *j* of the chain (j = 1, 2, …) uses seed `s_round = x_j`. Seeds are therefore used in the reverse order of their generation, and every revealed seed satisfies `SHA-256(x_j) = x_{j−1}`: anyone can check the whole chain link by link back to the published `x_0`, so the server cannot have changed any seed after the chain was committed.
- **Per-round commitment:** `round.betting.commitment.hash = SHA-256(s_round) = x_{j−1}` — published before bets. It equals the previous round's revealed seed, so it is checkable both before (it matches what was revealed last round) and after (the new reveal hashes to it).
- **Public salt:** to prove the operator did not search for a favourable chain, the chain commitment also names a **future public randomness value** (e.g. a specified future block hash of a public blockchain, or a drand beacon round) that did not exist when `x_0` was published. Every derivation includes it (§16.4). Choice of salt source: OD-6.
- **Chain length:** OD-default 10,000,000 rounds (≈ 4 years at 1 round / 12 s). Rotation: a new chain is generated and committed before the current one runs out, or immediately after any suspected compromise (§16.8).

Alternative (OD-6 option B): per-round random server seed with `H(seed)` published at betting open, mixed with **client seeds** from the first *n* bettors (common in some crash games). It adds player contribution but makes the outcome depend on who bet first, complicates spectator verification, and the server still sees client seeds before close. Recommended: option A (hash chain + public salt), which is the established pattern for single global crash rounds.

### 16.4 Derivation

All values are derived with HMAC-SHA256 keyed by the round seed, domain-separated by scheme version, round number, purpose and counter:

```
block(purpose, i) = HMAC-SHA256(key = s_round,
                                msg = "AQUADIVE|fv=1|" + salt + "|" + roundNumber + "|" + purpose + "|" + i)
u(purpose, k)     = top 52 bits of 64-bit word (k mod 4) of block(purpose, ⌊k/4⌋), / 2^52   ∈ [0, 1)
                    (each 256-bit block = four big-endian 64-bit words; draw k is the k-th next() of that purpose)
purposes          = "crash" | "jackpot" | "chests" | "world"
```

- 52 bits per draw gives an exactly representable double in [0, 1), matching `Rng.next()`'s contract.
- Each purpose has its own counter, so the crash point's 1-or-2 draws never shift the jackpot or chest draws.
- `worldSeed` for disclosure = `HMAC-SHA256(s_round, "AQUADIVE|fv=1|" + salt + "|" + roundNumber + "|world-seed")`, so disclosing the world seed early (if OD-5 chooses that) never discloses `s_round`.

> ▶ **P8-3a (§38, D2):** for the experimental fv = 1 the message is a length-prefixed binary encoding over (fv, chain id, chain index, salt, purpose, block counter); `roundNumber` is **not** an input. The text above is the historical proposal. No `worldSeed` disclosure derivation exists yet (OD-5 open).

### 16.5 Server bindings (no engine change)

- `SeededRng(purposeStream)` implements the existing `Rng` interface (`next(): number`).
- `SeededRoundAuthority` implements the existing `RoundAuthority` interface: `sampleCrashPoint()` = `domain.sampleCrashPoint(rngCrash)`, `sampleJackpot()` = `domain.sampleJackpot(rngJackpot)`, `rollBonusChests()` = `domain.rollBonusChests(rngChests)`. The domain functions run **unchanged**; only the stream each one reads is separated (§6.3, OD-10b on the import path).
- The world stream feeds `DiveSimulation` via the engine constructor, exactly as today.
- `src/fairness` is pure: crypto (HMAC, SHA-256) is injected so the same module runs in Node (server) and in the browser verifier (WebCrypto, async → the verifier precomputes the needed blocks first).

### 16.6 Nonce usage

The "nonce" is the pair `(roundNumber, purpose-counter)`. `roundNumber` is a strictly increasing `bigint` assigned by PostgreSQL under the authority lease (§21). A round number is never reused, even for voided rounds (a voided round's seed is still revealed).

### 16.7 World-stream disclosure (OD-5)

| Option | Mechanism | Pros | Cons |
|---|---|---|---|
| W-A Stream entities (recommended) | Server sends creatures in `round.world` ≥ 900 px (the existing `SPAWN_AHEAD_PX`) ahead of the anchor, plus `round.boost` facts; world seed revealed only after the round | Discloses nothing earlier than the client already shows today (creatures are pre-spawned 900 px ahead); client float drift cannot cause a visible disagreement; no cross-engine determinism requirement for live play | More bandwidth during the dive (≈ 20–25 creatures per 1,000 px; small) |
| W-B Disclose the world seed at dive start | Client simulates the world locally | Minimal bandwidth | Any client can compute the whole multiplier path and the floor threshold of the round before it happens (partial information about the outcome: "if crashAt > m_max, floor"); requires bit-identical float behaviour across browsers to agree with the server |
| W-C Disclose at betting open | — | — | Rejected: discloses the floor threshold before bets |

> ▶ **P8-0E C3 (§34.3):** the world stream is **materially** outcome-relevant, so W-C must stay rejected. Under the *current* economy, foresight adds nothing (holding dominates). Under a rebalanced model it may: W-B discloses the path maximum at dive start, and W-A discloses the path ≈ 900 px (≈ 3–7 s) ahead. **OD-5 must be re-checked against whatever model E-A proposes.**

### 16.8 Secret storage and handling

- Chains are generated offline or by the authority at chain creation with `crypto.randomBytes(32)`.
- Stored in PostgreSQL **encrypted** (AES-256-GCM, envelope key from a KMS or an injected secret, OD-4); decrypted only in the authority process; never logged (pino redaction paths for `seed`, `s_round`, `worldSeed`, `script`).
- Only the revealed seeds table is readable by the verification endpoint.
- Insider threat: anyone with the decrypted chain can predict outcomes. Controls: least-privilege DB roles, KMS access logging, no seeds in backups unencrypted, two-person rule for chain generation (process, OD-4), immediate chain rotation on suspicion, and a public notice.
- Compromise response: stop betting, void the current round (refund), rotate the chain, publish an incident notice.

### 16.9 Verification and float determinism (risk; OD-18)

- The outcome purposes (crash, jackpot, chests) are simple arithmetic on `u` values and are exactly reproducible in any IEEE-754 environment.
- The world path is not: `multiplierAt` uses `Math.exp` and `descentSpeed` uses `Math.pow`. ECMAScript does not require these to be correctly rounded, so engines (V8, JavaScriptCore, SpiderMonkey) may differ in the last bit. Over ~1,290 ticks a 1-ulp difference could, in principle, flip a goldfish collision (`dy < 28`) or a floor/crash boundary, changing the outcome in an independent re-run.
- **Mitigation options:** (a) declare the **reference verifier** = the published `src/fairness` + engine code run in Node.js (V8, pinned version), and publish the per-tick record (`m_k`, boost, `worldY`) so third-party verifiers can check the path step by step; (b) replace `Math.exp`/`Math.pow` in the engine domain with a deterministic, correctly-rounded or table-free pure-JS implementation (an engine change, **not proposed now**: it could change today's values in the last bit and would need its own owner-approved exception and characterization review); (c) change the game design so that the terminal outcome kind does not depend on the float path (an economic/design change — E-A territory).
- Recommended for Phase 8: (a), plus a cross-engine determinism test (P8-3) that runs the precompute in Node and in Chromium/WebKit/Firefox for ≥ 100,000 seeds and reports any divergence. The result decides whether (b) or (c) must be raised.

### 16.10 Unresolved fairness design choices

| ID | Choice | Recommendation |
|---|---|---|
| OD-5 | World disclosure W-A / W-B | W-A |
| OD-6 | Scheme A (chain + public salt) vs B (client-seed mixing); salt source | A; salt source to choose (drand or a named public block) |
| OD-18 | Float determinism mitigation | (a) now; (b)/(c) only if the P8-3 test finds divergence |
| — | Chain length and rotation cadence | 10 M rounds; rotate on schedule or suspicion |
| — | Whether to publish the per-tick record for every round or on demand | On demand via `/verify/:roundNumber` |
| — | Fairness scheme versioning (`fv`) and migration of in-flight chains | `fv` in every commitment; a new `fv` starts a new chain |

---

## 17. Critical economy review — OPEN HIGH-PRIORITY RISK E-RISK-1

### 17.1 Status

> ▶ **P8-0E C1, C2 (§34.1, §34.2):** §17 is superseded in magnitude by docs/20 §2. Severity is raised to **CRITICAL** for anything of value. The text below is the original P8-0 record.

**OPEN. HIGH PRIORITY. NOT RESOLVED BY PHASE 8.** Recorded since TASK 001 ("jackpot economics far above intended RTP (~1 in 6 rounds reaches the sea floor)", docs/15) and carried verbatim through the engine extraction on purpose (docs/06 §1, §20). P8-0 does **not** assert an RTP, does **not** select a target RTP and does **not** change `src/engine`, outcome distributions or settlement.

### 17.2 Conservative evidence (Verified, code + calc)

The following uses only facts read from the code and worst-case (smallest) values; it is a lower bound for **one strategy**, not an RTP of the game.

1. **Floor threshold.** Without boost, the anchor reaches `CHAIN_MAX_DEPTH` = 4200 on dive tick 1290, where the tick's multiplier is ≈ 6.2183 (Verified, calc: standalone restatement of `simulation.ts` order, dt = 1/60; consistent with docs/07 §23.11's "tick 1290", "< ≈ 6.61"). Boost adds at most 0.4 and only shortens the dive. So the multiplier checked against `crashAt` during any dive never exceeds ≈ 6.6183 < 6.62.
2. **Therefore** every round with `crashAt > 6.62` reaches the floor.
3. **Crash distribution.** For `1.01 ≤ x ≤ 200`, `P(crashAt > x) = 0.97 × 0.99 / x` (from `outcomes.ts:21-29`: 3 % instant crash, else `0.99/(1−u)` with `u` uniform). So `P(crashAt > 6.62) ≈ 0.97 × 0.1495 ≈ 0.1451`.
4. **Minimum floor payout.** A floor round auto-cashes an open bet at the jackpot (≥ 50×) and multiplies by a chest (≥ 1×), so the final multiplier is ≥ 50×.
5. **Lower bound.** A player who places a bet and never cashes out manually receives, in expectation, **at least 0.145 × 50 ≈ 7.26× the stake per round** (Verified, calc).

This bound ignores: rounds with `crashAt ≤ 6.62` that still reach the floor (path-dependent, raising the floor probability toward TASK 001's "~1 in 6"); the jackpot's mean (142.5× from the band means) and the chest's mean (5.68× per chest from the band means), both computed from the code but **not** combined into a claim here because the combination, rounding (`toFixed(2)`), boost dynamics and pick behaviour must be verified by E-A. Whatever the exact figure, the conservative bound alone shows the current economy returns far more than the stake under a trivial strategy. **The game in its current economic form must not be operated with anything of value.**

> ▶ **P8-0E C1, C2 (§34.1, §34.2).** Item 3 holds for `1.01 ≤ x < 200` only. At x = 200 the clamp leaves an atom: P(crashAt = 200) = 0.004802 and P(crashAt > 200) = 0. Item 1's supremum is 6.6143 (it is not "≈ 6.6183"). Item 5's arithmetic gives 7.253, and a lower bound is rounded **down**, so it reads **≥ 7.25×** (or ≥ 7.259× with the exact supremum). That bound is far from tight. The corrected never-cash-out return is **≥ 117.4× (rigorous) and ≈ 130.5× (estimate)**.

### 17.3 What Phase 8 does about it (RECOMMENDED)

- Phase 8 reuses the distributions verbatim (no silent rebalance).
- Phase 8 operates **play-money only** (OD-2), so the flaw inflates virtual balances but cannot cause financial loss.
- The server enforces a configurable kill-switch for jackpot rounds and per-round exposure metrics (§23) so that observed RTP is measured from day one — measurement only, no automatic economic action.
- Any real-value milestone is blocked until E-A is complete and the owner approves an economic model.

### 17.4 Proposed future task E-A — Economy analysis (separate; not authorized; OD-16)

Goal: a mathematically verified description of the current economy and a proposal (for owner approval) of a sustainable economic model.

| Step | Content |
|---|---|
| E-A1 | **Derive all outcome probabilities analytically** from the code: crash point distribution (incl. the 3 % branch and both clamps), jackpot band distribution, chest distribution, final multiplier distribution including `toFixed(2)` rounding |
| E-A2 | **Floor-reaching probability**: exact (or bounded) probability that a round reaches the floor, as a function of `crashAt` and the world path, including goldfish density per depth band, collision windows and boost decay |
| E-A3 | **Jackpot and chest multipliers**: the conditional distribution of payout for floor rounds, including the global bonus rule (§15) and the default chest on expiry |
| E-A4 | **Goldfish boost effects**: the distribution of the multiplier path and of the multiplier at each tick; effect on cashout strategies and on floor timing |
| E-A5 | **Player strategies**: RTP per strategy — fixed-target cashout at *x* for a grid of *x*, never-cashout (hold to floor), Dual Bet combinations (one early, one held), and the best response to the economy |
| E-A6 | **Deterministic simulation**: ≥ 10^8 seeded rounds using the real engine (via the server precompute, §10.2) with seeded streams; confidence intervals; reproducible seeds published with the report |
| E-A7 | **Independent mathematical check**: an analytic or numerical-integration computation independent of the engine code, compared with E-A6 within the confidence interval; any disagreement blocks the report |
| E-A8 | **Risk metrics**: variance, maximum round liability, ruin probability for bankroll scenarios, exposure caps |
| E-A9 | **Model proposal**: options (e.g. retuned crash distribution, jackpot probability decoupled from the float path, capped jackpot, house edge on the floor path), each with its full RTP derivation — **for the owner's decision; not implemented by E-A** |

Deliverable: `docs/10_ECONOMY_ANALYSIS.md` (proposed name) plus a reproducible simulation script outside production code. E-A changes no engine, distribution or settlement file. Implementation of any approved model is a further, separate engine freeze exception.

---

## 18. Financial safety model (RECOMMENDED)

### 18.1 Invariants (each has an automated test and a production check)

| # | Invariant |
|---|---|
| FI-1 | The server alone decides outcomes and multipliers; no client value enters a payout |
| FI-2 | The server alone accepts bets and settles them; every accepted bet has exactly one committed debit equal to its stake |
| FI-3 | Every bet ends in exactly one terminal settlement state: `cashed`, `lost`, `jackpot-settled` or `voided` (refund). No bet is settled twice |
| FI-4 | Every ledger transaction is balanced: the sum of its entries is zero, per currency |
| FI-5 | No player balance is ever negative; balance = sum of the account's entries at all times |
| FI-6 | Money is integer minor units (`BIGINT`) everywhere; no float touches a balance, stake or payout |
| FI-7 | Payout = `floor(stake × settlementMultiplier)` with exact arithmetic; never above the intended amount (M1-D13); non-finite, < 1 or above-cap multipliers never credit (M1-D14) |
| FI-8 | Every financial operation is idempotent on a deterministic key and atomic (one PostgreSQL transaction) |
| FI-9 | PostgreSQL is the only durable financial source of truth; Redis and memory never are |
| FI-10 | Only the lease-holding authority (current fencing epoch) can create rounds, accept bets or settle (§21) |
| FI-11 | Every outcome is reproducible from committed seeds; every settlement references its round and decision tick |

### 18.2 Decision vs application

The orchestrator **decides** (pure, in memory, from the script and receipt tick). The settlement service **applies** through `WalletPort` inside one transaction that also records the decision (bet state change + ledger entries). An acknowledgement is sent only after commit. If the commit fails, no acknowledgement is sent and the decision is retried idempotently or the bet stays in its previous state.

### 18.3 Round settlement barrier

At the terminal transition the orchestrator emits the settlement batch (all open bets → `lost` on crash; all open slots → `jackpot-pending` on floor). `round.ended` and the seed reveal are sent only after the batch commits. If the batch cannot commit (database down), the round stays in `SETTLE-OUT`, betting for the next round does not open, and the incident path (§21.4) applies.

### 18.4 Payout arithmetic (OD-7)

The engine's cashout multiplier is a double (`m_{k−1}` incl. boost) and the final bonus multiplier is a two-decimal value. Options:

| Option | Settlement multiplier | Payout |
|---|---|---|
| P-A | The exact double, as in M1 (docs/07 §23.16 BigInt over its exact rational value) | `floor(stake_minor × exact(m))` |
| P-B (recommended to evaluate) | The multiplier **truncated to 2 decimals**, which is what the player sees | `floor(stake_minor × trunc2(m) × 100 / 100)` in integer arithmetic |
| P-C | Fixed-point at 10^-4 | `floor(stake_minor × trunc4(m))` |

P-B makes the displayed and paid multipliers identical and is never above P-A; it changes the economics slightly (E-A must include it). The choice is the owner's.

### 18.5 Multiplier contract (server-side guard)

Before any credit: the settlement multiplier must be finite, ≥ 1.00, ≤ the named cap for its kind (cashout ≤ 6.62 under current tuning, jackpot ≤ 500, final ≤ 25,000 — current maxima from docs/06 §13.1), and equal to the value recomputed from the script for that bet's tick. A violation **halts settlement for the round**, raises a critical alert, and leaves the bet unsettled (never credits, never silently converts). This is a server-side check; it does not change the engine.

---

## 19. PostgreSQL schema and transaction boundaries (RECOMMENDED; DDL sketch, not migrations)

### 19.1 Conventions

- PostgreSQL ≥ 16. All money `BIGINT` minor units with a `currency` code; `CHECK` constraints on signs.
- IDs: UUIDv7 for entities (time-ordered), `BIGINT` sequences for round numbers and ledger sequence.
- `tenant_id` on every business table (one tenant in Phase 8).
- Timestamps `timestamptz` (wall clock; informational). Ordering uses round ticks and sequences, not timestamps.
- Two DB roles: `aquadive_app` (DML on business tables, **no** UPDATE/DELETE on ledger tables), `aquadive_migrate` (DDL). The verification endpoint uses a read-only role limited to public views.

### 19.2 Tables

```sql
-- identity
players            (id uuid pk, tenant_id text, kind text check (kind in ('guest','oauth','password','operator')),
                    external_ref text, alias text, status text, created_at timestamptz)
sessions           (id uuid pk, player_id uuid fk, token_hash bytea unique, expires_at, revoked_at)
ws_tickets         (ticket_hash bytea pk, session_id uuid fk, expires_at, used_at)

-- currency and accounts
currencies         (code text pk, minor_exponent smallint, is_play_money boolean)
accounts           (id uuid pk, tenant_id text, owner_kind text check (owner_kind in ('player','house','escrow')),
                    player_id uuid null fk, currency text fk,
                    balance_minor bigint not null default 0,
                    projected boolean not null,               -- player accounts: true; house/escrow: false (§20.3)
                    check (owner_kind <> 'player' or balance_minor >= 0),
                    unique (tenant_id, owner_kind, player_id, currency))

-- ledger (append-only)
ledger_transactions(id uuid pk, seq bigserial unique, tenant_id, kind text,   -- bet_stake|cashout|loss|jackpot|void|grant
                    idempotency_key text not null unique, round_id uuid null, bet_id uuid null,
                    authority_epoch bigint not null, created_at)
ledger_entries     (id bigserial pk, tx_id uuid fk, account_id uuid fk, currency text,
                    amount_minor bigint not null check (amount_minor <> 0))
-- deferred constraint trigger: per tx_id and currency, sum(amount_minor) = 0
-- ▶ P8-0E C9 (§34.9): when payout = stake, the house leg -(payout - stake) is 0 and violates
--   amount_minor <> 0 (m = 1.00, or small stakes after rounding down). Zero legs must be omitted.
-- triggers + privileges: no UPDATE/DELETE on ledger_transactions / ledger_entries

-- fairness
seed_chains        (id uuid pk, fv smallint, length bigint, first_hash bytea, salt_source text, salt_value text null,
                    encrypted_seed_material bytea, key_ref text, created_at, committed_at, retired_at)
round_reveals      (round_id uuid pk, server_seed bytea, world_seed bytea, revealed_at)     -- public view

-- rounds
authority_lease    (game text pk, holder text, epoch bigint not null, expires_at timestamptz)
rounds             (id uuid pk, tenant_id, round_number bigint unique, chain_id uuid fk, chain_index bigint,
                    commitment bytea not null, authority_epoch bigint not null,
                    state text check (state in ('betting','diving','bonus','settling','settled','voided')),
                    outcome text null, terminal_tick int null, crash_multiplier text null,
                    jackpot_multiplier text null, chests text[] null,
                    betting_closes_at timestamptz, dive_started_at timestamptz, ended_at timestamptz,
                    unique (chain_id, chain_index))

-- bets
bets               (id uuid pk, tenant_id, round_id uuid fk, player_id uuid fk, slot smallint check (slot in (0,1)),
                    stake_minor bigint check (stake_minor > 0), currency text,
                    state text check (state in ('open','cashed','lost','jackpot_pending','settled','voided')),
                    received_mono_ns bigint, cashout_boundary_tick int null, cashout_multiplier text null,
                    bonus_eligible boolean default false, chest_id smallint null,
                    final_multiplier text null, payout_minor bigint null,
                    stake_tx uuid fk, settle_tx uuid null fk,
                    unique (round_id, player_id, slot))
bonus_picks        (round_id uuid, player_id uuid, chest_id smallint, received_mono_ns bigint, defaulted boolean,
                    primary key (round_id, player_id))

-- idempotency, outbox, audit
idempotency        (player_id uuid, request_id text, command text, result jsonb, created_at,
                    primary key (player_id, request_id))
outbox             (id bigserial pk, topic text, payload jsonb, created_at, published_at null)
audit_log          (id bigserial pk, at timestamptz, actor text, action text, subject text, detail jsonb)  -- append-only
```

### 19.3 Transaction boundaries

| Operation | One transaction contains | Isolation / locking |
|---|---|---|
| Place bet | idempotency insert; `SELECT … FOR UPDATE` player account; balance check; insert `ledger_transactions` (`bet_stake`, key `stake:{betId}`); entries player −stake / escrow +stake; update projected balance; insert `bets` (`open`); outbox row | READ COMMITTED + row lock; unique `(round, player, slot)` |
| Cash out | idempotency insert; `UPDATE bets SET state='cashed', … WHERE id=$1 AND state='open'` (0 rows → already settled); tx `cashout:{betId}`; entries escrow −stake, house −(payout−stake), player +payout; projected balance; outbox | Conditional update is the double-settlement guard |
| Crash loss | one tx per round (`loss:{roundId}`), chunked if large: `UPDATE bets SET state='lost' WHERE round_id=$1 AND state='open' RETURNING …`; entries escrow −Σ, house +Σ; round → `settled` | Conditional update + unique key |
| Floor | `UPDATE bets SET state='jackpot_pending', bonus_eligible=true WHERE round_id=$1 AND state='open'` (no money moves) | — |
| Bonus settle | per player or batched: `UPDATE bets SET state='settled', … WHERE state='jackpot_pending'`; tx `jackpot:{betId}` per bet; entries escrow −stake, house −(payout−stake), player +payout | Same pattern |
| Void round | tx `void:{betId}` per open/pending bet: escrow −stake, player +stake; round → `voided` | Recovery only (§21.4) |
| Round create | `UPDATE authority_lease … WHERE epoch=$epoch` (fencing check) + insert `rounds` | Fails if epoch is stale |

Every transaction that writes rounds, bets or ledger rows also asserts the fencing epoch (§21.2).

> ▶ **P8-0E C9 (§34.9):** "Crash loss: one tx per round (`loss:{roundId}`), chunked if large" reuses one *unique* idempotency key for several transactions. Use `loss:{roundId}:{chunk}` or per-bet keys. A database-enforced betting close is recommended over the SETTLE-IN compensating voids (§10.4).

---

## 20. Idempotency and concurrency (RECOMMENDED)

### 20.1 Idempotency keys

- Client commands: `(playerId, requestId)` in `idempotency`; the stored result is returned verbatim on retry (`DUPLICATE_REQUEST` semantics are success with the original payload).
- Ledger: `ledger_transactions.idempotency_key` is derived deterministically from the business fact (`stake:{betId}`, `cashout:{betId}`, `loss:{roundId}`, `jackpot:{betId}`, `void:{betId}`), so a retried settlement can never create a second transaction, whoever retries it.
- Bets: natural key `(roundId, playerId, slot)`.
- Rounds: `round_number` unique; `(chain_id, chain_index)` unique.

> ▶ **P8-0E C9 (§34.9):** several cases are undefined: the same request id with a *different* payload, which results are stored for replay (and which may be retried), and the retention window.

### 20.2 Per-player serialization

Inside the authority process, commands of one player are processed by a per-player FIFO (a promise chain keyed by `playerId`), so a player's two slots and repeated requests never race each other in the application. The database row lock is the second line of defence (multiple processes, recovery).

### 20.3 Hot accounts

`house` and `escrow` accounts would be written by every bet and settlement: a single hot row. They are **unprojected** (`projected = false`): only entries are inserted; their balances are materialized asynchronously by a reconciliation job (§23.3). Player accounts are projected under row lock. Lock order is always: player account → (no other row locks). This removes deadlocks by construction.

### 20.4 Failure windows and their resolution

| Window | Effect | Resolution |
|---|---|---|
| Bet commit completes after the SETTLE-IN barrier | Debited bet the round did not include | Barrier detects (`bets.state='open'` but not in the round's accepted set) → `void:{betId}` refund + `bet.rejected SERVER_BUSY` |
| Process dies after commit, before ack | Client unsure | Client retries with the same `requestId` → stored result |
| Process dies after in-memory decision, before commit | Decision lost; no money moved | Client retries; judged at new receipt time; or round recovery (§21.4) |
| Duplicate socket delivery | — | Idempotency |
| Two processes believe they are authority | Split brain | Fencing epoch rejects the stale writer's transactions (§21.2) |

### 20.5 Outbox

Messages that announce committed facts (`bet.accepted`, `round.ended`, feed entries) are written to `outbox` in the same transaction and published by a dispatcher. In the single-process MVP the dispatcher publishes in-process after commit; the table guarantees nothing is announced for an uncommitted fact and nothing committed is silently unannounced (on restart, unpublished rows are sent). For a future operator wallet (model B), the outbox also drives remote wallet calls with retries.

---

## 21. Authority leadership, split-brain prevention and recovery (RECOMMENDED)

### 21.1 Why PostgreSQL, not Redis, for leadership

Leadership protects money writes, and PostgreSQL is where those writes happen. A lease in PostgreSQL plus a fencing epoch checked **inside the same transactions** gives a correctness guarantee; Redis-based locks (including Redlock) do not, because a paused process can still write after its lock expired unless the store itself checks a fencing token.

### 21.2 Lease and fencing

- `authority_lease(game='aquadive', holder, epoch, expires_at)`.
- **Acquire:** `UPDATE authority_lease SET holder=$me, epoch=epoch+1, expires_at=now()+'5s' WHERE game='aquadive' AND (expires_at < now() OR holder=$me) RETURNING epoch`.
- **Renew** every 1 s with `WHERE holder=$me AND epoch=$epoch`.
- **Self-fence:** if a renewal has not succeeded for 3 s (TTL − margin), the authority stops scheduling, stops accepting commands and exits (the gateway closes sockets with 1001). It never resumes without re-acquiring with a new epoch.
- **Fencing check:** every round/bet/ledger transaction includes `SELECT 1 FROM authority_lease WHERE game='aquadive' AND epoch=$epoch AND holder=$me FOR SHARE` (or a trigger on `rounds.authority_epoch`); a stale epoch aborts the transaction.
- Standby polls the lease every 1 s and acquires only after expiry.
- Clock dependence: `now()` is the database's clock only; process clocks are not compared.

> ▶ **P8-0E C6, C9 (§34.6, §34.9):** `FOR SHARE` on the one lease row in every money transaction, plus a renewing `UPDATE` every second, queues locks on a single hot row. Self-fencing covers database writes, but not broadcasts: a paused process that wakes up can emit round ticks before its renewal loop notices the lost lease.

### 21.3 Deterministic recovery state

On acquiring the lease, the new authority reads the last round with state ∉ {`settled`, `voided`}. Because outcomes are a function of the committed chain seed, it can rebuild that round's `RoundScript` exactly.

### 21.4 In-flight round policy (OD-11)

| Round state at failure | Recommended action |
|---|---|
| `betting` | Void the round: refund every bet (`void:{betId}`); reveal its seed; start a new round with the next chain index |
| `diving` | **Void**: bets already `cashed` stand (they were committed); every `open` bet is refunded. Players could not act during the outage, so resuming the dive would be unfair. The seed is revealed so anyone can see what the round would have been |
| `bonus` / `settling` | Complete deterministically: the outcome is already disclosed (floor reached); apply recorded picks, default the rest to chest 0, settle; reveal |
| Settlement batch partially committed | Re-run: idempotency keys make every step safe to repeat |

Alternative (OD-11 option): resume a `diving` round from the script at the current wall time. Not recommended (unfair to players who were disconnected; complicates audit). Every recovery action writes an `audit_log` row with the epoch, round, and the decision taken.

> ▶ **P8-0E C5 (§34.5) — SELECTIVE VOIDING.** The authority knows every future outcome (the chain), and the `diving` row above voids with refunds. A malicious or pressured operator could therefore turn a known floor round (≈ 809× per open bet) into a refund by forcing a failover. Provable fairness does not detect this.

### 21.5 Planned deploys

`server.notice {drain}` → stop opening new rounds after the current one settles → release the lease explicitly → standby acquires immediately. Zero voided rounds for planned deploys.

---

## 22. Redis responsibilities and failure recovery (RECOMMENDED; Redis is OD-14)

### 22.1 Phase 8 MVP: no Redis

One authority process serves all WebSocket connections up to the measured single-node limit (§28). Redis adds a dependency, an operational surface and failure modes that the MVP does not need. The architecture keeps a `Fanout` interface (in-process implementation) so Redis can be introduced in P8-12 without touching the round or settlement modules.

### 22.2 When Redis is introduced (trigger: one node cannot hold the connections)

| Responsibility | Redis feature | Source of truth |
|---|---|---|
| Fan-out of public round messages from the authority to N gateways | Pub/Sub (or Streams for gap-free delivery) | The authority (messages are regenerable from state) |
| Gateway → authority command forwarding | Streams with consumer group, or direct internal WebSocket/HTTP to the authority (recommended: direct, fewer hops) | PostgreSQL (results) |
| Rate-limit counters across gateways | `INCR` + TTL | None (ephemeral) |
| Presence / online counts | Sets with TTL | None |
| Public history cache (last N rounds) | Lists | PostgreSQL |

Redis **never** holds: balances, bets, idempotency results of record, seeds, the round script, the authority lease.

### 22.3 Redis failure behaviour

- Fan-out down → gateways cannot relay rounds; they send `server.notice` and close spectator sockets (clients reconnect to the authority's own gateway or wait). Bets are not affected if command forwarding is direct.
- Rate-limit store down → gateways fall back to per-process limits (stricter).
- On recovery, gateways resubscribe and push a fresh PublicSnapshot to every connection.
- No financial state is lost, because none is in Redis.

---

## 23. Metrics, logs and operational requirements (RECOMMENDED)

### 23.1 Metrics (Prometheus format on the ops port)

| Area | Metric |
|---|---|
| Round loop | `round_duration_seconds`, `tick_lag_ms` (scheduled vs processed, histogram), `event_loop_lag_ms`, `round_precompute_ms`, `rounds_voided_total` |
| Gateway | `ws_connections`, `ws_messages_in/out_total{type}`, `ws_rejected_total{code}`, `ws_send_buffer_bytes` (slow consumers) |
| Bets | `bet_accept_latency_ms`, `cashout_latency_ms`, `bets_total{result}`, `duplicate_requests_total` |
| Ledger | `ledger_tx_latency_ms{kind}`, `ledger_tx_failures_total{kind}`, `reconciliation_diff_minor` (**must be 0**), `negative_balance_detected_total` (**must be 0**) |
| Authority | `lease_renew_failures_total`, `authority_epoch`, `self_fence_total` |
| Economy (measurement only) | `stake_minor_total`, `payout_minor_total`, `observed_rtp_rolling{window}`, `round_liability_minor` (max potential payout at floor), `floor_rounds_total` |
| Fairness | `verification_requests_total`, `chain_remaining_rounds` |

### 23.2 Logs

- pino JSON to stdout; one line per event; fields `roundId`, `roundNumber`, `betId`, `requestId`, `playerRef` (a keyed hash, not the raw id), `epoch`, `code`.
- **Redaction:** seeds, scripts, session tokens, tickets, passwords, `Authorization`/`Cookie` headers. A test asserts redaction.
- No outcome value is logged before its disclosure event.
- Retention and privacy: OD-21 (data protection review).

### 23.3 Reconciliation and audit

- Every minute: for each projected account, `balance_minor = Σ entries`; globally per currency `Σ entries = 0`; every `settled` bet has exactly one `settle_tx`; no `open` bet in a `settled`/`voided` round. Any difference raises a critical alert and **stops new rounds** (fail-safe direction: stop, docs/06 §18).
- `audit_log` records authority acquisitions, self-fences, voids, chain creation/commitment/rotation, configuration changes, kill-switch toggles.

### 23.4 Health

`/health/live` (process up), `/health/ready` (DB reachable, lease state known, migrations current). The standby reports ready-but-not-authority.

### 23.5 Alerts (initial)

Reconciliation diff ≠ 0; negative balance; lease lost; tick lag p99 > 50 ms; settlement batch failure; multiplier-contract violation (§18.5); verification mismatch; chain < 30 days remaining.

### 23.6 Operational controls (no admin UI in Phase 8)

Kill-switches by configuration + restart or ops endpoint: stop new bets; stop new rounds after current; disable jackpot payouts (void floor rounds) — **any economic kill-switch use is an owner decision**, logged in `audit_log`.

---

## 24. Security threat model (RECOMMENDED)

Assets: player balances and ledger integrity; outcome secrecy (seeds, scripts); fairness credibility; player identity and sessions; availability of the round.

| STRIDE | Threat | Control |
|---|---|---|
| Spoofing | Stolen session cookie / ticket | `HttpOnly; Secure; SameSite`, hashed tokens, short ticket TTL, single use, origin check, revoke on logout, one active session per player |
| Spoofing | Forged server messages to the client (MITM) | TLS only (WSS/HTTPS), HSTS |
| Tampering | Client sends a multiplier, payout, balance or event | Not in the protocol; strict schemas reject unknown fields; the server computes everything |
| Tampering | Replay of a command | Idempotency per `(player, requestId)`; phase/round checks; receipt-time judgement |
| Tampering | Concurrent bets to overdraw | Row lock + check in one transaction; per-player FIFO |
| Tampering | Double settlement via races or retries | Conditional state updates; deterministic ledger idempotency keys; unique constraints |
| Tampering | Stale authority writes after failover | Fencing epoch in every transaction |
| Tampering | Ledger rows altered | Append-only privileges + triggers; reconciliation; audit |
| Repudiation | Player disputes a cashout | Stored receipt time, boundary tick, multiplier, seed reveal, per-tick record; deterministic replay |
| Info disclosure | Crash point leaked through snapshots | Allow-list builders + tests (§12.4) |
| Info disclosure | Timing side channel before the crash | Uniform sync stream; gateway does not know the terminal tick (§11.5) |
| Info disclosure | World seed reveals the floor threshold | W-A streaming (OD-5) |
| Info disclosure | Chest values before picks / collusion | Values revealed only after the pick window (§15.4) |
| Info disclosure | Seed theft (insider, backup, logs) | Encryption at rest, KMS, redaction, least privilege, rotation, incident procedure (§16.8) |
| Info disclosure | Compression oracle | permessage-deflate off by default |
| Denial of service | Connection / message floods, oversized frames, slowloris | Rate limits, frame caps, handshake timeout, per-IP caps, backpressure: close slow consumers above a send-buffer limit |
| Denial of service | Event-loop blocking (heavy JSON, regex) | Bounded payloads, no user-controlled regex, precompute off the tick path |
| Elevation | Ops endpoints exposed | Separate interface, network policy/mTLS, no public route |
| Abuse | Bots, multi-accounting, bonus abuse | Out of MVP scope beyond rate limits; business policy (OD-1) |
| Supply chain | Malicious dependency | Minimal dependencies; lockfile; `bunfig.toml`-style release-age guard (already present for bun) or `npm` equivalent; audit in CI |

Out of scope: physical security, payment fraud (no payments), regulatory controls (§30).

---

## 25. Testing requirements (RECOMMENDED)

| Level | What | Gate |
|---|---|---|
| Unit | Protocol schemas (accept/reject matrices), codec round-trips, rate limiter, PF derivation test vectors (fixed seeds → fixed `u` values → fixed outcomes), multiplier contract, payout arithmetic (all OD-7 options) | Every milestone |
| Determinism | Precompute twice → identical script; `SeededRoundAuthority` reproduces published vectors; precompute = live loop record | P8-3, P8-4 |
| Cross-engine | Precompute in Node vs Chromium/WebKit/Firefox for ≥ 100,000 seeds; divergence report (OD-18) | P8-3 |
| Ledger property tests | Random sequences of bets/cashouts/crashes/voids/retries → FI-3, FI-4, FI-5 always hold (needs a property-testing library or a seeded generator; dependency is milestone-gated) | P8-9, P8-10 |
| Integration (real PostgreSQL) | Every transaction in §19.3, including conflict and retry paths | P8-7+ |
| Concurrency | 2 slots × 100 parallel requests per player; duplicate request storms; cashout racing the terminal tick | P8-10 |
| Failover / chaos | Kill authority in each round phase; partition DB; pause process past lease TTL (fencing) | P8-11 |
| Security | Fuzz the gateway with malformed frames; auth bypass attempts; snapshot secrecy test; log redaction test; Origin check | Per milestone (§29) |
| Client | Existing 1,629 tests stay green; new replica-mode tests with a scripted server | P8-6+ |
| Load / soak | §28 targets; 24 h soak with synthetic players | P8-13 |

The existing local-mode suite remains the regression net for gameplay: local mode is not removed.

---

## 26. Deployment target and Lovable independence (RECOMMENDED; OD-4, OD-17)

### 26.1 Current Lovable dependencies (Verified)

| Dependency | Where | Role |
|---|---|---|
| Lovable Git sync | `AGENTS.md` LOVABLE block; the connected branch | Commits sync into the Lovable editor; history must not be rewritten |
| `@lovable.dev/vite-tanstack-config` 2.7.1 (devDependency) | `vite.config.ts` | Wraps TanStack Start, React, Tailwind, tsconfig paths, Nitro (build-only, Cloudflare default target), dev component tagger, env injection, error-logger plugins, sandbox detection |
| `bunfig.toml` release-age excludes | `@lovable.dev/*` packages | Supply-chain guard exceptions for Lovable packages |
| `.lovable/project.json`, `.lovable/plan.md` | repo | Lovable project template metadata and an old plan |
| `src/lib/lovable-error-reporting.ts` | app | Reports errors to `window.__lovableEvents` when present |
| Cloudflare/Wrangler artefacts | `.wrangler/` (ignored), Nitro target | The SSR app's default build target |

### 26.2 Implications for the backend

- The game server is a **long-running stateful Node process** with an in-memory round loop, WebSocket connections and a PostgreSQL pool. It cannot run inside the Lovable-built SSR bundle or on Cloudflare Workers' request model. (Cloudflare Durable Objects could host a WebSocket authority, but that is a different programming and persistence model; not recommended for a PostgreSQL-ledger design.)
- **Recommended:** the frontend stays where it is (Lovable / its current host); the backend deploys **separately** as a container (Docker image built from `server/`) to a container host with managed PostgreSQL in the same region (examples: Fly.io, Render, Railway, AWS ECS + RDS, a VPS with Docker; OD-4). WebSocket on `api.<domain>`, frontend on `<domain>`; CORS and Origin allow-lists; cookies scoped to the parent domain (`SameSite=Lax`).
- Lovable's editor will see `server/` once committed. Lovable-initiated edits could touch it. Mitigation: document in `server/README.md` that the folder is not Lovable-managed; review every Lovable-originated commit touching `server/`, `src/protocol`, `src/fairness` or `src/engine`; optionally a separate repository for `server/` (OD-3 option).

### 26.3 Lovable independence track (separate roadmap track, not Phase 8; OD-17)

| Step | Content | Risk |
|---|---|---|
| L-0 | Inventory (this section) | — |
| L-1 | Decide whether to keep Lovable as the editor/host | Owner decision |
| L-2 | Replace `@lovable.dev/vite-tanstack-config` with an explicit `vite.config.ts` listing the same plugins (TanStack Start, React, Tailwind, tsconfig paths, Nitro with an explicit target) and verify byte-equivalent output | Build drift; one commit |
| L-3 | Remove `lovable-error-reporting.ts` or replace it with the project's own error reporting | Lose Lovable error feed |
| L-4 | Choose the frontend host and Nitro target explicitly; CI/CD of our own | Deployment change |
| L-5 | Disconnect Lovable sync (only after L-2..L-4), keeping the full Git history | Irreversible for Lovable project history |

None of these is executed or authorized by P8-0. `vite.config.ts`, `package.json`, the lockfiles, `AGENTS.md` and deployment configuration are untouched.

_Status note (2026-12-01, documentation reconciliation; the table above is the P8-0 plan and is not rewritten):_

| Step | Status on `0442835` |
|---|---|
| L-0 | Done (the inventory above; re-audited 2026-11-30) |
| L-1 | No separate decision record; in practice answered by the owner's authorization of the decoupling and disconnection (2026-11-30) |
| L-2, L-3 | **Done** in commit `0442835` (owner label "L-1", see §51.2): explicit `vite.config.ts` replaces `@lovable.dev/vite-tanstack-config` (removed from `package.json` / `package-lock.json`); `src/lib/lovable-error-reporting.ts` and the Lovable meta tags removed |
| — | Owner label "L-2" (not a step of this table): `bun.lock`, `bunfig.toml`, `.lovable/` and `AGENTS.md` deleted in the same commit; npm is the only package manager and every lock entry resolves from `registry.npmjs.org` |
| L-4 | **OPEN.** No frontend host or CI chosen; the Nitro preset is still `cloudflare-module`, so the root production output is a Cloudflare Worker module (`npm start` cannot serve it) |
| L-5 | **Owner-reported only:** the owner reports that the Lovable project is unlinked and its GitHub App revoked. Not independently verified (no GitHub CLI or API check was run); GitHub App permissions and webhooks are **NOT VERIFIED** |

Code independence (no Lovable dependency, registry, hook or build plugin in the repository) is verified; hosting (L-4) and GitHub-permission verification (L-5) are not. Before any public deployment the L-1 review also requires the recorded runtime advisories (TanStack Start, seroval) to be resolved and the LAN-exposed development and preview server bindings (`host: "::"`, preview `host: true` with `allowedHosts: true`) to be reviewed. See §51.

---

## 27. Incremental migration from local mode to network mode (RECOMMENDED)

### 27.1 Modes

| Mode | Authority | Wallet | Use |
|---|---|---|---|
| `local` (default today) | `LocalRoundAuthority` (Math.random) | Local wallet store | Development, offline demo, the regression suite |
| `network-spectate` | Server | None (read-only) | First network milestone |
| `network` | Server | Server (`wallet.balance`, `bet.*`) | Play-money multiplayer |

Mode selection: one build-time environment value plus a development-only query override; the session (`src/ui/session.ts`, the composition root, docs/07 §8) constructs either the local or the network graph. Components do not know the mode.

### 27.2 Steps (strangler fig, each independently shippable)

1. Server runs rounds with nobody connected (P8-4).
2. Clients can spectate the server round behind a flag; local mode stays default (P8-5, P8-6).
3. Play-money betting on the server behind a flag (P8-10).
4. Network mode becomes the default for the hosted build only after P8-13's load and security gates and the owner's approval; local mode stays for development and tests.

### 27.3 Client replica mode — the engine contract gap (proposed exception E-X8; OD-10)

**Finding (Verified, code):** the client state machine calls `authority.sampleCrashPoint()` synchronously at entry(diving) (`state-machine.ts:324`) and `sampleJackpot()` / `rollBonusChests()` synchronously at entry(impact)/entry(bonus) (`:351`, `:372`). A `RemoteRoundAuthority` cannot answer at dive start without the crash point being on the client — which F2 (§16.2) forbids. The client simulation can also reach the floor before the server's `round.impact` arrives.

Options:

| Option | Description | Engine change |
|---|---|---|
| R-A (recommended to design in P8-6) | **Replica inputs:** the engine accepts server facts as tick-stamped inputs (`serverCrash {tick, multiplier}`, `serverImpact {tick, jackpot}`, `serverChests {chests}`), its crash check is disabled while the crash point is unknown, and reaching the floor locally waits (holds the anchor) until the server's impact fact. The world is fed from `round.world` (W-A) | Yes — new engine freeze exception E-X8 (state machine + facade), mode-blind core preserved, local mode unchanged |
| R-B | Client does not run the state machine in network mode: a client-side replica driver renders from server snapshots and the world stream, using the engine's projection only | Smaller engine change (exporting projection pieces) but a second client code path |
| R-C | Pure snapshot interpolation, no local simulation | No engine change; jerky world, larger bandwidth; loses docs/06 §17's design |

R-A keeps docs/06's "one engine core, two modes" goal and is the honest completion of the §16 contract. It must be specified and approved before P8-6 starts; P8-0 does not authorize it.

> ▶ **P8-0E C11 (§34.11) — R-A IS UNDER-SCOPED; E-X8 NOT READY.** Under W-A the client must not draw world randomness or run its own collision and boost, so R-A changes `simulation.ts` (spawner and collision), not only "state machine + facade". R-A as scoped here works only with W-B, which this document rejects. R-A must also define several things: multipliers displayed above an unknown crash point, with a snap-back on `round.crashed`; holding at the floor until `round.impact`; jumping forward when the server is ahead; and the long-lived client engine's different floating-point time base.

### 27.4 Client wallet in network mode

The wallet store's listeners are replaced by appliers of server messages (`bet.accepted`, `bet.cashedOut`, `bet.settled`, `wallet.balance`), as docs/07 §10 and §18 planned. M1's local guards remain as tripwires. M2 / B-R (integer-cent client ledger) becomes largely moot for network mode — the server ledger is integer — but the client must parse `amountMinor` strings exactly (BigInt) and format them for display; that work is part of P8-10.

---

## 28. Performance requirements (Unverified targets; to be measured)

| Metric | Phase 8 MVP target (single node, 2 vCPU, 4 GB) |
|---|---|
| Concurrent WebSocket connections | 5,000 spectators + 1,000 active players per node |
| Tick scheduler lag | p99 < 10 ms, max < 50 ms at target load |
| `round.sync` fan-out | 10 Hz to all connections within one tick (16.7 ms) p99 |
| Bet acknowledgement (server-side, receipt → ack) | p50 < 20 ms, p99 < 100 ms |
| Cashout acknowledgement | p50 < 20 ms, p99 < 100 ms |
| Ledger transaction | p99 < 20 ms (same-region managed PostgreSQL) |
| Round precompute | < 50 ms |
| Memory per connection | < 50 kB |
| Settlement batch (1,000 bets) | < 500 ms |
| Recovery (lease expiry → new authority ready) | < 10 s |

If measured capacity is below target, the first remedy is profiling; the second is the gateway split with Redis fan-out (P8-12); `uWebSockets.js` is a later option.

---

## 29. Phase 8 milestone plan (RECOMMENDED; nothing authorized)

Order principle: **protocol and money-free skeleton first; fairness and the round loop proven before any ledger; money last, play-money only.** Each milestone is one isolated commit (or a pre-agreed, documented split), keeps the game playable in local mode, and needs its own owner authorization. E-A (§17.4) runs as a separate track and blocks no play-money milestone, but blocks any real-value work.

### P8-1 — Protocol package

1. **Goal:** typed, validated, versioned protocol v1 shared by client and server.
2. **Dependencies:** approval of this document (§8, §12); OD-7 for multiplier string format (format only).
3. **File scope:** C `src/protocol/{version.ts, envelope.ts, messages.client.ts, messages.server.ts, snapshot.ts, errors.ts, money.ts, codec.ts, index.ts, README.md}` + tests; M `src/shared/README.md` (planned-contents line only). No engine, UI, rendering, audio change.
4. **Contracts:** §8.2–§8.7 envelope and catalogue; `amountMinor` decimal-string rule; strict schemas; codec never throws (returns a typed error).
5. **Acceptance:** every message type has accept and reject fixtures; round-trip encode/decode identity; `tsc`, full Vitest suite, lint, build green; no new dependency.
6. **Security tests:** fuzz decode with random/oversized/deep JSON; unknown fields rejected; money strings with sign, exponent, leading zeros, > 16 digits rejected.
7. **Performance:** decode + validate p99 < 50 µs per message (Node, micro-benchmark).
8. **Rollback:** revert the commit (no consumer yet).
9. **Owner decisions:** approve §8; OD-19 (bet cancel excluded).
10. **Commit:** `feat(protocol): add versioned protocol v1 schemas (P8-1)`.

> ▶ **P8-0E C12 (§34.12), §35:** OD-7 and OD-19 do not block P8-1. The format is neutral, and cancellation can be added later as a new type. `src/shared/README.md` does not need to change. The revised P8-1 scope is docs/20 §5. The owner-approval table and the phase-gate condition are in §35. **P8-1 is not authorized.**

### P8-2 — Server skeleton (no game, no money)

1. **Goal:** a runnable Fastify service with health, config, logging, graceful shutdown, and a WebSocket endpoint that performs `hello`/`welcome` only.
2. **Dependencies:** P8-1; OD-3 (layout), OD-4 (runtime/host for later; local only now); dependency approval for `fastify`, `@fastify/websocket`, `pino` (bundled), build tool.
3. **File scope:** C `server/{package.json, lockfile, tsconfig.json, README.md, src/main.ts, src/config.ts, src/http/health.ts, src/gateway/{server.ts, connection.ts, handshake.ts, rate-limit.ts}, src/ops/{logger.ts, metrics.ts}, test/*}`. No root file change.
4. **Contracts:** §6.3 import rules (lint rule in `server/`); §8.3–§8.4 handshake and close codes; §9.1 steps 1–3, §9.5 limits; redaction list.
5. **Acceptance:** `server` builds and starts; `/health/*` respond; handshake accepts v1, rejects others (4001); frame limits enforced; SIGTERM drains; root app tests/build unchanged and green.
6. **Security tests:** Origin check, oversized frame (1009), handshake timeout, flood → 4008, log redaction test.
7. **Performance:** 5,000 idle connections on a dev machine with < 50 kB each (indicative).
8. **Rollback:** delete `server/` (independent package).
9. **Owner decisions:** OD-3, new dependencies.
10. **Commit:** `feat(server): add Fastify/WebSocket skeleton with handshake (P8-2)`.

### P8-3 — Provably-fair module

1. **Goal:** seed chain, derivation, seeded streams, `SeededRoundAuthority`, reference verifier.
2. **Dependencies:** P8-1; OD-5, OD-6, OD-10b (facade export or read-only domain import), OD-18 approach.
3. **File scope:** C `src/fairness/{chain.ts, derive.ts, seeded-rng.ts, seeded-authority.ts, verify.ts, vectors.ts, README.md}` + tests; C `server/src/fairness/{chain-store.ts, crypto-node.ts}`; if OD-10b = facade export: M `src/engine/index.ts` (one export line, owner-approved exception E-X9).
4. **Contracts:** §16.3–§16.6; per-purpose streams; `Rng`/`RoundAuthority` interfaces unchanged; domain functions unchanged.
5. **Acceptance:** published test vectors reproduce; distributions of `SeededRoundAuthority` over 10^6 rounds match `LocalRoundAuthority`'s analytic distributions within tolerance (no distribution change); verifier recomputes a full round; cross-engine report produced.
6. **Security tests:** commitment never equals or leaks derived values; chain link checks; wrong seed fails verification; redaction.
7. **Performance:** derivation for one round's draws < 1 ms.
8. **Rollback:** revert; nothing consumes it yet.
9. **Owner decisions:** OD-5, OD-6, OD-10b, OD-18.
10. **Commit:** `feat(fairness): add hash-chain seeds and seeded round authority (P8-3)`.

> ▶ **P8-3a (§38):** the owner split P8-3 into P8-3a (chain and derivation, authorized 2026-11-18), P8-3b (`SeededRoundAuthority`, distribution tests) and P8-3c (server crypto adapter, chain store); OD-10b / E-X9 withdrawn (D5); the performance targets are provisional: Class A p95 ≤ 5 ms per representative round, Class B p99 ≤ 20 ms at the maximum workload, neither verified (D7, §38.1).

> ▶ **P8-3b-0 + P8-3b (§39):** the owner authorized the §38.1 secret lifecycle hardening (R1 – R4) and P8-3b (`SeededRoundAuthority` in the separate module `src/seeded-round/`, deterministic replay, distribution tests); both accepted for local development on 2026-11-19 (not production fairness certification) and committed locally (`afc54c8` P8-3b-0, then P8-3b), not pushed. P8-3c and P8-4 are not authorized; production RoundScript construction stays in P8-4.

> ▶ **P8-3c (§40):** on 2026-11-19 the owner authorized P8-3c for local development only (P8-3c-0 CommonJS build integration, P8-3c-1 node:crypto adapter, P8-3c-2 development chain vault and in-memory store) with a narrow Zod S-1 gate exception; accepted for local development on 2026-11-23 (not production fairness certification) and committed locally as three isolated commits (`965487c`, `2bf7f01`, then P8-3c-2), not pushed. Checkpoint interval 1,024 (provisional); durable storage and recovery stay in P8-7; P8-4 is not authorized.

### P8-4 — Headless round orchestrator (in memory, no money, no clients)

1. **Goal:** the server runs the global round loop continuously from seeds.
2. **Dependencies:** P8-2, P8-3.
3. **File scope:** C `server/src/round/{orchestrator.ts, round-script.ts, scheduler.ts, clock.ts, bet-book.ts (no money), timeline.ts}` + tests.
4. **Contracts:** §10, §11 (receipt-tick rule implemented and tested with synthetic commands), global bonus schedule (§15.3); engine used only through its facade with `advance(TICK_SECONDS)`.
5. **Acceptance:** 10,000 consecutive rounds without drift; live record equals precompute; scripted cashout timing tests at boundaries `terminalTick−1`, `terminalTick`, `terminalTick+1`; no engine file changed.
6. **Security tests:** script never serialized or logged; no secret in any emitted structure before disclosure.
7. **Performance:** precompute < 50 ms; tick lag p99 < 10 ms idle.
8. **Rollback:** revert; server returns to skeleton.
9. **Owner decisions:** OD-8 (latency policy), OD-9 (bonus rules), timeline durations (defaults).
10. **Commit:** `feat(server): add server-authoritative round orchestrator (P8-4)`.

### P8-5 — Spectator broadcast

1. **Goal:** clients can watch the server round over WebSocket.
2. **Dependencies:** P8-4.
3. **File scope:** C `server/src/gateway/{broadcast.ts, snapshot-builder.ts, sync.ts}` + tests.
4. **Contracts:** §8.6 public messages, §12 PublicSnapshot allow-list, §13 resync, §11.5 uniform sync stream, OD-5 world disclosure.
5. **Acceptance:** a scripted test client follows 1,000 rounds and reconstructs every public fact; mid-round join renders the correct tick.
6. **Security tests:** snapshot secrecy test at every phase; timing uniformity test of `round.sync` up to the crash.
7. **Performance:** fan-out to 5,000 simulated connections within one tick p99.
8. **Rollback:** revert; disable the WS round channel.
9. **Owner decisions:** OD-5 confirmation.
10. **Commit:** `feat(server): broadcast public round state to spectators (P8-5)`.

### P8-6 — Client network spectate mode (behind a flag)

1. **Goal:** the existing client renders the server round; local mode remains the default.
2. **Dependencies:** P8-5; **approval of engine freeze exception E-X8** (§27.3, OD-10).
3. **File scope:** C `src/network/{ws-round-service.ts, replica-authority.ts, clock-sync.ts}` + tests; M `src/ui/session.ts` (mode selection); M engine files named by the approved E-X8 scope only.
4. **Contracts:** §27; renderer contract unchanged (docs/05); audio/FX unchanged (event-driven).
5. **Acceptance:** local mode pixel- and test-identical; network spectate shows the same round on two browsers; reconnect works; full suite green.
6. **Security tests:** client never receives secrets (inspect all frames); malformed server frames rejected without crash.
7. **Performance:** no frame-time regression vs local mode on the existing frame-time meter.
8. **Rollback:** flag off (default); revert commit.
9. **Owner decisions:** OD-10 (E-X8 scope).
10. **Commit:** `feat(network): add network spectate mode behind a flag (P8-6)`.

### P8-7 — PostgreSQL foundation and authority lease

1. **Goal:** durable rounds, commitments, reveals; lease with fencing.
2. **Dependencies:** P8-4; OD-4 (managed PostgreSQL), dependency approval for `pg`.
3. **File scope:** C `server/migrations/0001_*.sql … ` (rounds, seed_chains, round_reveals, authority_lease, audit_log), `server/src/persistence/*`, `server/src/round/lease.ts` + integration tests.
4. **Contracts:** §19 (non-money tables), §21.
5. **Acceptance:** two processes: exactly one authority; kill/pause tests show fencing; rounds persisted; reveal published after end.
6. **Security tests:** stale-epoch write rejected; seeds encrypted at rest; read-only role cannot read secrets.
7. **Performance:** lease renew p99 < 10 ms; round insert < 5 ms.
8. **Rollback:** migrations are additive; revert code; drop schema in non-production.
9. **Owner decisions:** OD-4, OD-11.
10. **Commit:** `feat(server): persist rounds and add fenced authority lease (P8-7)`.

### P8-8 — Identity

1. **Goal:** play-money accounts and WebSocket authentication.
2. **Dependencies:** P8-7; OD-1 direction, OD-13.
3. **File scope:** C `server/src/identity/*`, `server/src/http/{auth.ts, ws-ticket.ts}`, migrations (players, sessions, ws_tickets) + tests.
4. **Contracts:** §9.2–§9.4; `IdentityPort`.
5. **Acceptance:** login/guest → ticket → authenticated socket; revocation closes sockets; spectators unaffected.
6. **Security tests:** token-in-URL absent; ticket reuse rejected; CSRF on `/ws-ticket`; session fixation; brute-force limits.
7. **Performance:** ticket issue p99 < 20 ms.
8. **Rollback:** revert; spectate-only remains.
9. **Owner decisions:** OD-13, OD-21 (data protection).
10. **Commit:** `feat(server): add play-money identity and WebSocket auth (P8-8)`.

### P8-9 — Ledger core (no gameplay wiring)

1. **Goal:** double-entry play-money ledger with invariants and reconciliation.
2. **Dependencies:** P8-7; OD-2, OD-15, OD-7 (for later payout use).
3. **File scope:** C migrations (currencies, accounts, ledger_transactions, ledger_entries, idempotency, outbox), `server/src/ledger/*`, `server/src/settlement/wallet-port.ts`, `internal-ledger-wallet.ts`, reconciliation job + tests.
4. **Contracts:** §18.1 FI-4..FI-9, §19, §20.
5. **Acceptance:** property tests hold over 10^5 random operation sequences; append-only enforced; reconciliation 0.
6. **Security tests:** UPDATE/DELETE on ledger denied for the app role; negative balance impossible under concurrency.
7. **Performance:** ledger tx p99 < 20 ms at 500 tx/s.
8. **Rollback:** not wired; revert.
9. **Owner decisions:** OD-2, OD-15.
10. **Commit:** `feat(server): add double-entry play-money ledger (P8-9)`.

### P8-10 — Bets, cashout, Dual Bet, jackpot, bonus, settlement

1. **Goal:** play-money betting end to end, server-authoritative.
2. **Dependencies:** P8-6, P8-8, P8-9; OD-7, OD-8, OD-9, OD-12, OD-20.
3. **File scope:** C `server/src/settlement/{service.ts, barrier.ts, multiplier-contract.ts}`, M `server/src/round/{orchestrator.ts, bet-book.ts}`, `server/src/gateway/commands.ts`; client: M `src/ui/store/wallet-store.ts` (network appliers, behind the mode), M `src/ui/session.ts`, C `src/network/ws-wallet.ts` + tests. Each client file named needs the owner's scope ratification (M1 is deferred and not closed; `wallet-store.ts` is excluded from Phase 7 scopes).
4. **Contracts:** §10.4–§10.5, §11.3, §14, §15, §18, §19.3, §20.
5. **Acceptance:** FI-1..FI-11 tests; boundary cashout tests; Dual Bet per-slot settlement; jackpot single settlement; reconciliation 0 after 10^5 simulated rounds with synthetic players; local mode unchanged.
6. **Security tests:** concurrent overdraw, duplicate settlement, replayed requests, forged fields, cashout after crash, pick before/after window, chest secrecy.
7. **Performance:** §28 bet/cashout targets at 1,000 active players (synthetic).
8. **Rollback:** network betting flag off; settlement code inert; ledger keeps history.
9. **Owner decisions:** OD-7, OD-8, OD-9, OD-12, OD-20.
10. **Commit:** `feat(server): add server-authoritative play-money betting and settlement (P8-10)`.

### P8-11 — Recovery and failover

1. **Goal:** deterministic, audited recovery in every round phase.
2. **Dependencies:** P8-10; OD-11.
3. **File scope:** C `server/src/round/recovery.ts`, M `lease.ts`, `orchestrator.ts`, chaos tests.
4. **Contracts:** §21.3–§21.5.
5. **Acceptance:** kill tests in each phase match §21.4; no double settlement; audit rows present; planned deploy voids nothing.
6. **Security tests:** split-brain simulation (paused leader resumes) produces zero accepted stale writes.
7. **Performance:** takeover < 10 s.
8. **Rollback:** revert to P8-10 behaviour (manual recovery runbook).
9. **Owner decisions:** OD-11.
10. **Commit:** `feat(server): add deterministic round recovery and failover (P8-11)`.

### P8-12 — Horizontal gateways with Redis fan-out (conditional)

1. **Goal:** more connections than one node holds.
2. **Dependencies:** P8-11; measured need (§28); OD-14; dependency approval for `ioredis`.
3. **File scope:** C `server/src/fanout/{redis-fanout.ts, inproc-fanout.ts}`, M gateway wiring + tests.
4. **Contracts:** §22.
5. **Acceptance:** N gateways show identical public streams; Redis outage behaves as §22.3.
6. **Security tests:** Redis unauthenticated access impossible (TLS + ACL); no financial data in Redis (scan test).
7. **Performance:** linear connection scaling to N = 3.
8. **Rollback:** single-node mode (in-process fan-out).
9. **Owner decisions:** OD-14.
10. **Commit:** `feat(server): add Redis fan-out for multiple gateways (P8-12)`.

### P8-13 — Observability, load and security hardening

1. **Goal:** production-grade operations for play-money launch.
2. **Dependencies:** P8-11 (P8-12 if built).
3. **File scope:** M `server/src/ops/*`; C dashboards/alerts as code, load-test scripts (outside production code), `server/RUNBOOK.md`.
4. **Contracts:** §23, §24, §28.
5. **Acceptance:** all §28 targets met or documented with owner-accepted deviations; 24 h soak clean; alert drills.
6. **Security tests:** independent security review of the diff since P8-1; dependency audit.
7. **Performance:** §28.
8. **Rollback:** configuration-only changes reverted.
9. **Owner decisions:** go/no-go for hosted play-money network mode.
10. **Commit:** `chore(server): add observability, runbook and load-test gates (P8-13)`.

### P8-14 — Phase 8 close-out (P8-C)

Documentation and acceptance only: gate matrix, owner acceptance, retrospective; no feature work. Commit: `docs: close Phase 8 (P8-C)`.

### Track E-A (parallel, separate authorization)

See §17.4. Commit: `docs: add economy analysis (E-A)` plus a simulation script outside production code.

---

## 30. Compliance statement

AQUADIVE is not licensed, certified or approved for real-money gambling in any jurisdiction, and nothing in this document makes it so. Real-money operation (under model A or B) requires, at least: legal advice per target jurisdiction; operator or supplier licensing; independent game and RNG certification by an accredited test laboratory; KYC/AML and responsible-gambling controls (model A); data-protection compliance; payment-provider compliance (model A); contractual and certification requirements of each operator (model B); and the resolution of E-RISK-1. These are separate workstreams outside Phase 8 engineering.

---

## 31. Decision register

### 31.1 Approved (restated; not changed by P8-0)

Server-authoritative target (docs/01, docs/03, docs/06 §16); money never in the engine (docs/06 §3); two RNG streams (docs/06 §11); snapshot secrecy classes (docs/06 §14); valid stake predicate (E-X2); payouts rounded down, exact arithmetic, invalid multipliers never credit (M1-D13, M1-D14); Dual Bet semantics (E-X3); E-X1 is local-only and the server runs the bonus phase on its own schedule (docs/06 §5); Phase 8 objectives WebSocket, Fastify, Redis, PostgreSQL, Authentication, Wallet, Round Engine (docs/04); P8-0 is documentation-only (owner, 2026-11-18).

### 31.2 Recommended by this document (binding only on approval)

Native WebSocket (§7); one Fastify service, modular, no microservices (§5); protocol v1 envelope and catalogue (§8); opaque sessions + one-time WS tickets (§9); precomputed `RoundScript` with the unchanged engine (§10.2); receipt-tick cashout rule mirroring D4 (§11.3); public/private snapshot allow-lists (§12); hash-chain provably-fair scheme with HMAC derivation and per-purpose streams (§16); ledger design (§18–§20); PostgreSQL lease with fencing, no Redis locks (§21); no Redis in the MVP (§22); Stage S1 layout with `server/` as an independent package (§6); separate backend deployment (§26); milestone order P8-1 … P8-14 (§29).

### 31.3 Owner decisions required

| ID | Decision | Options | Recommendation | Blocks |
|---|---|---|---|---|
| OD-1 | Business model | A independent / B B2B / ports-first | Ports-first; choose A or B before any real-value work | Real-value work |
| OD-2 | Currency of Phase 8 | Play-money only / real money | **Play-money only** (E-RISK-1, §30) | P8-9 |
| OD-3 | Repository layout and package manager | S1 `server/` independent package / workspaces now / separate repo; npm vs bun (two lockfiles today) | S1; pick one package manager for `server/` (npm, matching `package-lock.json`) | P8-2 |
| OD-4 | Backend hosting, managed PostgreSQL, secrets/KMS | Fly.io / Render / Railway / AWS / VPS | A container host + managed PostgreSQL in one region, with a KMS or secret manager | P8-7 |
| OD-5 | World-stream disclosure | W-A stream / W-B seed at dive start | W-A | P8-3, P8-5 |
| OD-6 | Provably-fair scheme and public salt source | A chain + salt (drand / named block) / B client-seed mixing | A; salt source to pick | P8-3 |
| OD-7 | Settlement multiplier precision | P-A exact double / P-B truncate to 2 decimals / P-C 10^-4 | Evaluate P-B in E-A; decide before P8-10 | P8-10 |
| OD-8 | Latency policy for cashouts | L-0 none / L-1 grace | L-0 | P8-4 |
| OD-9 | Multiplayer bonus rules | Shared triple revealed after window, default chest 0 / per-player permutation / other default | Shared triple, reveal after window, chest 0 default | P8-4 |
| OD-10 | Client replica-mode engine exception E-X8 | R-A / R-B / R-C | R-A (specify before P8-6) | P8-6 |
| OD-10b | Server access to outcome domain functions | Facade export (E-X9, one line) / read-only domain import | Facade export | P8-3 |
| OD-11 | In-flight round policy after authority failure | Void + refund / resume | Void + refund for betting/diving; complete for bonus | P8-7, P8-11 |
| OD-12 | Stake limits, max win, round exposure caps | Values from E-A | Decide after E-A; Q1 stays open until then | P8-10 |
| OD-13 | Identity methods | Guest / OAuth / email+password / operator | Guest + OAuth | P8-8 |
| OD-14 | Redis | MVP / deferred to P8-12 | Deferred | P8-12 |
| OD-15 | Play-money currency definition | Code, minor exponent, starting grant, top-up rule | `AQC`, exponent 2, grant policy to define | P8-9 |
| OD-16 | Authorize economy analysis E-A | Yes / later | Yes, in parallel with P8-1..P8-5 | Real-value work |
| OD-17 | Lovable independence track timing | Now / after Phase 8 / never | After the Phase 7 close-out, as its own track | Stage S2 |
| OD-18 | Float determinism approach | Reference verifier / deterministic math (engine change) / design change | Reference verifier + cross-engine test first | P8-3 |
| OD-19 | Bet cancellation | Excluded / allowed during betting | Excluded in v1 | P8-1 |
| OD-20 | Jackpot settlement timing | One settlement at bonus resolution / two-step (impact + chest) | One settlement | P8-10 |
| OD-21 | Data protection and log retention | Retention periods, player-data handling | Legal review | P8-8 |

> ▶ **P8-0E (§34.14):** **none of OD-1 … OD-21 is approved.** The review recommends withdrawing OD-10b (C10) and extending OD-11 (selective voiding, C5) and OD-8 (receipt lag, C6). It re-raises OD-16 (full E-A, C1) and asks for OD-5 to be re-checked after E-A (C3). It adds four owner decisions: the first-boundary cashout rule (C4), the `Phase` type-import exception (C10), the root ESLint scope for `server/` (C12) and the P8-1 phase gate (§35.1).

---

## 32. Risks

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R-1 | **E-RISK-1**: economy returns far more than the stake under a trivial strategy (§17.2) | **High** | Play-money only; E-A; no real-value work until an approved model |
| R-2 | Client replica mode needs an engine change (§27.3) | High | E-X8 specified and approved before P8-6; local mode untouched |
| R-3 | Cross-engine float divergence breaks third-party verification (§16.9) | Medium | Reference verifier; cross-engine test; escalate to OD-18 (b)/(c) if needed |
| R-4 | Secret leakage (seed, crash point) via snapshot, logs, timing or insiders | High | §12.4, §11.5, §16.8, redaction tests |
| R-5 | Split-brain double settlement | High | Fencing epoch in every transaction (§21) |
| R-6 | Lovable edits touching server or protocol code | Medium | Review rule, README notice, optional separate repo (§26.2) |
| R-7 | Two lockfiles / unclear package manager | Medium | OD-3 |
| R-8 | Unbounded jackpot liability in multiplayer | High (real money) / Low (play-money) | OD-12 after E-A; liability metric (§23) |
| R-9 | Scope creep into admin, payments or real money | Medium | §3.2 non-goals; one milestone at a time |
| R-10 | Phase 7 gates remain open while Phase 8 planning proceeds | Low (documentation only) | P8-0 changes no source; Phase 7 records preserved |

> ▶ **P8-0E (§34.13):** R-1 is **Critical** (≈ 130.5×, not ≥ 7.26×). R-2 is understated (C11). New risks from the review: selective voiding (C5), receipt lag (C6), a construction-pinned fairness reference (C10), lease-row lock contention (C9), and minimum-stake rounding (§34.1).

---

## 33. Repository state at P8-0 (Verified)

- Branch `develop`, `HEAD` = `01b061e` (`feat(a11y): honor reduced motion preferences (V7)`), five local commits ahead of `origin/develop` (`d1ccb9b`): R1 `cede9be`, V4 `9bc714d`, V5 `dfe3342`, V6 `232c554`, V7 `01b061e`. Not pushed by P8-0.
- Uncommitted before P8-0 and preserved: `docs/14_TASKS.md`, `docs/16_CURRENT_TASK.md` (the P7-C readiness-audit entries) and the untracked `docs/19_PHASE7_CLOSEOUT_READINESS.md`.
- P8-0 adds this file and appends clearly separated P8-0 entries to docs 04, 14, 15 and 16. No source, dependency, build, deployment, `AGENTS.md`, `vite.config.ts`, `package.json` or lockfile change. Nothing staged, committed or pushed.

---

## 34. P8-0E — Post-review corrections register (2026-11-18)

**CORRECTIONS ONLY — §0 – §33 ABOVE ARE THE ORIGINAL P8-0 TEXT, PRESERVED UNCHANGED (ONLY "▶ P8-0E" POINTERS WERE ADDED) — NO OWNER DECISION APPROVED — PHASE 8 IMPLEMENTATION NOT AUTHORIZED.**

- **Authorization:** the owner's instruction "P8-0 Review Acceptance and Safe Roadmap Preparation" (2026-11-18), Task 2. Documentation only.
- **Source:** `docs/20_P8-0_REVIEW_AND_EA_PRELIMINARY.md` §2 – §4 (its corrections register K1 – K14). docs/20 itself is unchanged.
- **Evidence:** `qa/p8-0-review/`. This is local and Git-ignored: the original analysis scripts, seeds, bundle and results, re-runs of the deterministic scripts, and checksums. The engine bundle analysed is byte-identical to a fresh build of `HEAD` `01b061e`.
- **Owner acknowledgement (2026-11-18):** the owner acknowledged the economic finding (C1) as the verified findings of that analysis, with its documented assumptions and limitations. The other corrections of fact are verified by the review and await the owner's acceptance of this register.

| Label | Meaning |
|---|---|
| **CORRECTED FACT** | Verified by the review (FACT code/run, MATH or ESTIMATE in docs/20's sense). It replaces the original statement as a matter of fact |
| **RECOMMENDATION** | A proposal. **Binding only on the owner's authorization** |
| **OWNER DECISION** | Needs the owner. Not decided here |

### 34.0 Map

| # | Topic | docs/09 places | docs/20 | Kind |
|---|---|---|---|---|
| C1 | Economic risk magnitude | §1, §17.1, §17.2 item 5, §32 R-1; docs 14/15/16 P8-0 entries | §2, K1 | Fact + owner directive |
| C2 | Crash distribution boundary | §17.2 items 1, 3, 5 | §2.2, §2.5, K2 | Fact |
| C3 | Goldfish and world RNG | §1 item 2, §15.1, §16.1, §16.7 | §2.1, §2.3, §3.4, K3 | Fact + recommendation |
| C4 | Cashout first-tick behaviour | §11.3 | §2.2 item 9, §3.6 F1, F3 | Fact + owner decision |
| C5 | Selective round voiding | §16, §21.4 | §3.5 E1, E2, K13 | Fact + owner decision |
| C6 | Server event-loop lag | §10.3, §11.2, §21.2 | §3.6 F2, §3.7 G4 | Fact + recommendation |
| C7 | Public vs session-private messages | §8.6 | §3.8 H1, H3, K8 | Fact + recommendation |
| C8 | Undefined `sync.snapshot` | §8.5, §8.6, §13.3 | §3.8 H2, K8 | Fact + recommendation |
| C9 | Idempotency and ledger | §8.7, §9.1, §10.4, §19.2, §19.3, §20.1, §21.2 | §3.6 F4, §3.7 G1–G3, §3.9 I3, I4, I6, K11, K12 | Fact + recommendation |
| C10 | Engine reuse limitations | §1, §6.3, §6.4, §10.2, OD-10b | §3.1 A1–A4, §3.2 B1–B3, K4–K6 | Fact + recommendation |
| C11 | Client replica-mode scope | §1 item 1, §6.4, §27.3, §32 R-2 | §3.3 C1, C2, K7 | Fact + recommendation |
| C12 | Other protocol, fairness and repository items | §8.1–§8.3, §8.7, §9.1, §16.3, §26, §29 P8-1 | §3.5 E3–E5, §3.9 I1, I2, I5, §3.10, K9, K10, K14 | Fact + recommendation |

### 34.1 C1 — Economic risk magnitude (E-RISK-1)

**Original (P8-0, preserved in §1 and §17.2):** a never-cash-out player reaches the floor in "at least ≈ 14.5 %" of rounds and receives "at least ≈ 7.26× the stake per round". Severity "High" (§32 R-1).

**CORRECTED FACT** (all gross, stake included; 1.00 = break-even):

| Quantity | Value | Kind |
|---|---|---|
| P(floor) | **0.161239** (1 in 6.20), SE 0.000004. Rigorous bracket [0.14518, 0.31716] | ESTIMATE (2.4 M real-engine paths); MATH |
| Never cash out | **≥ 117.40×** rigorous; **≈ 130.51×** (path SE 0.003; E[F] bracket gives 130.39 – 130.63); end to end **130.35× ± 0.77** (1.2 M real `GameEngine` + wallet rounds) | MATH; ESTIMATE |
| Floor payout E[F] | ∈ [808.654, 810.146] (≈ 809.40); min 50.00, max 25,000 | MATH |
| Any cashout rule | Cashout part ≤ **0.9603**, even with perfect foresight of the world path. Only the floor beats it | MATH |
| Fixed targets ≤ 4 | ≈ 0.959 – 0.960 (a classic 3.97 % edge) | ESTIMATE |
| Best response | Never cash out, on both slots (Dual Bet is linear: ≈ 2 × 130.5 stakes) | ESTIMATE |
| House break-even | Lost as soon as more than ≈ **0.03 %** of all stake is held to the floor | Derived |
| Informed chest pick | ≈ 258× (the local client exposes all three chest values today) | MATH |
| Minimum stake | Stake 0.01 returns 0.63 – 0.95 on cashout targets (rounding down) | ESTIMATE |

**Root cause (MATH):** ≈ 15 – 16 % of the crash distribution lies above the highest multiplier a dive can reach (≈ 6.6). The game turns that tail into an automatic payout averaging ≈ 809×. No crash-point retuning alone fixes this while the floor pays ≥ 50×.

**Assumptions and limitations (preserved from docs/20):** A0, i.e. `Math.random` treated as i.i.d. U[0,1) (V8's generator is not a certified RNG); the current tuning; the bet is accepted and held; credits stay below the W11 envelope (2^44 units). Cross-engine float behaviour (OD-18) is not settled. That the path maximum is the floor-tick value was observed on 2.4 M paths, not proved (no result depends on it). This is a **preliminary** analysis, not the full E-A.

**OWNER DIRECTIVE (2026-11-18, recorded):** the existing economic model is **NOT approved for real-money operation**. AQUADIVE remains **PLAY-MONEY ONLY** until a separately authorized economic redesign, independent verification and the applicable compliance reviews are complete. The game mathematics are **not** modified now.

**Severity:** **Critical** for anything of value; contained by play money.

**RECOMMENDATION:** authorize the full E-A (OD-16, re-raised). Remedies belong to E-A9 and are not proposed here.

### 34.2 C2 — Crash distribution boundary

**Original (§17.2):** item 3, "For 1.01 ≤ x ≤ 200, P(crashAt > x) = 0.97 × 0.99 / x"; item 1, "never exceeds ≈ 6.6183 < 6.62"; item 5, "≈ 7.26×".

**CORRECTED FACT (MATH under A0; FACT run for the dive):**

- P(crashAt = 1.00) = 0.03; P(crashAt = 1.01) = 0.019208.
- **P(crashAt > x) = 0.9603 / x for 1.01 ≤ x < 200.** At x = 200 the clamp leaves an atom: P(crashAt = 200) = 0.004802 and P(crashAt > 200) = 0. Median ≈ 1.92.
- No-boost floor on dive tick 1290, `m₁₂₉₀ = 6.218321`. The boost bonus is at most 0.396 (decay is applied before use) and boost only shortens the dive. So the tight supremum is **6.614321** (it is not "≈ 6.6183"). The fastest conceivable floor is tick 782 (path maximum ≥ 3.0278).
- Item 5's arithmetic: `0.9603 / 6.62 × 50 = 7.253`. A lower bound is rounded down, so it reads **≥ 7.25×** (≥ 7.259× with the exact supremum). It is true but not tight; see C1.
- §18.5's cashout cap "≤ 6.62 under current tuning" stays valid (6.6143 < 6.62).

### 34.3 C3 — Goldfish and world RNG implications

**Original:** §16.1 "creatures spawn every ≈ 43–52 world px"; §1 item 2 and §15.1 say goldfish make the multiplier reach `crashAt` earlier; §16.1 consequence 1 describes the path maximum "before tick `terminalTick`".

**CORRECTED FACT:**

- The spawn interval is `52 − 18·U` px: **34–52 px (mean 43)** (`simulation.ts:143-146`, `tuning.ts`). Goldfish are 4 % of creatures in every depth band. 45 % of goldfish lie on the anchor's line, and the anchor (2–9 px per tick) cannot skip the 56 px pickup window.
- Goldfish consumed per full dive: mean 1.75 (0: 17.2 %, 1: 30.5 %, 2: 26.9 %, 3: 15.6 %, 4: 6.7 %, ≥ 5: 3.1 %).
- Goldfish do make the multiplier reach `crashAt` earlier, but they also shorten the dive and lower the path maximum. **Net effect: P(floor) rises from 0.15443 (no goldfish, exact) to 0.16124.**
- The world stream is **materially** outcome-relevant: P(floor | world path) ranges over ≈ 0.145 – 0.209 across observed paths. The world path does not depend on `crashAt`; `crashAt` only stops it.
- The floor is reached iff `crashAt` exceeds the path maximum **including the floor tick** (the crash check precedes the floor check within a tick).

**RECOMMENDATION:** W-C stays rejected. W-A stays recommended for OD-5 under the current economy, where foresight adds nothing because holding dominates. **OD-5 must be re-checked against any model E-A proposes:** if the floor value comes close to the path-maximum range (≈ 4.6 – 6.6), W-B (path maximum known at dive start) and W-A (path ≈ 900 px ahead) become profitable signals. Server-emitted `round.boost` facts plus the reference verifier (OD-18 (a)) stay the recommended approach.

### 34.4 C4 — Cashout first-tick behaviour

**Original (§11.3):** "A cashout received in `(T_{k−1}, T_k]` is applied at boundary k with multiplier `m_{k−1}`; it succeeds iff `k − 1 < terminalTick`." The first boundary (k = 1, `m₀`) is not discussed.

**CORRECTED FACT (FACT run, real engine):** a cashout applied at the first dive boundary uses `m₀ = 1.00` (`simulation.ts` resets the multiplier at entry(diving)). It **succeeds even in an instant-crash round**: `diveStarted` on tick 300, then `cashedOut 1` and `crashed 1` on tick 301. The strategy "always cash out at the first boundary" returns **exactly 1.0000**. It is not profitable; it only removes the 3 % instant-crash loss for that bet. §11.3's rule (with terminalTick = 1) already implies this, but does not say so.

**OWNER DECISION (F1, not decided):** allow it, for parity with the engine, or reject cashouts until dive tick 1. Economic effect: none beyond removing the instant-crash loss for that bet.

**RECOMMENDATION (F3):** a rejection caused by the crash must never reach a client before the public `round.crashed`.

### 34.5 C5 — Selective round voiding

**Original (§21.4):** a round in `diving` at a failure is voided, cashed bets stand and open bets are refunded; "Players could not act during the outage".

**CORRECTED FACT (design analysis):** the authority knows every future outcome (the pre-generated chain, §16.3). A floor round pays ≈ 809× per open bet in expectation. A malicious or pressured operator can therefore convert a known floor round into a refund by forcing a failover. **Provable fairness proves the seeds; it does not detect selective voiding.** Likewise (E2), the commitment proves outcomes but not that a cashout's receipt tick was assigned honestly.

**OWNER DECISION (extends OD-11; not decided).** RECOMMENDATION:

- an outcome-independent incident policy;
- a public void log that lists each voided round's revealed outcome;
- void-rate monitoring split by outcome (crash vs floor);
- server-signed `bet.cashedOut` receipts carrying the receipt tick, and a statement of this limitation on the verification page.

### 34.6 C6 — Server event-loop lag

**Original (§10.3):** "an in-flight round continues on schedule because decisions are tick-indexed by receipt time"; the 250 ms lag threshold stops bets for the *next* round. §21.2 self-fences database writes.

**CORRECTED FACT:** by §11.2's own definition, receipt time is captured when JavaScript reads the frame, which is **after** any event-loop delay. Outcomes cannot change, but lag near a crash moves cashouts to later boundaries and turns would-be wins into losses. A paused process that wakes up can emit round broadcasts before its renewal loop notices the lost lease, because self-fencing covers writes, not broadcasts.

**RECOMMENDATION (extends OD-8; not decided):**

- a `receipt_lag` metric;
- a policy for rounds whose lag exceeds a threshold (flag, void or hold the crash broadcast); any void must respect C5's outcome independence;
- precompute and other heavy work kept off the gateway's event loop (a worker thread for socket reading is an option);
- every broadcast gated on monotonic time since the last successful lease renewal (G4).

### 34.7 C7 — Public versus session-private message separation

**Original (§8.6):** `welcome { …, player?: PlayerPrivateState, … }` is listed under "Public (broadcast to every connection)".

**CORRECTED FACT:** `welcome` carries private state. It is a **session** message, and so are `auth.ok`, `sync.snapshot`, `pong` and `error`. Today `chestsRevealed` and the local public state carry all three chest values (H3). So §15.4's "no values until the window closes" is necessary, not optional.

**RECOMMENDATION (P1-D5, §35):** three typed unions, `ClientMessage`, `PublicServerMessage` and `SessionServerMessage`. Session: `welcome`, `auth.ok`, `sync.snapshot`, `pong`, `error`, every `bet.*`, `bonus.pick*` and `wallet.*`. The gateway's broadcast path accepts only `PublicServerMessage` (type-enforced, with a type-level test). P8-5's runtime allow-list builders (§12.4) remain required.

### 34.8 C8 — The undefined `sync.snapshot` message

**Original:** §8.5 acknowledges `sync.request` with `sync.snapshot`; §13.3 resumes "from the returned snapshot". §8.6 never defines `sync.snapshot`, `auth.ok` or `pong`.

**CORRECTED FACT:** there is no per-connection replay buffer (§13.3). A private acknowledgement lost in a `seq` gap can therefore only be recovered from the resync reply.

**RECOMMENDATION (P1-D13 draft):** `sync.snapshot` is a session message `{ snapshot: PublicSnapshotV1, player?: PlayerPrivateStateV1 }`, with `player` present for authenticated sessions. It also defines `auth.ok { player }` and `pong { clientTs, serverTimeMs }`.

### 34.9 C9 — Idempotency and ledger issues

| Item | Original | CORRECTED FACT | RECOMMENDATION (needs authorization) |
|---|---|---|---|
| I3 | §8.7 lists `DUPLICATE_REQUEST` as an error; §20.1 defines it as success | Self-contradictory | Remove the code; a duplicate replays the original final response |
| I4 | §20.1 | Undefined: same id with a different payload; what is stored; retention | P1-D8: scope `(playerId, id)`; at most one effect per id; same id + same canonical payload → original response; different payload → `idempotency-conflict` (not stored); business results stored, pre-processing errors not stored; retention ≥ settlement + 24 h |
| I6 | §9.1 `^[1-9][0-9]{0,15}$` | Cannot express zero (payouts, balances); narrower than `BIGINT` | P1-D9: stakes `^[1-9][0-9]{0,17}$`, amounts `^(0\|[1-9][0-9]{0,17})$`, `bigint` only |
| F4 | §19.2 `amount_minor <> 0` | The house leg `−(payout − stake)` is 0 when payout = stake (m = 1.00, or tiny stakes after rounding down) | Omit zero legs |
| G2 | §19.3 `loss:{roundId}`, "chunked if large" | One unique key for several transactions | `loss:{roundId}:{chunk}` or per-bet keys |
| G1 | §21.2 `FOR SHARE` on the lease row in every money transaction + renewing `UPDATE` each second | Lock queueing and MultiXact churn on one hot row | Money transactions `FOR KEY SHARE` + epoch check; renewal a non-key `UPDATE`; acquisition `SELECT … FOR UPDATE` first; load-test in P8-7 |
| G3 | §10.4 SETTLE-IN barrier with compensating voids | Works, but relies on after-the-fact voids | Database-enforced close: each bet transaction share-locks the `rounds` row and requires `state = 'betting'` |
| G5 | Double entry, append-only, `BIGINT`, deterministic keys, conditional updates, reconciliation | Sound | — |

### 34.10 C10 — Engine reuse limitations

**Original:** §1 and §6.4 "No engine, domain or settlement file needs to change"; §10.2 precompute "until `crashed` or `shipImpact` fires"; §6.3 OD-10b.

**CORRECTED FACT:**

- **A1, construction pinning (FACT run):** dive time is `ticks·(1/60) − diveStartedAt`, a floating-point difference that depends on the absolute tick count. 1,204 of 1,290 dive-tick times differ in the last bits between a dive starting at tick 300 and one starting at tick 500,000. A RoundScript is a function of the seeds **and** of the engine's construction and advance pattern. `BETTING_WINDOW_SECONDS`, `TICK_SECONDS` and every tuning constant become fairness-relevant.
- **A2:** chests are rolled at entry(bonus), 84 ticks after impact (`state-machine.ts:371-372`), not at impact.
- **A3:** a full 1,290-tick dive costs ≈ 0.6 – 0.7 ms in Node on the dev machine (informational; not saved as an output file).
- **A4:** creature ids restart at 1 in each fresh engine; a long-lived client engine continues them.
- **B1:** per-purpose streams need no domain import: three facade-exported `LocalRoundAuthority` instances, each over its own seeded stream, give the same separation. **OD-10b / E-X9 is unnecessary.**
- **B2:** `state-machine.ts:44` is `import type { Phase } from "@/rendering/scene-renderer"`. Runtime bundling erases it, but a server `tsc` then needs the DOM lib and `vite/client` types.
- **B3:** the public `events.emit`, the live references from `getPublicState()`, and `snapshot()` exposing `crashAt` are harmless inside the authority process, provided the script copies values.

**RECOMMENDATION:** the fairness specification (`fv`) pins the reference construction: a fresh engine per round, a 300-tick betting countdown, and `advance(TICK_SECONDS)` per tick. Precompute through entry(bonus). Protocol creature ids are server ids. Withdraw OD-10b. **OWNER DECISION (before P8-2/P8-3):** a one-line engine freeze exception importing `Phase` from `@/rendering/render-state` (recommended), or DOM + `vite/client` types in `server/tsconfig.json`.

### 34.11 C11 — Client replica-mode scope limitations

**Original (§27.3):** R-A changes the "state machine + facade"; "The world is fed from `round.world` (W-A)".

**CORRECTED FACT:** under W-A the client must not draw world randomness and must not run its own collision or boost. It must take creatures and boost facts from the server. That changes `simulation.ts` (spawner and collision) as well. R-A as scoped works only with W-B, which §16.7 rejects. R-A is also missing these definitions:

- displayed multipliers above an unknown crash point, and the snap-back on `round.crashed`;
- holding at the floor until `round.impact`;
- jumping forward when the server is ahead;
- the long-lived client engine's different float time base (C10 A1).

**RECOMMENDATION:** do not approve E-X8 now. Before P8-6, run a design spike that compares a correctly scoped R-A with R-B. R-B is a client replica driver that projects server samples into `RenderState`; it needs `multiplierAt` / `descentSpeed` exported from the facade, or no extrapolation. P8-1 carries what both need: tick-stamped samples `(tick, multiplier, boost, worldY)`, creature DTOs with server ids, and boost facts. **E-X8 does not block P8-1.** Severity of §32 R-2: High and understated.

### 34.12 C12 — Other protocol, fairness and repository items

| Item | CORRECTED FACT | RECOMMENDATION |
|---|---|---|
| I1 envelope `id` (§8.2) | `id` means a request id from the client and a message id from the server; responses repeat `reqId` in the payload | A separate correlation field `re` (P1-D3) |
| I2 strictness (§8.1 item 6 vs §8.3) | Strict unknown-field rejection in both directions conflicts with "add optional fields within a major version" | Strict server inbound; tolerant client decoding (P1-D4) |
| I5 codes (§8.7) | `not-in-bonus` and `chest-already-picked` are missing; two naming styles | One kebab-case registry (P1-D11) |
| Depth limit (§9.1 "> 4") | A choice, not an error | P1-D4 proposes ≤ 6 to fit snapshot nesting (a deviation for approval) |
| E3 chain storage (§16.3) | Deriving `x_j` from `x_N` costs N − j hashes (up to 10⁷) | Encrypted checkpoints (e.g. every 10⁴ links) |
| E4 / E5 (§16) | The reference computation must include C10's pinned construction; betting cannot open until the public salt exists | State both in the spec and the chain-activation runbook |
| J2 root ESLint (§26) | The root `eslint.config.js` lints `**/*.{ts,tsx}` with browser globals and would lint `server/`; root `tsconfig.json` and `vitest.config.ts` include only `src/**` | **OWNER DECISION at P8-2:** an ignore entry (a Lovable-root file) or accept root lint over `server/` |
| J3 | `src/protocol/` lies inside the root `tsc`, Vitest and ESLint scope | P8-1 needs no configuration change |
| K14 P8-1 dependencies (§29) | OD-7 and OD-19 do not block P8-1 (format-neutral multipliers; cancellation addable as a new type); `src/shared/README.md` need not change | Use docs/20 §5 as P8-1's scope (§35) |

### 34.13 Risk register update (severity changes and additions to §32)

| # | Risk | Severity | Status |
|---|---|---|---|
| R-1 | E-RISK-1: never-cash-out ≈ 130.5× (≥ 117.4× rigorous) | **Critical** (was High) for anything of value; contained by play money | Open; full E-A needed (OD-16) |
| R-2 | E-X8 scope understated (C11) | High | Design spike before P8-6 |
| R-11 | Selective voiding of known floor rounds (C5) | High (real value) | New; owner policy (OD-11) |
| R-12 | Event-loop lag decides cashouts (C6) | Medium–High | New; OD-8 extension |
| R-13 | Engine construction and float time base are part of the fairness reference (C10) | Medium | New; P8-3 specification item |
| R-14 | Lease-row lock contention (C9 G1) | Medium | New; P8-7 load test |
| R-15 | Root ESLint covers `server/` (C12 J2) | Low | New; P8-2 decision |
| R-16 | Minimum-stake rounding (C1) | Low (economic) | New; E-A / OD-12 |
| R-17 | Local mode exposes chest values (C7 H3) | Low (local, play money) | Recorded; fixed by design on the server |

### 34.14 What P8-0E does not do

- It approves **none** of OD-1 … OD-21. OD-2's recommendation ("play-money only") matches the owner's directive of 2026-11-18, but OD-2 is **not** marked approved, by the owner's instruction.
- It changes no game rule, payout, RNG, engine, wallet, UI, renderer, audio or production source file. It does not modify the game mathematics.
- It leaves docs/20 unchanged. It does not start the full E-A, does not start P8-1 and does not close P7-C.
- It stages, commits and pushes nothing.

---

## 35. P8-1 authorization preparation (NOT APPROVED)

**Prepared for the owner's decision. P8-1 is NOT STARTED and NOT AUTHORIZED.** The full proposal (scope, security tests, acceptance gates and commit boundary) is docs/20 §5. This section condenses it for approval.

### 35.1 Phase gate

- docs/04 sets "Never skip phases" and "Never work ahead without approval". **Phase 7 is IN PROGRESS** (TASK 008 active). P7-C is not authorized and is blocked on audio commercial rights and physical-device QA (docs/19).
- P8-0, docs/20 and P8-0E are documentation-only exceptions. **P8-1 would add source files** (`src/protocol/**`), so it is Phase 8 *implementation*.
- **P8-1 therefore needs an explicit owner phase-gate exception** while Phase 7 stays open, or Phase 7 must close first. Neither has been granted.
- A possible exception for the owner to grant, reject or edit: "P8-1 only: a pure library under `src/protocol/` with no runtime effect on the game, proven by a production build output identical to `HEAD`. Phase 7 stays In Progress. No Phase 7 gate is waived. No other Phase 8 milestone is authorized."

### 35.2 Owner-approval table — P1-D1 … P1-D13

"Reversible?" asks whether the decision can still change at low cost before the first network client release (no earlier than P8-6). That holds for all thirteen: nothing consumes the protocol until then, and P1-D2 keeps it a draft. The cost of a change grows with every consumer milestone (P8-2 … P8-5). After the release, the items marked † become breaking changes (major version + 1).

| ID | Proposed choice | Reason | Risks | Reversible? | Approval now? |
|---|---|---|---|---|---|
| **P1-D1** Location | `src/protocol/`, pure TypeScript; imports only `zod` (3.25.76 installed, v3 API); no engine, UI, rendering, React, DOM or Node import; nothing in the app imports it | Shared by client and server; already inside the root `tsc` / Vitest / ESLint scope, so no configuration change; production bundle unchanged | Lovable editor can edit it (review rule §26.2); a later move to `packages/` (Stage S2) is mechanical; a zod v4 upgrade would touch every schema | Yes | **Yes**, if P8-1 is to start |
| **P1-D2** Status | Protocol major `1`, status **draft**, changeable without a version bump until the first network client release | No client exists; lets OD-5/6/7/9/19/20 stay open without blocking P8-1 | P8-2 … P8-5 may build on a moving draft; the switch to "released" must be an explicit step at P8-6 | Yes | **Yes** — it is what makes the deferrals safe |
| **P1-D3** Envelope † | One UTF-8 JSON object per frame. C→S `{ v: 1, t, id, p }`; S→C `{ v: 1, t, seq, ts, re?, p }`; `ts` a decimal string, informational only | Fixes the overloaded `id` (C12 I1); a transport-neutral frame that fits native WebSocket directly | Depends on the pending transport choice. Over Socket.io it still works but duplicates `t`/event name and `seq`/acks (rework, not a break) | Yes | **Yes** |
| **P1-D4** Validation | Never-throwing `decodeClientFrame` / `decodeServerFrame`; size check before `JSON.parse` (≤ 4 KiB C→S, ≤ 64 KiB S→C); depth ≤ 6; server inbound `.strict()`; client decoding tolerant; encoders validate their own output | Robustness and DoS limits; resolves the strict-vs-additive conflict (C12 I2) | Depth 6 deviates from §9.1's 4; tolerant decoding could hide server bugs (mitigated by the golden corpus); validation cost (measured, P8-1 gate 8) | Yes | **Yes** |
| **P1-D5** Audiences | Three typed unions: `ClientMessage`, `PublicServerMessage`, `SessionServerMessage`; the broadcast path accepts only public messages | Prevents private-state leaks by construction (C7) | A type guarantee can be bypassed by casts; P8-5's runtime allow-lists stay required | Yes | **Yes** |
| **P1-D6** Identifiers † | `roundId`, `betId`: lowercase UUID (server-generated); `roundNumber`: decimal string (bigint); request `id`: UUID v4/v7; `tick`: integer 0 … 2³¹−1 (dive tick, 0 = dive start); `chestId` 0–2, `slot` 0–1 as integers | Canonical forms make idempotency comparisons exact; bigint-safe round numbers | Excludes ULIDs, which §8.2's example shows (deviation); clients need `crypto.randomUUID` (available in target browsers) | Yes | **Yes** |
| **P1-D7** Sequencing | `seq` starts at 1 per connection and increases by exactly 1; a gap triggers `sync.request`; public messages in engine order (§8.9) | Gap detection without a replay buffer (§13.3) | No cross-connection ordering: recovery relies on `sync.snapshot` (C8) | Yes | **Yes** |
| **P1-D8** Idempotency | Scope `(playerId, id)` for `bet.place`, `bet.cashout`, `bonus.pick`; at most one effect per id; same id + same canonical payload → the original final response; different payload → `idempotency-conflict` (not stored); business results stored; pre-processing errors not stored; retention ≥ settlement + 24 h | Closes C9 I3/I4 | Canonical payload equality must be exact (fixture test); storage and enforcement arrive only in P8-10 | Yes | **Yes** (semantics now; enforcement P8-10) |
| **P1-D9** Money † | Integer minor units as canonical decimal strings, ≤ 18 digits (always fits `BIGINT`). Stakes `^[1-9][0-9]{0,17}$`; balances and payouts `^(0\|[1-9][0-9]{0,17})$`; `bigint` only, never a JSON number or float; currency code `^[A-Z][A-Z0-9]{2,7}$`; exponents (OD-15) outside P8-1 | Fixes C9 I6 (zero, range); exact money end to end; consistent with play money (e.g. `AQC`) | The hardest format to change after release; it implies no real-money semantics, and none is authorized | Yes | **Yes** |
| **P1-D10** Multipliers † | Decimal strings; the settlement value is the shortest round-trip decimal of the server's double (`String(m)`, as `payout.ts` uses); valid iff `String(Number(s)) === s`, no exponent, ≥ 1; no economic cap encoded | Lets a client check `payout = ⌊stake × m̄⌋`; neutral to OD-7 (P-B's two-decimal values are also valid) | Must not be read as fixing OD-7; extreme doubles would print exponents, which the schema rejects (not reachable today: maximum 25,000) | Yes | **Yes** |
| **P1-D11** Errors † | One lowercase kebab-case registry matching the engine (adds `not-in-bonus`, `chest-already-picked`; server codes such as `round-mismatch`, `insufficient-funds`, `idempotency-conflict`, `malformed` …; no `DUPLICATE_REQUEST`); append-only; `stored` / `retryable` / audience flags; never user-facing text | Fixes C9 I3 and C12 I5 | Renames §8.7's SCREAMING_CASE codes (deviation); append-only means a mistake is deprecated, never removed | Yes | **Yes** |
| **P1-D12** Compatibility | `hello { protocol: { min, max } }`; highest common major, otherwise `protocol-unsupported` + close 4001. Within a released major: optional server fields, new types and new error codes allowed; removing, renaming, retyping or re-meaning forbidden; breaking → major + 1, with v and v − 1 served during a deprecation window; enforced by a golden-frame corpus | Replaces §8.3's capability-gated rule (C12 I2) | Binds only from the first release; the corpus needs upkeep; window length (docs/09 default 30 days) not fixed here | Yes (binds from release) | **Yes**, as a draft rule (low urgency) |
| **P1-D13** Catalogue | Client: `hello`, `auth.resume`, `bet.place`, `bet.cashout`, `bonus.pick`, `sync.request`, `ping`. Public: `round.betting`, `round.dive`, `round.world`, `round.sync`, `round.boost`, `round.crashed`, `round.impact`, `round.bonus` (no chest values), `round.chests`, `round.ended`, `feed.bets`, `server.notice`. Session: `welcome`, `auth.ok`, `sync.snapshot`, `pong`, `bet.*`, `bonus.pick*`, `wallet.balance`, `error`. Not in v1: cancellation, auto-cashout, chat | Defines the missing messages (C8); carries what both replica options need (C11) | Encodes current recommendations as drafts: W-A `round.world` (OD-5), hidden chests (OD-9), one jackpot settlement (OD-20), commitment `{ fv, hash, chainIndex }` (OD-6). None is decided by it; alternatives are additive | Yes | **Yes** |

**Approving P1-D1 … P1-D13 decides none of OD-1 … OD-21.**

### 35.3 The owner's planning preferences (recorded; not an authorization)

| Preference (owner, 2026-11-18) | Effect on P8-1 | Decided where |
|---|---|---|
| TypeScript | P8-1 is TypeScript (P1-D1) | Consistent |
| Fastify | None | P8-2 (dependency approval) |
| Modular monolith | None | §5; P8-2 |
| PostgreSQL | None (P1-D9 fits `BIGINT`) | P8-7, OD-4 |
| Native WebSocket, pending final approval | P1-D3 / P1-D13 are designed for it; they stay usable, with rework, if it changes | Final architecture approval; P8-2 |
| Redis deferred | None | OD-14; P8-12 |
| Play money only | P1-D9 carries a currency code and no real-money semantics | Owner directive 2026-11-18; OD-2 still formally open |
| Existing Canvas 2D frontend preserved | P8-1 touches no UI, renderer or engine file; production build output must be identical to `HEAD` (docs/20 §5.4 gate 4) | Each later milestone |
| No change to approved visuals and audio | As above | Each later milestone |

These preferences are planning inputs. They do not authorize building the backend, any dependency, or any milestone.

### 35.4 What would authorize P8-1 (all owner actions; none taken)

1. **B1, the phase gate (§35.1):** an explicit exception, or the Phase 7 close.
2. **B2, commit hygiene:** the pending documentation committed first as separate documentation-only commits (sequence proposed with P8-0E, not executed), so P8-1's commit contains only its own files.
3. **B3, the contract:** approval of P1-D1 … P1-D13 (§35.2), including the deviations from §8 (I1 – I6).
4. **The authorization itself:** "Start P8-1", with no push implied (the branch syncs to Lovable).

*§35 is kept as written before P8-1 started. The owner later authorized P8-1 (docs/14, docs/15 P8-1 entries); §36 records the P8-1 acceptance decisions.*

---

## 36. P8-1 acceptance decisions (owner, 2026-11-18; P8-1 only)

**Scope.** These decisions apply to P8-1 Draft v1 only. They do not approve the Phase 8 architecture as a whole, do not decide OD-1 … OD-21, do not release or freeze protocol v1, and do not close Phase 7. `src/protocol/README.md` is the as-implemented record.

### 36.1 Validation engine

**zod v3 is retained** as the production validation engine (installed 3.25.76, v3 API). No migration to zod v4, no hand-written validators, no new dependency. The P8-1 review measured the `zod/v4` engine inside the same package at ≈ 2× faster (not 10×); that measurement remains informational.

### 36.2 Performance budget — OWNER-APPROVED PROVISIONAL

The single "p99 < 50 µs per message" target (docs/20 §5.4 gate 8) is replaced by three tiers. Measured on decode-and-validate (`decodeClientFrame` / `decodeServerFrame`, every pipeline stage included). **Provisional, not production certification**; real-device and load testing remain open.

| Tier | Frames | Target |
|---|---|---|
| 1 — client → server | every client request, `bet.place` and `bet.cashout` included | p99 < 50 µs |
| 2 — small server → client | server frames ≤ 0.5 KB | p50 < 50 µs and p99 < 200 µs |
| 3 — bulk and snapshot | `welcome`, `sync.snapshot`, `round.world`, `feed.bets` | p50 < 300 µs at representative golden-frame sizes; mean < 3 ms at the documented maximum schema size |

p95 and p99 are reported for every tier, Tier 3 included. The absence of a Tier 3 p99 threshold is **not** permission for unbounded blocking or allocation: the frame-size, nesting, array-length and field limits (`src/protocol/limits.ts`) stay in force. A gate passes only under recorded, stable conditions (AC power, no competing load, warmed process, five runs); otherwise it is reported NOT VERIFIED. Results: docs/15 P8-1 entry and `src/protocol/README.md` §17.

### 36.3 Retryability and error contract

- **Three outcomes** for every response to `bet.place`, `bet.cashout`, `bonus.pick`: `final` (stored decision: acceptances, and every code on `bet.rejected` / `bonus.pickRejected`, unknown codes included), `transient` (`error` with `server-busy`, `rate-limited`, `auth-required`, `auth-expired`: this delivery was refused before processing) and `indeterminate` (`error` with `internal`, `idempotency-conflict`, a protocol fault or an unknown code; and a missing response).
- **A transient error does not prove that a bet was never accepted**, and **a missing response does not prove rejection.** The runtime (P8-6 client, P8-10 idempotency store) settles an unsettled request only through authoritative state (`sync.snapshot.player`) or idempotent replay of the **original** request id. A client never sends a new id for an unsettled financial request; no automatic retry may create a second financially effective request.
- **Carrier rule:** `bet.rejected` / `bonus.pickRejected` carry only stored, final codes; transient and indeterminate conditions travel only as `error`. `error.retryable` means only "a resend with the same id may succeed later".
- **Amendment to §10.4 and the §20 failure table (draft protocol only):** the SETTLE-IN barrier's rejection is `bet.rejected commit-timeout`, a stored final code, instead of `bet.rejected SERVER_BUSY`; `server-busy` is `error`-only. The barrier itself (300 ms default, rollback or compensating void) is unchanged. **Owner-approved at P8-1 acceptance (2026-11-18), with a condition:** `commit-timeout` is a stored final rejection **only** when the authoritative server can prove that the bet was not included in the round **and** any debit was rolled back or durably compensated (the compensating void committed). While the transaction's outcome is unknown or reconciliation is incomplete, the request is **indeterminate**: the server answers `error internal` (or nothing) and never implies a definitive rejection while the financial effect is unresolved. The protocol defines these semantics now; enforcement belongs to the authorized server milestones (P8-4 rounds, P8-10 idempotency / ledger).
- **Classifier hardening (P8-1 acceptance):** an `error` frame never settles a request. `classifyRequestResponse` returns `indeterminate` for an `error` frame whose code is not registered for the `error` carrier (for example a stored business code such as `commit-timeout` sent as `error` by a non-conforming server); before this fix it returned that code's `final` outcome. Server encoders already refused such frames. Wire format unchanged.
- **Stable vs diagnostic:** error codes (and their carriers) are wire contract, append-only. Human-readable failure `detail` strings are diagnostics and not API. Unknown codes: final on a rejection carrier, indeterminate on `error`. Server inbound validation stays strict; client decoding stays tolerant (P1-D4, P1-D12).
- **Wire format:** unchanged. No payload gained or lost a field; the 43 golden frames are byte-identical.

### 36.4 Security and broadcast architecture

The decoder's security pipeline is unchanged: size before parsing, nesting scan before `JSON.parse`, prototype-key rejection, strict inbound schemas, allow-list encoders; no fast path skips validation of player requests. A future broadcast optimization (P8-5) may validate an immutable shared payload once and add each connection's `seq` safely; P8-1 implements no broadcast fan-out and no WebSocket networking.

---

## 37. P8-2 owner decisions (owner, 2026-11-18; P8-2 only)

**Scope.** P8-2 (server skeleton, §29) only, as a narrowly scoped Phase 8 implementation exception while Phase 7 stays open. These decisions do not approve the Phase 8 architecture as a whole, do not decide OD-1 … OD-21 (OD-3 is decided for P8-2 only, below), do not release protocol v1, and do not close Phase 7. AQUADIVE stays **PLAY-MONEY ONLY**. As-implemented record: `server/README.md`; protocol amendment: `src/protocol/README.md` §20.

| Decision | Owner ruling | As implemented |
| --- | --- | --- |
| **A — optional welcome snapshot** | Approved as an explicit, narrowly scoped P8-1 Draft v1 exception. Present snapshot = a real authoritative round; absent = no round to report. No invented round, no fake public snapshot, no private state for an unauthenticated connection; existing frames stay valid; protocol stays DRAFT; an absent snapshot authorizes no `bet.place` / `bet.cashout` / `bonus.pick`; no `sync.request` handling yet | `welcome.snapshot` optional; one golden frame added; the 43 P8-1 frames byte-identical (pinned fingerprint); the server's welcome has no `snapshot` and no `player` |
| **B — zod resolution** | zod 3.25.76; schemas unchanged; the server consumes the original `src/protocol` source without copies; TypeScript paths alone are not proof: clean install, no silent reliance on the root `node_modules`, one zod instance, works after build, no frontend build change; stop before any root package or shared-package change | `tsc` builds server **and** protocol as CommonJS into `server/dist/`, so every bare import resolves inside `server/`; `paths` (type-check, `tsx`) and a Vitest alias pin dev and test resolution. Verified in a clean temporary copy with no `node_modules` outside `server/` (`npm ci`, type-check, build, tests, runtime probe: one zod package root, inside `server/node_modules`). No root change was needed |
| **C — root ESLint** | Keep the root configuration unchanged and let it lint `server/` | Unchanged; server TypeScript is parsed by typescript-eslint with `no-undef` off (the type-checker covers Node globals); no exclusion added. §6.3's import rules are enforced by a server test instead of a lint rule. The root `dist` ignore does not reach `server/dist/`; its built files lint with no finding |
| **D — package manager and dependencies (OD-3 for P8-2)** | npm; independent package `server/` with its own lockfile; `fastify` 5.12.8, `@fastify/websocket` 11.3.7, `zod` 3.25.76; dev: TypeScript 5.8.x, `tsx`, Vitest 4.1.x; Fastify's built-in logging; none of PostgreSQL, Redis, JWT, ORM, Docker, payments, wallet, round engine | Exact pins: TypeScript 5.8.3, `tsx` 4.23.15, Vitest 4.1.12 (fixes two `@vitest/mocker` advisories; the root keeps 4.1.10). Open `npm audit` items: zod 3.25.76 GHSA-mrhx-c7xc-m3w5 (high; fix needs zod 4; inbound frames are capped at 4 KiB before validation) and dev-only `picomatch` (no fix exists). **One addition, flagged for the owner:** `@types/node` 22.20.1 (dev, type declarations only), required to type-check Node and Fastify code. Root `package.json`, lockfiles and Vite configuration unchanged |

**P8-2 choices needing owner confirmation:** refused requests after the handshake answer `error auth-required` (`bet.place`, `bet.cashout`, `bonus.pick`) or `error server-busy` (`auth.resume`, `sync.request`, `ping`), both registered transient codes; the registry has no "not available" code, and adding one would be a further protocol change. A non-hello first frame closes with 1008 without an `error` frame. A binary frame is answered `error malformed` and closed with 1003.

**P8-2 final acceptance (owner, 2026-11-18).** Accepted for **local development only**; **not production-ready**. Ratified: the independent `server/` package, `fastify` 5.12.8, `@fastify/websocket` 11.3.7, `zod` 3.25.76 (kept for this milestone; no zod 4 upgrade, no change to protocol validation), TypeScript 5.8.3, `tsx` 4.23.15, Vitest 4.1.12, `@types/node` 22.20.1, and the optional `welcome.snapshot` amendment (Decision A). The post-handshake refusal codes stay **temporary P8-2 skeleton responses, not permanent contract behavior**; no new error code is authorized. Security review (zod GHSA-mrhx-c7xc-m3w5, dev-only picomatch GHSA-fc5q-39xc-vjpf, refusal semantics, next mandatory review gate): `server/README.md` §11. Two isolated local commits (protocol amendment `060b18e`, then the server skeleton); not pushed. P8-3 is not authorized.

## 38. P8-3a owner decisions (owner, 2026-11-18; P8-3a only)

**Scope.** The owner reviewed the P8-3 readiness and zod security report and authorized **P8-3a only: seed chain and domain-separated cryptographic derivation**, as a development-only cryptographic foundation. This is **not** approval to activate a publicly committed fairness scheme. P8-3b (`SeededRoundAuthority`, distribution tests), P8-3c (server crypto adapter, chain store), P8-4 and every later milestone are **not** authorized. These decisions do not approve the Phase 8 architecture as a whole, do not decide OD-1 … OD-21 beyond what is stated here, and do not close Phase 7. AQUADIVE stays **PLAY-MONEY ONLY**. As-implemented record: `src/fairness/README.md`. The original P8-3 milestone (§29) splits into P8-3a / P8-3b / P8-3c under this decision.

| Decision | Owner ruling | As implemented in P8-3a |
| --- | --- | --- |
| **D1 — hash chain** | Scheme A (OD-6 option A): pre-generated SHA-256 reverse hash chain with an explicit public-salt input. Fixed deterministic salts in tests. No drand, blockchain or external beacon; no public chain activated. The real public-salt source stays an **owner decision** | `chain.ts`: x_i = SHA-256(x_(i+1)), chain id = x_0, round j uses x_j; salt is an explicit 16 – 64 byte input; dev salts are SHA-256 of fixed public phrases (`vectors.ts`) |
| **D2 — derivation structure** | Inputs: fairness version, chain id (terminating hash), chain index, explicit salt, purpose, per-purpose block counter. **No database `roundNumber`** as a cryptographic input. Unambiguous length-prefixed binary encoding with exact byte order, widths, maxima and rejection; no encoding collisions | `encoding.ts`: tag `AQUADIVE-FAIRNESS`, fv u8, kind u8, length-prefixed chain id (32), chain index u32 BE (1 … 2^32 − 1), length-prefixed salt (16 – 64), length-prefixed purpose (1 – 32, `^[a-z][a-z0-9-]*$`), block counter u32 BE; strict decoder; README §3. **Supersedes §16.4's text-concatenated message and its `roundNumber` for fv = 1** (§16.4 is kept as the historical proposal) |
| **D3 — beacon** | No per-round beacon in P8-3a. Kept explicitly **OPEN** before any public fairness-version freeze | None implemented |
| **D4 — reference runtime** | Node.js 22 as the proposed reference major. Verify on the installed runtime, incl. Node 24 where available. No cross-engine determinism claim from a Node-only test | Verified on Node 24.21.0 (the only installed runtime); **Node 22 not run**. Chrome 157 WebCrypto reproduces the vectors from a spec-only re-implementation (V8 too: not a cross-engine result) |
| **D5 — engine access** | OD-10b / E-X9 **withdrawn** from the P8-3a design; no facade export change | No engine change; per-purpose streams need none (docs/20 B1) |
| **D6 — engine freeze** | No change to `src/engine/`, `src/shared/`, `src/rendering/`, `src/ui/`, `src/audio/` | None; enforced by `src/fairness/security.test.ts` (import boundary) and the diff audit |
| **D7 — performance** | Retain HMAC-SHA256. **Provisional** target p95 ≤ 5 ms per representative round workload, with exact workload, hardware, iterations and conditions; no pass claimed without reproducible measurements | Workloads W-floor-max (representative, 220 HMACs), W-limit (516), W-median (94): `qa/p8-3-fairness/bench/bench.ts`; results and conditions in docs/15. **Replaces §29 P8-3's "< 1 ms" target**, which did not hold as specified. Owner refinement at acceptance (Class A / Class B, event-loop rule): "D7 performance decisions" below |
| **D8 — test scale** | Fast deterministic unit tests in CI; the 10^5 / 10^6 distribution tests move to **P8-3b** | No distribution test in P8-3a |
| **D9 — server bridge** | No server crypto adapter or chain store (P8-3c) | Only a test-only node:crypto provider under `src/fairness/test/` |
| **D10 — operational fairness** | Selective voiding (§34.5) and cashout receipt honesty stay **open high-priority risks**; commitments alone do not solve them | Not addressed; stated in the README |
| **D11 — fairness version** | fv = 1 for internal experimental vectors; not frozen, published or activated. The economics redesign is **not** automatically fv = 2. Public activation needs separate owner approval, resolved economic rules and independent verification | `FAIRNESS_STATUS = "experimental-internal"`; vectors labelled public, non-secret, not for production |
| **D12 — zod** | The P8-2 zod security review stays open. P8-3a imports no zod, decodes no frames, adds no HTTP endpoint, changes no protocol schema or frame cap. **S-1** stays a separate security task required before the first browser network client or browser verifier that consumes untrusted server data | None of these; enforced by `security.test.ts` |

**fv = 1 per-purpose hard draw limits (P8-3a choice, recorded for review):** crash 2, jackpot 2, chests 6 (the engine's exact draw counts at `fd292bc`), world 2,048 (analytic bound ≈ 1,071; measured maximum 861 per round in 3,000 forced-floor rounds of the real engine). Exceeding a limit throws; streams never wrap, repeat or fall back.

**Not claimed:** P8-3 complete; P8-3b or P8-3c complete; a passed D7 gate; durable chain-index uniqueness (an in-memory index does not survive a restart; persistence is P8-7); protection of secrets against memory inspection (the secret wrapper is defense in depth only); cross-engine determinism; resolution of E-RISK-1 or RTP; production fairness certification; Phase 7 or Phase 8 completion.

### 38.1 P8-3a final owner acceptance (owner, 2026-11-18)

The owner **approved the P8-3a cryptographic foundation for local development**, with the limitations below, and authorized one isolated local commit (`feat(fairness): add cryptographic seed foundation (P8-3a)`). Not pushed. This is **not** production fairness certification. The cryptographic design is unchanged by the acceptance: SHA-256 reverse hash chain, canonical binary encoding, HMAC-SHA256 derivation, domain separation, independent purpose streams, per-purpose draw limits, deterministic 52-bit values, `SecretBytes` redaction, internal experimental fv = 1. Public fairness is not activated; the module stays unconnected to the engine, the server and the frontend. The public-salt source and the fairness-version freeze stay unresolved. P8-3b and P8-3c are **not** authorized.

**D7 performance decisions (provisional engineering targets, not production-certified limits):**

| Class | Workload | Target | Observed (uncontrolled: battery, owner's `vite dev` running; docs/15) | Status |
| --- | --- | --- | --- | --- |
| **A — representative demanding round** | ≈ 220 HMAC-SHA256 blocks (W-floor-max, world 864) | **p95 ≤ 5 ms** | p95 3.71 – 3.99 ms over 9 runs | **TARGET OBSERVED, PERFORMANCE GATE NOT VERIFIED** |
| **B — maximum permitted workload** | world 2,048 draws, ≈ 516 HMAC blocks across all purposes (W-limit) | **p99 ≤ 20 ms** | p95 8.48 – 11.04 ms, p99 10.28 – 15.70 ms over 9 runs | **TARGET OBSERVED, PERFORMANCE GATE NOT VERIFIED** |

Verifying either gate needs a controlled benchmark (AC power, idle machine) on the chosen **reference hardware**, which is not yet chosen. The historical measurements stay recorded in docs/15 unchanged.

**Main event-loop rule:** the full maximum-workload derivation is **never** performed inside a live 60 Hz game tick, a WebSocket message handler, the cashout receipt path, or a time-critical betting / settlement barrier. Provisional guidance: an unavoidable synchronous slice on the live event loop targets **p99 ≤ 2 ms**; prefer precomputation before live gameplay or a worker-thread strategy. The 64-block slice measured in the gate benchmark (p99 1.35 – 1.86 ms per slice) is a **benchmark example, not an approved scheduling granularity**. P8-3a implements neither workers nor precomputation and changes no draw limit or algorithm; the strategy is a P8-3c / P8-4 decision.

**Secret-handling requirements (OPEN; defense in depth; required before production server integration):**

- Clear temporary revealed HMAC key copies where technically possible.
- Define and implement a `RoundDerivation` disposal lifecycle.
- Clear intermediate seed-chain links.
- Avoid retaining secret derived blocks longer than necessary.
- Never log, transmit or persist unrevealed secret material.
- Review secret handling in Node.js and in the future server crypto adapter (P8-3c).

JavaScript cannot guarantee memory erasure; none of these is a claim that it does. No cryptographic change was made for them in P8-3a.

> ▶ **P8-3b-0 (§39, D-B2):** the first four items (key copies, `RoundDerivation` disposal, intermediate links, plus `SeededStream` disposal bounding retained blocks) are implemented, best effort only; the vector corpus is byte-identical. Still open: prompt disposal by callers, provider `KeyObject` lifetime, never logging / transmitting / persisting unrevealed material (now including draw counts, D-B4), and the P8-3c Node.js review.

**Runtime compatibility (OPEN):**

- Node.js 24 (24.21.0) was tested. Node.js 22 is **not yet tested directly**.
- A Node.js 22 reference-runtime floor must be at least **22.18.0**, the first 22.x release that strips TypeScript types by default (22.6 – 22.17 need `--experimental-strip-types`; `determinism.test.ts` spawns `node file.ts`).
- The current P8-2 CommonJS server build (`tsc` 5.8.3) does **not** compile the fairness library's `.ts` relative imports (TS5097) without additional TypeScript configuration. A temporary, discarded experiment with `allowImportingTsExtensions` + `rewriteRelativeImportExtensions` compiled it, and its output matched the type-stripped run byte for byte. **That configuration change is a P8-3c proposal**; the server build configuration is unchanged.

## 39. P8-3b owner decisions (owner, 2026-11-18; P8-3b-0 and P8-3b only)

**Scope.** After the P8-3b implementation-readiness report, the owner authorized two work packages, both to stay unstaged and uncommitted pending the owner's final review (**accepted for local development on 2026-11-19**, not production fairness certification; committed locally as two isolated commits, not pushed): **P8-3b-0 — secret lifecycle hardening** (the §38.1 requirements R1 – R4) and **P8-3b — seeded round authority and deterministic verification**. P8-3c, P8-4 and every later milestone are **not** authorized. These decisions do not approve the Phase 8 architecture as a whole, freeze fv = 1, choose the public salt source or close Phase 7. AQUADIVE stays **PLAY-MONEY ONLY**. As-implemented records: `src/fairness/README.md` §7 (P8-3b-0) and `src/seeded-round/README.md` (P8-3b); measurements in docs/15.

| Decision | Owner ruling | As implemented |
| --- | --- | --- |
| **D-B1 — module location** | New dedicated binding layer `src/seeded-round/` between `src/fairness/` and the public `@/engine`; no engine-dependent code in `src/fairness/`. Amend the P8-3a import-boundary test only as needed, without weakening it | `src/seeded-round/` imports only `@/engine` and `@/fairness` (barrels) and its siblings. `src/fairness/security.test.ts` now allows exactly that module, production through `@/fairness` only and tests also through the two test-only providers. Every other file in `src/` and `server/` is still refused, and the test checks that the exception is exercised. Mutation probes confirm both boundary tests still fail on a deep import or an application import (docs/15) |
| **D-B2 — secret lifecycle hardening** | Implement R1 – R4 only. Clear revealed HMAC key copies in `finally`; idempotent `RoundDerivation.dispose()`; `SeededStream.dispose()`; clear superseded chain links. Disposed objects fail safely with the existing error semantics. No change to algorithms, encoding, domain separation, purposes, outputs, vectors or limits. Erasure documented as best effort | R1 `keyedHmac` and the seed probe zero their copies in `finally`. R2 `dispose()` drops the HMAC function, zeroes the chain-id and salt copies and disposes the opened streams; later `block` / `openStream` / `next` throw `secret-disposed`. R3 stream `dispose()` zeroes the cached block. R4 the chain iteration zeroes each superseded link. 19 lifecycle tests. The vector corpus is unchanged, and the full per-purpose dump of every round is byte-identical before and after, on both providers |
| **D-B3 — reference runner** | Test-only deterministic runner; not a production API; no duplicated engine logic. Fresh real `GameEngine` per round, fixed 60 Hz ticks, no participants, wallet, network or wall clock. Stop at the terminal milestone, including the chest-generation timing. Production RoundScript is P8-4 | `src/seeded-round/test/reference-runner.ts`: `advance(1/60)`, checked to consume exactly one tick; stops on entering `crashed`, or on entering `bonus` (impact + 84 ticks), where the engine rolls and reveals the chests. On error it returns no record and disposes the round |
| **D-B4 — draw-count confidentiality** | All outcome-relevant draw counts, jackpot / chest usage, world counts and RNG trace information are SECRET before the authorized reveal. No exposure through public messages, snapshots, logs or accidental serialization. Smallest compatible change to an existing getter or `toJSON()`, tested and documented. A debug accessor is not a public API | No P8-3a getter or `toJSON()` changed (not necessary). Streams stay in private fields behind redacting `PurposeRng` wrappers (`{ purpose }` only), the authority serializes to its class name, and a round to `{ fv, chainIndex }`, also inside a `GameEngine`. Counts are readable only through the explicitly named `SeededRound.secretDrawCounts()`. The P8-3a comment that called `SeededStream.toJSON()` "public bookkeeping" is corrected |
| **D-B5 — distribution verification** | Earlier economic results are reference material, not oracles. Re-verify formulas against the engine code before locking thresholds. Test crash (incl. clamps), jackpot bands, chests, goldfish appearance and collision, sea-floor probability, world uniformity, purpose independence, draw order and draw-count invariants with fixed seeds. Never change probabilities to pass a test; report discrepancies | Formulas re-derived from `outcomes.ts`, `creatures.ts` and `simulation.ts` at 7124ec9 (`distribution.test.ts` header). They agree with §34.2 / §34.3. One test-design finding, not a game discrepancy: cent rounding moves ≈ 0.20 % of chests and ≈ 0.009 % of jackpots onto a band edge, so the tests model those edges exactly. No probability, payout or tuning changed. Results: docs/15 |
| **D-B6 — test organization** | Fast routine tests: unit, fixed-seed replay, 100,000-sample distribution tests, a smaller full-engine regression suite. 100,000 and 1,000,000 full-engine rounds as separate QA. Scripts and evidence in `qa/p8-3b-authority/` (Git-ignored). No root `package.json` / Vitest configuration change. Record counts, seeds, hardware, runtimes and conditions | 8 test files, 131 tests (≈ 20 s in the default suite, 100,000 outcome samples); 600-round full-engine regression; QA analyses in `qa/p8-3b-authority/analysis/` (docs/15). One `.gitignore` rule for the QA directory. No package, lockfile or Vitest change |
| **D-B7 — Node.js** | Use the installed Node 24; do not install Node 22. Node 22.18+ compatibility NOT VERIFIED until really tested. No change to the server CommonJS build | Node 24.21.0 only; Node 22 **not verified**; `server/` untouched |
| **D-B8 — exhaustion** | Exceeding a draw limit throws a deterministic typed error; no wrap, reuse or `Math.random` fallback; no partial RoundRecord; discard the failed engine. No automatic chain-index skipping or voiding | `SeededRoundError("draw-limit-exceeded")`; the round becomes `failed` and refuses every later draw (`round-failed`); the runner returns nothing and disposes the round. Skipping and voiding are not implemented |
| **D-B9 — authority reuse** | A second call of the same outcome method throws a typed error. Keep the engine call order. No change to `LocalRoundAuthority` or the engine state machine | `outcome-already-consumed` for a repeat and `outcome-out-of-order` for a decision ahead of crash → jackpot → chests; both fail the round. The engine and `LocalRoundAuthority` are unchanged; the three decisions delegate to three `LocalRoundAuthority` instances |
| **D-B10 — development vectors** | Fixed, labelled, non-secret development seeds and salts in test-only resources. No production chain, no public `fv = 1` freeze, no unrevealed production outcome | P8-3a chain (16 rounds) and a P8-3b development chain built from a "PUBLIC, NOT SECRET" phrase (test-only); independent outcome vectors from a generator that imports nothing from `src/`; record-hash regression pins. No production chain created or stored |

**Not claimed:** P8-3 complete (P8-3c not started); production fairness, a reveal mechanism, public snapshots or a verifier page; a passed D7 gate or production throughput; cross-engine determinism (OD-18); Node 22 compatibility; resolution of E-RISK-1, the salt source, the fairness-version freeze or selective voiding (D10); Phase 7 or Phase 8 completion.

## 40. P8-3c owner decisions (owner, 2026-11-19; P8-3c-0, P8-3c-1 and P8-3c-2 only)

**Scope.** After the P8-3c architecture and security readiness report, the owner authorized P8-3c for **local development only**, as three strictly isolated work packages: **P8-3c-0 — CommonJS fairness build integration**, **P8-3c-1 — Node.js cryptographic adapter**, **P8-3c-2 — development chain vault and in-memory store**. All work stays unstaged and uncommitted pending the owner's final acceptance (**accepted for local development on 2026-11-23**, not production fairness certification; committed locally as three isolated commits, not pushed). Not approved: production fairness activation, persistent seed storage, live round operation, real-money gameplay, P8-4, P8-5, P8-7 or any later milestone. These decisions do not approve the Phase 8 architecture as a whole, freeze fv = 1, choose the public salt source or close Phase 7. AQUADIVE stays **PLAY-MONEY ONLY**. As-implemented record: `server/README.md` §12; local evidence: `qa/p8-3c-server-fairness/` (Git-ignored); measurements: docs/15.

| Decision | Owner ruling | As implemented (accepted for local development 2026-11-23) |
| --- | --- | --- |
| **Runtime** | Node 24 for the local development reference runtime; Node 22 compatibility **UNVERIFIED**; no silent change of the server's supported version; no runtime install | Node 24.21.0 only. `server/package.json` `engines` (`>=22`) unchanged; Node 22 not run |
| **CommonJS integration** | `allowImportingTsExtensions` + `rewriteRelativeImportExtensions`; exactly one relative-import fairness bridge; no alias-based runtime dependency; no root TypeScript or build change; the original public barrel; stop if `src/fairness` production files must change | The two options in `server/tsconfig.json` only. `server/src/fairness.ts` imports `../../src/fairness/index.ts` and nothing else. Emitted requires are `./x.js`; no `.ts` or `@/` specifier survives; the fairness implementation is compiled once (`dist/src/fairness/`). The 31 existing output files are byte-identical; 20 files are added. A clean install outside the repository builds, tests and runs it. No `src/fairness` production file changed. Boundary amendments: `src/fairness/security.test.ts` admits exactly that one server file and only the barrel; `server/test/boundaries.test.ts` admits exactly two bridges and proves that the startup, HTTP and gateway import closure never reaches the fairness modules |
| **Crypto provider** | node:crypto; SHA-256; HMAC-SHA256; secure `randomBytes`; per-round prepared `KeyObject`; known-answer verification; no scheme or vector change | `server/src/fairness/crypto-node.ts`. Handed out only by `createNodeFairnessCrypto()` after: the published SHA-256 / HMAC-SHA256 known answers, the fv = 1 development vectors end to end (chain link, round seed, three derived blocks), the HMAC key-copy contract and random-source sanity. Outputs are fresh plain `Uint8Array`s; every Node buffer is zeroed. The vault refuses crypto that did not pass this gate. No `Math.random`, no fallback, no new package |
| **Storage boundary** | `ChainStore` interface; development-only in-memory implementation; no PostgreSQL, Redis, KMS or production encryption; the development store rejects production use | `chain-store.ts`, `memory-chain-store.ts`. The store requires an explicit `development` / `test` mode and refuses unless `NODE_ENV` is unset, `development` or `test`. It states `durable`, `crossProcessIndexUniqueness`, `multiStepTransactions` and `productionUse` as **false** |
| **Index and recovery policy** | Monotonic reservation within one running store; no reuse; no silent skipping; a reserved index never becomes reusable after an ambiguous failure; on restart fail closed; a fresh chain only through an explicit new-chain workflow; durable recovery is P8-7 | Reservations are keyed by a request id: a retry returns the same index, a new id the next one. Nothing is ever released. A reveal is refused while any earlier reserved index is still unclassified, so a skipped index cannot pass silently. After a restart every earlier chain is `unknown-chain` (tested across two real processes). New chains come only from `ChainVault.createChain` (fresh secure seed). Five P8-7 durable-store contract requirements are recorded as `it.todo`, not claimed |
| **Checkpoint interval** | 1,024 links, provisional; precomputation of required future links off the live event loop; no round orchestration or scheduled background jobs | `DEFAULT_CHECKPOINT_INTERVAL = 1024` (configurable 1 – 65,536). Chain creation, `precompute()` and long reveal-verification walks hash in slices of 256 links and yield between slices. Without precomputation a seed is reconstructed synchronously from its checkpoint (at most 1,023 hashes). No scheduler, worker pool or job |
| **Public fairness** | Public salt source **OPEN**; fv = 1 **INTERNAL AND EXPERIMENTAL**; no public activation, commitment publication or verifier endpoint | The salt is an explicit per-round input. Records carry `status: "experimental-internal"` and are not published, broadcast or served |
| **Selective voiding** | No payout policy or automatic void compensation; records distinguish completed, aborted, voided and indeterminate; no settlement decision in the cryptographic store | Each reserved index carries a disposition (`completed`, `aborted`, `voided`, `indeterminate`) with a reason code and history. `completed` requires an issued derivation; final classifications never change; `indeterminate` may be resolved once. No settlement, refund or payout logic |
| **Controlled performance** | D7 stays **NOT VERIFIED** until controlled measurements exist; report conditions and outliers honestly | Measured on battery with the owner's processes running: informational only (docs/15). **Owner decision at acceptance (2026-11-23):** the 256-link slice stays unchanged for now; its measured p99 ≈ 2.04 – 2.10 ms is slightly above the provisional 2 ms target; no production throughput certification |
| **Zod S-1 — limited gate exception** | Narrow exception for this offline, development-only infrastructure only, conditional on: no new WebSocket handler, no new HTTP endpoint, no frontend network client, no untrusted protocol message decoding, no zod schema change, no expansion of production network exposure, no connection to the live server lifecycle. S-1 **not** resolved; mandatory before a new browser network client, before expanding the affected untrusted decoding paths, and before production readiness | Every condition held: no handler, endpoint, client, decoder, schema or exposure change; the server fairness modules do not import zod or the protocol (source-rule test), and the built entrypoint loads no fairness module (run-time probe). No dependency, lockfile or zod version changed. **S-1 remains OPEN** |

**Design rules introduced by the implementation (recorded for the owner's review):**

1. **Salt binding before derivation.** A round's public salt is bound to its index before any derivation and never changes; a retry with a different salt is refused (`salt-conflict`), so a failed preparation cannot be used to shop for outcomes.
2. **Reveal ordering.** Revealing x_j discloses every earlier seed (x_(j−1) = SHA-256(x_j)). A reveal therefore needs the round itself to be classified and every earlier reserved index to be classified or revealed (`reveal-order-violation`).
3. **Fail closed on integrity errors.** A reveal that does not verify against the revealed chain, or that contradicts recorded data, moves the chain to the terminal state `compromised`.
4. **Chain states.** `active`, `suspended`, `exhausted` (entered only automatically, at the last reservation), `retired`, `compromised`; explicit transitions are table-driven and everything else is `invalid-transition`.
5. **Division of labour.** The store compares and records; it never hashes. The vault verifies every link before recording a reveal.
6. **Ambiguous derivation.** If an issued derivation cannot be delivered (for example the audit fails after the issue was recorded), the keys are disposed and the index can never be derived again; it must be classified.

**Not claimed:** production fairness, durable or transactional storage, cross-process index uniqueness, tamper-evident audit, guaranteed memory erasure, a passed D7 gate, Node 22 compatibility, resolution of Zod S-1, the salt source, the fv = 1 freeze, selective voiding (D10) or E-RISK-1; P8-3 complete; Phase 7 or Phase 8 completion.

### 40.1 P8-3c-3 — fairness vault security patch (delivered 2026-11-23; accepted for local development by the owner 2026-11-23, not production security certification; committed locally, not pushed)

Two findings of the P8-3c acceptance review, fixed inside `server/src/fairness/` only (`chain-store.ts` comments, `memory-chain-store.ts`, `chain-vault.ts`), with tests in `server/test/fairness/hardening.test.ts`. No interface, error code, audit event kind, record shape, vector, algorithm, dependency or chain-state rule changed.

| Finding | Root cause | Policy implemented |
| --- | --- | --- |
| **A — indeterminate reveal ordering** | `classifyRound` removed an index from the store's open set for every disposition, `indeterminate` included, and both the store and the vault accepted any non-null disposition for a reveal. An indeterminate round could be revealed itself and no longer blocked later reveals, although revealing x_j discloses every x_i with i < j | `indeterminate` is **not** a conclusion. The index stays open until a final classification (`completed`, `aborted`, `voided`) replaces it, once, through the existing `classifyRound`. Its own reveal is refused (`round-not-concluded`: in the vault before any seed is reconstructed, and again in the store); every later reveal is refused by the store's atomic ordering check (`reveal-order-violation`). Nothing converts `indeterminate` automatically; the existing resolution rules (`completed` needs an issued derivation; final values never change) are unchanged |
| **B — compromised-chain cache** | The vault evicted cached seeds only on its own verification failure and its own transitions. A store-detected `reveal-conflict`, a compromise by another vault or an operator, or a closed store left them in memory until `dispose()`. `precompute` also captured the cache map before yielding and re-installed it afterwards, so a dispose, an eviction or a concurrent precompute during it resurrected or orphaned live seeds | The vault drops (disposes) a chain's cached seeds whenever it observes that the chain may no longer derive: on its own transitions, on every chain snapshot it reads, and on every store refusal or integrity error for that chain, synchronously, before it audits or yields. A store-detected conflict is also audited as a `compromised` transition. Every drop advances a per-chain cache epoch; `precompute` stages its seeds and installs them only if, after its last yield, the vault is live, the chain may derive and the epoch is unchanged; `prepareRound` refuses on an epoch change (same-salt retry allowed). The store stays the authority for every state |

**Owner decision recommended (not a blocker for this patch):** who may resolve an `indeterminate` round, on what evidence, and what a resolution means for settlement is a selective-voiding / D10 question. The patch only enforces that an unresolved round stays hidden and blocks later reveals; an indeterminate round that is never resolved blocks its chain's later reveals indefinitely (fail closed).

**Not claimed:** guaranteed memory erasure (best effort only), immediate knowledge of an out-of-band compromise (a vault sees it at its next interaction with that chain), production fairness, durable storage. Zod S-1, D7, E-RISK-1, P8-7 durability, Node 22 verification and production Provably Fair activation remain open.

## 41. P8-4-0 — engine build integration (owner, 2026-11-23; P8-4-0 only; local development only)

**Scope.** P8-4-0 integrates the existing engine (`src/engine`) and seeded-round binding (`src/seeded-round`), **unchanged**, into the server's build: `npm run build` bundles `server/engine/entry.ts` with rolldown into `server/dist/engine/engine.cjs` (CommonJS, 21 source modules), with `@/fairness` kept external so the bundle and the server share **one** compiled fairness instance. It is a **local-development build integration, not production activation**: the bundle exists, but nothing in the running Fastify server (startup, HTTP routes, WebSocket gateway) loads it. No round orchestration, RoundScript, scheduler, betting, settlement, message handler, endpoint or protocol change. **P8-4a and every later milestone are not authorized.** AQUADIVE stays **PLAY-MONEY ONLY**. Status: acceptance gates passed 2026-11-23 under the owner's authorization; committed locally as one isolated commit `build(server): integrate and harden engine bundle (P8-4-0)` on top of `aea9bcd`, not pushed. As-implemented record: `server/README.md` §13.

| Decision | Owner ruling (2026-11-23) | As implemented |
| --- | --- | --- |
| **D-1 — export surface** | Remove `LocalRoundAuthority` and `SeededRoundAuthority` from the production bundle's exports; keep the seeded-round and engine source unchanged; keep equivalent coverage of the deterministic `LocalRoundAuthority` test in a TEST-ONLY mechanism; seeded authority only through `SeededRound`; no replacement bypass | `server/engine/entry.ts` exports exactly `GameEngine`, `SNAPSHOT_SCHEMA_VERSION`, `BET_SLOTS`, `ENGINE_STATE_TO_PHASE`, `SeededRound`, `SeededRoundError`, `OUTCOME_DECISIONS` (the bundle differs from the delivered one only by the two removed export lines). The deterministic test runs the production `GameEngine` over `LocalRoundAuthority` from a TEST-ONLY bundle of the unchanged `src/engine/round-authority.ts`, built in the test's temporary directory and never shipped. A run-time test proves that the only exported constructors are `GameEngine`, `SeededRound` and `SeededRoundError` and that a round's authority class is not among the exports. **Residual risk (not fixed; needs a source change that is not authorized):** reflection still reaches `SeededRoundAuthority` from a live round's prototype, and `GameEngine` accepts any object with the `RoundAuthority` methods; P8-4a orchestration must build every `GameEngine` from a `SeededRound`'s `deps` |
| **D-2 — bundle validation** | Harden the scanner: clock (`Date`), `performance`, `process`, `eval` and constructed functions, timers and asynchronous scheduling, `globalThis`, plus the existing Math.random and browser prohibitions; string literals must not hide code; prefer a syntax-aware mechanism from already-declared tooling; validate the generated bundle; positive and negative tests | `validateEngineCode` (`server/scripts/build-engine.mjs`) parses the **emitted** code with `rolldown/parseAst` (the oxc parser of the declared rolldown 1.2.19; **no new dependency**) and checks the syntax tree, so comments and strings neither hide nor fake a match (the earlier comment-stripping scan was blinded by a `"/*"` string literal; a test pins that gap). Refused: unseeded randomness, clocks and locale formatting, process and module-system access (any `require` other than a literal call to an allowed specifier), `eval` / `Function` / `.constructor` / `.__proto__`, timers, `Promise`, async functions, `await`, workers, channels, `Atomics`, `WeakRef`, `FinalizationRegistry`, the global object, browser and network APIs, `with`, `import()`, `import.meta`, `new.target`, `@/` and `.ts` specifiers, unparsable code. `Math` only by a named property, `console` only as `console.error`. 8 accepted and 54 refused fixtures plus parse failures; build-level refusals with their exact reasons (Node built-ins by either specifier, resolvable and unresolvable packages, dynamic import). Fail closed: a stale bundle at the target is removed before the build, the new one is written atomically (temporary file, rename, re-read), and the CLI exits 1 with the reasons on stderr; `npm run build` stops at the first failing step. Limitation: a computed access with a non-literal key cannot be resolved statically |
| **D-3 — documentation** | Update the server and seeded-round READMEs and docs 04 / 09 / 14 / 15 (16 if needed) consistently; fix the Prettier failure; state that the bundle exists but is not loaded by the running server; record P8-4-0 as local-development-only integration; do not declare P8-4a authorized; record completion and commit status only once it has happened | This section, `server/README.md` §13 (Prettier-clean again: the delivered rolldown table row had broken it), `src/seeded-round/README.md`, docs 04 / 14 / 15 / 16. Earlier records are preserved unchanged |

**EventBus and secrets (verified, no change).** The engine's `EventBus` reports a throwing listener with `console.error` (pre-existing behavior). A compiled-runtime test makes every listener of every event throw an error carrying the live seeded round, its authority, world stream, deps and the server's derivation, runs a bound round to its end and captures the real stderr output: each call holds only the prefix, the event name and the value thrown; the round objects render sealed; no seed bytes, record digest, draw count or pre-reveal outcome appear. No disclosure was demonstrated, so the shared engine is unchanged.

**Not claimed:** production activation, a server round, a typed server facade, a hard capability boundary around the authority classes, complete static detection of dynamic property access, Node 22 compatibility, a passed D7 gate, durable secret persistence (P8-7), a payout or selective-voiding policy, resolution of Zod S-1 or E-RISK-1, Phase 7 or Phase 8 completion.

## 42. P8-4a — offline deterministic RoundScript precomputation (owner, 2026-11-23; P8-4a only; offline development only)

**Scope.** After the P8-4a read-only architecture review, the owner authorized a narrow implementation of **P8-4a — offline deterministic RoundScript precomputation** under decisions K1 – K12. Pipeline: `ChainVault.reserveRound` → `ChainVault.prepareRound` → `RoundKeys` → the sealed runner inside the engine bundle (`SeededRound.bind` → one fresh `GameEngine` from the round's `deps` → fixed 60 Hz ticks to the first entry into `crashed` / `bonus`) → server-side validation → an immutable `RoundScript` → fixed-code audit → an offline-only disposition. **OFFLINE DEVELOPMENT AND TESTING ONLY:** nothing in the Fastify startup, the HTTP routes, the WebSocket gateway, cashout processing or any live loop reaches it; no route, protocol message or broadcast carries a script. No production source of `src/engine`, `src/seeded-round` or `src/fairness` changed; no RNG, seed, RTP, payout, odds, multiplier or tuning changed; fv = 1 unchanged and still INTERNAL AND EXPERIMENTAL. **Status: delivered 2026-11-23; acceptance corrections M-1, M-2, L-1, L-2 and the M-3 documentation applied 2026-11-23 (below); uncommitted and unstaged, awaiting the owner's acceptance. Build-integrity verification of the engine bundle (M-3) is an open, mandatory gate before any live scheduler connection.** AQUADIVE stays **PLAY-MONEY ONLY**. As-implemented record: `server/README.md` §14; measurements: docs/15; local evidence: `qa/p8-4a-round-script/` (Git-ignored by its own root `.gitignore` rule).

| Decision | Owner ruling (2026-11-23) | As implemented (awaiting acceptance) |
| --- | --- | --- |
| **K1 — runner placement** | Sealed runner inside the engine bundle, `server/engine/round-runner.ts` | `runSeededRound(derivation)` binds the derivation with `SeededRound.bind`, constructs `GameEngine` only from `round.deps`, plays one round and returns plain, deeply frozen data; the round is disposed on every path. No engine, round, authority, stream, derivation or function leaves it |
| **K2 — export surface** | Remove `GameEngine` and `SeededRound` from the production exports; minimum sealed API; test-only tooling for the rest | The bundle exports exactly `ROUND_RUNNER_PROFILE`, `RoundRunnerError`, `runSeededRound` (21 modules; `src/engine/commands.ts` dropped out with `BET_SLOTS`). Tests reach `GameEngine`, `SeededRound` and `LocalRoundAuthority` through TEST-ONLY bundles of the unchanged source (`server/test/helpers/engine-build.ts`), never shipped |
| **K3 — boundary tests** | Update the server boundary tests; exactly the necessary exception in `src/seeded-round/security.test.ts` | The seeded-round exception moved from `engine/entry.ts` to `engine/round-runner.ts` (still exactly one file, the public barrel only). `server/test/boundaries.test.ts`: `engine/` = entry + runner + tsconfig; the entry imports only the runner; only `src/round/engine-runtime.ts` may hold one `require(` and the bundle name; `src/round/` imports only `node:path`, the fairness bridge and modules and itself; startup, routes and gateway never reach `src/round/`. No other rule relaxed |
| **K4 — termination** | Stop exactly at entry into `crashed` or `bonus`; never a second round | The runner breaks on the tick whose resulting state is `crashed` or `bonus`, checks the exact event sequence and per-tick state sequence, and fails closed otherwise. Guard 2,500 ticks; analytic bound 1,674 (300 betting + 1,290 boost-free floor dive + 84 impact → bonus), enforced by the server validation |
| **K5 — script recording** | Per-dive-tick multiplier, boost, worldY and creature lifecycle; independently verified tick indices | One sample per tick whose resulting state is `diving` (index i = tick 300 + i), each creature with its attributes, spawn tick and consumption tick, the final world, outcomes and draw counts. The runner counts ticks itself and checks `engine.tickCount` after every `advance(1/60)`; events carry the runner's own tick |
| **K6 — confidentiality** | Everything outcome-derived stays secret; no disclosure | `RoundScript` keeps its content in private fields; JSON, `String`, templates and `util.inspect` show public metadata and a redaction marker only; errors and audit records carry fixed codes. OD-5 and OD-9 remain unresolved |
| **K7 — audit** | Narrowly typed `script-built` / `script-failed`, fixed codes only | Two new kinds in `server/src/fairness/audit.ts`; `assertAuditEvent` admits them only for operation `prepare-script`, `script-built` with code null, `script-failed` with a code from `SCRIPT_FAILURE_CODES` (equal to the `RoundScriptError` codes; tested) |
| **K8 — offline disposition** | Isolated development / test chains only; a documented deterministic offline-only disposition; not the production selective-voiding policy | An `OfflineRoundEnvironment` owns a private `MemoryChainStore` (development / test mode), its vault (private since correction M-2; narrow delegates only) and its sink; only chains created inside it are reachable. Built → `completed` / `offline-script-built`; failed after a reservation → `aborted` / `offline-script-failed`; never `voided` or `indeterminate`. A failed classification leaves the index open (fail closed). No store, vault or chain-state semantics changed. **Not** D10 / OD-11 |
| **K9 — known answers** | Generate A1 / B1 digest candidates from the independent procedure; not owner-approved | A1 `1e8adf84…3f0f13ac`, B1 `6f68e59e…6d198a17` (full values in `server/src/round/known-answers.ts`), labelled `candidate-not-owner-approved`; reproduced by an independent recorder and hand-written encoder over TEST-ONLY bundles. A7 (floor round) is checked by value only |
| **K10 — synchronous precomputation** | Offline development and testing only | Synchronous runner; the environment is reachable from nothing in the running server (boundary and run-time tests) |
| **K11 — script digest** | Internal only | SHA-256 over `"AQUADIVE-ROUNDSCRIPT\0v1\0"` ‖ canonical bytes (an RFC 8785 subset: sorted keys, shortest round-trip numbers, no −0 / NaN / Infinity, ASCII strings); readable only through `secretDigest()`; never audited, logged or published |
| **K12 — profile and fv** | Record the construction profile; no fairness change; fv = 1 not stable or certified | Profile `aquadive-offline-round-runner` v1 (fv 1, tick 1/60, 300 betting ticks, 84 impact → bonus ticks, guard 2,500, terminal `first-crashed-or-bonus`, snapshot schema 3) in every script; the loader refuses any other profile |

**Loader (`server/src/round/engine-runtime.ts`).** Loads `<build>/engine/engine.cjs` from its fixed location relative to its own compiled file (no path parameter) and fails closed unless: the export surface is exact; the profile is exact; the bundle's own fairness dependency, and every loaded module that exports `RoundDerivation` / `SecretBytes`, is the bridge's instance (a second copy under another path or another Windows drive-letter case is refused); the known answers (A1, B1, A7) reproduce. Only a runtime returned by the loader is accepted by the environment.

**Design rules introduced by the implementation (for the owner's review):**

1. **A request id is used once per environment** (the environment owns its store, so its record is authoritative): a replayed id is refused before the vault is asked, so a concurrent duplicate cannot abort another call's index.
2. **Verification is anchored in the environment's own records, never in the candidate or the caller's reveal record** (corrected after acceptance finding M-1, below): the round must already be revealed through the vault, every field of the caller's record must equal the authoritative one, and the round is recomputed from the authoritative seed and salt after the seed is re-checked against the authoritative commitment (`SHA-256^j(x_j) = x_0`, j hashes).
3. **Field-level tamper reports exist only after the reveal:** a list of altered paths shows array lengths, so preparation and parsing errors carry no detail.

**Acceptance corrections (2026-11-23).** The independent P8-4a acceptance audit recommended acceptance only after specific minor corrections. Applied, within `server/src/round/` and its tests, with no change to `src/engine`, `src/seeded-round`, `src/fairness` or any mathematics:

| Finding | Demonstrated before the correction | Correction |
| --- | --- | --- |
| **M-1** — verification trust anchor | A random 4-link chain the environment never had, with internally consistent hashes, verified `match: true` (the environment reported `unknown-chain` for it); a false `chainLength: 999` was also accepted | `verifyScript` (now asynchronous) reads the chain and index from the private store, read-only. It refuses (`reveal-mismatch`) an unknown or compromised chain, a round that is not finally classified and **already revealed through the vault**, and any caller record whose fields differ from the authoritative record; it recomputes from the authoritative seed and salt. It never calls `revealRound`, so it cannot publish a seed or move the reveal frontier: an exact, correct record of a concluded but unrevealed round is refused, and the revealed count, reservation frontier and audit trail are unchanged by verification |
| **M-2** — public `env.vault` | Reserve, prepare, inspect the outcome, then classify low crashes `completed` and the rest `voided`: all four classifications succeeded and `prepareScript` continued at index 5 | The vault, store and authority are private fields. Narrow delegates only: `chainStatus` (read-only), `revealRound` (vault lifecycle; only indices this environment prepared and classified), `restrictChainForTest` (test mode only; one way to `suspended` / `compromised`; fixed reason code; changes no disposition). No `classifyRound`, `prepareRound`, `reserveRound` or general `transitionChain` is reachable. The same selective-voiding attempt now fails at every former entry point and all rounds stay `completed`. Not a production D10 / OD-11 policy |
| **M-2b** — run-time constructor bypass (found in the final acceptance attempt) | The `OfflineRoundEnvironment` constructor was private to TypeScript only: from JavaScript, `new OfflineRoundEnvironment("development", crypto, wrapper, sink)` skipped `isVerifiedEngineRuntime`. A wrapper that called the real runtime and threw on unwanted outcomes had them classified `aborted`: 30 attempts → 14 completed, 16 aborted, no unwanted outcome kept (selective abort) | The JavaScript constructor itself requires a module-private construction capability (a frozen object never exported or stored; only `create` passes it) and re-checks the mode (`development-only: unsupported-mode`), the crypto provider (`unverified-runtime: unverified-crypto`) and the runtime through the loader's registry (`unverified-runtime: unverified-engine-runtime`). Direct construction, `Reflect.construct`, a subclass and `instance.constructor` are refused with `invalid-request: construction-refused` whatever the arguments; a selective wrapper, a forged runner, a frozen copy, a prototype child, a proxy and a bound delegate of the real runtime are refused by the factory and `create`. **Follow-up (same session, owner-approved):** the verified runtime looked up the bundle's writable `runSeededRound` export on every round, so in-process code replacing it after verification reproduced the selective abort (16 / 14) through a legitimate environment; the loader now binds `runSeededRound` and `RoundRunnerError` once, before the known answers, and a later replacement is never reached (30 / 30 completed). Probe scenario `construction`; mutants removing the capability check, the constructor's runtime check or the load-time binding are each caught |
| **L-1** — disposal and error mapping | `RoundKeys.create` sat outside the guarded scope in `verifyScript`: a 1-byte salt escaped as a raw `FairnessError("invalid-salt")`; the temporary `SecretBytes` seed copies of verification and of the known-answer derivation were never disposed (both seeds public; no secrecy impact) | Construction inside the guarded scope; the seed copy and `RoundKeys` disposed in `finally`; construction failures map to `reveal-mismatch` with no cause; the known-answer derivation disposes its seed copy and zeroes its buffer. Fault injection (`RoundKeys.create`, `SecretBytes.fromBytes`) leaves no live copy |
| **L-2** — QA artifact hygiene | `qa/p8-4a-round-script/` was described as Git-ignored but was not | Root `.gitignore` rule `qa/p8-4a-round-script/`; the local evidence is kept and never committed |
| **M-3** — bundle authentication (documented, **unresolved**) | A bundle with the multiplier clamp edited from 200× to 30× (an RTP change) passed the loader (`load: ok`); over 3,000 rounds no crash exceeded 30× (88 do with the real bundle) | Documentation only (`server/README.md` §14), see below |

**M-3 — open, mandatory security gate.** The loader's known answers (A1, B1, A7) are **regression checks with incomplete coverage, not authentication of the bundle**: they cover crash points only up to 28.9× and never exercise a 1.00× round, a crash above 100×, the 200× clamp, jackpots above 200 or goldfish consumption, and there is no hash or signature check of `engine.cjs`. **Build-integrity verification must exist before the engine is connected to the live round scheduler (P8-4b or any later milestone); until then that connection is blocked.** Proposed, not implemented: (1) a build-time SHA-256 manifest of `engine.cjs` and the compiled fairness and round modules, verified by the loader against a trusted reference the build output cannot overwrite (a value in reviewed, committed source, or provisioned by the operator); (2) broader, independently selected known-answer scenarios (a crash above 100×, a 1.00× round, the 200× clamp, each jackpot tier, goldfish consumption) whose expected values come from the spec-only generator rather than from this engine. The A1 / B1 digest candidates come from the same engine source as the runner and are **not** approved as independent truth.

**Residual — same-process code (documented, not correctable in process).** The guards above hold against callers of the public API. Code running in the same Node process that rewrites shared built-ins (for example `WeakSet.prototype.has`, which the crypto and runtime registries use) or the fairness classes can defeat any in-process check; the environment assumes in-process code is trusted. Only process isolation would change that. The development audit sink is likewise not durable and not tamper-evident: a caller holding `env.audit` can append well-formed but false events, which change no chain state or disposition.

**Final acceptance (2026-11-23).** Owner-authorized: with M-1, M-2, M-2b and L-1 corrected and every mandatory gate passed, P8-4a is **accepted for LOCAL DEVELOPMENT ONLY** and committed locally as one isolated commit `feat(server): add offline RoundScript precomputation (P8-4a)` on top of `f62ccee`, not pushed. **M-3 stays unresolved and blocks any live scheduler connection** (P8-4a-1, build-integrity hardening, is the proposed next step; not authorized). D7, D10 / OD-11, Zod S-1, E-RISK-1 and P8-7 stay open; the A1 / B1 digest candidates are not independently owner-approved; the five P8-7 persistence TODO tests stay pending. No network, wallet, cashout or production integration.

**Not claimed:** a live round, production activation, a scheduler, betting, settlement, a production abort or selective-voiding policy (D10 / OD-11 open), owner approval of the digest candidates, a passed D7 gate (performance numbers are provisional, battery-powered), Node 22 compatibility, durable storage (P8-7), resolution of Zod S-1 or E-RISK-1, OD-5, OD-9, Phase 7 or Phase 8 completion.

## 43. P8-4a-1 — build integrity hardening (owner, 2026-11-23; P8-4a-1 only; offline development only)

**Scope.** After the P8-4a commit `011facc`, the owner authorized **P8-4a-1 only**: build-integrity verification of the offline round runtime (the open M-3 gate), under decisions I1 – I9, delivered uncommitted and unstaged for acceptance; **accepted for local development only after the final acceptance review (2026-11-24) and committed locally as one isolated commit `feat(server): add build integrity verification (P8-4a-1)` on top of `011facc`, not pushed.** No gameplay, RTP, probability, fairness-algorithm, frontend, audio, protocol, startup, wallet or settlement change; no dependency; no P8-4b; no live scheduler; no push. Record: `server/README.md` §15.

| Decision | Owner ruling | Implementation |
| --- | --- | --- |
| **I1 — trusted manifest** | Versioned, reviewed, Git-tracked; separate from generated artifacts; never silently overwritten by the build; a deliberate update workflow needing separate owner approval | `server/integrity/engine-manifest.json` (outside `dist/`); `npm run build` only verifies (`scripts/engine-integrity.mjs verify`; mismatch → exit 1, bundle removed); `candidate` prints to stdout and writes nothing |
| **I2 — scope** | The production bundle and its actual runtime dependency closure (fairness and round implementation); no frontend artifacts; reject unexpected, missing, duplicated or altered modules | 29 files, equal to the measured module closure of `prepare.js` + `loadEngineRuntime`; the four protected directories must hold exactly the listed files |
| **I3 — load integrity** | Verify bytes before loading; evaluate checking the loaded closure afterwards; document TOCTOU; no module-system rewrite | Hash before `require`; afterwards the module cache (exact paths, no duplicates, the bundle's and loader's transitive requires) and a second hash. Not atomic; modules loaded before the loader are checked only afterwards (§15) |
| **I4 — update control** | Deliberate, reviewable; any legitimate change of protected source or output needs an explicit trusted-reference update; never regenerate to pass a test | The build fails on any output change; real-build tests show the clamp edit and a fairness comment refused, comment/whitespace/line-ending engine edits output-neutral |
| **I5 — independent generator** | Tracked TEST-ONLY location; provenance reviewed; no production import | `server/test/independent/` — the P8-3a spec implementation copied verbatim (blob `4af5b751…`), a full-round reference transcribed from the engine source, the generator and `vectors-v1.json` |
| **I6 — expanded known answers** | Near 1×, above 100×, the 200× clamp, every jackpot branch, goldfish consumption, world draw order, several salts and indices; independent evidence; no convenient examples; integrity ≠ regression | Public chain `kat-v1` (2,048 links, salts A/B/C), first-index selection per category (proved in a test): 29 rounds + the 16 development rounds, compared as whole records; the loader runs 9 of them (6 new) with independent record digests |
| **I7 — line endings, reproducibility** | Smallest `.gitattributes`; formatting/line endings must not silently change gameplay; two-directory reproducibility; Linux only with evidence | `.gitattributes` (`eol=lf`, protected sources and inputs); identical 59-file builds from the CRLF working tree and an LF archive copy; CRLF / comment / whitespace copies verify. **Linux not available — unverified** |
| **I8 — error contract** | `runtime-integrity-failed`; no secret-bearing data in messages | Added to `RoundScriptError` and the audit allow-list; one fixed reason code, never a path, size or digest |
| **I9 — Node 22** | Verify only if available without installation | **OPEN:** only Node 24.21.0 is installed |

**Trust boundaries (documented, not solved by a checksum):** a time-of-check / time-of-use window between hashing and Node's own read; an attacker who can rewrite both the build and the trusted manifest; code in the same process (loaded modules, JavaScript built-ins); a compromised build machine, toolchain or deployment environment. A read-only deployment image, trusted CI and a separate execution process remain separate decisions.

**Final acceptance review (2026-11-24) — residuals recorded, no code change:**

- **A-1 (medium; documentation accuracy): the in-process check verifies itself.** Only the engine bundle is verified before any of its code runs; the other 28 protected files (loader, `integrity.js`, the hash provider, every module `prepare.js` loads) are already executing when they are hashed. A deliberate post-build edit of them can disable the check: a build with `verifyBuildIntegrity` emptied plus a bundle altered for one rare round index loaded without error against the unchanged trusted manifest; the out-of-process `engine-integrity.mjs verify` refused it. M-3 is therefore addressed for unreviewed output changes (the build fails) and for an altered bundle under intact server modules — not for deliberate tampering of the deployed build, which needs out-of-process verification, a read-only image and trusted CI.
- **A-2 (low): Windows spellings.** The duplicate-instance check recognizes drive-letter and case variants only; 8.3 short names, `\\?\` and UNC spellings of a protected round module loaded a second time are not detected. It needs same-process code; a second fairness instance is still refused by class identity. The `integrity.ts` header ("no other spelling") overstates this; correcting the comment or comparing file identity changes protected output and so needs an owner-approved manifest update.
- **Info:** known answers are not authentication (a change limited to rounds they do not play passes with a rehashed manifest); a same-process `require.cache` entry at the bundle path that wraps the real bundle passes (same-process boundary); the independent reference shares the gameplay constants and formulas it transcribed from the engine, so it detects drift, not a wrong rule.

**Not claimed:** cross-platform reproducibility, Node 22 compatibility, tamper resistance against same-process or privileged attackers, owner approval of the A1 / B1 digest candidates, production activation, a live scheduler, D7, D10 / OD-11, Zod S-1, E-RISK-1 or P8-7.

## 44. P8-4b-0 — offline preparation worker (owner, 2026-11-24; P8-4b-0 only; offline development only)

**Scope and status.** After the P8-4a-1 commit `7ecfe67`, the owner authorized **P8-4b-0 only**: an offline `worker_threads` prototype that prepares RoundScripts off the main event loop. Delivered 2026-11-24; final hardening and acceptance review 2026-11-24 with the owner-approved protected-set expansion. **ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (owner, 2026-11-24; with conditions; not production, live scheduling, multiplayer integration, betting or settlement)**; committed locally as one isolated commit `feat(server): add isolated round preparation worker (P8-4b-0)` on top of `7ecfe67`, not pushed. No scheduler, live betting, network integration, settlement, cashout or production persistence; no gameplay, RTP, RNG, fairness-algorithm, frontend, route, WebSocket or dependency change. Record: `server/README.md` §16.

| Topic | State |
| --- | --- |
| Architecture | `server/src/prep/`: `prep-worker.ts` (fixed compiled entry; owns its own `OfflineRoundEnvironment`, vault, in-memory store and chain; strictly serial), `protocol.ts` (exact-key plain-data contract validated in both directions), `controller.ts` (development-only; one worker; ≤ 2 in flight; no queue, no retry, no restart). Not reachable from startup, routes or the gateway (boundary and run-time tests) |
| Trusted manifest (owner-approved expansion) | `server/src/prep` added to `PROTECTED_DIRECTORIES` / `PROTECTED_PATH` in `integrity.ts` and `engine-integrity.mjs`. Manifest **29 → 32 files**: + `server/src/prep/{controller,prep-worker,protocol}.js`, changed `server/src/round/integrity.js`, all other 28 entries and the bundle (`2d1e5bf8…`) unchanged. Candidate from a clean build, independently re-hashed against two builds; the controller and the worker each require the worker files in the manifest and check their own loaded closure |
| Secret residency | Only `prepare { requestId, saltHex }` / `shutdown` enter the worker; only canonical RoundScript bytes + internal digest (SECRET until the reveal) leave it, transferred. Seeds, keys, derivations, RNG and runtime stay in the worker. The main thread fully re-validates every script (`parseRoundScript`), zeroes the received buffer and returns a redacted script; the digest string and the worker's unreachable script object live until garbage collection |
| Failure behaviour | Fail closed: an index-consuming or unknown failure halts worker and controller; crash, exit, contract violation or `terminate()` makes every pending request INDETERMINATE and ends the controller; never retried or restarted. Low finding: a frontier read failure before a request halts the worker while the controller learns it from the next `worker-halted` refusal (nothing reserved) |
| `MemoryChainStore` | **Not durable.** Worker death loses seeds, reservations and dispositions; outcome and disposition of pending requests are UNKNOWN. No crash recovery, no durable uniqueness (P8-7), no production void policy (D10 / OD-11) |
| Selective abort | No controller operation names, voids, re-draws or retries an index, and nothing sent to the worker depends on an outcome. A caller can still leave a seen script unused or end the whole in-memory chain and start a new one — not observable in this uncommitted offline prototype; it must be closed by an in-order scheduler, public commitment before preparation, durable storage and D10 / OD-11 before any live use |
| Performance (provisional, battery-powered Windows laptop; NOT D7) | Worker start ≈ 0.7 – 1.0 s; latency p50 ≈ 22 – 34 ms, p95 ≈ 45 – 58 ms; main-loop max gap ≈ 8 – 12 ms (main-thread `parseRoundScript` p50 ≈ 2.7 ms, p95 ≈ 8.6 ms, above the 2 ms provisional slice); RSS ≈ 49 → 185 MB over 61 rounds |
| Proposed P8-4b-1 (not implemented) | Keep the message contract and the main thread's FULL independent validation; profile `parseRoundScript`, then make the same validation resumable in bounded slices (≤ 1 – 2 ms per event-loop turn) over the transferred buffer without extra copies, handing out nothing until the last slice and the digest check pass; prove byte-identical results to `parseRoundScript` (all replay pins, independent vectors, forged inputs) and measure D7 on mains power. Also mirror a worker-side halt in the controller state |
| Final acceptance (2026-11-24, independent re-verification, battery power, Node 24.21.0) | Baseline `develop` / `7ecfe67`, 22 ahead / 0 behind, 12 modified + 6 untracked, nothing staged. Server + engine typecheck and root `tsc` clean; server Vitest 23 files / 726 + 5 todo; root Vitest 102 / 2,586 (`--maxWorkers=6`); focused prep / round / boundaries 8 / 320 (16 replay pins, 45 independent records, worker tampering); clean `npm run build` passes its verification and leaves the trusted manifest byte-identical (`7fc9fd67…`); out-of-process `engine-integrity.mjs verify` passes; a second build in another directory is identical (63 / 63 files) and independently re-hashes all 32 manifest entries (no protected file unlisted); ESLint 0 problems, Prettier clean on the changed code, README and manifest; client assets 27 / 27 identical to the baseline; `git diff --check` clean. No critical or high finding |
| Known limitations (accepted, OPEN) | The worker can halt before the controller's state reflects it; `start()` has no timeout; used request ids accumulate for the controller's lifetime; a caller can still abandon an observed result or terminate the whole development-only chain; worker threads give event-loop isolation, not a security sandbox; worker and controller are OFFLINE ONLY. None is resolved by the commit |

**Open:** A-1, A-2, D7, D10 / OD-11, P8-7, C4 / OD-8, Zod S-1, E-RISK-1, A1 / B1 digest-candidate approval, Node 22, Linux reproducibility.

## 45. P8-4b-1 — hardened and bounded RoundScript verification (owner, 2026-11-24; P8-4b-1 only; offline development only)

**Scope and status.** After the P8-4b-0 commit `2994be1`, the owner authorized **P8-4b-1 only**: harden `parseRoundScript` against untrusted and hostile input, bound its cost, make the same full validation resumable in bounded slices on the main thread, and close the P8-4b-0 lifecycle gaps. Delivered and independently audited 2026-11-24. **ACCEPTED FOR OFFLINE LOCAL DEVELOPMENT ONLY (owner, 2026-11-24; not production, live scheduling, multiplayer integration, betting or settlement)**; committed locally as one isolated commit `perf(server): harden and optimize RoundScript verification (P8-4b-1)` on top of `2994be1`, not pushed. No Global Scheduler, network integration, settlement, durable storage, gameplay, RTP, RNG, fairness-algorithm, frontend, route, WebSocket or dependency change. Record: `server/README.md` §17.

| Topic | State |
| --- | --- |
| Copy first | `snapshotBytes` (canonical.ts) checks the length with the intrinsic `%TypedArray%` accessor against the cap **before** any copy or allocation, then takes ONE private copy with the intrinsic `%TypedArray%.prototype.set`; prescan, UTF-8 decoding, `JSON.parse`, the canonical check and the digest read only that copy. Closes the P8-4b-0 SharedArrayBuffer validate-then-copy race (oracle 208 / 400 and 194 / 400 divergent → 0) and the single-threaded iterator inconsistency found in the audit (P8-4b-0 kept `Uint8Array.from(bytes)`, which follows the input's own or subclass `Symbol.iterator`; regression test in `round-verification.test.ts`) |
| Byte cap | `MAX_ROUND_SCRIPT_BYTES = 196,608` (= protocol `MAX_SCRIPT_BYTES`, kept equal by a test; P8-4b-0 allowed 4 MiB). Proved from the validation rules: a skeleton with every field at its longest text bounds every acceptable script at 148,738 B; longest constructed valid script 145,584 B |
| Prescan | Rejection-only structural scan of the copy (nesting, array / object sizes, container count; bounds proved ≥ what the validators accept): refuses only inputs provably outside the canonical form. A 4 MiB hostile message is refused in ≈ 0.025 ms (P8-4b-0: ≈ 4.1 s or an out-of-memory crash) |
| Sliced verification | `RoundScriptVerification.begin(provider, bytes, digest?)` + `step(budget)` (default 512 operations): canonical check with an explicit stack, document, samples, creatures, tail, freeze and digest phases; returns `null` until the last step; at most `budget` operations per step; nothing exposed before the end; a failed or cancelled verification zeroes its copy. `parseRoundScript` = the same verification run to completion. Differential against the verbatim P8-4b-0 parser (`test/round/oracle/`, hash-checked): 0 mismatches (corpus, 3,000 random rounds, 20,000 mutants; 346,365 comparisons) |
| Controller | Every worker event (message, error, exit) goes through one serial queue in arrival order; a `prepared` result is verified in slices, yielding between them; `terminate()` or a terminal failure during a verification cancels it and rejects the request as INDETERMINATE. Worker `chain-unavailable` is reported as `worker-halted` and halts the controller; `start()` fails after 30 s (`startup-timeout`); at most chainLength + 64 request ids are retained (`request-ids-exhausted`). Protocol: `prepared.bytes` must be a plain, whole, non-shared, fixed-length buffer ≤ the cap |
| Trusted manifest (owner-approved) | Still 32 files; exactly 5 entries changed (`server/src/prep/{controller,prep-worker,protocol}.js`, `server/src/round/{canonical,round-script}.js`), bundle `2d1e5bf8…` unchanged; manifest `d1a022d7…`. A clean build's candidate is byte-identical to the tracked file |
| Delivery ≠ durability | A `prepared` result queued before a worker `error` / `exit` is still verified and resolved, then the failure is processed in the same drain. A fulfilled `prepare()` means validated content and the expected index sequence, **not** a durable disposition: the in-memory chain dies with the worker (P8-7, D10 / OD-11). Between the queued loss and its processing, `state` still reads `ready` while `prepare()` already refuses (`not-ready` / `worker-lost`). Recorded for the future scheduler |
| Performance (provisional, battery power; NOT D7) | Longest valid script (145 KB): `begin` p50 1.9 / p99 4.8 / max 6.6 ms; a 512-operation slice p50 0.17 / p99 0.95 / max 6.2 ms (GC spikes); 18 slices; digest ≤ 0.9 ms (P8-4b-0: one block p50 9.8 / max 20 ms). Worker benchmark inconclusive (GC / noise) |
| Final acceptance (2026-11-24, AC power, Node 24.21.0) | Baseline `develop` / `2994be1`, nothing staged. Root Vitest 102 / 2,586 (`--maxWorkers=6`, default timeouts); server Vitest 26 / 776 + 5 todo; server + engine + build + root `tsc` clean; ESLint 0 problems on `server/`; Prettier clean on the changed files; `git diff --check` clean; clean `npm run build` verifies and its candidate equals the tracked manifest. No critical or high finding |

**Open:** D7 (**NOT VERIFIED**), A-1, A-2, D10 / OD-11, P8-7, C4 / OD-8, Zod S-1, E-RISK-1, A1 / B1 digest-candidate approval, Node 22, Linux reproducibility. The Global Scheduler is not authorized.

## 46. P8-4b-2 — offline deterministic Global Round Scheduler (owner, 2026-11-25; P8-4b-2 only; offline development only)

**Scope and status.** After the P8-4b-1 commit `db8ce66` and the read-only scheduler readiness review, the owner authorized **P8-4b-2 only** under decisions SD-1 … SD-10. Implemented 2026-11-25; the independent acceptance audit (2026-11-25) concluded **ACCEPT ONLY AFTER SPECIFIC CORRECTIONS**; the owner authorized the corrections. Status: **IMPLEMENTED, SECURITY CORRECTIONS APPLIED, BUT NOT YET FINALLY ACCEPTED OR COMMITTED** (uncommitted, awaiting owner approval; not production-ready). Offline, development-only, play money; no reveal protocol (P8-4b-3), network, betting, cashout, settlement, durable storage, gameplay, RTP, RNG, fairness-algorithm, frontend, route, WebSocket, worker-protocol or dependency change. Record: `server/README.md` §18.

| Decision | Implementation |
| --- | --- |
| SD-1 offline only | `server/src/scheduler/` (8 modules); unreachable from startup, routes, gateway, operations and the frontend (source and compiled-runtime tests); no timer or loop; production `NODE_ENV` refused |
| SD-2 protected | `server/src/scheduler` added to `PROTECTED_DIRECTORIES` / `PROTECTED_PATH`; manifest 32 → 40 files (+ 8 scheduler files, changed `server/src/round/integrity.js`; the other 31 entries and bundle `2d1e5bf8…` unchanged; `3c4fc346…`) |
| SD-3 timeline | 300 / 84 / 144 / 360 / 132 ticks, zero gap, recomputed by a test from `domain/tuning.ts` and `ticksFor`; bigint instants `epoch + floor(k · 10⁹ / 60)` |
| SD-4 look-ahead | active + held / admitted + requested ≤ 2 (checked every tick); controller `maxInFlight: 1` |
| SD-5 admission | round n + 1 requested at round n's opening tick S, held before S + 240 (inside the fixed betting window, never at round n's secret end), else halt after round n |
| SD-6 worker loss | the admitted active round finishes with reveal `unavailable`, then halt; held / admitted next scripts are discarded unopened; never restarted or retried |
| SD-7 reveal | deferred to P8-4b-3 (`round.ended` reports `deferred` / `unavailable` only) |
| SD-8 round ids | SHA-256(`"AQUADIVE\|scheduler\|round-id\|v1"` ‖ 0x00 ‖ chainId ‖ u64be(index) ‖ u64be(round)); fixed-length, injective encoding |
| SD-9 side channel | recorded, not mitigated: preparation and main-thread verification of round n + 1 during round n's betting window take longer for a longer secret dive (delivery timing, main-loop jitter, near-miss correlation). No public or network activation before mitigation |
| SD-10 exhaustion | no request past the chain's length; halt after its last round; no rotation |

**Secret boundary.** A prepared script is sealed on receipt (public metadata only) and opened once, at its round's opening tick, by a tick-gated disclosure cursor that keeps only outcome, exit tick, crash point, jackpot, chests, the multiplier series and goldfish ticks, accepts only the next tick and releases everything at the end. Events and snapshots carry only facts public at their tick (crash point at the crash tick, never for a floor round; jackpot at impact; chests when the pick window closes; no world stream, OD-5). Defense in depth, not protection against in-process code (A-1).

**Evidence.** The public vector chain (salts A and B) through the real worker equals an independent reference model fed by the in-process environment's facts and the independent spec implementation's vectors (`vectors-v1.json`); 10,000 synthetic rounds equal the reference model with exact integer boundaries; every-tick and jittered polling give identical logs. Provisional performance (AC power, NOT D7): 200 rounds — poll p99 0.06 ms, delivery p50 5 ms / max 25 ms against a 4 s admission margin, main-thread heap flat at ≈ 9 – 15 MB.

**Security corrections (2026-11-25, owner-authorized after the acceptance audit).**

| Finding | Correction | Evidence (compiled CommonJS) |
| --- | --- | --- |
| H-1 source substitution (critical): `create()` re-read `options.source` after verifying it; a getter / Proxy substituted a forged source (forged chain, crash points 99.99× and 1.00× played) | options read exactly once (one `ownKeys`, one descriptor per key; Proxies and accessors refused); `nowNs` captured once; only the verified references are used afterwards; no new source or outcome interface | before: getter, Proxy-`get` and Proxy-descriptor variants played the forged rounds; after: 8 hostile variants refused with fixed codes, no substitute ever read, the legitimate path plays the approved chain (round 1 = independent vector) and the one-time claim holds |
| M-1 discoverable `Symbol("SealedRound.open")` and exported `openSealedRound` | opener closure from the class's static block in a module-private binding, handed out once (`claimSealedRoundOpener`) and claimed by `disclosure.ts` as it loads; private-brand check | no symbol on the class or seals, no opener export, every later claim refused, no reachable function returns the script; a fresh module instance (cache deleted) cannot open the original seals. Not isolation from privileged same-process code (A-1) |
| L-1 backwards / negative readings silently ignored; a throwing clock's message leaked | every reading checked before use (throw, non-bigint, negative, backwards, tick overflow) → immediate halt `clock-failed` at the last processed tick; fixed-code error; nothing of that reading processed | 10 cases at start and with round 1 active and round 2 held: halt at 0 / 300, held seal discarded, nothing revives with a restored clock |
| L-2 an error inside an asynchronous delivery → unhandled rejection, seal dropped undiscarded | one fail-closed guard per step and source result (`clock-failed` / `internal-error`; the latter terminates the source); queued seals discarded; pending effects of the interrupted step dropped; late results discarded; source-side backstop for a throwing listener | clock failure during a delivery, stop / close / termination with a request pending, a throwing listener, internal errors in a delivery and a poll (patched core): 0 unhandled rejections, residency 0, no event after the halt, sanitized errors |

New halt reasons `clock-failed` and `internal-error` (event schema unchanged otherwise; existing logs and the pinned vector-chain digests are unchanged). Trusted manifest: still exactly 40 files; 5 entries changed (`core.js`, `disclosure.js`, `scheduler.js`, `sealed.js`, `source.js`); `events.js`, the bundle (`2d1e5bf8…`), fairness, prep and round entries unchanged; `3c4fc346…` → `421ca5ed…` (two independent builds and `npm run build` identical, 71 files).

**R-1 source-authenticity remediation (2026-11-25, owner-authorized: R-1 only; on `5d90e5f`; REMEDIATED FOR OFFLINE DEVELOPMENT in the R-1 / R-1b checkpoint below — its own candidate `24d3b8df…` was never approved and is superseded).**

*Vulnerability.* The scheduler trusted the identity of objects it reached through ordinary, mutable JavaScript: the unfrozen `PrepWorkerRoundSource.prototype.claim` handed the scheduler's listener to whoever replaced it, and the delivery path (seal → deliver → open → content) called through writable CommonJS export properties and unfrozen classes and prototypes. Reproduced on the compiled `5d90e5f` build: same-process code running after the scheduler loaded replaced `claim`, captured the listener and delivered seals made with the exported `sealRoundScript` on the legitimate chain id; rounds 1 and 2 played the chosen **77.77×** (legitimate: 1.4537× / 1.6370×). The same root cause gave 16 further vectors, each also playing 77.77×: `claim` installed by `defineProperty` or by replacing the prototype's prototype, the `sealRoundScript` export, `SealedRound.seal`, `RoundDisclosure.open` and its export, `SchedulerCore.prototype.deliver` and its export, `RoundScript.prototype.secretContent`, `PrepWorkerController.prototype.prepare`, `.start` and its export, `RoundScriptVerification.prototype.step` and its export, the `isApprovedSource` export with a forged source, and the built-in `WeakSet.prototype.has` with a forged source.

*Correction (`server/src/scheduler` only; no other module changed).*

| Defense | What it closes |
| --- | --- |
| No public `claim`: a source is bound through a module-private binder (class static block), handed out once per module instance by `claimSourceBinder()` and claimed by `scheduler.ts` as it loads; binding refuses anything but a private-field-branded source, a bound source or one not `ready` | listener capture; pre-claimed sources (nobody else can bind, so a source can no longer be pre-claimed to use up the process's scheduler) |
| Source-authenticated seals: a private `#origin` field set only by the sealing capability `claimSourceSealing()` (once per module instance, claimed by `source.ts` as it loads); the driver admits a prepared result only if `owns(seal)` (an unopened seal made by its own source for itself); otherwise it discards the seal unopened and halts as a source contract violation (source terminated). `sealRoundScript` remains for TEST seals (pure core), which the driver never admits | forged or foreign seal injection on the legitimate chain id |
| The eight modules freeze their classes, prototypes and CommonJS exports objects as they load | replacement or interception of `seal`, `deliver`, `open`, the event log, `isApprovedSource`, `verifySchedulerBuild`, timeline constants (`Symbol.hasInstance` included) |
| External references the scheduler calls are bound once at load: the controller's `start` / `prepare` / `state` / `close` / `terminate`, `RoundScript.prototype.secretContent`, the integrity functions and protected-file lists, the public vector salts and the salt hash, the fairness hash helpers, `isProxy` | later replacement of those modules' exports or prototype methods at the scheduler's consumption points; a forged controller is refused by the bound `state` getter's private brand |
| `isApprovedSource` is a private-field brand check (no WeakSet) | forged sources, even with `WeakSet.prototype.has` patched |
| A non-configurable, process-wide record (`process[Symbol.for("aquadive.offline-global-round-scheduler.v1")]`) next to the module-local flag | a second scheduler from a fresh module copy (module cache deleted), in either order (A-2 for the scheduler) |

No game, RNG, fairness, RoundScript encoding or verification, timeline, event format, halt reason or worker change; the H-1, M-1, L-1 and L-2 corrections are unchanged. The disclosure cursor's approved imports gain `round/round-script` (the bound accessor).

*Evidence (compiled CommonJS).* The same 19 runs (the 17 vectors, an unattacked control and a non-outcome `verifySchedulerBuild` export replacement) repeated on the corrected build: 13 vectors no longer play a chosen outcome (the replacement is refused with a `TypeError`, or the scheduler never reaches the replaced method; rounds 1 and 2 = the independent vectors), the 2 forged-source vectors (export and `WeakSet`) are refused `source-not-approved`, and the 2 `RoundScriptVerification` vectors **still play 77.77×** (R-1b below). Mutation check: removing any single defense (core freeze, disclosure freeze, bound `secretContent`, bound `prepare`, the `owns` check, the process record) makes its attack succeed again, so every committed test is load-bearing. New committed regressions (`scheduler-worker.test.ts`, probe scenarios `r1`, `r1-preload`, `r1-cache`, `foreign`; `core.test.ts`; `isolation.test.ts`): 18 refused vectors, a delivered test seal and a seal of another origin (patched builds: never admitted, `source-contract-violation`, source closed), a binder / sealing capability / opener claimed before the scheduler loads (the scheduler then cannot load: fail closed), module cache deletion after and before `create` (second scheduler refused), a pre-set process record (refused, fail closed), the throwing-listener backstop through a pre-claimed binder, and the frozen surfaces.

*Validation (2026-11-25, Node 24.21.0).* Server suite — in a clean-install copy of the working tree with the CANDIDATE manifest, because the trusted manifest no longer matches the changed files — 29 files / 900 passed + 6 todo, 0 failed (was 871 + 5). Pinned vector-chain digests A `0218d4a2…` / B `816b3408…`, the fairness known-answer vectors and the independent replay tests unchanged. Root suite 102 / 2,586 (`--maxWorkers=6`); `tsc` root, server and engine clean; ESLint 0; Prettier clean on changed code; `git diff --check` clean; the compiled startup loads no scheduler module.

*Trusted manifest.* Candidate `24d3b8df…` (exactly 40 files, same membership and order; 8 entries changed — all `server/src/scheduler/*.js`; the bundle `2d1e5bf8…` and the 31 fairness, prep and round entries unchanged). Two independent builds give byte-identical candidates; every size and SHA-256 recomputed independently with `node:crypto`. `npm run build` against the trusted `421ca5ed…` refuses the corrected build and names exactly the eight files; no script writes the manifest (hash unchanged before / after). Under the candidate, the reverted vulnerable files are refused (run time `integrity-failed: size-mismatch`, or the module fails to load; CLI refuses all eight). At the time, the trusted manifest remained the VULNERABLE `5d90e5f` build and the corrected working tree failed `npm run build` and the compiled server tests (fail closed). This candidate was never installed; it is superseded by `d2704520…` (R-1 / R-1b checkpoint below).

*Remaining limits (impossible in process).* Code that runs BEFORE the scheduler modules load, or rewrites shared built-ins (`Object`, `Reflect`, `Function.prototype`, `Promise`, `WeakSet`, `globalThis`, `process`), the module loader (`require.cache` injection of a fake module, loader hooks), the inspector or a patched build defeats any in-process check (A-1); a capability claimed before the scheduler loads can only prevent it (fail closed). R-1b (below) was found in this remediation's review. Offline development acceptance only; no production security readiness.

**R-1b verifier-path remediation (2026-11-25, owner-authorized: `server/src/prep`, `server/src/round`, the R-1 scheduler files and their tests, security docs and integrity tests; on `5d90e5f`; REMEDIATED FOR OFFLINE DEVELOPMENT in the R-1 / R-1b checkpoint below).**

*Root causes.* (1) TypeScript's CommonJS emit makes every import a live `module_1.name` lookup at call time, and every exported constant a live `exports.NAME` lookup even inside its own module; (2) `server/src/prep` and `server/src/round` froze no exports, classes or prototypes; (3) the R-1 correction bound the controller's methods at the scheduler's consumption point, but not the references the controller and the verifier use internally; (4) `PrepWorkerController.start` created its worker without an `env`, so the worker inherited `process.env` as it was at start — including a `NODE_OPTIONS` set at run time, which Node applies inside the worker before its entry.

*Before (compiled R-1 build, attacker running after load, no built-in patched).* Each vector made the source seal a forged script as its own; rounds 1 and 2 played the chosen **77.77×** (legitimate 1.4537× / 1.6370×):

| Vector | Replacement |
| --- | --- |
| verification-step, verification-export (reported) | `RoundScriptVerification.prototype.step`; the `RoundScriptVerification` export |
| verification-begin | the static `RoundScriptVerification.begin` (verifies forged bytes with their digest) |
| canonical-check, canonical-value, decode-utf8 | canonical.ts's `CanonicalCheck` export, its prototype's `value` getter, its `decodeUtf8` export — the document is parsed from forged text while the digest is computed over the worker's real bytes, so the digest check passes |
| parse-message | protocol.ts's `parseWorkerMessage` (a `prepared` message with forged bytes and digest) |
| worker-entry | the controller's `PREP_WORKER_ENTRY` export (read by `start` as `exports.PREP_WORKER_ENTRY`): the worker thread runs a chosen file |
| worker-class | `require("node:worker_threads").Worker` (a writable built-in MODULE export) |
| node-options | `process.env.NODE_OPTIONS = "--require …"`: attacker code ran inside the preparation worker |

The worker's own closure check ignores modules outside the build root, so a preload or substitute entry there is not refused. A replaced `integrity.verifyBuildIntegrity` export was also reached by the controller (not an outcome by itself).

*Correction (no game, RNG, fairness, RoundScript encoding, verification rule, worker protocol or worker change; no `src/fairness` change).*

| Defense | Module | What it closes |
| --- | --- | --- |
| Every import bound once at load; CanonicalCheck's static `parse`, `step` and the `operations` / `value` getters called through bound references (`Reflect.apply`) | `round/round-script.ts` | replaced canonical exports, `CanonicalCheck` methods or getters, errors, engine-types |
| Imports bound at load (fairness bridge `sha256` / `bytesToHex`, errors); digest domain from a module-private constant | `round/canonical.ts` | replaced fairness-bridge or errors exports; a replaced `ROUND_SCRIPT_DIGEST_DOMAIN` export |
| `join`, `Worker`, crypto factory, integrity checks, protected-file lists, protocol parsers / constants / error class, `RoundScriptVerification.begin` / `step` / `cancel` bound at load and called through those references | `prep/controller.ts` | every replacement on the controller's path after load |
| Worker entry = module-private constant (`PREP_WORKER_ENTRY` only reports it) | `prep/controller.ts` | a chosen worker file |
| Explicit worker `env` = `{ NODE_ENV }` only | `prep/controller.ts` | `NODE_OPTIONS` (and any other inherited variable) reaching the worker |
| Classes, prototypes and CommonJS exports frozen as the module loads (`RoundScript`, `RoundScriptVerification`, `CanonicalCheck`, `PrepWorkerController`; protocol exports) | all four | the same replacements for every other consumer; constants read as `exports.NAME` |

*After (same build process, compiled CommonJS).* All 29 runs of the `r1` scenario — the 17 original R-1 vectors (two of them the reported R-1b ones), 3 further R-1 variants (`seal-hasinstance`, `event-log`, `verify-export`), the 8 new R-1b vectors and the reachability check — play the legitimate outcomes with 0 unhandled rejections: 25 replacements are refused (`TypeError`), the patched-`WeakSet` forged source is refused `source-not-approved`, and `Worker`, `NODE_OPTIONS` and the integrity export can be installed but are never reached (no code ran inside the worker). The original standalone R-1 harness (17 vectors + 2 controls) agrees. The controller alone (`prep-probe.cjs r1b`, no scheduler): every replacement is refused or never reached and rounds 1 and 2 equal the independent vectors with unchanged digests (before: every replacement reached; `worker-entry` chose the worker file; the preload ran in the worker).

*Each layer on its own.* `r1-unfrozen` installs, before any module loads, an `Object.freeze` that skips classes, prototypes and exports: all 15 bound consumption points are then replaced and never reached (bindings alone). Mutation matrix on the corrected build (rehashed manifests, so only in-process layers are under test): 8 freeze-removed mutants — the binding alone still blocks, the committed `r1` tests fail (the replacement is no longer refused); 8 binding-removed mutants — the freeze alone still blocks, the committed `r1-unfrozen` tests fail (77.77× played); 8 both-removed mutants and the 2 single-layer mutants (unbound `Worker`, inherited `env`) re-open 77.77×. **26 / 26 mutants killed by the committed tests.**

*Validation (2026-11-25, Node 24.21.0).* Server suite — in a clean-install copy of the working tree with the CANDIDATE manifest (the trusted manifest no longer matches the 12 changed files) — 29 files / 943 passed + 5 todo, 0 failed (was 900 + 6 todo: 43 new tests, the R-1b `it.todo` replaced). In the working tree against the trusted `421ca5ed…` the compiled tests fail closed as expected: 5 files / 120 failed + 86 skipped, every failure an integrity refusal (`size-mismatch` / `runtime-integrity-failed`). Pinned vector-chain digests A `0218d4a2…` / B `816b3408…`, the 16 replay pins, the independent vectors and the fairness known-answer tests unchanged. Root suite 102 / 2,586 (`--maxWorkers=6`); `tsc` root, server and engine clean; ESLint 0 on `server/`; Prettier clean on changed code and `server/README.md` (the five docs/ files were already Prettier-dirty at HEAD); `git diff --check` clean; client build 27 / 27 public files identical; the compiled application startup loads no prep, round or scheduler module.

*Trusted manifest.* Candidate **`d2704520d93db43b48bdef324c5be9567f610e40536c833e656ce6533633c625`**: exactly 40 files, same membership and order as `421ca5ed…`; vs `421ca5ed…` 12 entries changed (the 8 `server/src/scheduler/*.js`, `prep/controller.js`, `prep/protocol.js`, `round/canonical.js`, `round/round-script.js`); vs the R-1 candidate `24d3b8df…` 6 (the 4 R-1b files, `scheduler.js` and `source.js` comments); bundle `2d1e5bf8…` and the fairness entries unchanged. Two independent builds and `npm run build` byte-identical (71 files; `npm run build` itself fails its trusted-manifest verify, names exactly the 12 files and removes the bundle — fail closed); every size and SHA-256 recomputed independently with `sha256sum` / `stat` (0 / 40 mismatches); membership equals every compiled file in the protected locations. Under the candidate: the corrected build is accepted (source start and scheduler create); the `5d90e5f` build (which reproduces `421ca5ed…` byte for byte), the R-1 build and a build with only the old `round-script.js` are refused (`integrity-failed: size-mismatch`). An intermediate candidate `70b37720…` (before a Prettier line break changed the compiled `round-script.js`) is superseded. Owner-approved and installed as the trusted manifest in the R-1 / R-1b checkpoint below.

*Remaining limits (impossible in process; NOT fixed).* A patch of a SHARED BUILT-IN still forges results — demonstrated on the corrected build: rewriting `EventEmitter.prototype.emit` to replace the worker's `prepared` message plays 77.77× (likewise `Promise.prototype.then`, `MessagePort`, typed arrays, `JSON`, `TextDecoder`, `Reflect`, `Object.freeze` itself before load). Also: code that runs before these modules load, module loader hooks, the inspector, a patched build (A-1). Exported constants that bound only limits (`MAX_ROUND_SCRIPT_BYTES`, shape limits, `PREP_START_TIMEOUT_MS`, `REQUEST_ID_SLACK`) rely on the frozen exports alone. `src/fairness` internals are not bound (out of scope): they can perturb main-thread digests (fail closed) or random-chain salts (no chosen outcome without the secret chain). The worker-side closure check ignores files outside the build root. Closing the built-in class needs process isolation of the scheduler from untrusted code.

**R-1 / R-1b offline-development checkpoint (2026-11-25, owner-authorized: final verification, installation of the verified candidate as the trusted manifest, status documentation).** Baseline `develop` / `5d90e5f` (= `origin/develop`) with the 26 R-1 / R-1b files, nothing staged, diff hash unchanged from the R-1b review. Re-verified independently before installation: two clean-install builds of the working tree are byte-identical (71 files) and both give exactly **`d2704520d93db43b48bdef324c5be9567f610e40536c833e656ce6533633c625`** (40 files; every size and SHA-256 recomputed by separate code, 0 mismatches, no unlisted protected file; 12 entries changed vs `421ca5ed…`, bundle `2d1e5bf8…` unchanged); the `5d90e5f` build reproduces `421ca5ed…` and is refused by `d2704520…` (12 changed paths); the corrected builds are accepted. `server/integrity/engine-manifest.json` = `d2704520…` (no other source change). **R-1 and R-1b are REMEDIATED FOR OFFLINE DEVELOPMENT.** This is not production security readiness: P8-4b-2 is **not production-ready**, and every remaining limit above (shared built-ins, pre-load code, loader hooks, the inspector, A-1) stays open.

*Approved direction, NOT implemented.* The owner approved process isolation as the direction for the shared-built-in limit: an authority process that holds the scheduler, controller, preparation worker, disclosure and verification and owns the clock, with only tick-public events crossing a pull-based IPC (Stage 1 — Isolated Authority Host, offline development; a separate OS user before any network activation). Stage 1 needed its own authorization; it was authorized on 2026-11-26 and is implemented for offline development (§47; accepted for offline local development only, 2026-11-27). The R-1 / R-1b in-process defenses stay as defense in depth.

**Open:** the shared-built-in limit (process isolation: approved direction, not implemented), SD-9 / F-6 mitigation, F-1 / F-2 / F-4 (as defined in the 2026-11-25 acceptance audit), D7 (**NOT VERIFIED**), A-1, A-2, D10 / OD-11, P8-7, C4 / OD-8, Zod S-1, E-RISK-1, A1 / B1 digest-candidate approval, OD-5, OD-9, Node 22, Linux reproducibility; audit residuals not addressed by the corrections: outcome-latency correlation (SD-9), a second scheduler via module-cache deletion (A-2; closed for the scheduler by the R-1 process record), `residency()` arrival timing (offline diagnostics), `checkHealth` losses applied at the last processed tick, `node:` built-ins under a rehashed manifest. P8-4b-3 is not authorized.

## 47. Stage 1 — Isolated Authority Host (owner, 2026-11-26; Stage 1 only; offline development only)

**Authorization.** The owner authorized Stage 1 — Isolated Authority Host for OFFLINE LOCAL DEVELOPMENT ONLY on the approved baseline `e403f35d5fe9568fea42ac3d88159cf6694390b4` (R-1 / R-1b checkpoint, pushed): move the offline Global Round Scheduler and its trusted preparation pipeline into a dedicated Node.js child process; a minimal `server/src/authority/`, a strictly validated IPC protocol, a development-only launcher and relay, integration of the existing scheduler and preparation worker without changing their deterministic behaviour, integrity protection of the new modules, tests and directly relevant documentation. Not authorized: frontend, RNG, fairness, gameplay or economy changes; betting, cashout, settlement or persistence; new dependencies; production, multiplayer or live WebSocket activation; P8-4b-3; installing the candidate manifest; commit or push. (Later owner decisions: installation of the verified candidate as the trusted manifest, 2026-11-26; final acceptance for offline local development only and exactly one local checkpoint commit, not pushed, 2026-11-27.)

**Status.** **IMPLEMENTED; ACCEPTED WITH CONDITIONS — OFFLINE LOCAL DEVELOPMENT ONLY** (owner, 2026-11-27; trusted 44-file manifest `b44264d2…` installed and verified; one local checkpoint commit authorized, not pushed). Not production-ready; play money only. Stage 2 and P8-4b-3 are not authorized. Design and evidence: `server/README.md` §19.

*Historical record: the Status, Integrity, Validation and Open paragraphs of this section describe Stage 1 as of 2026-11-27. Since 2026-11-30, P8-4b-3 is accepted for offline local development and the installed trusted manifest is `072e17a6…`, which replaced `b44264d2…` (§48). Stage 2 is still not authorized.*

**Architecture.** The Authority is a child process started by `AuthorityRelay.launch()` (`launcher.ts`, application side) from the fixed compiled entry `authority-main.js`, with fixed Node flags (`--permission`, a read grant on the server package root only, `--allow-worker`, `--disable-sigusr1`, `--disallow-code-generation-from-strings`, `--no-addons`), an environment holding `NODE_ENV` only, no inherited standard streams and two one-way pipes (fd 3 commands, fd 4 replies). Inside it, `host.ts` owns the one `GlobalRoundScheduler`, its `PrepWorkerRoundSource` (and so the preparation worker, the controller's verification, the seals, the disclosure cursor and the in-memory chain) and the clock (`process.hrtime`, or the TEST-ONLY `replay` pacing for the public vector chain). The application process loads only `launcher.js` and `protocol.js`. Requirement mapping:

| Requirement                                          | Implementation                                                                                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Authority owns scheduler and monotonic clock       | `host.ts`: scheduler, source, `createMonotonicClock()` loop; no command reads or moves a clock                                                        |
| 2 Preparation worker inside the Authority            | the unchanged `PrepWorkerRoundSource.start` runs in the child; `--allow-worker`                                                                        |
| 3 Secrets and prepared bytes never leave             | no command or reply field can carry them (schemas); captured-stream scan for links, seed, salts                                                       |
| 4 Only tick-public information                       | replies = public snapshot, public events (tick ≤ reply tick), public log digest, chain id                                                              |
| 5 Strict, bounded inbound validation                 | canonical JSON, fixed keys, 1,024-byte frames, header-time length refusal                                                                              |
| 6 Bounded, sequence-numbered retrieval               | `events(after, limit ≤ 256)`; relay continuity, tick and digest checks; `events-unavailable`                                                           |
| 7 Malformed / unauthorized commands                  | malformed frame fatal; unknown op, bad arguments, non-increasing id, wrong state rejected; > 8 rejections fatal                                        |
| 8 Fail closed on process loss / IPC failure          | Authority: halt, terminate worker, exit 66 / 67 / 68 / 70; relay: kill, `failed` / `lost`                                                              |
| 9 No automatic restart                               | no relaunch path; second `launch()` per process refused                                                                                                 |
| 10 R-1 / R-1b kept                                   | scheduler, source, controller, round modules unchanged (compiled bytes identical)                                                                      |

**Integrity.** Owner-approved expansion: `server/src/authority` protected (`integrity.ts`, `engine-integrity.mjs`). Candidate `b44264d28a3642047d68e0c7a4012825741163658a204685c0a0b1902e93c88a` (44 files: + 4 authority entries, changed `round/integrity.js`; bundle `2d1e5bf8…` and 39 entries unchanged), generated from two independent clean-install builds and independently re-hashed (§47 validation). Installed as the trusted manifest (owner-approved, 2026-11-26) and verified (`npm run integrity:verify`; file SHA-256 exactly `b44264d2…`, 2026-11-27); no further regeneration authorized.

**Validation (2026-11-26, Node 24.21.0).** Server suite in a clean-install copy of the working tree with the CANDIDATE manifest: 32 files / 986 passed + 5 todo, 0 failed (was 29 / 943 + 5 at `e403f35`; 3 new files, 43 new tests). In the working tree against the still-trusted `d2704520…` the compiled tests fail closed as expected: 6 files / 140 failed + 86 skipped, every failure an integrity refusal (`unexpected-file` for the four Authority files, the Authority exiting 65, manifest size 40 ≠ 44). Root Vitest 102 / 2,586 (`--maxWorkers=6`, 242 s, on battery); `tsc` root, server and engine clean; ESLint 0 on `server/{src,test,scripts,engine}`; Prettier clean on every changed file and `server/README.md`; `git diff --check` clean. Two independent clean-install builds byte-identical (75 files), both giving exactly candidate `b44264d2…`; every size and SHA-256 recomputed with `sha256sum` / `stat` (0 / 44 mismatches; membership = every protected file of the build); against the `e403f35` build the only differences are the new `server/src/authority/` and `round/integrity.js` (scheduler, prep, round, fairness and the bundle byte-identical); the `e403f35` build is refused under the candidate. Pinned vector digests A `0218d4a2…` / B `816b3408…` unchanged, in process and through the Authority. No root `src/` file changed (client build inputs unchanged). **Final acceptance gates (owner-accepted 2026-11-27):** with the installed trusted manifest, server Vitest 32 files / 986 passed + 5 todo, 0 failed; root Vitest 102 files / 2,586 passed, 0 failed; ESLint scoped to the 15 Stage 1 code files 0 errors / 0 warnings; the full-project `eslint .` run was stopped after about 30 minutes and has NO result (no full-project lint pass is claimed; its run time is a separate maintenance item, not a production-readiness approval); `npm run integrity:verify` OK; deterministic A / B replay unchanged.

**Limits (same OS user; documented, not addressed).** The Authority shares the application's OS user: code controlling the application can kill it (fail closed), launch its own look-alike, alter the build, manifest or Node executable before a launch (A-1), read process memory with same-user OS debugging APIs, or have code run at launch before the self-check refuses it. The relay can misreport events within its own process. Stage 1 establishes a separate JavaScript runtime only: application-side built-in, module, inspector and environment patches cannot reach the Authority's scheduler, worker or secrets through the IPC interface. A separate OS user (or container / host) under a supervisor the application cannot control is required before any network activation (Stage 2, not authorized). SD-9 unchanged (now also visible as IPC reply timing).

**Open:** Stage 2 (separate OS user / supervisor), SD-9 / F-6, F-1 / F-2 / F-4, D7 (**NOT VERIFIED**), A-1, A-2, D10 / OD-11, P8-7, C4 / OD-8, Zod S-1, E-RISK-1, Node 22 (the Authority needs `--permission`: Node ≥ 22.13), Linux reproducibility and Linux `_debugProcess` behaviour (verified on Windows only). P8-4b-3 is not authorized.

---

## 48. P8-4b-3 secure round reveal (offline development only, 2026-11-28 to 2026-11-30)

_Historical record: this section describes P8-4b-3 as accepted on 2026-11-30. Since P8-4c-1 Stage B (2026-11-30), the installed trusted manifest is `884e102b…` (46 files), which replaced `072e17a6…` (§49)._ _Git checkpoint (recorded 2026-12-01): P8-4b-3 was committed as `31a5fcd` on 2026-11-30 and pushed to `origin/develop`. Since P8-4c-2 Stage B (2026-12-01; uncommitted at acceptance, then committed as `32c13b4` and pushed, §51.1) the installed trusted manifest is `02e0be24…` (§50)._

The owner ratified RV-1 through RV-16 on baseline `9586441`. This Phase 8 exception covers local, play-money development and candidate verification. The isolated Authority owns the disclosure clock.

**Status (2026-11-30).** **Stage A, Stage A.1 and Stage B: ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY.** Trusted 44-file manifest `072e17a66629a9e8c7587ed1d8200e9f304d5be88a32de578fcd2855a3e802d1` installed in Stage B; it replaces the Stage 1 manifest `b44264d2…` (§47). Not production-ready; play money only; no network activation. At acceptance the work was uncommitted on `9586441`; a Git checkpoint needs separate owner authorization. The table below records the contract as ratified; where it says Stage B needs separate authorization, that authorization was given on 2026-11-30.

| Decisions | Contract |
|---|---|
| RV-1, RV-2, RV-13 | Authority IPC v2 adds the read-only `reveal(round)` operation. A v1 frame is fatal. Successful reads and argument rejections follow the v2 schemas. |
| RV-3, RV-4, RV-14 | At public tick E, a played round ending with `reveal: "deferred"` schedules its reveal before preparation of round n+2. A verified record held before E+60 becomes readable at E+60. Event history keeps the original end event and A/B digests. |
| RV-5, RV-6, RV-16 | Failed verification ends play immediately with `reveal-failed`. Missing E+60 stops admission with `reveal-deadline-missed` and the active round may finish. A late record for the missed round is discarded. Unexpected records fail closed. A late reveal *failure* for the missed round is still terminal and may interrupt the active round (F-3 below). |
| RV-7 | The Authority retains the latest 1,024 released records. A lookup older than this window returns `expired` with a null record. |
| RV-8, RV-12 | The worker vault uses its preparation-time completed disposition. Disclosure allows reconstruction of the ended round's world stream. Live use requires a separate final-disposition decision under D10/OD-11. |
| RV-10, RV-11 | The worker handles one `reveal-next` at a time in consecutive index order. The controller validates the record's shape, the next consecutive index and the chain id, chain length and `fv`. The source checks the index and chain metadata again, and it alone checks the expected salt and the SHA-256 link to the prior verified seed (the chain id for round 1) before delivery. |
| RV-9, RV-15 | Stage A generates two 44-entry candidates. Installation and the matching E0 manifest hash update require separate Stage B authorization. The Classic bundle, module inventory and protected-path count retain their existing pins. |

**Owner-approved RV-11 sparse-lookup clarification.** A reader can begin at any retained, released round, including after its predecessors expire. The relay checks the record against the start commitment and metadata for its own chain. It checks the expected salt and the immediate previous link, then hashes to the nearest independently verified earlier seed it retains, or to the original commitment. A previously verified round must return the same seed. Each anchor comes from a successful local proof. A lookup sends only a read to the Authority. The worker's consecutive disclosure rule still applies.

**Stage A.1 reveal corrections (owner, 2026-11-30; offline development only).**

- **F-1, fixed.** One worker loss can reject both a pending reveal and a pending preparation. The core now records it as exactly one `source.failed` event. A loss that follows a preparation failure, and a contract violation that follows a loss, are still recorded and applied. The pinned A/B event histories contain no loss and are not affected.
- **F-3, behaviour retained (fail closed).** A missed release deadline lets the active round finish. If the reveal of the missed round then **fails** (a worker refusal or a record that does not verify), the failure is terminal: the scheduler halts at once with `reveal-failed` and **may interrupt the active round**. The interrupted round has no `round.ended` event and is never revealed. A late *successful* record is discarded and interrupts nothing (RV-16). No protection is relaxed.
- **Mutation M02 is equivalent.** Removing the `deferred` test before a reveal is scheduled changes no behaviour: a round whose reveal is not `deferred` ends only after reveals have stopped, and the scheduling step refuses in that state. No test can distinguish the two.
- **Mutation M24, expected behaviour.** The worker refuses an index it has not prepared with `reveal-failed` / `not-prepared` (no reason) and halts revealing. Without that guard the vault still refuses the index (`chain-unavailable` / `round-not-prepared`), so the guard is a second layer; a test pins the worker's own code.

**Stage B installation and acceptance (owner, 2026-11-30).** The candidate `072e17a6…` was reproduced from the working tree and from an isolated copy, installed as `server/integrity/engine-manifest.json` and verified (`npm run integrity:verify`). Against `b44264d2…`: the same 44 paths, schema and algorithm; `bytes` and `sha256` changed for nine entries (`server/src/authority/{host,launcher,protocol}.js`, `server/src/prep/{controller,prep-worker,protocol}.js`, `server/src/scheduler/{core,scheduler,source}.js`); the engine bundle `2d1e5bf8…` unchanged. The E0 pin `MANIFEST_SHA256` was updated with it (RV-15). Verification (Windows 11, Node 24.21.0, battery): server Vitest 39 files, 1,055 passed + 5 todo, 0 failed; root Vitest 107 files, 2,693 passed, 0 failed with `--maxWorkers=6` and default timeouts (the root totals include uncommitted client diagnostic tests that are not part of P8-4b-3); the default-worker root run had 2,691 passed and 2 timeouts (QA follow-up QA-1, docs/14); `tsc` server, engine, server build and root clean; ESLint on the 37 changed or new code files clean; Prettier and `git diff --check` clean on the checked files; vectors A `0218d4a2…` / B `816b3408…` unchanged. Not run: Linux, Node 22, full-project ESLint, client production build, physical devices.

**Open after acceptance:** a poll stall of about 1 s at a round's end halts the scheduler with `reveal-deadline-missed` (by design); F-3 as above; final round disposition for live use (D10 / OD-11); SD-9 / F-6; durable storage (P8-7); Stage 2 (separate OS user / supervisor, not authorized); A-1 / A-2; D7 (**NOT VERIFIED**); Node 22 and Linux. The AI assistant that wrote part of Stage A also performed the audit, the corrections, the acceptance gate (in a separate session) and Stage B; no different reviewer is recorded.

Operational details are in the server README §20. Phase 7 continues under TASK 008.

## 49. P8-4c-1 — offline synthetic betting, cashout timing and lag guard (Stage A, Stage A.1 and Stage B; 2026-11-30; offline development only)

_Historical record: this section describes P8-4c-1 as accepted on 2026-11-30. Git checkpoint (recorded 2026-12-01): committed as `c19b3da` on 2026-11-30 and pushed to `origin/develop`. Since P8-4c-2 Stage B (2026-12-01; uncommitted at acceptance, then committed as `32c13b4` and pushed, §51.1) the installed trusted manifest is `02e0be24…` (46 files), which replaced `884e102b…` (§50). The "§10.3 lag alerts are not implemented" item under "Open after acceptance" is addressed in P8-4c-2 by pull-only diagnostic alerts only; alert routing, metrics and the §23 operational alerts remain open (§50)._

**Status (2026-11-30).** **Stage A, Stage A.1 and Stage B: ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY.** Stage A was accepted with conditions after the independent acceptance audit; Stage A.1 (tests and documentation only) met those conditions; Stage B installed the trusted 46-file manifest `884e102bb51e0edef707cd07f6aa353fffba95905c1872561dc2865e6509e146`, which replaces `072e17a6…` (§48), and updated the E0 pin. The Classic engine is unchanged. Not production-ready; play money only; no wallet, ledger, persistence, settlement, networking or live player commands; not wired to the Authority protocol, the gateway or live gameplay. At acceptance the work was uncommitted on `31a5fcd`; a Git checkpoint needs separate owner authorization. **P8-4 is not complete** ("Open after acceptance", below). _(Until 2026-11-30 this read: "Stage A implemented on `31a5fcd` and accepted with conditions for offline local development (owner, 2026-11-30, after the independent acceptance audit); Stage A.1 remediation (tests and documentation only) awaiting owner review; uncommitted; candidate manifest not installed.")_

**Owner decisions applied.** OD-8 = **L-0**: server monotonic receipt time only, with no client clock, compensation or grace. C4 / F1 = **ALLOW**: a cashout at the first dive boundary (k = 1) succeeds at m₀ = 1.00×, also in an instant-crash round. OD-9: bonus-pick rule changes are deferred and not touched.

| Topic | Contract as implemented (server/src/scheduler/bet-book.ts, lag-guard.ts, scheduler.ts) |
|---|---|
| Receipt (§11.2) | `submit` reads the monotonic clock first. Receipt in (T_{g−1}, T_g] → boundary g. The core is caught up to g − 1 only, and the decision reads the public snapshot at g − 1. In an exact-nanosecond tie, where a poll at the same instant already processed g, the snapshot kept at g − 1 is used. |
| bet.place (§10.5) | The command must name the active round, `betting` at g − 1: receipts in (T_open, T_{open+300}]. Other cases are refused: `round-mismatch` for another or an ended round, `betting-closed` after the window, `slot-taken`, `round-full` (4,096 bets), `duplicate-request` and `malformed`. Stakes are integer play-money units, 1 … 1,000,000, simulation only. |
| bet.cashout (§11.3) | With k = g − (open + 300) and D the exit dive tick (crash or floor tick), the cashout is accepted iff the round is `diving` at g − 1, ⇔ 1 ≤ k ≤ D. It is applied at m_{k−1}. k = D succeeds at m_{D−1}; k = D + 1 is `not-diving`, decided only after `round.crashed` / `round.impact` is public. The same boundary gives the same multiplier. A floor manual cashout is never bonus-eligible; bets still open at impact are. |
| Secrecy (§11.5, C4 F3) | A decision reads only the snapshot at g − 1. Two rounds with identical first D samples give identical decisions, codes and multipliers up to boundary D (tested). |
| Lag (§10.3, C6) | **LG-1:** each clock-driven catch-up with a tick due samples its tick lag. A sample > 250 ms (configurable 1 … 60,000 ms; exactly 250 ms is not a breach) suspends `bet.place` for the next round to open, and for any round that catch-up opened. A breach whose catch-up crosses a round's opening tick (including round 1's opening at startup) therefore suspends that newly opened round **and** the following round (owner-ratified, Stage A.1). It changes no outcome, accepted bet or cashout. Samples (4,096 retained) and suspensions (64) are bounded. One reading bounds each catch-up. |
| Bookkeeping | Open bets become `lost` at `round.crashed`, `floor` (bonus-eligible) at `round.impact` and `interrupted` at an immediate halt. `interrupted` is not a void or refund policy; D10 / OD-11 stay open. A gap in the event log fails the book closed (`book-unavailable`). |

**Evidence (Stage A).** Pure tests on the core cover boundaries, the terminal boundaries D − 1 / D / D + 1, instant crash, floor, ties, secrecy, invalid commands, lag policy and 1,000 synthetic rounds. Compiled tests run the worker-backed driver on vectors A/B: every cashout k = 1 … min(D, 1000) equals m_{k−1} of the independently prepared script, and the digests are unchanged. They also run LG-1 through the driver and **1,000 real engine rounds**, where every dive tick and every decision equals the RoundScript. A scratch QA harness ran the unchanged Classic `GameEngine` on the 64-round development chain: 308 cashout checks matched (k = 1, 2, D − 1, D, D + 1; 0 failures).

**Stage A.1 (owner decision, 2026-11-30; tests and documentation only, no production code change).**

- **Duplicate request ids (offline only).** In this offline synthetic module a second command with the same `(player, requestId)` is refused `duplicate-request`; the first use consumes the id even when that command is then refused for a later reason (e.g. `receipt-stale`); only `malformed` and `book-unavailable` refusals leave it unused. This is **not** the future network / ledger idempotency contract of §20.1 (and P1-D8, §34.9 I3 / I4), where a retry with the same id returns the original stored result. That contract is unchanged; production idempotent replay (storage and enforcement, P8-10 per P1-D8) is a separate future work item and is not implemented.
- **LG-1 at a round opening.** Ratified as implemented (fail closed): a breach whose catch-up crosses a round's opening suspends both that round and the next. A compiled-driver test (`scheduler-worker.test.ts`, probe scenario `betting-lag-open`) covers it across round 1's startup opening and across a round end mid-run; it kills the audit's surviving driver mutant D4 (`suspend(after, after)`).
- **Unchanged.** Stale receipts stay refused (`receipt-stale`). `interrupted` bets get no void, refund or settlement policy (D10 / OD-11 open). D7 stays **NOT VERIFIED** with the p99 < 10 ms requirement unchanged; the Stage A idle-loop observations on this Windows host miss it (p99 ≈ 15 – 16 ms, close to the ≈ 15.6 ms timer quantum), and no target or Authority polling change is made. OD-8 = L-0 stays approved; OD-9 stays deferred.

**Stage B installation and acceptance (owner, 2026-11-30).** The candidate `884e102b…e146`, reproduced in Stage A, the Stage A audit and Stage A.1, was copied byte for byte (not regenerated) to `server/integrity/engine-manifest.json` and verified (`npm run integrity:verify`; an independent inventory matched 46 of 46 entries). Against `072e17a6…`: the same schema and algorithm; added `server/src/scheduler/{bet-book,lag-guard}.js`; changed `server/src/scheduler/{scheduler,source}.js`; the engine bundle `2d1e5bf8…` unchanged. The E0 pin was updated with it (`MANIFEST_SHA256`, `MANIFEST_FILES` 44 → 46, header comment); the bundle, module inventory and every other E0 expectation are unchanged. Verification (Windows 11, Node 24.21.0, AC power): server Vitest 40 files, 1,084 passed + 5 todo, 0 failed; root Vitest 107 files, 2,693 passed, 0 failed with `--maxWorkers=6` (the root totals include uncommitted client diagnostic tests that are not part of P8-4c-1); `tsc` server, server build and root clean; ESLint on the 19 changed code files and Prettier on the 2 Stage B files clean; vectors A `0218d4a2…` / B `816b3408…` unchanged. The Stage A.1 compiled-driver test `betting-lag-open` (LG-1 at a round opening) passes and is the only test that kills the audit's driver mutant D4 (`suspend(after, after)`); the six driver mutants D1 – D6 are all killed. Not run: Linux, Node 22, full-project ESLint, client production build, physical devices. Evidence is kept outside the repository.

**Open after acceptance.** P8-4 exit criteria (§29) still unmet: D7 tick lag p99 < 10 ms idle is **NOT VERIFIED** (observed p99 ≈ 15 – 16 ms on this Windows host, near the ≈ 15.6 ms timer quantum; the requirement is unchanged); precompute < 50 ms is provisional; the §10.3 lag alerts are not implemented. Also open: network / ledger idempotency of §20.1 (P1-D8, P8-10; the offline `duplicate-request` refusal differs by design); receipt honesty / signed receipts (D10, C5); no void, refund or settlement policy for `interrupted` bets (D10 / OD-11); OD-9 deferred; bet-book durability and settlement (P8-7, P8-10); Authority protocol or gateway wiring (P8-5 and later; P8-5 is blocked by OD-5 and the Stage 2 isolation gate, §46 – §47); Stage 2 not authorized; A-1 / A-2; Linux / Node 22; results from a single Windows host (the root suite needs `--maxWorkers=6`; QA-1, docs/14). The AI assistant that wrote Stage A also performed Stage A.1 and Stage B; the Stage A audit ran in a separate session; no different reviewer is recorded. _(Until 2026-11-30 this paragraph read: "Open. Stage B: installing the 46-file candidate and the E0 pin requires separate authorization. Not covered: D7 tick-lag certification (NOT VERIFIED; Stage A observations are provisional); receipt honesty / signed receipts (D10, C5); bet-book durability and settlement (P8-7, P8-10); Authority protocol or gateway wiring (P8-5 and later); Linux / Node 22.")_

Operational details are in the server README §21. Phase 7 stays **IN PROGRESS** under D-1 (final QA deferred, not waived; docs/04); Endless V2 stays deferred under D-0; AQUADIVE stays **play-money only**.

## 50. P8-4c-2 — lag alerts, live-record verification and P8-4 benchmark harness (Stage A, Stage A.1 and Stage B; 2026-11-30 to 2026-12-01; offline development only)

_Historical record: this section describes P8-4c-2 as accepted on 2026-12-01. Git checkpoint (recorded 2026-12-01, P8-4d-0): committed as `32c13b4f3db0dc14e2a104480dd124aa4ff9a553` on 2026-12-01 and pushed to `origin/develop` (§51.1). The "NOT committed and NOT pushed" wording below was true at acceptance and is kept. The P8-4 closeout decision record is §52._

**Status (2026-12-01).** **Stage A and Stage A.1: completed, independently audited and accepted. Stage B: installed locally, acceptance-ready and ACCEPTED BY THE OWNER FOR OFFLINE LOCAL DEVELOPMENT ONLY (2026-12-01). Stage B is NOT committed and NOT pushed:** its eleven paths are uncommitted in the working tree on `0442835`, and a Git checkpoint needs separate owner authorization. Stage B installed the trusted 46-file manifest `02e0be24d93fca52aa9a4d8815083311aca4ff9bd5e229fc210dcae68bfa959b`, which replaces `884e102b…` (§49), and updated the E0 pin. The Classic engine is unchanged. Not production-ready; play money only; no network activation; nothing new is reachable from the Authority protocol, the gateway or live gameplay. **P8-4 is not complete** ("Open after acceptance", below).

**Sequence.** Stage A (2026-11-30, isolated copy of `0442835`; nine files and a manifest candidate; "ready for independent acceptance") → independent acceptance audit (2026-12-01, separate session; **ACCEPT WITH CONDITIONS** C-1 … C-5, tests and documentation only; candidate reproduced) → Stage A.1 (2026-12-01, isolated copy; C-1 … C-5 applied in three non-protected files; candidate unchanged) → Stage B (2026-12-01, local installation and 16 verification gates) → owner acceptance (2026-12-01), including the disclosed E0 header-comment deviation (below).

| Topic | Contract as implemented (server/src/scheduler/lag-guard.ts, scheduler.ts; tests; server/scripts/bench-p8-4.mjs) |
|---|---|
| Lag alerts (§10.3) | Each LG-1 breach records one frozen `{ seq, kind: "lag-alert", lateTick, toTick, lagMs, thresholdMs, suspendedFrom, suspendedTo }`. Public tick and round numbers only; `lagMs` is rounded **up** to whole milliseconds. Bounded ring of **256** entries (`LAG_ALERT_CAPACITY`); `seq` keeps counting, so a reader sees dropped entries as a gap; stats `alerts`, `alertsDropped`, `alertFailures`. |
| Access | **Internal, pull-only:** `GlobalRoundScheduler.lagAlerts(afterSeq)` (an invalid cursor is refused `invalid-argument: invalid-seq`), an offline diagnostic like `lagStats()`. Alerts are **not** events: not in the public event log or its digest, the Authority IPC protocol, the gateway, logs, metrics or clients. **No public event or protocol change**; vectors A `0218d4a2…` / B `816b3408…` unchanged. |
| LG-1 ordering (fail closed) | In the driver catch-up the unchanged `if (breach) suspend(…)` runs **before** the new `if (breach) alert(…)`, so the suspension is in place even if recording fails. `alert()` validates its input and never throws; a refused record increments `alertFailures` and changes nothing else. The non-breach path does no extra work; a breach adds one O(1) call (≈ 0.2 – 0.3 µs measured). No outcome, accepted bet, cashout, RNG, fairness or multiplier code changed. Audit note (no correction required): if the core halts mid-catch-up, `toTick` reports the requested target, not the last processed tick. |
| Live record = precompute | Probe scenario `record A` / `record B`: the compiled driver with the real preparation worker runs every tick of the vector chain to its chain-exhaustion halt; after **every** tick the whole public snapshot, and at the end the whole event log, are compared with the independent reference model and RoundScripts prepared in other processes; digest = model = pinned value. Cashouts at k = 1, D − 1, D and D + 1, submitted at the exact boundary instants, must be accepted at m_{k−1} (D + 1: `not-diving`). Scenario `record-dev 1000`: 1,000 real engine rounds of a fresh development chain on the compiled core, every tick and event against the model. |
| Multiplier-series pins (C-2) | The golden event digest does not contain the per-tick dive multipliers, and both sides of the gate take them from the same preparation code (audit G-1). Stage A.1 adds test-only pins over the encoding "AQDV-MS1": A `845da1112bd3ec3aa8015d0ecc87966d1bcf076b8723c3fe71a59488406248e3` (3,698 dive ticks), B `72f2a4240463fbde18a0abd6237f05dba9d0abd41d5550d88c3eadb25db1d810` (3,901), asserted on the prepared **and** the live series. Both values were reproduced independently, without production code, from `test/independent/reference-round.mjs`, a separate encoder and two hashing tools. Correction of the audit's wording "anchored only by E0": for these 16 rounds the runner output was already anchored by the P8-4a-1 independent vectors; the new pins close the gate's own link. A one-ulp shared defect (control S1) passed the Stage A gate and is killed by the Stage A.1 gate. E0 remains the engine-integrity anchor. |
| Development-chain replay (C-1) | `record-dev` reports `chainId` (the public chain commitment), `chainLength`, `replayable: false`, the mismatch total, the first mismatch tick and up to 20 mismatches with both snapshots. **A failing development chain cannot be replayed:** its seeds are random and never disclosed; a failure is diagnosed from the emitted data only. No seed, key or salt is emitted. `record-dev` has no multiplier-series pin. |
| Coverage gaps (C-3) | No per-tick comparison across multi-tick catch-ups (stall equivalence is covered only by the existing event-prefix and LG-1 tests); the same-instant receipt tie path (`#prevView`) is not exercised by the gate (covered by the P8-4c-1 tests); the compiled real-worker gate runs only on the 8-round A/B chains; `record-dev` runs on the compiled core only (no driver, worker or decisions); creatures / world (OD-5), boost / worldY samples and bonus picks (OD-9) are not compared; halt and failure paths have their own tests. |
| Mutation (C-4) | Alert mutants: **7 of 7 non-equivalent mutants killed** (not a claim of a complete mutation score). **A6** (the refusal branch replaced by a throw that lands in `alert()`'s own catch-all) is **functionally equivalent** for the verified behaviour (225,000-operation differential test, 0 differences), **not timing-equivalent** (refusal ≈ 7 ns vs 12 – 18 µs), and its refusal path is not reachable from the scheduler driver under its validated contract. Gate mutants G1 – G6 are killed by the gate and by pre-existing tests; the gate adds an explicit per-tick check, not new kill power on them. |
| Benchmark harness (C-5) | `server/scripts/bench-p8-4.mjs` (not protected; Node built-ins only; no socket or network request; writes only with `--out`; changes no threshold). **Precompute:** wall time of `prepareScript` on the **main thread** for a fresh random development chain, warm-up rounds discarded, nearest-rank percentiles; not inside the preparation worker and not under scheduler load, so values reproduce only statistically. **Tick lag:** the scheduler's own LG-1 sample on the real monotonic clock, polled by an **in-process model** of the Authority host loop (chained `setTimeout`, 4 ms), not by the isolated Authority host process; idle only (no bets, no clients). Stage A diagnostic on AC power (Windows): precompute p95 8.72 ms (p99 9.90 ms, n = 200); tick lag p99 15.69 ms (n = 6,899), with `setTimeout` delay p50 15.6 ms (the Windows timer quantum) and poll processing p99 0.15 ms. Not re-run in Stage A.1 or Stage B. |

**Stage B installation and acceptance (owner, 2026-12-01).** The candidate `02e0be24…959b`, produced in Stage A, reproduced by the audit and unchanged by Stage A.1, was copied byte for byte to `server/integrity/engine-manifest.json` and verified. Against `884e102b…`: the same schema, algorithm and 46 entries; only `server/src/scheduler/lag-guard.js` and `scheduler.js` changed; no entry added or removed; the engine bundle `2d1e5bf8…` (38,938 B) unchanged. The E0 pin `MANIFEST_SHA256` was updated with it (`MANIFEST_FILES` stays 46); the bundle, module inventory and A / B digests are unchanged. **Disclosed deviation, accepted by the owner as documentation-only:** the two-line E0 header comment describing the pinned manifest was also updated (`884e102b…` / "P8-4c-1 Stage B" → `02e0be24…` / "P8-4c-2 Stage B"); no assertion changed. The eleven Stage B paths: `server/scripts/bench-p8-4.mjs` (new), `server/src/scheduler/{lag-guard,scheduler}.ts`, `server/test/boundaries.test.ts`, `server/test/scheduler/{betting,isolation,scheduler-worker}.test.ts`, `server/test/scheduler/{reference-model,scheduler-probe}.cjs`, `server/integrity/engine-manifest.json`, `server/test/classic/bundle-baseline.test.ts`. Verification (Windows 11, Node 24.21.0, **battery power**, AC not available; **all 16 gates passed**): clean server build and `npm run integrity:verify`; `tsc` server, engine and root; **server Vitest 40 files, 1,092 passed, 0 failed, 5 todo**; **root Vitest 107 files, 2,693 passed, 0 failed** (`--maxWorkers=6`; the root totals include uncommitted client diagnostic tests that are not part of P8-4c-2); the A / B record gate with the series pins; `record-dev` over 1,000 rounds (1,072,762 ticks); LG-1, alert and betting tests; E0 5 / 5; ESLint on the 10 changed code files; Prettier on the 11 files; `git diff --check`; two clean builds identical (77 files; only `lag-guard.js` and `scheduler.js` differ from before); Classic engine unchanged. Stage B evidence is kept outside the repository (149 SHA-256 entries). Not run: Linux, Node 22, full-project ESLint, client production build, physical devices, the benchmark.

**Open after acceptance.** **D7 = NOT VERIFIED** (tick lag p99 < 10 ms idle; the requirement is unchanged; the Windows figures are diagnostics and the formal test needs Linux). **Precompute performance = PROVISIONAL** (< 50 ms target). **P8-4 = INCOMPLETE.** **Authority Stage 2 = OPEN** (separate OS user / supervisor; not authorized). **P8-5 = BLOCKED** (OD-5 and the Stage 2 isolation gate). Also open: the interrupted-round void / refund / settlement policy (D10 / OD-11); network / ledger idempotency (§20.1, P1-D8, P8-10); wallet and ledger (no wallet, balance, ledger, persistence or settlement; P8-7, P8-10); Linux and Node 22 verification; operational monitoring (§23 alert routing, metrics, log redaction and the "tick lag p99 > 50 ms" alert; P8-4c-2 alerts are pull-only diagnostics); receipt honesty (D10, C5); OD-9; Authority protocol or gateway wiring; A-1 / A-2; SD-9 / F-6; QA-1. The AI assistant that wrote Stage A also performed Stage A.1 and Stage B; the audit ran in a separate session; no different reviewer is recorded. AQUADIVE is **not production-ready**.

Operational details are in the server README §22. Phase 7 stays **IN PROGRESS** under D-1; Endless V2 stays deferred under D-0; AQUADIVE stays **play-money only**.

## 51. Checkpoint and label reconciliation (documentation only, 2026-12-01)

### 51.1 Git checkpoints

§48 and §49 record their work as "uncommitted at acceptance"; that was true at acceptance and is kept. The checkpoints that followed:

| Work | Commit | Git state (2026-12-01) | Trusted manifest at that commit |
|---|---|---|---|
| P8-4b-3 (§48) | `31a5fcd` | Committed 2026-11-30; pushed to `origin/develop` | `072e17a6…` (44) |
| P8-4c-1 (§49) | `c19b3da` | Committed and pushed 2026-11-30 | `884e102b…` (46) |
| Lovable cleanup, owner labels "L-1" / "L-2" (§26.3) | `0442835` | Committed and pushed 2026-11-30 | `884e102b…` (no server change) |
| P8-4c-2 (§50) | `32c13b4` | Committed and pushed 2026-12-01 (current `HEAD` = `origin/develop`); the nine I-07 / Q14 files were excluded | `02e0be24…` (46) |

_Until 2026-12-01 (P8-4d-0) the last two rows read: "`0442835` … Committed and pushed 2026-11-30 (current `HEAD` = `origin/develop`)" and "P8-4c-2 (§50) | — | Stage B installed in the working tree; **not committed, not pushed** | `02e0be24…` installed locally". Full commit id of P8-4c-2: `32c13b4f3db0dc14e2a104480dd124aa4ff9a553` (parent `0442835`, tree `b69331bc…`)._

### 51.2 Colliding labels

Labels are kept as each record used them; none is redefined.

| Label | Meanings |
|---|---|
| L-0 … L-5 | (a) Lovable independence steps, §26.3. (b) The owner's work-package labels "L-1" (= §26.3 L-2 + L-3, plus the meta tags) and "L-2" (local scaffold cleanup, not a §26.3 step), committed together in `0442835`. (c) OD-8 options "L-0 none / L-1 grace" (cashout latency; OD-8 = L-0). (d) Correction ids: P8-4a acceptance correction L-1; P8-4b-2 security corrections L-1 (clock safety) and L-2 (contained asynchronous failures). |
| LG-1 | The P8-4c-1 lag-guard rule (§49); unrelated to the L-labels. |
| D-0, D-1 vs D7, D10 | D-0 / D-1: owner product decisions (docs/04). D7, D10: P8-3a owner decisions (§38; D7 = performance, D10 = operational fairness). P8-4-0 also has owner decisions D-1 – D-3 (§41). |
| Stage A / A.1 / B vs Stage 1 / 2 | Stage A / A.1 / B: phases inside one work package (implementation, corrections, installation). Stage 1 / Stage 2: Authority isolation (§47); Stage 2 is open. S1 / S2 in §6.2 are repository layouts. |
| C-1 … C-5, G-1 … G-3, A1 … A8, G1 … G6, S1 | P8-4c-2 audit conditions, findings and mutants (§50); unrelated to the C1 – C12 items of §34 and to Stage S1. |

### 51.3 Lovable status: code independence versus hosting and GitHub verification

**Verified (repository):** no Lovable dependency, registry, hook or build plugin remains; the build uses an explicit `vite.config.ts`; every lock entry resolves from `registry.npmjs.org`; `server/` never had Lovable references. **Not verified / open:** the frontend host, Nitro target and CI (§26.3 L-4; the preset is still `cloudflare-module`); the Lovable disconnection and the GitHub App revocation are **owner-reported only**, and GitHub App permissions and webhooks are not independently verified (§26.3 L-5); the runtime advisories and the LAN-exposed development server bindings recorded at L-1 must be resolved before any public deployment. No hosting or deployment is authorized.

## 52. P8-4d-0 — P8-4 closeout decision record (documentation only, 2026-12-01; PROPOSED — OWNER APPROVAL PENDING)

**Status.** The owner accepted the read-only P8-4 closeout readiness audit (2026-12-01, baseline `32c13b4`, verdict "blocked — owner decision") as a planning basis and authorized this documentation-only record. **The owner has not ratified any decision in this section.** Every ruling in §52.2 is **PROPOSED — OWNER APPROVAL PENDING** and binds nothing until the owner approves it explicitly. No source, test, manifest, E0 pin or dependency changed. **P8-4 = INCOMPLETE. Authority Stage 2 = OPEN (not authorized). P8-5 = BLOCKED.** Classic V1.0 stays **play-money only**; D-1 (Phase 7 final QA deferred, not waived) and D-0 (Endless V2 deferred) are unchanged.

**Baseline (verified 2026-12-01).** `HEAD` = `origin/develop` = `32c13b4f3db0dc14e2a104480dd124aa4ff9a553`; trusted manifest `02e0be24d93fca52aa9a4d8815083311aca4ff9bd5e229fc210dcae68bfa959b` (46 files) with the matching E0 pin; Classic engine bundle `2d1e5bf8…741d` (38,938 B). Authority IPC v2 operations: `start`, `snapshot`, `events`, `reveal`, `stop`, `shutdown` (`server/src/authority/protocol.ts`); the Authority host has no lag measurement.

### 52.1 P8-4 exit-criteria matrix (§29 P8-4)

Categories: **ACC** = accepted offline implementation; **PROV** = provisional measurement; **UNV** = mandatory acceptance criterion not verified; **DEF** = explicitly deferred by an owner decision; **LATER** = belongs to a later milestone.

| §29 P8-4 item | Requirement | Category | Evidence | Gap / proposal |
|---|---|---|---|---|
| 1 Goal | Global round loop runs continuously from seeds | ACC (offline) | §46 scheduler, §47 Authority host, §48 reveal | Not live, not networked |
| 2 Dependencies | P8-2, P8-3 | ACC | §37, §38 – §40 | — |
| 3 File scope | `server/src/round/…` | ACC | Realized as `server/src/{round,prep,scheduler,authority}` under the owner's split (§42 – §50) | Layout differs from the 2026-11-18 sketch; each section records its own scope |
| 4 Contracts | §10, §11 receipt-tick rule with synthetic commands | ACC | §49 (OD-8 = L-0, C4 / F1 = ALLOW) | — |
| 4 Contracts | Global bonus schedule (§15.3) | ACC timeline; DEF bonus-pick rules | SD-3 timeline ratified (§46); OD-9 deferred (§49) | SCOPE-1 |
| 5a Acceptance | 10,000 consecutive rounds without drift | ACC (offline, synthetic core) | 10,000 synthetic rounds equal the reference model (§46); 1,000 real engine rounds, 1,072,762 ticks (`record-dev`, §50); 1,000 real rounds through the driver (§49) | Owner to confirm that synthetic 10,000 plus real 1,000 satisfies the item (§52.4) |
| 5b Acceptance | Live record equals precompute | **UNV (sign-off)** | `record` A / B and `record-dev` (§50) | C-3 gaps; GATE-1 |
| 5c Acceptance | Cashout timing at `terminalTick − 1`, `terminalTick`, `terminalTick + 1` | ACC | D − 1 / D / D + 1 tests (§49); boundary cashouts in the record gate (§50) | — |
| 5d Acceptance | No engine file changed | ACC | Bundle `2d1e5bf8…` unchanged since E0; E0 pin | — |
| 6 Security | Script never serialized or logged; no secret before disclosure | ACC (offline) | K6 (§42), sealed scripts and disclosure cursor (§46), reveal (§48) | SD-9 is not mitigated; it gates network activation (LATER), not offline P8-4 |
| 7a Performance | Precompute < 50 ms | **PROV** | Worker end-to-end p95 ≈ 45 – 58 ms (battery, §44); main-thread `prepareScript` p95 8.72 ms (AC, §50) | No reference environment; main-thread figures are not the worker path; PERF-1, PERF-3, PERF-4 |
| 7b Performance | Tick lag p99 < 10 ms idle | **UNV** | In-process model p99 15.69 ms, bounded by the ≈ 15.6 ms Windows timer quantum (§50) | Not observable in the Authority process without a protected change; PERF-1, PERF-2, PERF-4; P8-4d-1, P8-4d-2 |
| 8 Rollback | Revert to skeleton | ACC | Each work package is an isolated commit | — |
| 9 Owner decisions | OD-8 | ACC | L-0 (§49) | — |
| 9 Owner decisions | OD-9 | **DEF** | Deferred (§49); the §31.3 register still reads "Blocks P8-4" | SCOPE-1 |
| 9 Owner decisions | Timeline durations | ACC | SD-3 (§46) | — |
| 10 Commit | One commit | ACC (split) | Replaced by the owner's work-package split; every package committed and pushed (§51.1) | — |

**Not imported into P8-4 (no documented hard dependency).** Operational alert routing, metrics and the §23.5 "tick lag p99 > 50 ms" alert (P8-13); interrupted-round disposition D10 / OD-11 (P8-7, P8-11; §31.3); network / ledger idempotency §20.1 (P8-10); wallet, ledger and settlement (P8-7, P8-9, P8-10); Authority Stage 2, SD-9 mitigation, OD-5 and Zod S-1 (gates on network activation and P8-5; §46, §47); the §28 "max < 50 ms at target load" figure (load testing, P8-13); the P8-3a D7 HMAC gate (§38.1; see NAMING-1).

### 52.2 Proposed rulings — PROPOSED — OWNER APPROVAL PENDING

| ID | Proposed ruling | Basis | Effect if approved |
|---|---|---|---|
| **PERF-1** Reference environment | Linux x86-64, 2 vCPU, 4 GB RAM, Node.js 22.x at **≥ 22.18.0** (exact version recorded). Every run records: CPU model, kernel and distribution, the exact Node build (`process.versions`), power state or instance type, load level (idle or the PERF-3 load profile), measured timer resolution, iteration counts and the commit measured. Windows figures stay diagnostics | §28 (single node, 2 vCPU, 4 GB); §38.1 Node 22 floor 22.18.0; §47 `--permission` needs ≥ 22.13 | Turns §50's assertion "the formal test needs Linux" into a recorded decision. Chooses no provider; authorizes no installation or configuration. Whether the same environment serves the D7 HMAC gate is a separate decision |
| **PERF-2** Measurement placement | Tick lag for P8-4 is measured **inside the actual Authority process** (§47) running the scheduler. The `bench-p8-4.mjs` in-process model is supplementary only | §50 C-5 (in-process model); IPC v2 has no lag operation | Requires a protected change (P8-4d-1): new manifest and E0 pin |
| **PERF-3** Precompute criterion | Precompute = complete worker **end-to-end** preparation latency (scheduler request → verified, sealed script available to the scheduler, including worker derivation, transfer and verification) under a **production-representative scheduler load** profile written down and approved before the run. Main-thread `prepareScript` latency is not a substitute | §44 (worker p95 ≈ 45 – 58 ms); §50 C-5 | Defines what item 7a measures |
| **PERF-4** Acceptance thresholds | Keep **precompute p95 < 50 ms** and **tick lag p99 < 10 ms idle** unchanged unless the owner explicitly changes them. Note: §28 and §29 state "< 50 ms" with no percentile; reading it as p95 is part of this proposal | §28, §29 item 7 | A failed reference run opens remediation; it does not relax the target |
| **SCOPE-1** OD-9 | Defer the bonus-pick economic policy (hidden chest triple, default chest on expiry, per-player permutation) to **P8-10**, where §29 already lists OD-9. Condition: the chosen policy must fit the approved global scheduler (SD-3 timeline, global bonus phase on floor rounds, chests disclosed only when the pick window closes, §46) without changing RoundScript draws or chest derivation; otherwise P8-4 scope reopens | §15.3, §15.4; §29 P8-10; §31.3 OD-9 row; §49 | The §31.3 "Blocks P8-4" entry would read P8-10 (a later edit, not made here) |
| **SCOPE-2** D10 / OD-11 | Keep the interrupted-round final disposition **open** for the persistence and recovery stages (P8-7, P8-11). No refund, void or settlement rule is invented; `interrupted` stays a bookkeeping state | §21.4, §31.3, §34.5, §49 | Not a P8-4 exit item |
| **ALERT-1** Lag alerts | The pull-only internal diagnostics (`lagAlerts(afterSeq)`, `lagStats()`) are the P8-4 **offline** implementation of the §10.3 alert. Production monitoring (alert routing, metrics, the §23.5 alert, log redaction) is deferred to **P8-13** | §10.3, §23, §50 | Closes the §10.3 alert item for P8-4 scope only |
| **LG-1** Threshold | Retain the configurable **250 ms** lag-suspension default (range 1 … 60,000 ms; exactly 250 ms is not a breach) as the P8-4 default, subject to explicit owner ratification of the value | §10.3 OD-default 250 ms; §49 | Behaviour unchanged; the value becomes owner-ratified |
| **NAMING-1** Labels | "D7" means only the P8-3a HMAC performance decision (§38, §38.1: Class A p95 ≤ 5 ms, Class B p99 ≤ 20 ms). The §29 P8-4 item-7 gate (precompute and tick lag) is named **P8-4-PERF**. Neither requirement changes; earlier records that say "D7" for tick lag (§49, §50, docs/14, docs/16, server README §22) are kept as written and read as P8-4-PERF | §38, §51.2 | Removes the label conflation |
| **GATE-1** Live record = precompute | **No sign-off now.** Existing evidence: `record` A / B (16 rounds, compiled driver and real worker, every-tick snapshot and full event log against an independent model, series pins A `845da111…` / B `72f2a424…`); `record-dev` 1,000 rounds (compiled core only); 10,000 synthetic rounds (§46); 308 Classic cashout checks (§49). C-3 gaps (§50) stand. Proposed minimum coverage in §52.3 | §29 item 5; §50 | Sign-off only after the §52.3 criteria pass, or after the owner records named exclusions |

### 52.3 GATE-1 — proposed minimum coverage (PROPOSED — OWNER APPROVAL PENDING)

Each criterion is independently testable; a pass means zero mismatches.

- **(a) Real-worker scale.** The compiled driver with the real preparation worker runs at least 1,000 consecutive rounds of a development chain; after every tick the public snapshot, and at the end the event log, equal the independent reference model.
- **(b) Catch-up equivalence.** Runs with forced stalls of several lengths (for example 2, 5, 60 and 239 ticks, including stalls that cross a round opening and a round end) produce the same event log as the every-tick run, and the snapshot after each catch-up equals the reference at its tick.
- **(c) Receipt tie.** The same-instant receipt tie path (`#prevView`) is exercised inside the gate in crash and floor rounds; every decision equals the rule of §49.
- **(d) Field scope.** The owner decides, field by field, whether creatures / world (OD-5), boost / worldY samples and bonus picks (OD-9) are in scope. In-scope fields get a per-tick comparison; excluded fields are named in the sign-off text.
- **(e) Gate sensitivity.** Seeded single-field defects on the live path (one snapshot field, one event field, a one-ulp multiplier change as control S1) are each detected.
- **(f) Reproducibility.** The gate passes on the PERF-1 environment and on the development machine with digests A / B and both series pins unchanged.

Proposed sign-off text: "For every round and tick covered by (a) – (c), the live record equals the precomputed RoundScript in all in-scope fields, with zero mismatches; excluded fields: …".

### 52.4 Owner approval checklist

Approve, amend or reject each item separately: PERF-1, PERF-2, PERF-3 (including who approves the load profile), PERF-4 (including the p95 reading of "< 50 ms"), SCOPE-1, SCOPE-2, ALERT-1, LG-1 (the 250 ms value), NAMING-1, GATE-1 and criteria (a) – (f). Also decide: whether the 10,000 synthetic rounds plus 1,000 real rounds satisfy item 5a; whether the §31.3 OD-9 register line is updated after SCOPE-1; and whether P8-4 completion requires a P8-4d-2 pass (implied by PERF-4).

### 52.5 Conditional future packages — NOT AUTHORIZED

| Package | Purpose | Entry criteria (all required) | Exit criteria |
|---|---|---|---|
| **P8-4d-1** Authority-placement diagnostics and protected-manifest lifecycle | Make tick lag (and, under PERF-3, worker preparation latency) readable from the isolated Authority for offline measurement, for example through a read-only Authority IPC operation | PERF-2 and NAMING-1 approved; a design review showing the new data carries public numbers only and adds no timing channel beyond SD-9 as recorded; owner authorization for a protected change, an Authority IPC change (version impact stated) and a new manifest with the E0 pin; clean baseline with the nine I-07 / Q14 files preserved | Stage A candidate, independent audit and Stage B installation as in §48 – §50; no client protocol or public event change; vectors A / B unchanged; offline only |
| **P8-4d-2** Reference-environment performance verification | Run the P8-4-PERF gate on the PERF-1 environment | PERF-1, PERF-3 and PERF-4 approved; P8-4d-1 accepted (or the owner records another placement under PERF-2); the environment provisioned under a separate authorization (the development machine has no Linux environment); the load profile and harness commit fixed in writing before the run | Precompute p95 (worker end-to-end) and idle tick-lag p99 with full environment metadata and raw data kept; pass or fail against PERF-4; owner acceptance. A failure opens remediation and changes no target |

### 52.6 Unchanged by P8-4d-0

No decision in §52.2 is ratified. P8-4 stays **INCOMPLETE**; Authority Stage 2 stays **OPEN**; P8-5 stays **BLOCKED** (OD-5, Stage 2, SD-9); D7 (§38.1) and P8-4-PERF stay **NOT VERIFIED**; precompute stays **PROVISIONAL**; OD-9 stays deferred and D10 / OD-11 open. Classic V1.0 stays play-money only; D-1 and D-0 are unchanged. Operational details: server README §23.

## 53. P8-7 and P8-8 development record (OD-18.8 – OD-18.18; documentation reconciliation, 2026-12-08)

**Status of this section.** Documentation only (OD-18.18 Stage 5, owner-authorized 2026-12-08). It records what was built and verified under the owner directives OD-18.8 … OD-18.18 and what is still open. **It ratifies no decision, accepts no work package and authorizes nothing.** The operational detail stays in `server/README.md` §24 (P8-7) and §25 (P8-8); this section is the canonical summary. **P8-7 = PARTIAL (committed and pushed). P8-8 = PARTIAL (committed as `1910959`, `24ff55f` and `b7d5c1c` and pushed; not accepted). R-10 session revocation fail-closed = IMPLEMENTED LOCALLY (committed locally, not pushed; not qualified; §53.4). P8-9 Wallet / Ledger = IN PROGRESS (§54). Classic V1.0 is not accepted.** PLAY MONEY ONLY; loopback only; no deployment, cloud resource or network exposure is authorized. _(Until 2026-12-08, P8-8 post-checkpoint update, this read "P8-8 = PARTIAL (uncommitted; not accepted)".)_ _(Until 2026-12-08, R-10 checkpoint, this read "P8-8 = PARTIAL (committed locally as `1910959` and `24ff55f`, not pushed; not accepted)", and R-10 and P8-9 were not mentioned.)_ _(Until 2026-12-09, P8-9 documentation reconciliation, this read "P8-9 Wallet / Ledger = not started". The R-10 entry is not reconciled here; its commits are ancestors of `origin/develop` since the P8-9 pushes, §54.1.)_

*"OD-18.x" are the owner's directive numbers for this series of work packages. They are not the float-determinism decision OD-18 of §16.9 and §31.3, which is unchanged and open (labels: §53.8).*

### 53.1 Git checkpoints after §51.1

| Work | Commit | Git state (2026-12-08) | Canonical record |
|---|---|---|---|
| P8-4 Authority performance diagnostics | `e57b5b3` | Committed 2026-12-02; pushed in the recorded 2026-12-03 fast-forward `32c13b4..e84ccae` | Not reconciled here |
| P8-4d-0 documentation snapshot | `0a6028b` | As above | §52 |
| Node.js 24.21.0 reference-runtime pin and probe reaping (OD-18.1 R1 / R2) | `a804f43` | As above | Not reconciled here (its commit message records that it supersedes the PERF-1 runtime text of §52.2) |
| Loopback Classic spectator mode (commit label "M1"; OD-18.6 / OD-18.7) | `e84ccae` | As above | Not reconciled here |
| P8-7 checkpoint (OD-18.8 – OD-18.12) | `fcdc165` | Committed 2026-12-03; pushed (OD-18.13); the local `origin/develop` ref is `fcdc165` | §53.2 |
| FIX1 (OD-18.18 Stage 0B) | `7edca6b97b44e327c4e8c616d7249b9ad5e0b54d` | Committed 2026-12-07 (tree `5ee1a98b…`); **local, not pushed** (`origin/develop` is still `fcdc165`; C2 and C3 below sit on top of FIX1 and are also unpushed). _(At Stage 5 this read "`develop` one commit ahead".)_ | §53.3 |
| P8-8 implementation, C2 (OD-18.14 – OD-18.18, then the runtime identity integration of 2026-12-08) | `1910959438cfe2bdc6ab7164c5304e62a714d0df` | Committed 2026-12-08 (parent `7edca6b`): the 45 P8-8 implementation paths (the 41 recorded at Stage 5 plus the 4 runtime-integration paths, §53.4); **local, not pushed**. The 10 unrelated preserved paths (the nine I-07 / Q14 files and `server/test/round/round10k-probe.cjs`) are in neither commit and stay uncommitted. _(Until 2026-12-08, P8-8 post-checkpoint update, the commit column read "—" and this read: "**Uncommitted** working tree: 45 P8-8 paths …, plus 10 unrelated preserved paths …, plus the five Stage 5 documents: 60 paths in all".)_ | §53.4 |
| P8-8 documentation, C3 (OD-18.18 Stage 5 and its runtime-integration update) | `24ff55f492b3bada40ede6f3a32cd9d943cbe473` | Committed 2026-12-08 (parent C2): the five canonical documents docs/04, 09, 14, 15 and 16; **local, not pushed** | §53 |
| P8-8 post-checkpoint documentation, C4 | `b7d5c1c8172f4af50ec26f50be0171d20b652c69` | Committed 2026-12-08 (parent C3): the same five documents, current-state "uncommitted" statements replaced. FIX1, C2, C3 and C4 were then pushed to `origin/develop` on 2026-12-08 as the fast-forward `fcdc165..b7d5c1c`; the local `origin/develop` ref is `b7d5c1c` | §53 |
| R-10 implementation (P8-9 entry gate) | `1ccccea5c024c6209a572d253dbbc21946831ff8` | Committed 2026-12-08 (parent `b7d5c1c`): the nine R-10 paths (§53.4); **local, not pushed** | §53.4 |
| R-10 documentation | The commit that adds this row (parent `1ccccea`) | Committed 2026-12-08: docs/09, 14 and 15; **local, not pushed** | §53.4 |

The rows marked "not reconciled here" are listed so that the sequence is complete; their canonical records need a separate documentation step. The "local, not pushed" entries in the FIX1, C2 and C3 rows record their state when written; all three are pushed since the 2026-12-08 fast-forward to `b7d5c1c`.

### 53.2 P8-7 — PostgreSQL persistence and the fenced authority lease (PARTIAL; committed `fcdc165`)

- **Authorization.** OD-18.8 (first increment on `e84ccae`, 2026-12-03); OD-18.9 (hardening; `pg@8.23.1` pinned exactly and `server/src/persistence/` approved as the location); OD-18.10 (protected drain and publication gate, built in an isolated copy); OD-18.11 Stage B (integration; trusted manifest `1380a2b0…` and the E0 pin installed); OD-18.12 (one local checkpoint commit, `fcdc165`, 48 paths, tree `cb2259d3…`); OD-18.13 (push).
- **Content.** Migrations `0001` – `0004`: database-enforced boundaries F-1 epoch fence (`AQ001`), F-2 forward-only round states (`AQ004`), F-3 reveal only after the round ended and the seed matches (`AQ005`), F-4 append-only reveals and audit (`AQ002`); observed-stale takeover; least-privilege roles `aquadive_migrator` / `aquadive_app` / `aquadive_reader`; single-trip fenced ingest (`aquadive_assert`, `AQ006`). `server/src/persistence/`: lease with monotonic and wall-clock deadlines and a clock-discontinuity check, round store with recovery, fenced spectate source, publication gate, drain controller, readiness, metrics. Protected change: Authority IPC **v4** `drain` operation (trusted manifest `1380a2b0…`, 46 files; engine bundle `2d1e5bf8…` unchanged). Development harness `dev/authority-pg-dev.cjs`. At `fcdc165` the server's `main.ts` reaches neither the Authority nor the database. (Since the uncommitted P8-8 runtime identity integration, §53.4, `main.ts` opens the identity database when `AQUADIVE_IDENTITY_ENABLED=true`; it still never reaches the Authority, the lease or round state.)
- **File-scope deviation from §29.** The lease lives in `server/src/persistence/lease.ts`, not `server/src/round/lease.ts`, because `src/round/` is a protected manifest directory.
- **Verification at the checkpoint** (isolated copy of the staged tree; Windows, Node 24.21.0, AC power, PostgreSQL 16.15 in WSL2): build and integrity verify OK; server 55 files, 1,223 passed, 0 failed; client 110 files, 2,715 passed. Linux evidence for the P8-7 PostgreSQL files exists only from the OD-18.16 run, which also carried the earlier P8-8 overlay (§53.5).
- **Open (unchanged).** Fenced round insert p99 < 5 ms is **not met** on the development hardware (5.75 – 6.19 ms on battery; ≈ 4.7 ms on AC) and has no reference-host qualification; OD-4 key custody for durable chain secrets is not decided (reveals of a failed Authority's ended rounds stay `lost`); D10 / OD-11 interrupted-round disposition; Linux suspend and clock behaviour on a reference host; assumptions A-1 (hypervisor pause freezing both clocks) and A-4 (kernel socket buffers); infrastructure-level publisher fencing; P8-11 chaos testing. **P8-7 stays PARTIAL and is not production-ready.**

### 53.3 FIX1 — Linux hard kill in the Authority end-to-end test (committed `7edca6b`)

`server/test/persistence/authority-e2e.test.ts` (test-only, +5 / −3): `B.proc.kill()` became `kill("SIGKILL")`, with comments. On Linux the default signal is SIGTERM, which the harness maps to a **planned drain** (the open round completes and the lease is released), so the test's expected interrupted round never occurred (Linux run 94 / 95, failure at line 258). On Windows `kill()` already terminates the process. This was a test defect, not a persistence or fencing defect. The Linux 95 / 95 rerun (§53.5) ran `fcdc165` + FIX1 + the earlier P8-8 overlay, not `fcdc165` + FIX1 alone. Committed as one path on 2026-12-07 (OD-18.18 Stage 0B), after the Stage 0A local backup; not pushed.

### 53.4 P8-8 — guest identity and WebSocket authentication (PARTIAL; committed locally, not pushed; not accepted)

**Authorization.** OD-18.14 (2026-12-03: P8-8 on `fcdc165`, guest accounts only); OD-18.15 (2026-12-07: option A, the draft-protocol amendment `auth.ok { playerId?, player? }` and the WebSocket wiring); OD-18.16 (2026-12-07: Linux transfer and PostgreSQL run on an owner-operated host); OD-18.17 (2026-12-07: independent read-only audit, **ACCEPT WITH CONDITIONS** scoped to guest-only, loopback, `buildApp(config, { identity })` only; findings S-1 … S-4 and a test-title nit); OD-18.18 (2026-12-07 – 12-08: completion plan in Stages 0 – 5, each stage authorized separately).

**What exists (§9.2 – §9.5, §19.2).** Migration `0005_p8_8_identity.sql` (`players`, `sessions`, `ws_tickets`; current SHA-256 `5dac575c360158ca34795bb77770b9ebeb269f27329d9fe0ec5ce88c17b2312c`); `server/src/identity/*`; `server/src/persistence/identity-store.ts`; routes `server/src/http/auth.ts` and `ws-ticket.ts`; gateway `auth.resume`. The routes and the gateway identity are registered **only** when `buildApp(config, { identity })` receives an `IdentityService`; the default app and the spectator mode are unchanged. Until the 2026-12-08 runtime identity integration (below) `main.ts` never passed one; it now does so only when identity is explicitly enabled. Guest accounts only (§9.2 model I-1); OAuth, password and operator methods are not built. Protocol: the OD-18.15 `auth.ok` amendment only (`src/protocol/README.md` §21; the P8-2 welcome pin is unchanged). No engine, RNG, fairness, wallet, ledger, scheduler, Authority, manifest, E0 or dependency change; the trusted manifest `1380a2b0…` is unchanged.

**OD-18.18 completion plan — what each stage did.**

| Stage | Item | Result | State |
|---|---|---|---|
| 0A | Full local backup of the working tree and a Git bundle | PASS; evidence outside the repository | — |
| 0B | FIX1 commit (§53.3) | `7edca6b` | Committed, local |
| 1 | **S-2 Option C** (audit finding S-2): the three guard functions run `BEFORE INSERT OR UPDATE` with `TG_OP` branches. I-7: rows are born trusted (guest kind only; `created_at` and a session's first `last_seen_at` equal `now()`; no session born revoked, no ticket born used). I-8: a moving timestamp must equal `now()`. `aquadive_app` gets column-scoped INSERT grants. The lifetime caps stay CHECK constraints | Implemented. The preservation gate for editing `0005` in place was **INCONCLUSIVE** (the state of the earlier qualification clusters was unrecorded). The owner authorized proceeding on an owner-decision basis: no qualification database needs preserving. `migrate.ts` refuses a changed checksum, so a residual database migrated with the old `0005` is refused, never altered | Uncommitted |
| 1 | **S-2 DST correction:** the session cap `interval '7 days'` became `interval '168 hours'`, an absolute 604,800 s that matches what the service writes; the calendar interval changed length across DST in the session TimeZone. `store.test.ts` gained 5 PostgreSQL tests over 5 time zones | `0005` → `5dac575c…` | Uncommitted |
| 1 | **S-3 logout** (audit finding S-3): lockout-exempt `revokeByToken` (one statement on the unique token digest; never writes `last_seen_at`); logout budget 10 / 60 s per address (PROVISIONAL); 204 and cookie clear only when no live session remains; 400 for an unreadable cookie (a behaviour change: it was 204), 429 past the budget, 503 on a store failure, all three keeping the cookie | 14 local tests; 5 PostgreSQL tests **not run**; 6 / 6 mutants killed | Uncommitted |
| 2 | **S-4 address keying** (audit finding S-4, first half): `addressKey()` keys IPv4 as itself, IPv4-mapped IPv6 as its IPv4, any other IPv6 by its /64, and every malformed value under one shared `invalid` key (fail closed). Applies to the identity limiters only | 24 tests; 13 / 13 mutants killed | Uncommitted |
| 2 | **S-5 limiter capacity** (audit finding S-4, second half): at most 100,000 keys per limiter; on overflow the oldest counter below its limit is max-merged into one of 131,072 secret-keyed shadow slots (count and window end kept), so eviction never restarts a window; a counter at its limit is never evicted; when every counter is at its limit, new keys are refused (fail closed); `record()` charges failures to the slot instead of dropping them | 24 tests; 16 / 17 mutants killed (the survivor only adds restriction). **Conditionally accepted by the owner for play-money local development only (2026-12-08); not a production security acceptance.** The deviation from the plan's "evict non-blocked first" (shadow slots, 131,072 slots, `record()`) is ratified for development only | Uncommitted |
| 2 | **N-1 sweep-failure logging** (plan item R-10): a failed revocation sweep is counted (`SessionBindings.sweepFailures`) and logged at error level with the error name and count only (never the message); the timer keeps running. Fail closed is not implemented (R-10: decide before money commands, P8-9) | 7 tests; 5 / 5 mutants killed | Uncommitted |
| 3 | **Cleanup:** mojibake in three `http.test.ts` titles (lines 98, 129, 242); `server/README.md` §25 status and SQLSTATE split (`AQ020` guards, `23514` CHECKs, `42501` privileges); two strengthened `store.test.ts` assertions | Identity tests 129 passed / 53 skipped (PostgreSQL), identical before and after | Uncommitted |
| 4 | Full regression, Linux PostgreSQL qualification, performance and security testing | **DEFERRED by the owner to the final fundamental QA milestone. Not run and not passed** (§53.6) | — |
| 5 | This documentation reconciliation | docs 04 / 09 §53 / 14 / 15 / 16 | Uncommitted |

**Git state after the checkpoint (2026-12-08).** The "Uncommitted" entries in the State column above record each stage's state when it was done. The Stage 1 – 3 results and the runtime identity integration are now committed locally in C2 `1910959`, and the Stage 5 documents in C3 `24ff55f` (§53.1). Neither commit is pushed. A commit is a development checkpoint, not an acceptance: P8-8 stays **PARTIAL and NOT FINALLY ACCEPTED**, PostgreSQL qualification of the current implementation is **NOT RUN**, and Stage 4 stays **DEFERRED** to the final fundamental QA.

Audit finding S-1 (one role, `aquadive_app`, writes both identity rows and P8-7 round and lease rows) is **not addressed**; it maps to the open decision on a separate identity database role (§53.7).

**Runtime identity integration (owner directive "P8-8 Runtime Identity Integration", 2026-12-08, after Stage 5; not an OD-18.18 stage). IMPLEMENTED for local development, disabled by default; committed locally in C2 `1910959`, not pushed; not accepted.** _(Until 2026-12-08, P8-8 post-checkpoint update: "uncommitted".)_ Four paths: `server/src/main.ts` and `server/src/config.ts` (modified), `server/src/identity-runtime.ts` and `server/test/identity/runtime.test.ts` (new).

- **Disabled by default.** Identity starts only with `AQUADIVE_IDENTITY_ENABLED=true`. Without it `main.ts` builds exactly `buildApp(config)`: no P8-8 route is served and `auth.resume` stays `server-busy`. `parseIdentityConfig` is separate from `ServerConfig`, so the database URL never reaches the gateway (it is redacted when serialized). It refuses `AQUADIVE_IDENTITY_DATABASE_URL` without the switch, and the switch with `NODE_ENV=production`, with a non-loopback server bind or without a URL.
- **Database URL.** `AQUADIVE_IDENTITY_DATABASE_URL` is deliberately distinct from the development harness's `AQUADIVE_DATABASE_URL`. It is checked by `persistence/db.ts`: `postgres://`, loopback host only, no host override. It is a secret and never appears in a log line or an error.
- **Startup checks, fail closed, in order.** `migrations-directory` (the server package's `migrations/` is readable and not empty); `database-url`; `database` (the database answers within the pool's 5 s connect and statement timeouts); `migrations` (`schema_migrations` holds exactly the server's migration files, by version **and** checksum, the P8-7 readiness rule; a database never migrated, behind, ahead or changed is refused; migrations are **never applied** at startup); `role` (`assertLeastPrivilege`: no owner, superuser, DELETE, TRUNCATE or DDL rights; since §54.7 replaced by role R1 before `migrations` and role R2 after it, `aquadive_identity` only). A failure exits with code 1 and one JSON line `identity startup failed` with the stage and a value-free detail (a SQLSTATE, a Node error code or an error name; never a driver message, URL, user name or password). The server never listens.
- **Pool and shutdown.** The runtime owns its pool (at most 4 connections, `application_name` `aquadive-identity`). The app's `onClose` hook stops the revocation sweep and then ends the pool, after every socket and request has finished. A refused startup ends the pool before the process exits; if the app cannot be built, the runtime is closed.
- **Verification (Windows, no PostgreSQL).** Focused run: 168 passed, 16 skipped (PostgreSQL) over nine test files, of which `runtime.test.ts` has 44 passed and 3 PostgreSQL tests skipped. A compiled scratch-build startup probe passed. Mutants M1 – M9 were killed and the comment-only control survived. M10 (pool left open after a refused start) survives without PostgreSQL; only the PostgreSQL test catches it. **Real PostgreSQL runtime qualification: NOT RUN.** No production activation, no deployment and no final acceptance.
- **Unresolved runtime limitations:** recorded in §53.7, not decided.

**R-10 — session revocation fail-closed for privileged commands (owner directive "P8-9 Entry Gate — R-10 Session Revocation Fail-Closed", 2026-12-08; the security prerequisite before any money command). IMPLEMENTED LOCALLY; committed locally as `1ccccea`, not pushed; conditionally accepted by the owner for play-money local development only (2026-12-08); not qualified.** For privileged commands it replaces the N-1 state "fail closed is not implemented" (Stage 2 row above, which records the state at that time). Nine paths: `server/src/identity/bindings.ts` and `service.ts`; `server/src/gateway/connection.ts`, `request-policy.ts` and `server.ts`; `server/README.md` §25; `server/test/identity/connection-auth.test.ts`, `sweep-errors.test.ts` (comments only) and the new `revocation-fail-closed.test.ts` (21 tests). No migration, identity store, engine, RNG, fairness, wallet, ledger, Authority, scheduler, manifest or E0 change.

- **Eligibility.** `SessionBindings.eligibility()` answers "eligible" only while the sweep runs (`start()` and no `stop()`; a stop forgets every verification), the connection is still bound to the session, and the session was verified live by the store within `verificationFreshnessMs` on BOTH the monotonic and the wall clock (each elapsed time in [0, bound]; a suspended host or a wall-clock step fails closed). Default bound **2,000 ms, PROVISIONAL** (owner decision D1): not a production policy and not a final security acceptance; configurable within [2 × sweep interval, 30 s].
- **Verification stamps.** A stamp is taken BEFORE its statement is sent: the ticket redemption, or a successful sweep for the sessions it covered and found live. Stamps are ordered by issue, so a late, older answer never replaces a newer verification. **Failed, overdue and pending sweeps never refresh eligibility**, nor does a sweep that answers after `stop()`. Only one sweep query is in flight; one pending past the bound is logged once (`identity session sweep overdue`, `SessionBindings.overdueSweeps`).
- **Gateway boundary.** `request-policy.ts` `PRIVILEGE` (exhaustive over the request types; `bet.place`, `bet.cashout` and `bonus.pick` are privileged) routes every privileged request to `GatewayConnection.onPrivilegedCommand`, which runs the guard `authorizePrivileged()` first. **Future money handlers (P8-9 / P8-10) must be placed in its verified `decision.ok` branch and nowhere else. None is implemented:** the money commands stay disabled with the same answers as before (anonymous `auth-required`, authenticated `server-busy`); a refusal because the session is not verified is logged at info level with its reason. Spectator mode is unchanged.
- **Not done (owner decisions D2, D3).** No client-side PostgreSQL query timeout for the sweep (D2: deferred to a separate focused decision; meanwhile a sweep that never answers keeps privileged eligibility refused). No WebSocket is closed automatically because its verification is stale (D3); this is not permission to run privileged commands.
- **Verification (Windows, Node 24.21.0, no PostgreSQL).** Focused identity, gateway and spectate run: **313 passed / 56 skipped (PostgreSQL)**; the identity directory alone 194 / 56 (was 173 / 56). Integrity build and boundary tests: **23 passed**. `tsc`, ESLint and Prettier clean on the touched files. Mutation self-check: **11 / 12 killed**. The survivor M2 (refreshing a covered session without checking that its binding is still the one the sweep started with) is equivalent: a binding replaced or removed while the sweep was pending is never read again, so refreshing it cannot be observed and no test can kill it; the check is kept as defence in depth. **Full PostgreSQL and security qualification: NOT RUN** (D4; §53.6). Full server and root suites not rerun.

### 53.5 Qualification evidence — earlier bytes versus the current bytes

| Run | Bytes tested | Environment | Result | Evidence for the current tree? |
|---|---|---|---|---|
| OD-18.14 (2026-12-03) | First P8-8 increment | Windows Node.js → PostgreSQL 16.15 in local WSL2 (since removed by the owner) | Server 58 files, 1,267 passed with PostgreSQL; `/ws-ticket` p99 8.8 – 11.2 ms; 8 / 8 mutants killed | No |
| OD-18.15 (2026-12-07) | + WebSocket authentication | Windows, no PostgreSQL | Root 2,754 passed; server 1,238 passed / 83 skipped / 5 todo; 12 / 13 mutants killed (survivor equivalent) | No |
| OD-18.16 (2026-12-07) | `fcdc165` + P8-8 overlay (36 paths, `0005` SHA-256 `81d0b0ab…`) + FIX1 | Owner-operated Ubuntu 24.04 host, Linux Node.js 24.21.0, private PostgreSQL 16 cluster on 127.0.0.1 | The ten PostgreSQL test files only (not the 61-file suite): 94 / 95 before FIX1, **95 / 95 with FIX1**; `/ws-ticket` p99 9.66 ms measured, not asserted; evidence archive `1a8e7104…` | **No.** Migration `0005` and the S-2 … N-1 code changed afterwards |
| OD-18.18 S-2 DST correction (2026-12-08) | S-2 + DST correction | Windows, no PostgreSQL | Server 1,238 passed / 94 skipped / 5 todo; root 2,754 / 2,754 at `--maxWorkers=4` (at default concurrency on battery two DOM tests time out; they pass alone); build integrity OK, engine `2d1e5bf8…` | No PostgreSQL; predates S-3 … Stage 3 |
| OD-18.18 S-3 … Stage 3 (2026-12-08) | Current | Windows, no PostgreSQL | Identity tests only: 129 passed / 53 skipped (PostgreSQL); `tsc` and Prettier clean; ESLint clean apart from one pre-existing finding (§53.7) | Identity directory only; full server and root suites and the build not rerun |
| Runtime identity integration (2026-12-08) | Current (adds `main.ts`, `config.ts`, `identity-runtime.ts`, `runtime.test.ts`) | Windows, no PostgreSQL | Focused run: 168 passed / 16 skipped (PostgreSQL) over nine files; compiled scratch-build startup probe OK; mutants M1 – M9 killed, M10 survives without PostgreSQL | Focused files only; full server and root suites, the production build and PostgreSQL not run |
| R-10 (2026-12-08) | Current (`1ccccea`) | Windows, no PostgreSQL | Focused identity, gateway and spectate run 313 passed / 56 skipped (PostgreSQL); integrity build and boundaries 23 passed; mutants 11 / 12 killed (M2 equivalent) | Focused files only; full server and root suites, the production build and PostgreSQL not run |

**Current PostgreSQL qualification: NOT RUN.** No PostgreSQL test has run against migration `0005` `5dac575c…`, against S-2 … N-1, against the runtime identity integration or against R-10. The host used by OD-18.16 has been deleted (owner declaration), the local WSL2 cluster was removed by the owner and must not be reinstalled, and **no authorized Linux host exists** (blocker B-1). The OD-18.18 transfer package prepared for the S-2 qualification (`c6e2b826…`) is **stale** since S-3 and must be rebuilt from the tree that is to be qualified.

### 53.6 Outstanding test obligations (Stage 4 — DEFERRED to the final fundamental QA milestone; NOT PASSED)

The owner deferred Stage 4 on 2026-12-08. It is **not** passed, waived or replaced by any earlier run. Before P8-8 can be accepted:

1. **Environment.** An owner-authorized Linux host (B-1); a transfer package rebuilt from the tree to be qualified, with verified hashes; Node.js 24.21.0; PostgreSQL 16; a loopback superuser test URL; `log_statement = none` (and `log_min_error_statement` raised above `error`) while the roles are bootstrapped, so that no role password is logged.
2. **PostgreSQL qualification of the current bytes.** Every PostgreSQL-gated server test file: for P8-8, `store.test.ts` (25), `http.test.ts` (14), `ws-auth.pg.test.ts` (10), the 5 PostgreSQL tests of `logout.test.ts` and the 3 of `runtime.test.ts`; for P8-7, the persistence test files. The expected counts must be derived again from the tree at that time: the earlier expectations (10 files / 106 tests; full server suite 1,332 passed / 0 skipped / 5 todo) predate S-3 … Stage 3. Behaviour that has **never** run on a real database: the S-2 guards and column grants (including whether a self-GRANT answers `42501` or a warning), the `168 hours` CHECK under non-UTC time zones, the `revokeByToken` statement, the Stage 3 dead-pool assertions, the `schema_migrations` checksum of `0005` (expected `5dac575c…`), and the runtime identity startup against a real database (migration checksum refusal, `assertLeastPrivilege` role enforcement, release of the identity pool after a refused start and at shutdown, mutant M10), and the R-10 sweep verification against a real database (privileged eligibility lost during a store outage or a hung query and regained only after a successful sweep).
3. **Full regression.** Full server suite with PostgreSQL on Linux; full root suite; full-project ESLint; production build with integrity verification (manifest `1380a2b0…`, engine `2d1e5bf8…`) and the E0 pins.
4. **Performance.** `/ws-ticket` p99 < 20 ms (§29 P8-8 item 7) asserted (`AQUADIVE_PERF_ASSERT=1`) on the reference environment; the P8-7 persistence target (§53.2).
5. **Security.** S-5 load and adversarial tests (long distinct-key floods, slot saturation, collateral restriction); the §29 P8-8 security tests (token in URL, ticket reuse, CSRF on `/ws-ticket`, session fixation, brute-force limits) against PostgreSQL; R-10 under Linux suspend and wall-clock steps, and the provisional 2,000 ms freshness bound under real database latency; an independent acceptance audit of the final bytes.

### 53.7 Open decisions, risks and known limitations (carried forward)

**Owner decisions — OPEN.**

- **OD-13** (identity methods): **OPEN.** Only guests exist.
- **OD-21** (data protection and log retention): **OPEN.** No row is ever purged; request logs carry the peer address (`remoteAddress`), so OD-21 must cover logs too. The plan proposals R-7 (retention 24 h / 30 d / 90 d, logs ≤ 14 d) and R-8 (a maintenance role in a migration `0006`) are not ratified.
- **R-12** (OD-18.18 plan ratification item): **UNCONFIRMED.** No owner-confirmed text or ratification is recorded.
- **Provisional rate limits** (not owner-approved policy; §9.5): guest creation 5 / 10 min per address; 20 failed credentials / min per address, then a lockout for the window; 10 logout statements / min per address. Only `/ws-ticket` 10 / min per session is approved. All limiter state is per process and resets on restart.
- A separate database role for identity (audit finding S-1).
- One session per player and close code 4009 "superseded" (§8.4 OD-default): not built.
- Whether `auth.ok.playerId` becomes required before release.
- **R-10 (privileged commands fail closed): IMPLEMENTED LOCALLY** (§53.4). Still open: the 2,000 ms freshness bound (**PROVISIONAL**, D1); a client-side PostgreSQL sweep query timeout (**DEFERRED** to a separate focused decision, D2); whether to close sockets whose verification is stale or after repeated sweep failures (not done, D3). _(Until 2026-12-08, R-10 checkpoint, this read: "The fail-closed threshold for failing revocation sweeps (R-10): before money commands (P8-9).")_
- **Runtime `main.ts` identity wiring:** **IMPLEMENTED for local development** (owner directive of 2026-12-08; committed locally in C2 `1910959`, not pushed, where until the checkpoint this read "uncommitted"; §53.4), disabled by default. Real PostgreSQL runtime qualification is **NOT RUN**; production activation is **not authorized**. _(Until 2026-12-08, runtime identity integration, this read: "Runtime `main.ts` identity wiring: not implemented and not authorized. §29 P8-8 names no `main.ts` or configuration scope, and the executable serves no P8-8 route.")_

**Runtime identity integration — unresolved limitations (2026-12-08; recorded, not decided).**

- **`/health/ready` ignores the identity database.** With identity enabled the server reports `ready` while the identity database is unreachable; identity requests then fail with store errors.
- **Empty browser Origin allow-list.** `AQUADIVE_WS_ALLOWED_ORIGINS` defaults to empty. Identity still starts, but every identity POST (`/auth/guest`, `/auth/logout`, `/ws-ticket`) needs an allow-listed `Origin` and is refused with 403, from a browser or not.
- **No standalone migration command.** The runtime never applies migrations, and the server package has no migration script; today only the development harness `dev/authority-pg-dev.cjs` and the test helpers apply them.
- **Separate identity database role (audit finding S-1): OPEN.** The runtime accepts any role that passes `assertLeastPrivilege`; in practice that is `aquadive_app`, which the P8-7 Authority also uses. _(Since §54.7, implemented locally and not yet qualified on PostgreSQL: the runtime accepts only `aquadive_identity`.)_ _(Update 2026-12-27: qualified on Windows PostgreSQL 16.16, §55.1; migration 0010 then revoked the identity grants of `aquadive_app`, §56. Linux is pending.)_
- **Not qualified on a real database:** role enforcement, migration-checksum refusal and connection cleanup (M10).
- Every other open P8-8 security and policy decision above stays open.

**Risks and known limitations.**

- **S-5 availability and collision risks.** Keys that share one of the 131,072 shadow slots share its restriction. Under a long flood of distinct keys, slot counts ratchet upward, so new keys arrive already at their limit; the limiter then degrades to fail closed (never fail open), which is an availability (denial-of-service) risk. Restriction can outlast a flood by up to one window, and evicted keys' windows grow longer. A whole IPv6 /64 and every CGNAT user behind one IPv4 address share one key. State is per process.
- **R-2 database enforcement gap (remaining).** Plan item R-2 asked `0005` to restrict `players` INSERT to `kind = 'guest'`, `status = 'active'` and `external_ref IS NULL`. The database enforces `kind = 'guest'` (guard, `AQ020`) and, for guests, `external_ref IS NULL` (CHECK, `23514`). **`status = 'active'` at INSERT is not a database rule:** for `aquadive_app` it holds only because its column grant omits `status` (default `'active'`); a role with table-level INSERT (the schema owner `aquadive_migrator`, or a superuser) can create a disabled guest. The table owner and a superuser can also disable the guards.
- **ESLint.** A pre-existing `no-explicit-any` finding at `server/test/identity/http.test.ts:20` (`json: () => any`) is not fixed (outside the Stage 3 scope).
- **Session sweep: timeout and failure policy.** `db.ts` sets a server-side `statement_timeout` (5 s default) but no client-side query timeout. A network partition could therefore hang a sweep query; while it hangs, later sweep ticks start nothing, the sweep is logged once as overdue once it passes the freshness bound, and privileged commands are refused (R-10). Not fixed (D2; P8-11 chaos territory). No socket is closed: while sweeps fail or hang, sessions ended by another process, by expiry or by idleness stay connected, but they are not eligible for privileged commands. _(Until 2026-12-08, R-10 checkpoint, this read: "while it hangs, later sweep ticks are skipped without a log line. Not fixed (P8-11 chaos territory). The failure policy is log-and-count only: while sweeps fail, sessions ended by another process, by expiry or by idleness stay connected.")_
- **WebSocket-only activity does not refresh the session.** Only HTTP cookie authentication (`GET /auth/session`, `POST /ws-ticket`) advances `last_seen_at`. A player active only over the socket reaches the 24 h idle limit, and the sweep then closes the connection (`auth-expired`, 4003).
- **Gateway connection registry.** The per-address concurrent WebSocket cap and the spectate path key on the raw `request.ip`; the S-4 normalization is not applied there, so addresses rotated inside one IPv6 /64 count separately.
- **Earlier evidence.** The OD-18.14 – OD-18.16 PostgreSQL and Linux results are not evidence for the current bytes (§53.5).

### 53.8 Colliding labels (adds to §51.2)

| Label | Meanings |
|---|---|
| OD-18 vs OD-18.1 … OD-18.18 | OD-18: the float-determinism decision (§16.9, §31.3), unchanged and open. OD-18.x: the owner's directive numbers for the P8-4 closeout, spectator, P8-7 and P8-8 work packages |
| R-1 … R-12 | (a) The risk register (§32, §34.13; there R-12 = event-loop lag decides cashouts). (b) The P8-4b-2 R-1 / R-1b remediations (§46). (c) The P8-7 residuals R-1 … R-5 (server README §24.1). (d) The OD-18.18 plan ratification items (R-2 `players` INSERT restriction, R-3 logout, R-6 limiter, R-7 retention, R-8 maintenance role, R-10 sweep failures, R-11 README placement, R-12 unconfirmed) |
| S-1 … S-5, N-1 | OD-18.17 audit findings S-1 … S-4 and the OD-18.18 work items S-2 … S-5 and N-1; unrelated to Stage S1, the repository layouts S1 / S2 (§6.2) and SD-1 … SD-10 |
| Stage 0 … 5 | The OD-18.18 plan stages. Its Stage 1 is not Stage 1 — Isolated Authority Host (§47); its Stage 2 is not Authority Stage 2, which stays open |
| I-1 … I-8 vs I-1 … I-4 vs I-07 | The `0005` database invariants (server README §25) vs the identity models of §9.2 (I-1 guest … I-4 operator) vs the iPhone lock-audio issue I-07 (docs/19) |
| D-1 … D-9, D-1 … D-8 | The OD-18.18 plan directions and the S-2 reassessment gaps; unrelated to the owner product decisions D-0 / D-1 (docs/04) and the P8-4-0 decisions D-1 – D-3 (§41) |
| M1 | Money Integrity (docs/07 §23) vs the loopback Classic spectator commit `e84ccae` |

### 53.9 Unchanged by this reconciliation

No source, test, migration, manifest, E0 pin or dependency changed. The decision register (§31.3) and the milestone definitions (§29) are unchanged; OD-13 and OD-21 stay open. The §52 statements (P8-4 INCOMPLETE, Authority Stage 2 OPEN, P8-5 BLOCKED) are kept as written. Phase 7 stays **In Progress** under D-1; Endless V2 stays deferred under D-0; Classic V1.0 stays **play-money only** and is not accepted. Committing or pushing P8-8 or these documents, runtime integration, P8-9 and the final QA each require separate owner authorization. _(Added 2026-12-08: the runtime identity integration was then authorized and implemented for local development, §53.4; the other items still need separate authorization, as does any production activation.)_ _(Added 2026-12-08, P8-8 post-checkpoint update: P8-8 and these documents were then committed locally as C2 `1910959` and C3 `24ff55f`; neither is pushed. Pushing, P8-9, production activation and the final QA still need separate owner authorization.)_ _(Added 2026-12-08, R-10 checkpoint: FIX1 and P8-8 C2 – C4 are pushed (`fcdc165..b7d5c1c`). R-10 is committed locally as `1ccccea` together with its documentation commit; neither is pushed. Pushing them, P8-9 Wallet / Ledger (not started), production activation and the final QA each still need separate owner authorization.)_ _(Added 2026-12-09, P8-9 documentation reconciliation: P8-9 was then started under separate owner authorizations and is IN PROGRESS; see §54.)_

## 54. P8-9 Wallet / Ledger development record (documentation reconciliation, 2026-12-09)

**Status of this section.** Documentation only (owner authorization "P8-9 — Post-OD-H2 Documentation Reconciliation", 2026-12-09). It records what was built and verified under the P8-9 owner authorizations from 2026-12-08 to 2026-12-09 and what is still open. **It ratifies no decision, accepts no work package and authorizes nothing.** The operational detail stays in `server/README.md` §26 (P8-9a), §27 (P8-9b), §28 (P8-9c-1) and §29 (P8-9d); this section is the canonical summary. **P8-9a – P8-9d = completed Windows development checkpoints, committed and pushed. P8-9 Wallet / Ledger overall = IN PROGRESS** (not complete, not accepted). Nothing is wired into the gateway, startup or gameplay; the money commands stay disabled (§53.4). PLAY MONEY ONLY. **P8-10 is NOT AUTHORIZED.** The P8-9 milestone definition (§29) and the decision register (§31) are unchanged by this section.

_P8-9a, P8-9b, P8-9c-1, P8-9d-1, P8-9d-3 and P8-9d-4 are the owner's technical subdivisions of the §29 P8-9 milestone, not new milestones. P8-9d-2 and the P8-9d-4 OD-H2 design and feasibility work were read-only or isolated and changed nothing in the repository._

### 54.1 Git checkpoints (VERIFIED)

| Work                                                                                  | Commit                                     | Paths | Git state (2026-12-09)                               | Canonical record |
| ------------------------------------------------------------------------------------- | ------------------------------------------ | ----- | ---------------------------------------------------- | ---------------- |
| P8-9a — play-money double-entry ledger core (isolated, not wired)                     | `299dcee`                                  | 16    | Pushed; ancestor of `origin/develop`                 | README §26       |
| P8-9b — migration 0006 and `PgLedgerStore` (incl. its test-fixture FIX1)              | `b084fae`                                  | 12    | Pushed; ancestor of `origin/develop`                 | README §27       |
| P8-9c-1 — read-only ledger reconciliation (incl. its FIX1)                            | `550edf5`                                  | 7     | Pushed; ancestor of `origin/develop`                 | README §28       |
| P8-9d-1 — authority fence-race qualification (test only)                              | `ba4fe5f`                                  | 1     | Pushed; ancestor of `origin/develop`                 | README §29       |
| P8-9d-3 — migration 0007, `UNIQUE (game, epoch)`                                      | `39680ea`                                  | 8     | Pushed; ancestor of `origin/develop`                 | README §29       |
| P8-9d-4 OD-H2 — migration 0008, Authority Lease Integrity (incl. the OS-suspend FIX1) | `ed788bef64ea83b09942941e7acd91eaa818fe2e` | 13    | Pushed; `HEAD` = `origin/develop` = remote `develop` | README §29       |

The R-10 commits `1ccccea` and `bf4f924` (§53.1, recorded there as "local, not pushed") and the R-10 D2 commit `2e92f87` (`fix(server): bound R-10 PostgreSQL session sweep queries`, not recorded in §53) are also ancestors of `origin/develop`; they are not reconciled here.

_Later checkpoints (added 2026-12-10, §55; the table above is kept as the 2026-12-09 record):_

- `35425e2`: this documentation reconciliation.
- `8517f3e`: migration 0009 (§54.6).
- `93316d2`: identity runtime adoption and G-1 (§54.7).

All three are pushed. `93316d2` = `origin/develop` = remote `develop`.

### 54.2 Built and verified (VERIFIED; Windows development evidence only)

- **P8-9a (README §26).** Ledger core with integer minor units, posting rules, idempotency keys and digests, `WalletPort`, a memory oracle and a pure `reconcile()`. 124 tests passed without a database, including a seeded property campaign of 1,000 sequences × 100 operations against an independent model. Test-model evidence only.
- **P8-9b (README §27).** Migration `0006` (schema only, **no currency row**; append-only transactions and entries, deferred zero-sum and completeness checks, one terminal settlement per bet, epoch fence on round-scoped kinds, column-scoped grants for `aquadive_app`) and `PgLedgerStore`. After the test-fixture FIX1, three consecutive runs of `pg-schema` + `pg-store` passed 24 / 0 / 0 each on PostgreSQL 16.16 (Windows).
- **P8-9c-1 (README §28).** On-demand, unwired, read-only `LedgerReconciler` (option R-B: `aquadive_app` inside a verified `REPEATABLE READ READ ONLY` transaction, ROLLBACK only). First real-PostgreSQL run failed 2 / 17 / 0 on a page-ordering defect; after FIX1 the fresh run passed 19 / 0 / 0.
- **P8-9d-1 (README §29).** `pg-fence-race.test.ts` T1 – T5 passed 5 / 5 and T4 demonstrated a fencing bypass on migrations 0001 – 0006 (a direct epoch update did not wait for an open fenced unit).
- **P8-9d-3 (README §29).** Migration `0007` makes `epoch` a key column (`UNIQUE (game, epoch)`), so an epoch change waits for every open fence. After a reconciler test-fixture FIX1: compatibility 230 / 0 / 0, catalog 27 / 27, T1 – T5 5 / 5 twice.
- **P8-9d-4 OD-H2 (README §29).** Migration `0008`: AFTER-row lease transition guard (AQ040), deferred acquisition-audit check (AQ041), INSERT / DELETE / TRUNCATE of the lease refused, partial audit index, catalog self-check (AQ011). Stage A3: Gates A 37 / 37, B 264 / 0 / 0, C 68 / 68, D 5 / 5 twice, the 43-case compatibility inventory passed; Gate E stopped at 221 / 1 on a Windows OS-suspend test-fixture defect. After the fixture FIX1: `os-suspend` alone 3 / 3 consecutive passes and **Gate E 222 / 0 / 0 / 0**.

Evidence (outside the repository, `%LOCALAPPDATA%\AQUADIVE-PGQ\p8-9b\evidence`, each with a `SHA256SUMS` manifest): `c1` `f252bce7…`, `c1-fix1` `06ac62a2…`, `d1` `13d23e77…`, `d3` `7b42a601…`, `d3-fix1` `e8cce1bb…`, `d3-fix1-qual` `07372645…`, `d4-feas` `29d3e79c…`, `d4-a3` `ddf852ab…`, `d4-a3-fix1` `1953db79…`, `d4-a3-fix1-qual` `53c67c34…`, `d4-checkpoint` `98875061…`.

### 54.3 The §29 P8-9 definition against the current state (the definition is unchanged)

| §29 item                                                                                         | Current state                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Goal: double-entry play-money ledger with invariants and reconciliation                        | Ledger, invariants and an on-demand reconciler exist for development; not wired. **IN PROGRESS**                                                                                                                                                                                                 |
| 3 File scope: migrations incl. `idempotency` and `outbox`; reconciliation job                    | Ledger tables in `0006`; the `idempotency` and `outbox` tables and the bets table are recorded as P8-10 work (README §26 "Limits"); the scheduled reconciliation job is **OPEN**                                                                                                                 |
| 5 Acceptance: property tests over 10^5 random operation sequences                                | P8-9a ran 1,000 sequences × 100 operations (10^5 operations). Decided 2026-12-28: 10^5 **sequences** are required; run and passed in memory on 2026-12-31 (§67)                                                                                                                                                    |
| 5 Acceptance: append-only enforced; reconciliation 0                                             | Enforced in `0006` (AQ002) with Windows development evidence (README §27). The on-demand reconciler ends with `consistent`, 0 findings, on uncorrupted data in the Windows qualification runs (for example T5 and Gate C, README §29); no scheduled reconciliation exists. Linux **UNQUALIFIED** |
| 6 Security tests: UPDATE / DELETE denied for the app role; no negative balance under concurrency | Covered by `pg-schema` / `pg-store` with Windows development evidence only (README §27); PostgreSQL mutation testing **OPEN**                                                                                                                                                                    |
| 7 Performance: ledger tx p99 < 20 ms at 500 tx/s                                                 | **NOT MEASURED; OPEN**                                                                                                                                                                                                                                                                           |
| 9 Owner decisions: OD-2, OD-15                                                                   | OD-2 play money only confirmed for P8-9a (D-B). OD-15a (permanent currency and seed migration) and OD-15b (grant amount, top-up) **OPEN**                                                                                                                                                        |
| 10 Commit                                                                                        | Delivered as the subdivided commits of §54.1, not as the single commit named in §29                                                                                                                                                                                                              |

### 54.4 Status classification

- **OWNER-APPROVED (as recorded in README §26 – §28, the migration headers and the P8-9d owner authorizations).** P8-9a D-A (contract L-1 – L-10 ratified for development) and D-B (OD-2: play money only); P8-9b D-1 (option B: `0006` has no currency row; `AQC` exists only in disposable test databases); P8-9c-1 D-1 (on-demand, unwired reader) and D-2 (R-B, **local development only**; not an auditor role); OD-H1 (Mitigation A, implemented as `0007` under the P8-9d-3 authorization); OD-H4 (a new migration is applied only to fresh disposable test databases while no Authority runs; restated in the `0007` and `0008` headers); OD-H6 (Linux PostgreSQL qualification required before acceptance); the 0008 function-EXECUTE convention (P8-9d-4 Stage A1); each checkpoint commit and push of §54.1.
- **VERIFIED.** §54.1 and §54.2, on one Windows development machine with PostgreSQL 16.16.
- **PROPOSED (not approved).** A Security & Roles design gate for R-A and credential separation, recommended by the read-only P8-9 roadmap reconciliation of 2026-12-09; it is not authorized and no design is chosen.
- **OPEN.** R-A auditor role and credential design; scheduled reconciliation, alerts, metrics, kill switch and stop-new-rounds (§23.3); the OD-H2 residual security limitations (README §29: shared credentials, unauthenticated holders, possible live-lease takeover and unbounded renewal by a credential holder, fabricated audit rows, the transaction-ID lifecycle assumption, the undecided release audit, owner and superuser bypass); the property-sequence interpretation (§54.3); PostgreSQL mutation testing and the ledger performance target; OD-15a and OD-15b; final financial-integrity acceptance.
- **UNQUALIFIED.** Linux PostgreSQL (no authorized Linux host); PostgreSQL major versions other than 16; production load, chaos and suspend behaviour on a reference host. The live-lease takeover and renewal limitations are findings from static inspection, not demonstrated attacks.

### 54.5 Unchanged by this reconciliation

No source, test, migration, manifest, E0 pin, configuration or dependency changed. §29 (milestone definitions) and §31 (decision register) are unchanged; earlier statements that P8-9 was "not started" (§53, docs/14, docs/15, docs/16) are kept as dated records with notes. P8-7 stays PARTIAL; P8-8 stays PARTIAL and not accepted; Classic V1.0 stays **play-money only** and is not accepted. Any R-A or credential work, scheduled reconciliation, Linux qualification, wiring, production activation and **P8-10** each require separate owner authorization.

### 54.6 Security & Roles Stage A: migration 0009 (IMPLEMENTED LOCALLY, uncommitted; PostgreSQL qualification pending)

> **Status update (2026-12-10; the heading and text below are kept as the original record).** Windows PostgreSQL 16.16 Stage B PASSED: full regression 247/0/0/0. Committed as `8517f3e` and pushed. Linux qualification is pending. Not operationally activated. See §55.

Owner decisions D-1 – D-6 (2026-12-09), restarted under A-1 – A-3 after scope blockers B-1 and B-2. Migration `0009_p8_9_security_roles` (normalized SHA-256 `25c7455c6436d9b587107d1697d407c5d0fa1a3828f3eef243f9b41855111736`) is expand-only and grants only. It adds `aquadive_identity` (exactly 0005's identity grants, plus the startup read of `schema_migrations`; not used by the runtime yet) and `aquadive_auditor` (SELECT only, the columns `LedgerReconciler` reads). It revokes nothing from `aquadive_app`, creates no object, writes no data and leaves 0001 – 0008 byte-identical. `LedgerReconciler` now refuses every role except a verified `aquadive_auditor` with `role-unverified` (D-5; replaces R-B). The bootstrap must run as a superuser (D-6). Details: server README §30. **Status:** static checks and non-PostgreSQL tests only. Stage B (Windows PostgreSQL 16.16), the identity runtime adoption (D-7), the contract migration, per-instance Authority roles and holder-bound fencing remain separately gated. P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.

### 54.7 Identity runtime adoption Stage A (IMPLEMENTED LOCALLY, uncommitted; PostgreSQL qualification pending)

> **Status update (2026-12-10; the heading and text below are kept as the original record).** The PostgreSQL cases HAVE run, on Windows PostgreSQL 16.16:
>
> - Identity Runtime Stage B: 320/320.
> - G-1 Stage B, first attempt: FAILED, 106/108 (N4 test defect).
> - G-1 Stage A.1: N4 corrected.
> - G-1 Stage B R2: 360/360; N4 2/2; races 5/5 twice.
>
> Committed as `93316d2` and pushed. Linux qualification is pending. See §55.

Owner decisions O-1 – O-5, O-7, O-8 and O-10 (2026-12-10) on `8517f3e`; O-6 (re-verification per connection) and O-9 (PUBLIC advisory locks) stay OPEN. The identity runtime (`server/src/identity-runtime.ts`) now accepts only the `aquadive_identity` login of migration 0009, with no fallback to `aquadive_app` or any other role and no new configuration variable (`AQUADIVE_IDENTITY_DATABASE_URL` keeps its name). Startup order: `migrations-directory`, `database-url`, then on the database **R1** (`persistence/roles.ts` `verifyIdentityRole`: `session_user = current_user = aquadive_identity`, unelevated, NOINHERIT, no role membership in either direction, owns nothing, no database CREATE / TEMPORARY or schema CREATE) BEFORE `schema_migrations` is read, then `migrations`, then **R2** (`verifyIdentityPrivileges`: the role's direct table and column ACL entries equal 0009's lists exactly, without grant option; no PUBLIC relation or column grant outside the system schemas; exact effective relation privileges; EXECUTE on exactly the three identity guards). Refusals are stage `role` with one fixed detail (`unexpected-role`, `elevated`, `inherits`, `membership`, `owner`, `create`, `grants`, `functions`); query failures stay stage `database`; migration failures stay `migrations`; the pool is always ended and the server never listens. `assertLeastPrivilege` and `privilegeReport` (the Authority's check) are byte-identical and no longer used by the identity runtime. `aquadive_app` keeps its identity grants (no revocation, no Migration 0010). Details: server README §31.

**Status:** static checks and non-PostgreSQL tests only; the PostgreSQL cases are written and NOT run. Stage B (Windows PostgreSQL 16.16) must qualify the catalog assumptions before this is claimed; Linux qualification is required before final P8-9 closure (O-10). P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.

## 55. P8-9 security decision record and qualification reconciliation (documentation only, 2026-12-10)

**Status of this section.** Documentation only: owner authorization "P8-9 — Security Decision Record and Documentation Reconciliation, docs-only local Stage A", on `93316d2`. No source, test, migration, grant, credential or deployment changed. The operational record is in `server/README.md` §30 – §32. **This section makes no production-readiness claim. P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

> **Status update (2026-12-27; the 2026-12-10 record below is unchanged).** Migration 0010 was later implemented and qualified on Windows PostgreSQL 16.16 under separate owner authorizations: see §56. This supersedes the statements below that 0010 is not implemented, that `aquadive_app` still holds its identity grants and that the `aquadive_identity` HTTP path is untested. Every other decision, risk and gate below is unchanged.

### 55.1 Qualification history (VERIFIED; Windows PostgreSQL 16.16 development evidence only)

The failure records are kept.

1. **Migration 0009, Stage B: PASSED.**
   - Full regression 247/0/0/0.
   - Committed as `8517f3e` and pushed.
2. **Identity Runtime, Stage B: PASSED.**
   - Catalog 32/32; security 15/15; runtime 115/115.
   - Full regression 320/320 (0 failed, 0 skipped, 0 todo).
   - Fencing races 5/5 twice.
3. **G-1 Stage A (test only).** PostgreSQL tests were added with per-login `aquadive_app` and `aquadive_identity` pools for logout, store and WS authentication.
4. **G-1 Stage B, first attempt: FAILED at step B1**, 106/108.
   - Cause: a test defect, not a product defect. In `test/identity/store.test.ts`, N4 used `sessionAbsoluteSeconds` 1, below the minimum of 2.
   - Negative controls 14/14.
   - Steps B2 – B5 did not run.
5. **G-1 Stage A.1.**
   - The N4 value was corrected (1 → 2).
   - Checked without PostgreSQL: the non-PostgreSQL suite had 0 failures.
6. **G-1 Stage B R2: PASSED.**
   - Negative controls 14/14; N4 2/2; focused 108/108.
   - Security 15/15; runtime 115/115.
   - Full regression 360/360.
   - Fencing races 5/5 twice.
7. **Checkpoint.** The identity runtime and G-1 were committed as `93316d2` (10 paths) and pushed to `origin/develop`.
8. **Linux: NOT RUN.** It is pending under D-LNX.

### 55.2 Status classification

- **Implemented:**
  - the 0009 roles;
  - the reconciler role check (`aquadive_auditor` only);
  - identity runtime R1 → migrations → R2 at startup (`aquadive_identity` only, no fallback);
  - the G-1 per-login PostgreSQL tests.
- **Windows-qualified:** the items in §55.1 (1, 2 and 6) only.
- **Linux-qualified:** none.
- **Operationally activated:** none. Local development only.
- **Risks accepted:** none.
- **Risks still open:**
  - O-6: privilege drift after startup is not detected.
  - O-9: PUBLIC advisory-lock interference, including cross-database CONNECT and shared-lock-table exhaustion.
  - A10: the real concurrent-DDL race has not been induced.
  - Holder-Binding: epoch fencing is not holder authentication.
  - `aquadive_app` still holds its 0005 identity grants, and its password has not been rotated (Migration 0010).
  - The `aquadive_identity` HTTP path is untested; `http.test.ts` uses the app pool.
  - Linux qualification.
  - The other open items of §54.4.

### 55.3 Owner decision register (2026-12-10)

- **D-O6 — APPROVED CONDITIONALLY.**
  - Strict R1 → M → R2 checks at startup are kept for the isolated local-development environment.
  - Before any network or public operational activation, a mandatory privilege-drift detection mechanism must be designed and qualified. It must be periodic, or an equivalent fail-closed mechanism.
  - Ongoing privilege integrity is NOT currently enforced. _(2026-12-28: periodic detection now exists, qualified on Windows for local development only; see §59.)_
- **D-O9 — HARDENING DIRECTION SELECTED.**
  - PUBLIC advisory-lock interference is not accepted as permanently resolved.
  - A separate read-only feasibility and design gate must come before implementation. It must cover:
    - PostgreSQL built-in function privilege semantics;
    - overloads;
    - PUBLIC grants;
    - cross-database CONNECT;
    - compatibility with migrations and the bootstrap;
    - shared-lock-table exhaustion.
  - Simple `REVOKE` statements are not assumed to be sufficient or safe.
  - Security qualification is required before P8-10 ledger activation or any public or network operation.
- **D-A10 — RESIDUAL OPEN.**
  - NULL and dropped-OID behaviour is qualified.
  - The real concurrent-DDL race has not been induced. The static argument is a hypothesis, not a guarantee.
  - Before final P8-9 closure, two things are required:
    - a test strategy using a disposable database;
    - a separately approved residual-risk decision.
- **D-HTTP — APPROVED.**
  - The planned Migration 0010 work will include real `aquadive_identity` HTTP coverage.
  - The HTTP security assertions and latency controls are kept.
- **D-ACT — APPROVED.**
  - Identity activation stays local-only and separately authorized.
  - No production or network activation is approved.
- **D-0010 — READINESS REVIEW APPROVED (a read-only review only).**
  - The review must establish:
    - the complete migration and test allowlist;
    - the exact grants to revoke;
    - the dependency on the migration version in `LedgerReconciler`;
    - backward compatibility;
    - a credential-rotation runbook.
  - Changing `ledger-reconciler.ts` is NOT authorized.
  - Implementing Migration 0010, revoking application grants and rotating credentials are all NOT authorized.
- **D-HB — MANDATORY FUTURE GATE.** _(Update 2026-12-28: implemented and qualified on Windows for local development, §58; HB-6 – HB-8 stay open.)_
  - Holder-Binding design, implementation and qualification must be decided before whichever comes first:
    - P8-10 ledger wiring;
    - a multi-instance Authority;
    - network activation.
  - Epoch fencing is not proof of holder authentication.
- **D-LNX — PLANNING APPROVED.**
  - Linux qualification will use the isolated Scaleway/Ubuntu approach.
  - Host, transfer and execution each need separate authorization.
  - The final accepted state will be qualified, not an intermediate one.
  - No host has been connected.
- **D-CLOSE — NOT APPROVED.**
  - P8-9 is not closed.
  - The final gate must enumerate:
    - mandatory protections;
    - qualified residual risks;
    - deferred items, each with an enforceable gate;
    - the Linux results.
  - Closure requires separate owner approval.

### 55.4 Outstanding obligations

- **Source-comment correction (not made).** `server/dev/pg-roles-dev.cjs` still says the two roles "are NOT used by any runtime yet (P8-9 Stage A)". This is outdated and needs a separate authorization to correct.
- **Next proposed step:** a read-only Migration 0010 readiness review (D-0010).
- **Later gates:**
  - the O-9 feasibility gate;
  - the O-6 drift-detection design;
  - the A10 disposable-database strategy;
  - the Holder-Binding gate;
  - Linux qualification;
  - the final P8-9 closure gate.

## 56. P8-9 Migration 0010 development record (2026-12-27)

**Status: IMPLEMENTED LOCALLY, uncommitted, on `2af2b67`; Windows PostgreSQL 16.16 Stage B PASSED.** The owner accepted the results as Windows development qualification evidence. This is not production or Linux qualification, and nothing is operationally activated. Details: `server/README.md` §33. **P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

> **Checkpoint update (2026-12-27; the record in this section is kept as written before the commit).** The migration and its documentation were then committed and pushed to `origin/develop` as `582068fbd9d087ba7fdb2b6455ac624bf7f15789` (parent `2af2b67`). The qualification level, the limitations and the open items are unchanged.

### 56.1 Implementation

- Migration `0010_p8_9_identity_revoke` (LF-normalized SHA-256 `985d5c49e4956db12a56de22b15b6093be08a4f1df314b84e9b2db4c513ce580`) revokes exactly the 19 identity privileges that 0005 granted to `aquadive_app`. It changes nothing else; migrations 0001 – 0009 are byte-identical.
- `LedgerReconciler` expects exactly 0001 – 0010.
- The identity tests, including HTTP (D-HTTP), run as `aquadive_identity`; `aquadive_app` is tested for refusal.
- Stage A.1 corrected two defects in the migration's self-check before any PostgreSQL run. Either would have made 0010 impossible to apply. The REVOKE statements did not change.

### 56.2 Qualification (VERIFIED; Windows PostgreSQL 16.16 development evidence only)

- PostgreSQL regression 338/338; fence races 5/5 twice; all 196 PostgreSQL cases that are skipped without a database were executed and passed.
- Without PostgreSQL: sweep timeout 9/9 (fake wire server); checksum pin files 118/118.
- Verified on the real catalog:
  - exactly the 19 grants disappear, for `aquadive_app` only;
  - `aquadive_identity` keeps working, and the same operations as `aquadive_app` are refused (`42501`);
  - the ledger's foreign keys to `players` work, and are enforced, without any `aquadive_app` privilege on `players`;
  - an upgrade from 0009 and a fresh install end with equal grants;
  - a failed apply rolls back completely.
- Evidence, outside the repository: `p89-0010-stage-b`, 43 manifest entries, SHA-256 of `SHA256SUMS` `5a7df2d25aebc394abbb6499b9e6ddf813bf6889c8e57ed1d5c2ace360ee16d2`.

### 56.3 Deviations and limitations

- The existing private test cluster was reused instead of a new disposable cluster. Temporary databases were used.
- The test helper re-salted the SCRAM verifiers of the test roles; the passwords did not change.
- The first privilege probe gave 33/35 because of a probe defect; the corrected probe gave 35/35. Both are kept.
- The HTTP refusal test asserts the status and unchanged rows, not the `42501` cause. Other tests assert the cause.
- One lint error in `test/identity/http.test.ts` predates this work and is not fixed.
- After 0010 a code-only rollback is insufficient: older code refuses the newer schema. Recovery is a forward migration or a new disposable database; no procedure is decided.

### 56.4 Effect on the §55 register

- **D-HTTP:** the `aquadive_identity` HTTP coverage exists and passed on Windows.
- **D-0010:** the readiness review was followed by separately authorized implementation and Windows qualification. Credential rotation is NOT done and is still not authorized.
- **Unchanged and unresolved:** D-O6, D-O9, D-A10, D-ACT, D-HB, D-LNX and D-CLOSE, and the open items of §54.4.
- **Risks accepted:** none.

## 57. P8-9 O-9 advisory-lock security decision record (documentation only, 2026-12-27)

**Status (updated 2026-12-27): Option B Stage A implemented (§57.4); Stage B Windows PostgreSQL qualification PASSED (§57.5). D-O9-4 startup enforcement implemented; Windows qualification PASSED (§57.6). D-O9-3 database isolation implemented and conditionally accepted for local development, with one regression failure at that time (§57.7). The test was corrected, the final Windows regression and the ledger qualification passed, and the commits are published (§57.8). Option C, ledger serialization by account row, is implemented and qualified on Windows (§57.9); earlier statements that `aquadive_app` keeps an advisory lock, or that Option C is not reviewed or not authorized, are superseded. Holder-Binding is implemented and qualified on Windows (§58); there are now six roles. D-O9-5 is decided (§60): `pg_hba.conf` is a deployment gate, not a separate O-9 closure condition.** §57.1 – §57.3 are kept as recorded at decision time. Owner decisions after the read-only O-9 architecture review on `582068f`, accepted as the planning basis. They refine D-O9 (§55.3). No source, test, migration, SQL, grant or configuration changed. Details, including the function inventory, stages and acceptance criteria: `server/README.md` §34. **O-9 stays OPEN. P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 57.1 Decision register

- **D-O9-1.** Option B (revoke and isolate unnecessary advisory-lock privileges) is the approved first implementation target. Option C (Option B plus ledger row locks, removing the capability from `aquadive_app`) is the preferred later direction, subject to a separate ledger feasibility and correctness review before P8-10 activation. Option C implementation is NOT authorized.
- **D-O9-2.** The capability `aquadive_app` keeps under Option B is accepted temporarily, for isolated local development only. Option B alone is not full O-9 closure. No production or public/network acceptance is granted.
- **D-O9-3.** Restricting application roles to their designated databases is an approved design objective. CONNECT and `pg_hba.conf` compatibility is to be evaluated, including bootstrap, migration, maintenance and recovery. No cluster change, CONNECT revocation or `pg_hba.conf` edit is authorized.
- **D-O9-4.** Fail-closed startup is the intended objective for the relevant runtime paths when required hardening is absent or cannot be verified. It is designed consistently with the identity checks, Authority readiness and O-6; startup verification is distinct from continuous drift detection. No runtime change is authorized.
- **D-O9-5.** Closure requires demonstrated effective privilege restrictions, database isolation, bootstrap and migration compatibility, regression coverage and an explicit decision on the remaining app and migrator capabilities. Verification is bounded and non-disruptive where possible. Intentional lock-table exhaustion is NOT authorized. Linux qualification is required before final P8-9 closure.

### 57.2 Architecture (static analysis; not executed)

- PostgreSQL lets every role take advisory locks by default. Two harms follow: a role can block another's computable lock key in the same database, and one session in any database may exhaust the cluster-wide lock table (not demonstrated).
- Option B revokes PUBLIC EXECUTE per application database, as the administrator, and grants `pg_advisory_xact_lock(bigint)` back to the app and migrator only. It is not a numbered migration.
- The function inventory (21 signatures in the local PostgreSQL 16 catalog files) must be verified against each actual target server.
- Effective privileges include PUBLIC grants and privileges reachable through role membership; both must be verified.
- New databases, templates and restored databases may be unhardened; they need preparation and verification.

### 57.3 Residual risks, dependencies and open decisions

- **Temporary residual (local development only):** a compromised `aquadive_app` credential can still cause both harms under Option B. The migrator keeps the same function.
- **Unresolved until authorized:** cross-database CONNECT, continuous drift detection (O-6) and Linux behaviour.
- **Dependencies:** O-6 should cover these privileges; A10 is independent; Holder-Binding is designed alongside Option C and decided before P8-10; only Option C requires ledger requalification (G-1, G-3); P8-10 stays blocked until O-9 is qualified, Option C is reviewed and Holder-Binding is decided.
- **Rollback:** Option B is reversed by re-granting to PUBLIC, without touching data; if startup enforcement is enabled, both must be reversed together. Option C would need more than a code revert.
- **Open:** whether to implement Option C; CONNECT revocation versus `pg_hba.conf`; template hardening; which paths enforce at startup and when; the remaining app and migrator capabilities; the closing evidence for lock-table exhaustion.
- **Next proposed task** (at decision time): authorization of Option B Stage A. Given on 2026-12-27 (§57.4).

### 57.4 Option B Stage A (local only, 2026-12-27)

> Kept as recorded at the end of Stage A. The Windows qualification listed as outstanding below has since passed (§57.5), and the work is published as `232a5c5` (§57.8).

- **Placement:** `prepareSchema` (`server/src/persistence/roles.ts`) gained one atomic `DO` statement, run per database by a superuser. No numbered migration, no runtime change.
- **Policy:** all 21 built-in advisory signatures lose PUBLIC and five-role EXECUTE; `aquadive_app` and `aquadive_migrator` keep only `pg_advisory_xact_lock(bigint)`; identity, reader and auditor keep none. Other roles' direct grants are untouched.
- **Fail closed:** not a superuser, unexpected inventory, or any effective difference from the policy (PUBLIC and role membership included) changes no advisory privilege (`AQ060` – `AQ062`).
- **Residual:** the app and migrator keep both harms, and unprepared databases stay open. **Partial mitigation only.**
- **Outstanding:** database isolation (D-O9-3), startup enforcement (D-O9-4), drift detection (O-6), Option C review, Windows and Linux qualification. **O-9 stays OPEN.**
- Details, bootstrap requirements and recovery: `server/README.md` §34.13.

### 57.5 Option B Stage B: Windows PostgreSQL qualification (2026-12-27)

> Kept as recorded. Startup enforcement (D-O9-4), listed as outstanding below, has since been implemented and qualified on Windows (§57.6).

- **Result: PASSED on Windows (PostgreSQL 16.16).** Focused tests 30 passed, 0 failed; regression 786 passed, 0 failed, 5 skipped (the fence races); fence races 5/5 twice, run separately from an external test copy in which only the pinned cluster identifier was changed. Not Linux qualification and not production readiness.
- **Correction:** the first focused attempt was 29/30 because of a test defect, a connection pool of one. Only the test changed (maximum 2), not `roles.ts`.
- **Privileges:** the policy of §57.4 holds effectively and in live calls; all other calls by the five roles are refused (`42501`).
- **Rollback:** a failed run changes no advisory privilege, a caller's `ROLLBACK` reverts the hardening, and re-granting to PUBLIC restores PostgreSQL's open access.
- **Known defect, not fixed:** concurrent `prepareSchema` calls on one database can fail with `XX000`. The cause is the two older schema statements, not the hardening statement. No runtime path calls it; prepare each database from one caller at a time.
- **Remaining exposure:** databases that were not prepared, such as `postgres`, still let PUBLIC execute all 21 functions.
- **Outstanding:** database isolation (D-O9-3), startup enforcement (D-O9-4), drift detection (O-6), dump and restore qualification, the decision on the remaining app and migrator capability (with the Option C review), the closing evidence for lock-table exhaustion, and Linux qualification. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Next proposed task:** the D-O9-4 design; it needs its own authorization. Details and evidence: `server/README.md` §34.14.

### 57.6 D-O9-4 startup enforcement: Stage A and Windows Stage B (2026-12-27)

> Kept as recorded. Database isolation (D-O9-3), listed as open below, has since been implemented (§57.7).

- **Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED.** Committed locally on top of `4474cb4`, not pushed at the time of writing _(commit `9c9f16f`, published 2026-12-27, §57.8)_. Not Linux qualification and not production readiness.
- **Architecture:** `verifyAdvisoryPrivileges` (`server/src/persistence/roles.ts`) compares the connected login and database with the exact §57.4 policy, using one read-only catalog query. Missing and extra privileges are both refused.
- **Identity order:** migrations directory → database URL → R1 role → migrations → R2 identity grants → **R3 advisory check** → listen.
- **Authority harness order:** least privilege → **advisory check on the lease pool, then the data pool** → **migrations current** → listen (standby) → lease.
- **Migrations:** `--migrate 1` checks `aquadive_migrator` before `migrate()`. The check is in the caller, not in `migrate()`. The harness now refuses migrations that are behind, ahead, changed or missing.
- **Fail closed:** a refusal, or a check that cannot be performed, ends the pools before anything listens or the lease is touched. The harness exits with code 2. Output is a fixed stage and a value-free detail; there is no bypass.
- **Existing databases** must be prepared by a superuser with `pg-roles-dev.cjs`, one at a time, or they are refused. Privileges and enforcement must be rolled back together.
- **Results:** Stage A 186 passed, 0 failed, 29 PostgreSQL skipped. Stage B focused 215 passed, 0 failed, 0 skipped. Stage B regression 502 passed, 0 failed, 0 skipped; it includes the focused tests.
- **Evidence limits:** several harness properties (complete order, pool cleanup, no listen, no secret in output) and the wrong-login migrator refusal were tested with a fake driver only. The real-PostgreSQL harness refusals used an initial lease row (epoch 0, no holder).
- **PostgreSQL log finding:** one idle-in-transaction `FATAL` is classified as an expected, test-induced disconnect (`lease.test.ts`, the paused-authority test). The match rests on timing, database, role and the test's 800 ms limit; the log does not name the test.
- **Still open:** drift after startup (O-6), database isolation (D-O9-3), closure evidence and remaining app and migrator capability (D-O9-5), the Option C review, dump and restore, and Linux qualification. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Next proposed task:** the D-O9-3 design; it needs its own authorization. Details and evidence: `server/README.md` §34.15.

### 57.7 D-O9-3 database isolation: Stage A and Windows Stage B (2026-12-27)

> Kept as recorded. The failing test has since been corrected in `5b0aafb`, and the complete regression passed with no failure (§57.8).

- **Status: IMPLEMENTED; conditionally accepted by the owner for a local development checkpoint.** The isolation behaviour passed on Windows PostgreSQL 16.16, but the regression run was **not fully green** (one failure, below). Committed locally on top of `9c9f16f`, not pushed at the time of writing _(commit `abc6486`, published 2026-12-27, §57.8)_. Not Linux qualification and not production readiness.
- **Deployment requirement:** a PostgreSQL cluster **dedicated** to AQUADIVE, with **one designated database** in operation. The five roles can connect to no other database. A managed database is owned by `aquadive_migrator`, is not a template, and gives PUBLIC no CONNECT. Startup does not refuse a second managed database; that is an operational rule.
- **Runtime enforcement:** `verifyDatabaseIsolation` (`server/src/persistence/roles.ts`), one read-only catalog query run by the runtime role itself. It never changes a privilege. Refusals: `role` with `database-inventory`, `designated-database` or `foreign-database`.
- **Order:** identity runtime R1 → migrations → R2 → R3 → **R4 isolation** → listen. Authority harness: least privilege → advisory checks → **isolation on both pools** → migrations current → listen → lease. `--migrate 1`: advisory check → **isolation** → `migrate()`.
- **Administrative enforcement:** `isolateCluster`, only through the explicit `pg-roles-dev.cjs --isolate 1`, as a superuser and in one transaction. It verifies the effective result and saves a restore record before it commits. It refuses unexpected databases, other non-superuser logins and conflicting sessions, and never ends a session. No startup runs it.
- **Closed creation:** `createPreparedDatabase` creates a database with connections disabled and opens it only after PUBLIC has lost CONNECT.
- **Maintenance window:** every runtime must be stopped first. The transaction does not block new logins, so this alone closes the login race.
- **Recovery:** superusers bypass CONNECT and cannot be locked out. The record's statements restore the removed grants exactly; the runtimes then refuse to start until the cluster is isolated again.
- **Confirmed with the real CLI:** 15 logins that worked before isolation failed with `42501` after it, worked again after restoration, and failed again after a second isolation. The superuser kept access throughout.
- **Results:** Stage A 266 passed, 0 failed, 36 PostgreSQL skipped. Stage B: open-cluster checks 16/16, isolation-sensitive tests 5/5 (run separately), CLI checks 33/33, focused 297 passed, 0 failed, 5 skipped. **Regression 593 passed, 1 failed, 5 skipped.** The 5 skipped are the isolation-sensitive tests; the regression includes the focused files.
- **Open test reliability issue** (since corrected, §57.8)**:** the failure is `hardening.test.ts:717` (planned drain), which relies on a fixed 300 ms wait. The test and `drain.ts` are unchanged. Afterwards the file passed 19/19 alone and its drain tests 4/4 twice. Load from seven parallel lanes is a **hypothesis, not a confirmed root cause**. The proposed correction is a bounded wait for the condition, in the test only. **A complete regression run with no failure is required before final O-9 acceptance.**
- **Limits:** drift after startup is not noticed until the next start (O-6). Sessions found after the commit (CLI exit 3) and a connection lost during COMMIT (outcome unknown) were not exercised on PostgreSQL.
- **Still open:** the clean regression run, `pg_hba.conf` (deferred deployment layer), dump and restore, O-6, closure evidence and remaining app and migrator capability (D-O9-5), the Option C review, and Linux qualification. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Next proposed task** (at the time of writing): the test correction and a clean regression run; both are done (§57.8). Procedure, details and evidence: `server/README.md` §34.16.

### 57.8 Final Windows regression, ledger qualification and publication (2026-12-27)

> Kept as recorded. The outdated cluster-ID pin and the Option C review, listed as open below, are done (§57.9).

- **Status: Windows qualification of `5b0aafb` PASSED, accepted by the owner with the fence-race limitation below.** Not Linux qualification and not production readiness.
- **Regression history:** the original D-O9-3 regression stays recorded as 593 passed, 1 failed, 5 skipped (§57.7). The later run of the same 22 files on `5b0aafb` gave **594 passed, 0 failed, 5 skipped**. The five skipped isolation-sensitive tests then passed separately (5/5), and the remaining server tests, without a database, gave 1461 passed, 0 failed. **2060 distinct tests passed before the push.**
- **Drain FIX1 (`5b0aafb`, test only):** the test now waits for the drain call instead of a fixed 300 ms. Delaying the call reproduced the recorded failure in the original test, which confirms the timing weakness. What caused the delay in the original run is **not confirmed**. The corrected hardening file passed 19/19.
- **Ledger PostgreSQL qualification, after the push: 53/53.** `pg-store` 14/14, `pg-reconciler` 34/34, `pg-fence-race` 5/5. In 200 takeover attempts, no operation of a stale authority was reported as accepted after a takeover.
- **Limitation:** the five fence races ran from an external copy in which only the pinned cluster ID was changed. The other 2108 of the 2113 distinct tests ran from unmodified repository sources.
- **OPEN, test infrastructure maintenance:** the repository's fence-race test still pins the ID of an older cluster, so it skips on the current one.
- **Published to `origin/develop`** on 2026-12-27, one fast-forward from `582068f`: `232a5c5` (Option B), `4474cb4` (migration 0010 status), `9c9f16f` (D-O9-4), `abc6486` (D-O9-3) and `5b0aafb` (Drain FIX1). This record is a later, documentation-only change.
- **Still open:** dump and restore qualification; the Option C review; D-O9-5 (closure evidence and remaining privileges); O-6 drift detection; `pg_hba.conf` protection (deferred); A10 concurrent schema changes; Holder-Binding; Linux qualification; final P8-9 closure. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Next proposed task:** the read-only Option C feasibility and correctness review, which prepares the D-O9-5 decision; it needs its own authorization. Details and evidence: `server/README.md` §34.17.

### 57.9 Option C: ledger serialization by account row (2026-12-27)

- **Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the combined evidence of Stage B and FIX1, accepted by the owner.** Committed locally on top of `55ccc06`, not pushed at the time of writing _(commit `b26ebfe`, published 2026-12-27)_. Not Linux qualification and not production readiness; the ledger is still not wired.
- **Architecture:** the player account row (player, currency), locked `FOR UPDATE`, replaces the advisory subject lock (G-1). It is taken before any lookup, so all commands of one bet serialize, losses included. An absent account is created at 0/0 and then locked. No migration or schema change.
- **Lock order (G-3):** account row → lease row (`FOR KEY SHARE`) → inserts. One account per unit. A ledger unit must not run inside `LeaseKeeper.fenced()`.
- **Settlement identity:** `settleWin`, `settleLoss` and `voidBet` require `playerId` and `currency` from the server's own record of the bet. A mismatch with the committed stake is a `conflict` with no effect.
- **Privileges:** `aquadive_app` holds no advisory-lock function any more. Only `aquadive_migrator` keeps `pg_advisory_xact_lock(bigint)`, provisionally until D-O9-5 is decided. Startup refuses the former app grant.
- **Idempotency:** a retried command is `replayed`, or applied once if the first attempt rolled back. A void waits for a stake in flight, then refunds it once or answers `unknown-bet`. Two units that create one account leave one row.
- **D3, one key on two accounts at once:** the loser gets `store-rejected` with nothing applied, then `conflict` on retry. If the first unit rolls back, the loser proceeds.
- **Limits:** `unknown-bet` speaks only for the account named and does not block a later stake. `store-rejected` is normal in a D3 race and for a player or currency that does not exist. The loser of a D3 race on a bet can delay a takeover until the first unit ends or the lock timeout expires.
- **Coupled rollout and rollback:** stop every runtime → change the build → run that build's `prepareSchema` on each database → start. **The old and new ledger implementations must never run at the same time:** they take different locks and do not exclude each other.
- **Qualification history:** Stage A, without a database, passed. The original Stage B gave **375 passed, 1 failed**: an outdated test expectation, since a membership in `aquadive_app` no longer carries an advisory privilege. FIX1 corrected that one test row only. Then `security-roles` gave 136 passed plus 3 run separately, and the remaining regression 1754 passed, 0 failed.
- **Consolidated (Stage B and FIX1 combined, not one run):** 2130 distinct tests passed, 0 failed, 82 of 82 server test files. Six never ran: 5 process-restart placeholders and 1 Linux host check.
- **Ledger and fencing:** all 72 ledger PostgreSQL cases passed, the five fence races from the repository file, whose cluster-ID pin is now current. All 200 seeded takeover races refused the old authority's write after the takeover.
- **No performance claim:** the observed lock waits and takeover timings establish no performance target; the §29 target is still unmeasured.
- **Open findings, memberships:** `AQ062` is an advisory-privilege refusal, not a membership check. `prepareSchema` does not reject every membership, and the reader has no startup check of its own. Coverage needs a final decision before O-9 can close.
- **Still open:** O-6 drift detection; D-O9-5 (closure evidence and the migrator's remaining advisory lock); large objects and the remaining lock-table risks; Holder-Binding; A10; dump and restore qualification; `pg_hba.conf` (deferred layer); Linux qualification. Deferred maintenance: the outdated "subject lock" comment in `server/src/ledger/reconciliation.ts`. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**
- **Next proposed task:** a read-only Holder-Binding architecture review; it needs its own authorization. Details and evidence: `server/README.md` §34.18.

## 58. P8-9 Holder-Binding and epoch-fenced grants (migration 0011, 2026-12-28)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the combined evidence of Stage B and FIX1, accepted by the owner for a local development checkpoint.** Committed locally on top of `b26ebfe`, not pushed at the time of writing _(commit `18b5bbd`, published 2026-12-28)_. Not Linux qualification and not production readiness; the ledger is still not wired. Procedures, full results and evidence: `server/README.md` §35. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 58.1 Architecture

- **Two Authority login slots:** `aquadive_app` (slot a) and `aquadive_app_b` (slot b), with separate credentials, identical direct privileges and no role membership. The database model now has **six roles**.
- **Holder login binding:** `authority_lease.holder_login` stores the login that acquired the lease. It is always `session_user`; the application roles cannot choose it.
- **Authorization:** every fenced write needs the current epoch, an unexpired lease **and** the holder's login (`AQ001`). Acquisition stores the acquirer's own login; renewal and release need the holder's login (`AQ040`).
- **Audit attribution:** the database stamps `audit_log.db_login`. An acquisition commits only with one matching audit row (`AQ041`).
- **Epoch-fenced grants:** every new grant names the epoch it was authorized under (`AQ042` without one) and passes the same check. The epoch comes from the caller's own lease and is never looked up or replaced.
- **Lock order:** account row → lease row (`FOR KEY SHARE`), for grants too. A ledger unit must not run inside `LeaseKeeper.fenced()`.
- **Startup:** the Authority harness refuses slots that are not configured alike (`verifyAuthoritySlots`) and pools of two different slots (`slot-mismatch`).

### 58.2 Behaviour

- **Planned handover:** after a release, the other slot can acquire at once, with the next epoch.
- **Crash takeover:** the standby first sees the lease unchanged for a full TTL. The crashed process is then refused.
- **Same-slot restart:** both processes share a login, so the epoch alone stops the older one. A login is not a process, and the epoch is not a secret.
- **Historical grants** keep a NULL epoch: unattributed, not backfilled, not a discrepancy.
- **Replay across epochs:** a committed grant answers `replayed` with its original epoch and writes nothing.
- **Uncertain COMMIT:** the outcome is `unavailable`, `applied: "unknown"`. The caller repeats the same command. After a takeover, the new holder gets a replay if it had committed; otherwise it is applied once under the new epoch.
- **Expiry is checked at transaction start.** A transaction that began before the expiry may commit just after it, but never after the next epoch does.

### 58.3 Migration, upgrade and rollback

- **Migration 0011,** final SHA-256 `1ee767f48932fac6aa908f099ac214f0e75b46f3310184b1f1720be859c503e0`. It rewrites no existing value and ends with an exact self-check of privileges, triggers and constraints.
- **Upgrade:** stop every runtime → take and verify a backup → build → run the six-role bootstrap (`server/dev/pg-roles-dev.cjs`) with a **new** password for `aquadive_app` and a different one for `aquadive_app_b` → migrate → start the slots.
- **Rollback: an old build cannot simply be restored after 0011.** It needs the verified pre-migration backup together with the old build, or an approved forward migration. Old Authority code must never run against the new schema; its startup check is what refuses it, not the lease guard in every case (`server/README.md` §35.6).

### 58.4 Qualification (Windows development evidence only)

- **Original Stage B: 470 distinct cases passed, 6 failed.** Two diagnosed defects, both in tests: a connection ID read before a refused write (5 cases), and a missing expected grant key (1 case). The regression was not started.
- **FIX1** corrected exactly those two test files. The other 32 qualified files, 0011 included, are unchanged.
- **After FIX1:** migration probes 35/35 (Stage B), Holder-Binding 51/51, fence races 5/5 in each of five runs, grant and takeover 10/10 in each of five runs. **Full regression: 83 files, 2203 passed, 0 failed.**
- **Consolidated (combined evidence, not one run): 2209 distinct cases passed, 0 failed, 6 never run.** The 6 are five `todo` placeholders for process-restart behaviour, without a test body, and one Linux host check.
- **Takeover races:** 1000 seeded attempts and 3974 ledger operations over the five runs. None was reported as successful after a takeover, and reconciliation found nothing. All five runs used one seed, with different execution timing; they are not independent samples.
- **No performance claim:** these runs qualify correctness. The §29 ledger target is still unmeasured.

### 58.5 Effect on D-HB and open obligations

D-HB (§55.3) required Holder-Binding to be decided before P8-10 wiring, a multi-instance Authority or network activation. It is now implemented and qualified on Windows for local development. That authorizes none of the three.

- **HB-6 — OPEN:** a compromised standby credential can still force a takeover of a live lease. Accepted for offline local development only; a decision is required before network activation.
- **HB-7 — DEFERRED:** further authorization controls (per-lease secrets, restricted database functions).
- **HB-8 — DEFERRED:** a cap on the lease expiry and a mandatory release audit row.
- **O-6 — OPEN:** privilege drift detection after startup. _(2026-12-28: implemented and qualified on Windows; §59.)_
- **D-O9-5 — OPEN:** closure evidence and residual lock-table risks, including the migrator's advisory lock. _(2026-12-28: decided; §60.)_
- **Role membership coverage — OPEN:** needs a final decision before O-9 can close (§57.9). _(2026-12-28: accepted for the Windows development scope; §59.4.)_
- **Also open:** A10; dump and restore qualification, on which the rollback depends; `pg_hba.conf` deployment protection; Linux qualification; final P8-9 closure.
- **Next proposed task:** a read-only O-6 architecture review; it needs its own authorization. _(Done; §59.)_

## 59. P8-9 O-6 privilege drift detection (2026-12-28)

**Status: IMPLEMENTED; Windows PostgreSQL 16.16 qualification PASSED on the evidence of Stage B and FIX1, accepted by the owner for a local development checkpoint.** Committed locally on top of `18b5bbd`, not pushed at the time of writing. Not Linux qualification and not production readiness; the ledger is still not wired. Policy content, response tables, recovery procedure and evidence: `server/README.md` §36. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 59.1 Architecture

- **Independent policy:** `server/src/persistence/privilege-policy.ts` states the exact privileges of the six roles and PUBLIC, plus ownership, role membership, settings, isolation, migrations and the fence's triggers, functions and constraints. It is never read from a database. The reader is covered, and so is the same change made to both slots.
- **Monitor:** `server/src/persistence/privilege-monitor.ts` compares the database with it in a read-only transaction that is always rolled back.
- **Startup:** the Authority harness and the identity runtime both refuse to start on any deviation, after their existing checks.
- **While running:** both repeat the check periodically.
- **Lease acquisition:** current evidence is required before the lease is taken and again right before COMMIT. A **fresh** check must then pass before the new holder writes anything.
- **Planned release:** a **final** check, begun after the durable halt, must be completed without a critical finding. Otherwise the lease is left to expire.
- **No automatic repair,** ever.

### 59.2 Response

| Finding                                                                                             | Response                                                                                                                       |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Critical** (ownership, fencing, transactions or durability in doubt; anything not known harmless) | **Immediate STOP on the first finding,** without confirmation, also during a drain. The lease is not released. Exit 8          |
| **Noncritical**                                                                                     | Read once more. If not cleared: planned **DRAIN**, final check, exit 8. With nothing being published, the process ends at once |
| **No passing check within the evidence limit**                                                      | A publishing holder drains, exit 3. A standby cannot acquire. Identity answers 503, logout excepted. Readiness is `not-ready`  |

Startup refusals exit with 2 (Authority harness) or 1 (identity). After exit 8 the database must be corrected by its administrator before a restart; startup refuses until then.

**Approved provisional timing:** interval 10 s, statement timeout 2 s, deadline of a whole check 5 s, maximum evidence age 30 s, counted from the start of the passing check. A check that fails or is late has its connection destroyed and renews nothing.

### 59.3 Detection and response are separate

- **Detection latency** (drift → finding) is governed by the interval: 4–10 s observed. In this time the holder works on.
- **Response latency** (finding → effect): spectators cut off in 3–6 ms, Authority process gone in 5–10 ms.
- Between the completed final check and the COMMIT of the release: 6–9 ms.

These are Windows observations through a tracing proxy, not performance guarantees. **Periodic detection is not continuous protection.**

### 59.4 Qualification (Windows development evidence only)

- **Original Stage B: conditional pass.** Focused 254 passed, 1 failed; 11 cluster-exclusive cases passed; regression not started. The Authority E2E stop case had two wrong expectations: which startup check refuses first, and that the next epoch is always +1.
- **Stage B findings:** a critical finding was still confirmed by a second read, and with a blocked catalog query the holder kept writing and publishing for 2.2 s. The ledger store, called directly, accepted a new grant after STOP until the lease expired.
- **FIX1:** immediate STOP, corrected E2E assertions, final check before release. The ledger-store limitation was not changed.
- **Nine publishing Authorities with a blocked catalog query:** after the finding reached the process, no newly initiated protected statement, COMMIT, round, betting phase or frame. One COMMIT already sent completed afterwards.
- **Regression: 86 files, 2398 passed, 0 failed, 11 not run:** 5 six-role drift cases, 5 `todo` placeholders, 1 Linux host check.
- **O6-7, membership and reader coverage: ACCEPTED by the owner for the Windows development scope.** Limitation: those 5 cases passed in the original Stage B and were not repeated on FIX1.
- **Two external diagnostic probe checks failed** on wrong expectations of the probes. They are recorded separately and are not repository tests (`server/README.md` §36.8).

### 59.5 Effect on D-O6 and open obligations

D-O6 (§55.3) required a periodic, fail-closed drift detection before any network or public activation. It now exists and is qualified on Windows for local development. That authorizes no activation.

- **Conditions for P8-10 — OPEN:**
  - direct ledger-store admission after STOP lasts until the lease expires;
  - every protected ledger unit must pass a mandatory synchronous monitor admission, proven on PostgreSQL;
  - during a DRAIN, new-bet admission and the settlement of accepted bets need separate rules.
- **Limits of the design — OPEN:** the blind window between checks, and the interval between the final check and the release.
- **O-6 on a restored database — OPEN,** with the dump and restore qualification.
- **HB-6, HB-7, HB-8 — OPEN or DEFERRED,** as in §58.5.
- **Pre-0011 compatibility — OPEN:** targeted verification before deployment or network activation.
- **D-O9-5 — OPEN:** closure evidence and residual lock-table risks. _(2026-12-28: decided; §60.)_
- **Also open:** A10; dump and restore qualification; `pg_hba.conf` deployment protection; final Linux qualification; final P8-9 closure.

## 60. P8-9 D-O9-5 residual-risk decisions and O-9 closure evidence (2026-12-28)

**Status: owner decisions J-1 – J-7 recorded; one test corrected, NOT yet run on PostgreSQL.** No production source, migration, privilege, O-6 policy or cluster setting changed. Local on top of `eab8c3e`; uncommitted at the time of writing. Risk paths, safeguards, the corrected test and the qualification sequence: `server/README.md` §37. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 60.1 Decision register

- **J-1 — APPROVED.** Of the six roles, only `aquadive_migrator` keeps `pg_advisory_xact_lock(bigint)`. The migration lock and the O-6 policy are unchanged. Custody of the migrator credential and deployment restrictions are required.
- **J-2 — APPROVED FOR LOCAL DEVELOPMENT.** Large-object functions are not revoked at this stage. A separate decision is required before network activation. Large-object protection is not complete.
- **J-3 — APPROVED FOR LOCAL DEVELOPMENT ONLY.** The residual lock-table availability risk is accepted in the isolated offline environment. Exhaustion must not be induced. Monitoring, credential protection and administrative recovery are deployment requirements and do not exist yet.
- **J-4 — APPROVED FOR LOCAL DEVELOPMENT ONLY.** The fail-closed O-6 STOP stays. A separate decision on its availability risk is required before network activation.
- **J-5 — APPROVED.** `pg_hba.conf` protection is a mandatory deployment and network-activation gate, not a separate condition for closing O-9 in development. This supersedes earlier lists in §57 on that point only; the requirement remains.
- **J-6 — APPROVED.** O-9 stays OPEN until Linux qualification and all remaining applicable O-9 requirements are satisfied.
- **J-7 — APPROVED IN PRINCIPLE.** Remaining Windows qualification is consolidated where technically sound; Linux qualification runs once, on the final accepted state. Each run needs its own authorization.

### 60.2 O-9 closure evidence against D-O9-5 (§57.1)

| Requirement                                           | State                                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Demonstrated effective privilege restrictions         | Verified on Windows (§57.5, §57.9)                                                                                        |
| Database isolation                                    | Verified on Windows through CONNECT privileges (§57.7)                                                                    |
| Bootstrap and migration compatibility                 | Verified on Windows for one migration runner at a time. **Concurrent runners as the migrator: GAP** (§60.4)               |
| Dump and restore; O-6 on a restored database          | Run on 2026-12-31: passed, focused, on Windows (§68)                                                                      |
| Regression coverage                                   | Verified on Windows (§57.8, §57.9, §58.4, §59.4)                                                                          |
| Decision on the remaining app and migrator privileges | Decided: the app holds no advisory function (§57.9); migrator J-1; large objects and the lock table J-2, J-3 (local only) |
| Startup enforcement and drift detection               | Verified on Windows (§57.6, §59)                                                                                          |
| Linux qualification                                   | **OPEN,** not started                                                                                                     |

### 60.3 Residual risks

- **Lock table (static analysis, not run, not claimed complete).** Besides the migrator's advisory lock, large objects, nested writing savepoints and locks on many tables can use up the cluster-wide lock table. The effect is loss of availability, not of integrity.
- **O-6 forced shutdown.** Any critical finding stops all runtimes and blocks their restart until an administrator corrects the database.
  - **Verified:** a setting stored by an **administrator** on any of the six roles is found and leads to STOP (§59.4).
  - **Unverified:** that a compromised **role** can cause the same by storing a setting on its own login, or by creating a large object. Static analysis expects both. If so, one stolen credential, even the reader's, can keep the service down. _(2027-01-01: both verified, §69.)_

### 60.4 Concurrent migration evidence

The existing concurrent-migration test used **superuser** runners, so it never proved the behaviour under the migrator's real privileges. It now runs four `aquadive_migrator` sessions that are first seen waiting for the migration lock together. It checks that one runner applies everything once, with the expected inventory, checksums and final catalog state. **Static checks pass; PostgreSQL qualification is pending.** _(2026-12-29: passed on Windows with 12 migrations; §61.3.)_

### 60.5 Open obligations

- **For O-9:** concurrent migration qualification; dump and restore; O-6 on a restored database; Linux qualification.
- **For final P8-9 closure as well:**
  - A10: its test strategy and residual-risk decision (D-A10);
  - OD-15a and OD-15b; _(2026-12-29: decided; §61.1.)_
  - the property-sequence interpretation (§54.3);
  - the unmeasured ledger performance target (§29);
  - scheduled reconciliation, PostgreSQL mutation testing and final financial-integrity acceptance (§54.4);
  - the D-CLOSE gate.
- **Before deployment or network activation:** `pg_hba.conf` (J-5); the decisions required by J-2, J-3, J-4 and HB-6; pre-0011 compatibility; the safeguards of `server/README.md` §37.5. HB-7 and HB-8 stay deferred.
- **For P8-10:** synchronous ledger admission and separate DRAIN rules (§59.5).
- **Next proposed task:** the read-only A10 test-strategy design; it needs its own authorization.

## 61. P8-9 AquaCoin economy (migration 0012, Checkpoint 1, 2026-12-29)

**Status: IMPLEMENTED; focused Windows PostgreSQL 16.16 qualification PASSED on the evidence of Stage B, FIX1 and one isolated rerun.** The full regression was not run; it is deferred to the consolidated qualification. Not Linux qualification and not production readiness; the ledger is still not wired. Local on top of `041d2a0`; uncommitted at the time of writing (since committed locally as `08c7273`). Rules, results and evidence: `server/README.md` §38. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 61.1 Decision register

- **OD-15a — DECIDED:** permanent play-money currency `AQC` (AquaCoin), exponent 2. This settles the currency part of OD-15 (§31).
- **OD-15b — DECIDED:** initial grant 1,000.00 AQC, once per player. Replenishment 500.00 AQC on explicit request, with a balance strictly below 10.00 AQC and no unresolved bet, at most once per rolling 24 hours.
- **G2-1 — APPROVED:** the initial grant does not start the 24 hours.
- **G2-2 — APPROVED:** the exact initial amount of a new AQC grant is enforced in the application store and in the database.
- **G2-3 — APPROVED:** a client request id serves idempotent retries only. It has no authority over amount, eligibility, time or account.

### 61.2 Architecture

- **A replenishment is a `grant`** with its own key, `grant:{player}:replenish:{request}`. The epoch fence and holder binding of 0011 apply to it unchanged.
- **Two layers, the same rules:** the application decides under the account lock; a trigger of migration 0012 decides again for every writer (`AQ043`).
- **Lock order** is unchanged: account, then lease (§57.9).
- **Time** comes from the database only. No runtime role can supply it.
- **Migration 0012,** SHA-256 `16a9dce1c62a74d79ae97f1dc46269c323e6b8d0ca5a77358f9db60d4d0dfaf0`, adds no table, no column and no table or column privilege, and rewrites no existing row. The O-6 policy covers its function, trigger and key CHECK.

### 61.3 Qualification (Windows development evidence only)

- **978 distinct cases in 23 files passed at their latest run.** The first economy run had 1 failure in 17.
- **FIX1** corrected that one test. It changed a balance without ledger entries, so an older guard (`AQ030`) refused it before the new rule was reached. No product source or migration changed.
- **Tested:** exact amounts; the 24-hour boundary to the microsecond; 8 simultaneous requests with one id and with different ids; replenishment against stakes; a COMMIT lost before and after the server; stale epoch and wrong login; direct SQL; the upgrade from 0011 with historical grants.
- **Isolation incident:** a second session read from the cluster during the role-drift unit, which must run alone. The unit was repeated in isolation and passed 5 of 5. Both evidence sets are kept.
- **Concurrent migration as the migrator (§60.4)** ran for the first time as part of this stage and passed, with 12 migrations.

### 61.4 Open obligations

**Update, 2026-12-29:** R-1, R-2 and R-3 are decided and Checkpoint 2 is implemented locally and tested on PostgreSQL, but not finally accepted (§62). The text below describes the state after Checkpoint 1.

- **Limitations:** a forward jump of the database clock can allow an early replenishment; the limits are per account, so guest creation must be limited in P8-10; the in-memory test oracle does not enforce the initial amount.
- **Before activation:** bound the cost of the open-bet check, which grows with the account's history (static analysis, not measured).
- **Checkpoint 2 — NOT IMPLEMENTED:** scheduled reconciliation (§23.3), independent verification of the 24 hours, and a tested fail-closed signal that stops new rounds. Connecting that signal to live play is a P8-10 entry gate. The timing, overdue and recovery policy (R-1, R-2, R-3) is undecided.
- **Checkpoint 3 — NOT IMPLEMENTED at that time:** A10, migration timeouts, ledger performance, PostgreSQL mutation testing. Since then migration timeouts are done, and the other tests are written and passed a focused Windows run (§63).
- **After the checkpoints:** the full regression, then Linux qualification. The remaining items of §60.5 stay open.

## 62. P8-9 scheduled ledger verification (Checkpoint 2, 2026-12-29)

**Status: IMPLEMENTED LOCALLY; focused Windows PostgreSQL 16.16 tests passed; NOT finally accepted.** Stage B: 562 distinct cases passed, conditional pass. Stage C: Correction A implemented, 128 focused cases passed. Stage D: S-1, the in-memory part of S-3 and the R-2 correction implemented, 425 focused cases passed. Those results are from before Correction B-1. **B-1: IMPLEMENTED LOCALLY; focused Windows PostgreSQL 16.16 qualification PASSED on 2026-12-29 (1,192 distinct cases, 0 failed, 0 skipped).** The full regression was not run. Committed locally as `fe1e12e`. **S-2 (bounded memory): IMPLEMENTED; focused Windows PostgreSQL 16.16 tests passed on 2026-12-30.** Committed locally as `6bb4511`, not pushed. **S2-D3 with two limits and S2-D4 (recorded history): IMPLEMENTED LOCALLY; focused Windows PostgreSQL 16.16 tests passed on 2026-12-30.** Committed locally as `2ca4236`, not pushed. Details, results and limitations: `server/README.md` §39. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 62.1 Decision register

- **R-1 — APPROVED:** incremental check every 60 seconds; evidence valid for at most 3 minutes.
- **R-2 — APPROVED, CLARIFIED:** alert when the last full check is older than 24 hours; no new round when it is older than 72 hours. A failed or incomplete full check stops new rounds at once: the 72 hours bound only a check that makes normal progress.
- **R-3 — APPROVED with mandatory re-verification:** clearing is manual, owner-approved, on record and for one exact finding, and only after the whole ledger was verified again without any finding. An unresolved integrity failure cannot be bypassed. A bad row that no approved repair can correct therefore stops new rounds permanently.
- **Correction A — APPROVED, IMPLEMENTED:** no round before the running process has itself verified the whole ledger and what came meanwhile; again after every restart, takeover or change of epoch; no record and no time limit replaces it.
- **Correction B-1 — APPROVED (D-1), IMPLEMENTED LOCALLY, focused Windows qualification PASSED; required before P8-10:** an independent verifier, records that no Authority login can write, a separate recovery login, migration 0013.
- **D-2 — APPROVED:** every old discrepancy is imported as open; an old clearance is not trusted.
- **D-3 — APPROVED:** confirmed loss or rewriting of history stops new rounds permanently. No ordinary clearance overrides it. An exceptional restoration needs its own approved design and independent evidence.
- **D-4 — APPROVED:** separate operating-system accounts are deferred for isolated local development only.
- **D-5 — APPROVED FOR LOCAL QUALIFICATION:** a silent verifier stops new rounds after at most 180 seconds; known failures and unreadable records at once.
- **D-6 — OPEN, MANDATORY BLOCKER before any P8-10 integration:** the database rule for opening a round. Admission is not instantaneous: a round can still open for about one second after a stop is on record, and for up to 5 seconds if the Authority's read hangs.
- **Correction B-2 — REQUIRED before any deployment beyond isolated local play-money development:** signed evidence under another administrator. Not required to begin local P8-10 work.
- **S-4 — NOT APPROVED:** Correction A is not relaxed.
- **Database rule for opening a round — MANDATORY P8-10 DESIGN DECISION** before live integration.
- **S2-D1 — APPROVED:** opening balances come from the account's own ledger entries, never from the stored balance under verification.
- **S2-D2 — APPROVED:** any disagreement stops new rounds at once. Confirmed damage to history is permanent (D-3); an operational failure or an inconsistent read is recorded as incomplete, not as damage, and needs a new successful check. **Stricter since Stage B:** if the two passes read different rows, that is recorded as a discrepancy of its own (`pass-disagreement`), which only the owner's clearance ends, because a restart must not resolve it. Operational failures stay incomplete.
- **S2-D3 — APPROVED, EXTENDED on 2026-12-30:** two limits on open stakes. Operational: 16,384 (four full rounds) at the horizon of a check. Historical: 131,072 (32 full rounds) where any other part ends, approved provisionally for local qualification. Exceeding either makes the check incomplete and stops new rounds; no stake is ignored, and a violation is reported first.
- **S2-D4 — APPROVED on 2026-12-30:** a finding made beside a history that no full check has confirmed stores that history (position, count, chain) in the same record. Every later full check must match it; another or a shorter history is permanent damage (D-3), an unreadable record stops every check, and nothing is cleared automatically.
- **Migration 0014 — DEFERRED,** to be reviewed with B-2: it would close the time before a finding is on record, and let the database enforce that a clearance rests on a run that compared the recorded history.

### 62.2 Architecture

- **Implements §23.3** for play money: a scheduled incremental check, and a full check that trusts no saved state.
- **Separation:** a verifier process of its own reads the ledger as `aquadive_auditor`, which can write nothing, and writes the records as `aquadive_verifier`, which cannot read the ledger. The Authority only reads the records.
- **Fail-closed signal (S2):** `mayOpenRound()` is false until the verifier has completed a full check in the Authority's own epoch, without fresh incremental evidence, as soon as an incremental or a full check fails or is incomplete, with an overdue full check, with an open discrepancy, with unreadable records, and for good once the lease is lost or its epoch changes. An open round is allowed to finish.
- **Late commits:** a check covers only transactions below a horizon at which every earlier writer has ended.
- **Full check in two passes (S-2):** by transaction and by account, up to the same horizon, joined by a keyed checksum of the rows both have read.
- **No repair:** nothing is corrected automatically.

### 62.3 Correction B-1 (implemented locally, focused Windows qualification passed)

- **Verifier process** of its own: reads as `aquadive_auditor`, writes records as the new `aquadive_verifier`. The Authority only reads them, no longer holds the auditor's login, and neither starts nor steers the verifier.
- **Evidence** counts from a beginning that the database stamps, for the Authority's own epoch only. A failed, abandoned or unreadable check, stale evidence or a missing verifier means: no new round.
- **Clearances** are written only by a second new login, `aquadive_recovery`, used by hand, and only after a later clean full run by the verifier.
- **Migration 0013** (run only on disposable local databases): three append-only tables (beginning of a run, its result, clearances), guard triggers, exact grants; six roles become eight. It does not touch the round tables.
- **Credentials:** the server and the identity runtime refuse those of the verifier and the recovery tool.
- **Repeated findings:** a design that clears identical records with one approval is proposed, not implemented.
- **Design, deviations from it, privilege matrix, the 32 + 2 paths, rollback, test results, qualification plan and decisions D-1 to D-6:** `server/README.md` §39.10.
- **Administrators:** records in the same database do not withstand the schema owner, a superuser or the restore of an old backup. An anchor outside the cluster, signed by the verifier and administered separately, is therefore required as a second step (B-2, §62.1).

### 62.4 Scalability (nothing measured)

- **S-1 — IMPLEMENTED:** the position on record is only one to be reached. A start no longer stays closed when more than 20,000 accounts changed.
- **S-2 — IMPLEMENTED, focused PostgreSQL tests passed:** two passes, by transaction and by account. Peak memory stayed level at about 260 MB from 10,000 to 40,000 accounts; the duration still grows with the ledger.
- **S-3 — IN-MEMORY PART IMPLEMENTED:** running totals. The SQL sum of all balances every 60 seconds stays until it was measured and reviewed, because it carries a guarantee.
- **S-4 — NOT APPROVED:** resumable and early full checks would relax Correction A.

### 62.5 Open obligations

- **Before P8-10 integration:** the decision on a database rule that refuses rounds without valid records (D-6), and its implementation.
- **Connecting the signal to live play** remains a P8-10 entry gate. The development harness only demonstrates it.
- **Closed by Correction B-1:** false journal records could hide that the newest history was deleted. No Authority login can write a record that counts any more. The schema owner, a superuser and an old backup remain (B-2).
- **S2-D3:** more than 131,072 stakes open where a part ends still stops every later full check, even when all are settled.
- **Before a finding is on record:** a verifier that ends after the first pass takes with it what it had read (migration 0014, deferred). An older build of the verifier or of the recovery tool ignores a recorded history; see `server/README.md` §39.11.
- **Not measured:** the duration and memory of a full check, and so of every start, on a large ledger.
- **Checkpoint 3 — IN PROGRESS (§63):** migration timeouts are implemented and qualified (Windows, focused). The tests for A10 and PostgreSQL mutation passed a focused Windows run; ledger performance has only a smoke run. Then D-6, the full regression and Linux qualification. The remaining items of §60.5 stay open.

## 63. P8-9 Checkpoint 3: concurrent schema changes, performance, database mutation (2026-12-30)

**Status: TESTS WRITTEN; focused Windows PostgreSQL 16.16 run PASSED on 2026-12-30 (31 cases, 0 failed, 0 skipped).** On top of `2ca4236`. No production source, migration, privilege or dependency changed. Cases, method, results, inventory, prerequisites and evidence: `server/README.md` §40. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

### 63.1 Scope

- **A10:** seven agreed cases of a schema change that overlaps a privilege check, a startup, a migration or a ledger unit. Every outcome is named in advance as a safe refusal, a correct pass or a known residual.
- **Performance:** 500 ledger transactions per second with p99 ≤ 20 ms. Fixed arrivals, latency from the scheduled arrival, failures counted as unbounded, the ledger verified afterwards.
- **Database mutation:** 69 single protections removed, one at a time, in transactions that are always rolled back; three sweeps over all triggers, functions and constraints.
- **Migration timeouts and connection loss: DONE.** Implemented and qualified on Windows (focused, 2026-12-30), committed locally as `2af51eb` and `d54d697`.

### 63.2 Acceptance

- **A10:** all seven cases ended exactly as listed. **The residual risk of cases 2 and 3 was NOT ACCEPTED at that time (owner, 2026-12-30; the later decision: §65):** a check can pass on a state that has just become wrong (case 2), or on a combination of definitions that never existed (case 3); the next check stops. For isolated local development the schema is changed only while every runtime is stopped.
- **Mutation:** 69 mutants, no survivor, no unexpected result. O-6 saw 61 mutants, all 45 triggers and all 23 functions, but only 7 of 123 constraints and unique indexes.
- **Performance:** a smoke run only (50 per second for 5 s; 250 of 250 succeeded, p99 7.4 ms). **It is not the qualification at 500 per second,** which is accepted only on Linux, in an environment the owner has approved. Windows results are developmental.

### 63.3 Open obligations

- **Property test with 100,000 independent sequences: PASSED** on 2026-12-31, in memory (§67).
- **Dump and restore, with privileges and O-6 on the restored database; older builds against a newer database, and the rollback: PASSED** on 2026-12-31, focused, on Windows (§68).
- **Coverage gaps of O-6:** it names 7 constraints. The loss of any other one, such as the unique idempotency key, one settlement for each bet or the balance range, is not reported as drift; nor is a changed column type, NOT NULL, default or identity, nor an UNLOGGED table. Reconciliation finds only damage that has already happened. The extension of the policy closes these gaps (§64).
- **FI-4 to FI-9:** FI-7 is covered only as "a win is not below its stake", because the payout calculation belongs to P8-10. FI-9 rests on static tests.
- **A10:** case 3 is corrected and passed its focused Windows run; the rest of case 2 is accepted only for isolated local development (§65).
- **Not run:** the performance target at 500 per second, the full regression, Linux.
- **D-6:** decided, implemented (migration 0014) and committed locally; the focused run on Windows PostgreSQL 16.16 passed (§66). Not run: Linux, the full regression. Its open publication and stake requirements (§66) are a mandatory blocker before any P8-10 integration.
- **Deferred:** B-2, provisionally migration 0015 (before any deployment beyond isolated local development). Earlier sections still name 0014 for B-2.

## 64. P8-9 O-6 extension: the whole schema (2026-12-30)

**Status: IMPLEMENTED; the focused PostgreSQL qualification PASSED on Windows** (122 tests; all 69 mutants and all 630 single schema changes found). Not run: Linux, the full regression. No migration, privilege, setting or dependency changed. Content, limits, results and the A10 proposal: `server/README.md` §41. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Coverage:** all 120 constraints (before: 7), 42 indexes and 130 columns, and the persistence of all 16 tables and 7 identity sequences. The checks of triggers, functions, privileges and roles are unchanged.
- **Response:** every difference is critical: STOP on the first finding, refused startup, exit 8, lease not released.
- **Source of truth:** written in the policy, derived a second time from the migration files by a test, and compared once with the catalog recorded in Checkpoint 3 Stage B. Never read from a live database.
- **Consistency (corrected by the qualification):** the new queries read catalog rows of one snapshot, but the column names inside a printed expression are the current ones, as are printed trigger definitions and the advisory-lock check. Through each of these, two wrong states were combined into one pass (case 3 of A10); the next check refused. Case 3 stays open and is **not accepted**.
- **PostgreSQL 16 only.** Another major version is refused until the policy is reviewed.
- **Open:** Linux; O-6 on a restored database (since run: §68); each later migration (0014, 0015) needs its change in the policy.

## 65. P8-9 A10: one consistent observation of the catalog (Stages A and B, 2026-12-30)

**Status: IMPLEMENTED; focused Stage B run on Windows PostgreSQL 16.16 passed (139 cases, 41 of them on PostgreSQL, 0 failed; no full regression).** No migration, privilege, setting or dependency changed. Details and limits: `server/README.md` §42. **A10 is NOT fully resolved: the round-opening defect below is corrected and passed its focused run on Windows PostgreSQL (§66), but the rest of case 2 is accepted only for isolated local development; O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Rule:** a privilege check passes only between two equal observations of the catalog's row versions: one in the check's snapshot, one in a new transaction after its last query. A change that was undone still counts.
- **If they differ:** earlier evidence is withdrawn at once, and the whole check is repeated once, within the same 5 s. If consistency is still not established, startup is refused; a running process has no evidence and follows the existing rules for expired evidence (a publishing Authority drains, exit 3; the lease is not released on such a check).
- **Confirmed production defect, corrected with D-6; the focused PostgreSQL Stage B passed on Windows (§66):** while the repeat was pending, an Authority that already published could still open a round, because its scheduler did not ask the monitor (2 openings in 17 pending windows; exposure at most 5 s). Not accepted. Owner decision: corrected together with D-6; a round that is due then is not opened, and the Authority drains.
- **Covers:** case 3 in all three known forms, and case 2 up to the second observation. Shown in Stage B (12 of 12 cases of concurrent DDL).
- **Does not cover:** a change after the second observation (the rest of case 2; accepted by the owner on 2026-12-30 only for isolated local play-money development with every runtime stopped before schema maintenance or administrative changes, never for network or public deployment); objects created and dropped, or role attributes changed and restored, between the observations; the administrator (not accepted, open for B-2). Full list: `server/README.md` §42.4.
- **Migration 0014 (D-6)** needs no change in this mechanism, only in the policy.
- **Rule for maintenance, unchanged:** change the schema only while every runtime is stopped.

## 66. P8-9 D-6: the database admits rounds and stakes (migration 0014, Stages A and B, 2026-12-30)

**Status: IMPLEMENTED; the focused Stage B run on Windows PostgreSQL 16.16 passed (636 cases on the final migration, 0 failed, 11 not run). Of the two gaps it found, the publication gate has been corrected; stake visibility is open.** No full regression, no Linux run, no performance qualification. Committed locally as `8d23b8d`, the gate correction as `b6c3444`; not pushed. §62.1 and §62.5 describe the state before D-6. SHA-256 of migration 0014: `4cc7d3829ccf171e8d2f98639e65ec99251a020796dde9e01e8cbdcb92789a85`. Rules, privileges, limits, tests and results: `server/README.md` §43. Local play-money development only. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Owner decisions, 2026-12-30:** D6-1 a database trigger that reads the evidence when it is checked; D6-2 stakes only while the round takes bets, in its own epoch; D6-3 a stop refuses new stakes at once, and accepted ones are settled; D6-4 the independent verifier is mandatory, without a bypass; D6-5 migration 0014 for D-6, 0015 provisionally for B-2; D6-6 a round that is due during a catalog repeat is not opened, and the Authority drains.
- **Rounds:** inserted only as `admitted`. Opening needs the current, unexpired lease of this login and valid verification evidence (`AQ070`, `AQ001`).
- **Stakes:** the same, and a round in `betting` of the same epoch (`AQ071`). Lock order: player account → lease → round. Replay and settlement are not concerned.
- **A10 gap:** the Authority asks its privilege and verification evidence synchronously before an opening is stored and again before it is shown. A refusal is final for the process.
- **Transactions:** an opening is a transaction of its own, so a refusal cannot undo the previous round's end. A stored round that may no longer be shown is interrupted. An unanswered COMMIT is never published; the next Authority's recovery interrupts the round.
- **Not a commit-time guarantee:** a discrepancy or expiry between the evidence read and the COMMIT stops the next write, not this one. Stronger serialization is to be evaluated before deployment.
- **Stage B, production defect corrected:** the stake guard's shared lock let new stakes overtake a waiting closing of the betting, which then failed at its 5 s limit (32 concurrent stakers). The round's row is now locked `FOR NO KEY UPDATE`: stakes and closing take turns, the longest closing was 188 ms. Price: stakes of one round are serialized (median 143 ms instead of 47 ms at 32 stakers, on battery). Accepted provisionally for isolated development; the final decision needs the Linux performance qualification with concurrent stakes and settlements. The target of 500 transactions per second is not shown to be reached.
- **Stage B, A10:** on real Authorities, 10 openings were due in 29 windows with a pending repeat; all 10 were refused, none was shown and none opened later.
- **Gap 1, a queued opening: corrected, 2026-12-30.** One that waited in the publication gate was still sent if the evidence was withdrawn meanwhile (seen 7 ms and 39 ms after the withdrawal). The gate now checks lease and evidence synchronously in the turn that sends the opening. A withdrawal is final, and no queued, later or join frame shows the round; the previous round's end and reveal are preserved. Limit: the Authority reads the verification records once a second, and what it has not read yet cannot hold an opening back. Focused run on Windows PostgreSQL 16.16: 205 passed, 0 failed, 2 skipped. Details: `server/README.md` §43.11.
- **Gap 2, stake visibility, open:** the database takes a stake for a round that is stored but was never shown, until the lease expires or the round is interrupted. Owner decision, 2026-12-30: a mandatory P8-10 entry condition. Stakes only for a round whose opening was published and that is still eligible (`mayStake`); whether the database must enforce it too is to be assessed then.
- **Open requirements (owner, 2026-12-31):** the gate correction is accepted as a local development checkpoint only, and **the requirement that no invalid opening is ever shown is NOT fully satisfied.** Open: the interval until the Authority learns of a recorded discrepancy (41 ms observed); stakes for a stored but unpublished round; a mandatory `mayStake` before P8-10; whether the database must enforce publication itself; the occasional time limit of concurrent-DDL case 12 (a weakness of the test; corrected since, §69). Table: `server/README.md` §43.10.
- **Also open:** Linux qualification; B-2 (owner, superuser, stolen verifier login).

## 67. P8-9 property qualification: 100,000 operation sequences (2026-12-31)

**Status: PASSED in memory; NOT PostgreSQL evidence.** 100,000 independent sequences of 100 operations, 10,000,000 in all, 0 failures. No production source, migration, privilege or dependency changed. Instructions, coverage and limits: `server/README.md` §44. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Criterion:** this answers the acceptance "property tests hold over 10^5 random operation sequences" (§29, P8-9), as the owner read it on 2026-12-28.
- **Method:** an independent reference model with the approved AQC values as literals predicts every outcome. State and conservation are compared after every operation, and the ledger is reconciled after every sequence.
- **Economy:** one initial grant per player; 424,939 replenishments. 50,249 requests 1 ms before the 24 hours were refused, 117,514 exactly at them were credited; 197,971 at a balance of 10.00 AQC were refused, 123,911 at 9.99 credited.
- **Idempotency:** 442,078 committed commands sent again were all replayed. After 11,533 commits without an answer, the same command found its own transaction each time.
- **Proof of execution:** every index from 0 to 99,999 exactly once, with 100,000 different 128-bit seeds. One range repeated in a new process gave the identical record.
- **Sensitivity:** 12 of 12 deliberately broken rules were found.
- **Limits:** the in-memory store runs one unit at a time. Constraints, triggers, isolation, locks, the lease and the rules of migration 0014 rest on the PostgreSQL tests alone.

## 68. P8-9 backup, restore and older builds (2026-12-31)

**Status: PASSED on Windows PostgreSQL 16.16 (focused; 18 tests, 0 failed).** Tests and documentation only. Committed locally as `04726aa`; not pushed. Procedure, results and limits: `server/README.md` §45. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Restore:** only into a new, prepared, empty database, in one transaction. Rows, sequences, migrations, schema objects and privileges are then identical, and all five runtime logins pass O-6 and A10.
- **An unprepared target is refused,** and while it exists every other database of the cluster is refused too: the dump does not carry the owner and privileges of the database itself.
- **Admission after a restore:** no round and no stake before a new full and incremental verification in the new epoch. Accepted stakes can be settled before that. Open findings stay open; permanent ones cannot be cleared.
- **Older builds** (of migrations 0010 and 0013) refuse a database of 0014 in every program and change nothing.
- **Way back:** no down-migrations. The backup from before the upgrade goes into another database and runs with the older build. Transactions after the backup are lost there; the upgraded original is kept.
- **B-2 stays required before any deployment:** a backup from before a finding does not know it, and after a clean verification rounds open.
- **Lease in the dump:** until it has expired, its holder's login and epoch are still valid in the copy. The procedure requires all old processes to be stopped and the expiry to be shown in the copy, by the restoring server's clock, before any runtime gets its address.
- **Not covered:** Linux, another cluster or major version, large databases, storage and encryption of backups.

## 69. P8-9 focused corrections and readiness (2027-01-01)

**Status: IMPLEMENTED, uncommitted; focused Windows runs on PostgreSQL 16.16 passed.** Results: `server/README.md` §46. No migration, privilege or dependency changed. **O-9 stays OPEN; P8-9 stays IN PROGRESS; P8-10 is NOT AUTHORIZED.**

- **Currency (production defect, corrected):** the incremental verification accepted an initial grant in any currency as the condition of an AQC replenishment. It now needs one in the same account. Wallet, database, reconciler and full check were right before. Keys stay unique across currencies.
- **Property qualification:** the 100,000 sequences of §67 ran before this correction and **must be repeated on the final code** in the consolidated qualification.
- **J-4 (verified):** each of the eight logins can store an unsafe setting on itself, and each but the migrator's can cause a finding with a large object. Both stop every runtime, with exit 8, and block the restart until an administrator corrects the database. Availability is lost, not integrity. Recommended: keep the STOP. **Owner decision open** before any network activation.
- **Concurrent-DDL case 12 (test defect, corrected):** no production change, no assertion or time limit changed.

**What P8-9 still needs**

| Item | Kind | When |
| --- | --- | --- |
| Further production corrections | None known | – |
| The interval between a recorded discrepancy and the Authority's knowledge of it (41 ms observed; records are read once a second) | Owner decision: accept it or have it closed. From the record on, the database refuses stakes and further openings, so such a round can be shown but takes no new stake | Before P8-9 closes |
| J-4, stake serialization, performance on the reference host | Owner decisions | J-4 before a network; the others with the Linux run |
| Consolidated Windows qualification, with the 100,000 sequences on the final code | Run | Next, needs authorization |
| Linux qualification, once, on the same commit | Run; needs an approved host | After Windows |

**Entry conditions of P8-10, not of P8-9:** stakes only for a round that was published and is still eligible; `mayStake` mandatory, answered from the publication gate and the Authority's evidence; the privilege evidence asked before every protected ledger unit; rules for settling after a drain. Whether the database must know what was published is assessed there.

**Before any deployment beyond isolated local development:** B-2 (signed evidence outside the database, under another administrator, with its key outside the database), separate operating-system accounts, `pg_hba.conf`, a commit-time guarantee to be evaluated.

## 70. P8-5 protocol v1 public round stream (2027-01-02)

**Status: IMPLEMENTED LOCALLY, uncommitted; P8-5 stays INCOMPLETE.** Loopback development only, off by default. Details: `server/README.md` §48; protocol: `src/protocol/README.md` §22. **P8-9 stays IN PROGRESS, O-9 OPEN, P8-10 NOT AUTHORIZED.**

- **Limited exception (owner, 2027-01-02):** P8-5 was blocked by OD-5, Stage 2 and SD-9. This increment is allowed on loopback only. All three stay **OPEN**, and their restrictions on public networks stay binding.
- **Owner decisions:** V-1 round id of 64 hex digits; V-2 seed optional in `round.ended`; V-3 boost and depth optional; V-4 creature id optional; V-5 `commitment.hash` is the chain's published commitment. V-1 and V-5 replace the forms in §8.6 and §16 (a per-round hash x_(j−1)) for the draft protocol.
- **Built:** round lifecycle, `round.sync`, snapshots in `welcome` and for `sync.request`, behind the unchanged publication gate. No database, no ledger, no bets.
- **Not covered by the Linux qualification,** which tests `0f63d69`.
- **Open in P8-5:** creatures (OD-5), seed delivery, 5,000 connections, a message for interrupted rounds, a run behind a gate with a real lease.

## 71. P8-6 protocol v1 spectator client (2027-01-02)

**Status: IMPLEMENTED LOCALLY, uncommitted; NOT ACCEPTED (manual verification pending).** Development only, loopback only, off by default. Details: `src/network/README.md`. **P8-5 and P8-9 stay IN PROGRESS, O-9 OPEN, P8-10 NOT AUTHORIZED.**

- **Owner decisions (2027-01-02):** OD-10: the client-side replica stays, the engine is not changed (for this development spectator). S-1: `?net=spectate-v1` beside the v0 mode. S-2: boost and depth are not read from v1. S-3: protocol v1 stays DRAFT; this client is not its release.
- **Built:** connection (`v1-connection.ts`) and timeline adapter (`v1-timeline.ts`) in front of the unchanged replica, renderer and session. Only `hello` and `sync.request` are sent.
- **Authority:** published state and drawn state are separate. Nothing is drawn before its transition is published. An ending that was missed is "unknown", never a crash.
- **FIX1, completed rounds (owner, 2027-01-02):** the history strip was built from each browser's animation events and so differed between clients. The server now keeps the last 12 completed rounds, entered at `round.ended`, and sends them as the optional `recentResults` in `welcome` and `sync.snapshot` (`src/protocol/README.md` §23). The v1 strip shows only this list. It is in memory; storing it in the database is deferred.
- **Decorative sea life (owner, 2027-01-02, Option B):** the v1 spectator draws creatures generated from the public `roundId` alone (`src/network/cosmetic-world.ts`), with the engine's `rollCreature` and a random stream of their own. They are not the creatures of the server's simulation and say nothing about it. No decorative goldfish: each goldfish is a published boost, shown from the boost's own tick. The server and the protocol are unchanged by this. **OD-5 stays OPEN**: it concerns publishing the real world stream.
- **Boosts on one tick (owner, 2027-01-02):** `boostTicks` lists a tick once per boost, at most three times (`src/protocol/README.md` §24).
- **Short effects (owner, 2027-01-02, phase 4):** jackpot burst, betting-opening fade and crash shake run from the published event's tick, the burst's random numbers from the `roundId`. Client only; the server and the protocol are unchanged by this. The owner accepted phase 3 by manual check; phase 4 awaits one.
- **Open:** interrupted rounds (OD-11), the real world stream (OD-5), everything listed for P8-5 in §70.

*This document is a proposal. It becomes the backend's architectural source of truth only when the owner approves it. Until then Phase 8 is not started, and no milestone in §29 may begin without its own authorization.*
