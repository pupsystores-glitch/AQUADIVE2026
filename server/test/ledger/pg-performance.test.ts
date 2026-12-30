// P8-9 Checkpoint 3: ledger throughput and latency on PostgreSQL. PLAY MONEY ONLY.
// Target: 500 ledger transactions per second with p99 ≤ 20 ms (README §40.3).
//
// Runs only when asked for: AQUADIVE_PG_PERFORMANCE=1, with
//   AQUADIVE_PG_TEST_URL, AQUADIVE_PG_EXPECT_SYSTEM_ID   the disposable test cluster;
//   AQUADIVE_PERF_PROFILE   smoke        50/s for seconds: does the harness work? Never a measurement;
//                           development  the target load, recorded and not enforced;
//                           linux        the target load, enforced; Linux only, and it needs
//                                        AQUADIVE_PERF_ENVIRONMENT, the approved environment's label;
//   AQUADIVE_PERF_POOL      connections of the pool (default 16).
// Asked for with anything missing it FAILS: it never skips silently. The result is `PERF-OBS {json}`.
//
// What keeps the numbers honest:
//   - Open loop: arrivals follow a fixed schedule that never waits for an answer. Latency counts from
//     the SCHEDULED arrival, so time spent waiting behind a slow transaction is in it.
//   - An arrival that failed, was not answered or was not issued counts as an unbounded latency and as
//     missing throughput. No percentile is taken from the successful ones alone.
//   - The load is never reduced: at the limit of transactions in flight an arrival is recorded as not
//     issued, and the target is then missed.
//   - Afterwards the whole ledger is verified (LedgerVerifier, both passes) and its rows are counted.
// Limits: arrivals are evenly spaced (no burst of settlements at a round's end), and the generator
// shares its process with the driver, so its own CPU time (it polls) is in the process figures.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { cpus, release, totalmem } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AccountPass } from "../../src/ledger/account-verification";
import { startFullCheck } from "../../src/ledger/verification";
import { sqlState } from "../../src/persistence/db";
import { PgLedgerStore, type LedgerPool } from "../../src/persistence/ledger-store";
import { LedgerVerifier } from "../../src/persistence/ledger-verifier";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { PG_URL } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  ledgerDatabase,
  setLease,
  TEST_CURRENCY,
  verified as writeEvidence,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";

export const TARGET = Object.freeze({ ratePerSecond: 500, p99Ms: 20, achievedShare: 0.99 });
const PLAYERS = 1_000;
const DRAIN_MS = 30_000;
/** The sampling timer of the event-loop delay: Node reports its whole interval, the wait included. */
const LOOP_SAMPLE_MS = 10;

// ── Configuration ───────────────────────────────────────────────────────────────────────────────

type ProfileName = "smoke" | "development" | "linux";
interface Profile {
  readonly ratePerSecond: number;
  readonly warmupMs: number;
  readonly durationMs: number;
  readonly runs: number;
  /** One more run, long enough to contain a scheduled checkpoint. */
  readonly checkpointRun: boolean;
}
const FULL: Profile = {
  ratePerSecond: TARGET.ratePerSecond,
  warmupMs: 15_000,
  durationMs: 60_000,
  runs: 3,
  checkpointRun: true,
};
const PROFILES: Readonly<Record<ProfileName, Profile>> = {
  smoke: { ratePerSecond: 50, warmupMs: 2_000, durationMs: 5_000, runs: 1, checkpointRun: false },
  development: FULL,
  linux: FULL,
};

interface Config extends Profile {
  readonly name: ProfileName;
  readonly pool: number;
  readonly environment: string | null;
}

/** The configuration, or null if no measurement was asked for. An incomplete request throws. */
function configOf(
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): Config | null {
  if (env.AQUADIVE_PG_PERFORMANCE !== "1") return null;
  if (!env.AQUADIVE_PG_TEST_URL) throw new Error("AQUADIVE_PG_TEST_URL is missing");
  if (!/^[0-9]{1,20}$/.test(env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "")) {
    throw new Error("AQUADIVE_PG_EXPECT_SYSTEM_ID is missing");
  }
  const name = env.AQUADIVE_PERF_PROFILE ?? "";
  if (!Object.hasOwn(PROFILES, name)) {
    throw new Error("AQUADIVE_PERF_PROFILE must be smoke, development or linux");
  }
  const pool = env.AQUADIVE_PERF_POOL ?? "16";
  // 32: the runtime role's connection limit in operation (roles.ts).
  if (!/^[0-9]{1,2}$/.test(pool) || Number(pool) < 1 || Number(pool) > 32) {
    throw new Error("AQUADIVE_PERF_POOL must be 1 to 32");
  }
  const environment = env.AQUADIVE_PERF_ENVIRONMENT ?? null;
  if (name === "linux") {
    if (platform !== "linux") throw new Error("the linux profile runs on Linux only");
    if (environment === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(environment)) {
      throw new Error("AQUADIVE_PERF_ENVIRONMENT must name the approved environment");
    }
  }
  const profile = name as ProfileName;
  return { ...PROFILES[profile], name: profile, pool: Number(pool), environment };
}

// ── The open loop ───────────────────────────────────────────────────────────────────────────────

/** What one operation reports: null, or a fixed word for its failure; and its wait for a connection. */
interface OpResult {
  readonly failure: string | null;
  readonly queueMs: number;
}
interface Sample {
  readonly scheduledMs: number;
  /** null: not issued. */
  startedMs: number | null;
  /** null: no answer before the end of the drain. */
  endedMs: number | null;
  queueMs: number;
  failure: string | null;
}
interface Clock {
  now(): number;
  /** Lets other work run; time may pass. */
  turn(): Promise<void>;
}
/** Timers are too coarse (15.6 ms on Windows) for arrivals 2 ms apart, so the loop polls. */
const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  turn: () => new Promise((resolve) => setImmediate(resolve)),
};

interface Load {
  readonly ratePerSecond: number;
  readonly warmupMs: number;
  readonly durationMs: number;
  readonly maxInFlight: number;
  readonly drainMs: number;
}

/** Issues every arrival at its time, whatever happened to those before it. Times count from 0. */
async function offer(
  load: Load,
  op: (index: number) => Promise<OpResult>,
  clock: Clock = REAL_CLOCK,
): Promise<Sample[]> {
  const total = Math.round(((load.warmupMs + load.durationMs) * load.ratePerSecond) / 1_000);
  const samples: Sample[] = [];
  let inFlight = 0;
  const start = clock.now();
  const now = () => clock.now() - start;
  while (samples.length < total) {
    for (;;) {
      const index = samples.length;
      const scheduledMs = (index * 1_000) / load.ratePerSecond;
      if (index >= total || scheduledMs > now()) break;
      const sample: Sample = {
        scheduledMs,
        startedMs: null,
        endedMs: null,
        queueMs: 0,
        failure: "not-issued",
      };
      samples.push(sample);
      if (inFlight >= load.maxInFlight) continue;
      inFlight += 1;
      sample.startedMs = now();
      sample.failure = "unanswered";
      const settle = (r: OpResult) => {
        inFlight -= 1;
        sample.endedMs = now();
        sample.queueMs = r.queueMs;
        sample.failure = r.failure;
      };
      op(index).then(settle, () => settle({ failure: "harness-error", queueMs: 0 }));
    }
    await clock.turn();
  }
  const deadline = now() + load.drainMs;
  while (inFlight > 0 && now() < deadline) await clock.turn();
  return samples.map((s) => ({ ...s })); // an answer after the drain changes nothing any more
}

// ── Evaluation ──────────────────────────────────────────────────────────────────────────────────

/** Nearest rank, over every value given. Infinity if there is none. */
function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Infinity;
  const sorted = [...values].sort((a, b) => (a === b ? 0 : a - b));
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}
const distribution = (values: readonly number[]) => ({
  p50: percentile(values, 0.5),
  p95: percentile(values, 0.95),
  p99: percentile(values, 0.99),
  max: percentile(values, 1),
});

interface RunResult {
  /** Arrivals of the measured period, and their rate. */
  readonly offered: number;
  readonly offeredPerSecond: number;
  readonly ok: number;
  readonly failed: number;
  readonly notIssued: number;
  readonly failures: Readonly<Record<string, number>>;
  /** Successful transactions that ENDED in the measured period, per second. */
  readonly achievedPerSecond: number;
  /** From the scheduled arrival; anything not successful is unbounded. */
  readonly endToEndMs: ReturnType<typeof distribution>;
  /** Of issued arrivals: how late they were issued, their wait for a connection, and the rest. */
  readonly dispatchLagMs: ReturnType<typeof distribution>;
  readonly queueMs: ReturnType<typeof distribution>;
  readonly serviceMs: ReturnType<typeof distribution>;
  /** Failures in the warm-up: not measured, but never hidden. */
  readonly warmupFailed: number;
}

function evaluate(samples: readonly Sample[], load: Load): RunResult {
  const seconds = load.durationMs / 1_000;
  const end = load.warmupMs + load.durationMs;
  const measured = samples.filter((s) => s.scheduledMs >= load.warmupMs);
  const good = (s: Sample) => s.failure === null && s.endedMs !== null;
  const failures: Record<string, number> = {};
  for (const s of measured) {
    if (s.failure !== null) failures[s.failure] = (failures[s.failure] ?? 0) + 1;
  }
  const notIssued = measured.filter((s) => s.startedMs === null).length;
  const ok = measured.filter(good).length;
  const answered = measured.filter((s) => s.startedMs !== null && s.endedMs !== null);
  return {
    offered: measured.length,
    offeredPerSecond: measured.length / seconds,
    ok,
    failed: measured.length - ok - notIssued,
    notIssued,
    failures,
    achievedPerSecond:
      samples.filter((s) => good(s) && s.endedMs! >= load.warmupMs && s.endedMs! < end).length /
      seconds,
    endToEndMs: distribution(
      measured.map((s) => (good(s) ? s.endedMs! - s.scheduledMs : Infinity)),
    ),
    dispatchLagMs: distribution(
      measured.flatMap((s) => (s.startedMs === null ? [] : [s.startedMs - s.scheduledMs])),
    ),
    queueMs: distribution(answered.map((s) => s.queueMs)),
    serviceMs: distribution(answered.map((s) => s.endedMs! - s.startedMs! - s.queueMs)),
    warmupFailed: samples.filter((s) => s.scheduledMs < load.warmupMs && !good(s)).length,
  };
}

interface Verdict {
  readonly standing: "not-a-measurement" | "developmental" | "qualification-candidate";
  /** null: this profile does not offer the target load. */
  readonly targetMet: boolean | null;
  /** Fixed words, `<run>:<reason>`. */
  readonly missed: readonly string[];
}

function judge(profile: ProfileName, runs: readonly RunResult[], consistent: boolean): Verdict {
  if (profile === "smoke") return { standing: "not-a-measurement", targetMet: null, missed: [] };
  const missed = runs.flatMap((r, i) =>
    [
      r.offeredPerSecond < TARGET.ratePerSecond && "offered",
      r.failed > 0 && "failed",
      r.notIssued > 0 && "not-issued",
      r.achievedPerSecond < TARGET.ratePerSecond * TARGET.achievedShare && "throughput",
      !(r.endToEndMs.p99 <= TARGET.p99Ms) && "p99",
    ].flatMap((reason) => (reason === false ? [] : [`${i + 1}:${reason}`])),
  );
  if (runs.length === 0) missed.push("no-run");
  if (!consistent) missed.push("ledger");
  return {
    standing: profile === "linux" ? "qualification-candidate" : "developmental",
    targetMet: missed.length === 0,
    missed,
  };
}

/** JSON has no Infinity: an unbounded latency stays visible as a word. */
const print = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return `${v}`;
    if (typeof v !== "number") return v;
    return Number.isFinite(v) ? Math.round(v * 1_000) / 1_000 : "unbounded";
  });

// ── The transactions ────────────────────────────────────────────────────────────────────────────

type Settlement = "cashout" | "loss" | "jackpot" | "void";
interface Planned {
  readonly kind: "stake" | Settlement;
  readonly bet: number;
}
/** 45 % cash-outs, 45 % losses, 5 % jackpots, 5 % voids, in a fixed order. */
function settlementOf(bet: number): Settlement {
  const slot = (bet * 7) % 20;
  if (slot < 9) return "cashout";
  if (slot < 18) return "loss";
  return slot === 18 ? "jackpot" : "void";
}
/**
 * Arrival `index` of a run: a stake, then the settlement of the bet placed `lag` bets earlier. Until
 * there is one (warm-up) it is a stake too, of a bet with a negative number, which stays open.
 */
function planned(index: number, lag: number): Planned {
  const bet = Math.floor(index / 2);
  if (index % 2 === 0) return { kind: "stake", bet };
  return bet < lag
    ? { kind: "stake", bet: -1 - bet }
    : { kind: settlementOf(bet - lag), bet: bet - lag };
}

// ── Without a database ──────────────────────────────────────────────────────────────────────────

/** Time that passes 1 ms per turn; `until` resolves in the turn that reaches its time. */
function virtualClock() {
  let time = 0;
  const waiting: { at: number; wake: () => void }[] = [];
  const clock: Clock = {
    now: () => time,
    async turn() {
      time += 1;
      for (const w of waiting.splice(0)) {
        if (w.at <= time) w.wake();
        else waiting.push(w);
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  const until = (at: number) => new Promise<void>((wake) => waiting.push({ at, wake }));
  return { clock, until };
}
const LOAD: Load = {
  ratePerSecond: 500,
  warmupMs: 100,
  durationMs: 400,
  maxInFlight: 1_000,
  drainMs: 1_000,
};

describe("the performance harness without a database", () => {
  const complete = {
    AQUADIVE_PG_PERFORMANCE: "1",
    AQUADIVE_PG_TEST_URL: "postgres://127.0.0.1/x",
    AQUADIVE_PG_EXPECT_SYSTEM_ID: "7",
    AQUADIVE_PERF_PROFILE: "development",
  };

  it("runs only when asked for; an incomplete or wrong request is an error, not a skip", () => {
    expect(configOf({}, "linux")).toBeNull();
    expect(configOf({ ...complete, AQUADIVE_PG_PERFORMANCE: undefined }, "linux")).toBeNull();
    expect(configOf(complete, "win32")).toMatchObject({ name: "development", pool: 16 });
    for (const [key, value] of [
      ["AQUADIVE_PG_TEST_URL", undefined],
      ["AQUADIVE_PG_EXPECT_SYSTEM_ID", "any"],
      ["AQUADIVE_PERF_PROFILE", undefined],
      ["AQUADIVE_PERF_PROFILE", "toString"],
      ["AQUADIVE_PERF_POOL", "33"],
      ["AQUADIVE_PERF_POOL", "0"],
    ] as const) {
      expect(() => configOf({ ...complete, [key]: value }, "linux"), key).toThrow(key);
    }
    const linux = { ...complete, AQUADIVE_PERF_PROFILE: "linux" };
    expect(() => configOf({ ...linux, AQUADIVE_PERF_ENVIRONMENT: "ref-1" }, "win32")).toThrow();
    expect(() => configOf(linux, "linux")).toThrow("AQUADIVE_PERF_ENVIRONMENT");
    expect(configOf({ ...linux, AQUADIVE_PERF_ENVIRONMENT: "ref-1" }, "linux")).toMatchObject({
      ...{ name: "linux", environment: "ref-1", ratePerSecond: 500, runs: 3, checkpointRun: true },
    });
  });

  it("percentiles are nearest-rank over every value", () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(distribution(values)).toEqual({ p50: 50, p95: 95, p99: 99, max: 100 });
    expect(percentile([1, Infinity, Infinity], 0.5)).toBe(Infinity);
    expect(percentile([], 0.99)).toBe(Infinity);
  });

  it("a steady service: every arrival is issued on time and measured", async () => {
    const { clock, until } = virtualClock();
    const samples = await offer(
      LOAD,
      async () => {
        await until(clock.now() + 5);
        return { failure: null, queueMs: 1 };
      },
      clock,
    );
    const r = evaluate(samples, LOAD);
    expect(samples).toHaveLength(250);
    expect(r).toMatchObject({ offered: 200, ok: 200, failed: 0, notIssued: 0, warmupFailed: 0 });
    expect(r.offeredPerSecond).toBe(500);
    expect(r.achievedPerSecond).toBe(500);
    expect(r.endToEndMs).toEqual({ p50: 5, p95: 5, p99: 5, max: 5 });
    expect(r.serviceMs.max).toBe(4);
    expect(judge("development", [r], true)).toEqual({
      ...{ standing: "developmental", targetMet: true, missed: [] },
    });
  });

  it("a stall delays no arrival and shows in the latency of everything behind it", async () => {
    const { clock, until } = virtualClock();
    const samples = await offer(
      LOAD,
      async () => {
        const t = clock.now();
        await until(t >= 200 && t < 300 ? 300 : t + 2); // 100 ms without an answer
        return { failure: null, queueMs: 0 };
      },
      clock,
    );
    const r = evaluate(samples, LOAD);
    expect(r).toMatchObject({ offered: 200, ok: 200 });
    expect(r.dispatchLagMs.max).toBe(0);
    expect(r.endToEndMs.max).toBe(100);
    expect(judge("linux", [r], true)).toMatchObject({ targetMet: false, missed: ["1:p99"] });
  });

  it("failures, lost answers and arrivals that were not issued are unbounded, never left out", async () => {
    const { clock, until } = virtualClock();
    const load = { ...LOAD, maxInFlight: 10, drainMs: 50 };
    const samples = await offer(
      load,
      async (i) => {
        if (i === 60) throw new Error("x");
        if (i >= 200) await until(Infinity);
        return { failure: i === 61 ? "stale-epoch" : null, queueMs: 0 };
      },
      clock,
    );
    const r = evaluate(samples, load);
    expect(r).toMatchObject({ offered: 200, ok: 148, failed: 12, notIssued: 40 });
    expect(r.failures).toEqual({
      ...{ "harness-error": 1, "stale-epoch": 1, unanswered: 10, "not-issued": 40 },
    });
    expect(r.endToEndMs.p99).toBe(Infinity);
    expect(print(r.endToEndMs)).toContain('"p99":"unbounded"');
    const verdict = judge("development", [r], false);
    expect(verdict.targetMet).toBe(false);
    expect(verdict.missed).toEqual([
      ...["1:failed", "1:not-issued", "1:throughput", "1:p99", "ledger"],
    ]);
  });

  it("no profile below the target load, and no empty result, can claim the target", () => {
    expect(judge("smoke", [], true)).toMatchObject({
      ...{ standing: "not-a-measurement", targetMet: null },
    });
    expect(judge("linux", [], true)).toMatchObject({ targetMet: false, missed: ["no-run"] });
    expect(PROFILES.linux.ratePerSecond).toBe(TARGET.ratePerSecond);
    expect(PROFILES.development.ratePerSecond).toBe(TARGET.ratePerSecond);
  });

  it("the mix: each settlement follows its own stake by the lag, once; the shares are fixed", () => {
    const lag = 250;
    const seen = new Map<number, number>();
    const settled = new Map<string, number>();
    for (let i = 0; i < 20_500; i += 1) {
      const { kind, bet } = planned(i, lag);
      if (kind === "stake") {
        expect(seen.has(bet)).toBe(false);
        seen.set(bet, i);
      } else {
        expect(i - seen.get(bet)!).toBe(2 * lag + 1);
        settled.set(kind, (settled.get(kind) ?? 0) + 1);
      }
    }
    expect(Object.fromEntries(settled)).toEqual({
      ...{ cashout: 4_500, loss: 4_500, jackpot: 500, void: 500 },
    });
  });
});

// ── On PostgreSQL ───────────────────────────────────────────────────────────────────────────────

const askedFor = process.env.AQUADIVE_PG_PERFORMANCE === "1";
const describePerformance = askedFor ? describe : describe.skip;

describePerformance("ledger performance on PostgreSQL", () => {
  let config: Config;
  let db: LedgerTestDatabase | null = null;
  const context = new AsyncLocalStorage<{ queueMs: number }>();
  const sqlStates: Record<string, number> = {};

  beforeAll(async () => {
    config = configOf(process.env, process.platform)!;
    db = await ledgerDatabase();
    const r = await db.admin.query(
      `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system,
              current_setting('fsync') AS fsync, current_setting('full_page_writes') AS pages`,
    );
    if (r.rows[0].system !== process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID || PG_URL === "") {
      throw new Error("not the expected cluster");
    }
    // A cluster that may lose committed transactions would make every number meaningless.
    expect(r.rows[0]).toMatchObject({ fsync: "on", pages: "on" });
  }, 120_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  /** The store's pool, with each operation's wait for a connection and every SQLSTATE recorded. */
  function measured(pool: Pool): LedgerPool {
    const noted = (error: unknown) => {
      const code = sqlState(error) ?? "no-sqlstate";
      sqlStates[code] = (sqlStates[code] ?? 0) + 1;
      return error;
    };
    return {
      async connect() {
        const own = context.getStore();
        const from = performance.now();
        const client = await pool.connect().catch((e: unknown) => Promise.reject(noted(e)));
        if (own !== undefined) own.queueMs += performance.now() - from;
        return {
          query: (text, values) =>
            client.query(text, values).catch((e: unknown) => Promise.reject(noted(e))),
          release: (destroy) => client.release(destroy),
          on: (event, listener) => client.on(event, listener),
          off: (event, listener) => client.off(event, listener),
        };
      },
      query: (text, values) => pool.query(text, values),
    };
  }

  const counters = async (admin: Pool) =>
    (
      await admin.query(
        `SELECT d.xact_commit::float8, d.xact_rollback::float8, d.deadlocks::float8,
                d.blks_read::float8, d.blks_hit::float8, d.temp_bytes::float8,
                w.wal_bytes::float8, w.wal_write::float8, w.wal_sync::float8,
                b.checkpoints_timed::float8, b.checkpoints_req::float8, b.buffers_backend::float8
           FROM pg_stat_database d, pg_stat_wal w, pg_stat_bgwriter b
          WHERE d.datname = current_database()`,
      )
    ).rows[0] as Record<string, number>;

  /** LedgerVerifier over the whole ledger, both passes; the transactions it examined. */
  async function verified(auditor: Pool): Promise<bigint> {
    const verifier = new LedgerVerifier(auditor);
    const horizon = await verifier.horizon();
    if (horizon.status !== "ok") throw new Error(`verification: ${horizon.reason}`);
    let state = startFullCheck();
    while (state.position < horizon.horizon) {
      const r = await verifier.part(state, horizon.horizon, "totals", 0n);
      if (r.state === null) throw new Error(`verification: ${r.status} ${r.reason}`);
      state = r.state;
    }
    let pass: AccountPass | null = null;
    for (;;) {
      const r = await verifier.accounts(state, pass);
      if (r.status !== "consistent") throw new Error(`verification: ${r.status} ${r.reason}`);
      if (r.state !== null) return r.state.transactions;
      pass = r.pass;
    }
  }

  it(
    "500 transactions per second with p99 ≤ 20 ms",
    async () => {
      const { admin, rolePool } = db!;
      const lag = config.ratePerSecond / 2; // bets: about one second
      await setLease(admin, 1n);
      const roundNumber = await addRound(admin, 1n);
      const players = await addPlayers(admin, PLAYERS);
      const pool = rolePool("app", { max: config.pool }); // every timeout as in the runtime
      const durable = await pool.query("SELECT current_setting('synchronous_commit') AS v");
      expect(durable.rows).toEqual([{ v: "on" }]);
      const wallet = new InternalLedgerWallet(new PgLedgerStore(measured(pool)));
      const own = (playerId: string) => ({
        playerId,
        currency: TEST_CURRENCY,
        authorityEpoch: 1n,
      });
      let committed = 0;
      let unknown = 0;
      for (const p of players) {
        const r = await wallet.grant({ ...own(p), amountMinor: 1_000_000_000n });
        if (r.status !== "ok") throw new Error(`fixture: ${r.status}`);
        committed += 1;
      }

      /** The lease lasts an hour in the fixture; each run renews it first. */
      const run = async (load: Load) => {
        await setLease(admin, 1n);
        // Every stake needs valid verification evidence (migration 0014), which counts for 180 s. An
        // error here would show as refused stakes, so it is not hidden.
        await writeEvidence(admin);
        const evidence = setInterval(
          () => void writeEvidence(admin).catch(() => undefined),
          60_000,
        );
        await admin.query("ANALYZE ledger_accounts, ledger_transactions, ledger_entries");
        const ids = new Map<number, string>();
        const operation = async (index: number): Promise<OpResult> => {
          const { kind, bet } = planned(index, lag);
          const player = own(players[((bet % PLAYERS) + PLAYERS) % PLAYERS]!);
          const measuredIn = { queueMs: 0 };
          const r = await context.run(measuredIn, () => {
            if (kind === "stake") {
              const betId = randomUUID();
              ids.set(bet, betId);
              return wallet.reserveStake({ ...player, betId, stakeMinor: 100n, roundNumber });
            }
            const settled = { ...player, betId: ids.get(bet)! };
            ids.delete(bet);
            if (kind === "loss") return wallet.settleLoss(settled);
            if (kind === "void") return wallet.voidBet(settled);
            return wallet.settleWin({ ...settled, kind, payoutMinor: 150n });
          });
          if (r.status === "ok") committed += 1;
          if (r.status === "unavailable" && r.applied === "unknown") unknown += 1;
          const failure =
            r.status === "ok" ? null : r.status === "unavailable" ? r.reason : r.status;
          return { failure, queueMs: measuredIn.queueMs };
        };

        const before = await counters(admin);
        const cpu = process.cpuUsage();
        const loop = monitorEventLoopDelay({ resolution: LOOP_SAMPLE_MS });
        loop.enable();
        const peak = { rss: 0, heapUsed: 0, waiting: 0 };
        const watch = setInterval(() => {
          const m = process.memoryUsage();
          peak.rss = Math.max(peak.rss, m.rss);
          peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
          peak.waiting = Math.max(peak.waiting, pool.waitingCount);
        }, 100);
        const samples = await offer(load, operation);
        clearInterval(watch);
        clearInterval(evidence);
        loop.disable();
        const used = process.cpuUsage(cpu);
        await new Promise((resolve) => setTimeout(resolve, 1_500)); // the server reports with a delay
        const after = await counters(admin);
        return {
          load,
          result: evaluate(samples, load),
          resources: {
            cpuMs: { user: used.user / 1_000, system: used.system / 1_000 },
            peak,
            eventLoopDelayMs: {
              p99: Math.max(0, loop.percentile(99) / 1e6 - LOOP_SAMPLE_MS),
              max: Math.max(0, loop.max / 1e6 - LOOP_SAMPLE_MS),
            },
            postgres: Object.fromEntries(
              Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]),
            ),
          },
        };
      };

      const { ratePerSecond, warmupMs } = config;
      const base = { ratePerSecond, warmupMs, maxInFlight: ratePerSecond * 2, drainMs: DRAIN_MS };
      const runs: Awaited<ReturnType<typeof run>>[] = [];
      for (let i = 0; i < config.runs; i += 1) {
        runs.push(await run({ ...base, durationMs: config.durationMs }));
      }
      let checkpointSeen: boolean | null = null;
      if (config.checkpointRun) {
        const r = await admin.query(
          "SELECT setting::int AS s FROM pg_settings WHERE name = 'checkpoint_timeout'",
        );
        const long = await run({ ...base, durationMs: (r.rows[0].s as number) * 1_000 + 60_000 });
        runs.push(long);
        const { checkpoints_timed: timed, checkpoints_req: requested } = long.resources.postgres;
        checkpointSeen = timed! + requested! > 0;
      }

      // Every committed transaction is stored once, and the ledger they make is consistent.
      const stored = await admin.query("SELECT count(*)::int AS n FROM ledger_transactions");
      const n = stored.rows[0].n as number;
      let problem: string | null = null;
      try {
        const examined = await verified(rolePool("auditor", { max: 1 }));
        if (examined !== BigInt(n)) problem = "not every transaction was examined";
      } catch (error) {
        problem = error instanceof Error ? error.message : "verification failed";
      }
      if (n < committed || n > committed + unknown) problem ??= "stored and answered differ";
      const verdict = judge(
        config.name,
        runs.map((r) => r.result),
        problem === null,
      );
      const server = await admin.query(
        `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'shared_buffers',
           'wal_sync_method', 'commit_delay', 'max_wal_size', 'checkpoint_timeout', 'max_connections')`,
      );
      console.log(
        `PERF-OBS ${print({
          profile: config.name,
          environment: config.environment,
          target: TARGET,
          verdict,
          machine: {
            platform: process.platform,
            release: release(),
            node: process.version,
            cpu: cpus()[0]?.model ?? "unknown",
            cores: cpus().length,
            memoryBytes: totalmem(),
          },
          server: Object.fromEntries(server.rows.map((r) => [r.name, r.setting])),
          pool: config.pool,
          players: PLAYERS,
          runs,
          checkpointSeen,
          sqlStates,
          ledger: { stored: n, answeredOk: committed, answeredUnknown: unknown, problem },
        })}`,
      );
      expect(problem).toBeNull();
      if (config.checkpointRun) expect(checkpointSeen).toBe(true);
      if (config.name === "smoke") {
        // An arrival that was never issued is no failure of a transaction, but the harness did not work.
        expect(runs[0]!.result).toMatchObject({ failed: 0, notIssued: 0, warmupFailed: 0 });
        expect(runs[0]!.result.ok).toBe(runs[0]!.result.offered);
      }
      if (config.name === "linux") expect(verdict).toMatchObject({ targetMet: true, missed: [] });
    },
    30 * 60_000,
  );
});
