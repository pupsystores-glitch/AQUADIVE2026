// P8-9 Checkpoint 3: ledger throughput and latency on PostgreSQL. PLAY MONEY ONLY.
// Target: 500 ledger transactions per second with p99 ≤ 20 ms (README §40.3). Settlement bursts and
// the capacity of a full round: README §47.
//
// Runs only when asked for: AQUADIVE_PG_PERFORMANCE=1, with
//   AQUADIVE_PG_TEST_URL, AQUADIVE_PG_EXPECT_SYSTEM_ID   the disposable test cluster;
//   AQUADIVE_PERF_PROFILE   smoke        50/s for seconds: does the harness work? Never a measurement;
//                           development  the target load, recorded and not enforced;
//                           linux        the target load, enforced; Linux only, and it needs
//                                        AQUADIVE_PERF_ENVIRONMENT, the approved environment's label;
//   AQUADIVE_PERF_WORKLOAD  sustained    (default) the target load, evenly spaced;
//                           burst        every open bet of a round settled at one moment, stakes of the
//                                        next round 2.4 s later; enforced by the linux profile;
//                           capacity     4,096 stakes in one betting window: measured, never enforced;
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
//   - Afterwards the whole ledger is verified (LedgerVerifier, both passes), its rows are counted, every
//     bet has one stake and at most one settlement, and every balance is the one the answers add up to.
// Limits: the generator shares its process with the driver, so its own CPU time (it polls) is in the
// process figures. The bets a burst settles are placed before it, unmeasured.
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
import { MAX_BETS_PER_ROUND } from "../../src/scheduler/bet-book";
import { BETTING_TICKS, CRASH_BANNER_TICKS } from "../../src/scheduler/timeline";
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
/** The owner's criteria for a burst (2027-01-01). Every bet of a full round is due at one moment. */
export const BURST = Object.freeze({ settlements: 4_096, drainedWithinMs: 7_400, stakeP99Ms: 20 });
/** A crash round ends 2.4 s after the crash, and the next betting window opens at once, for 5 s. */
const NEXT_WINDOW_MS = 2_400;
const WINDOW_MS = 5_000;
const PLAYERS = 1_000;
/** Two bets each (the book has two slots per player) make a full round. */
const ROUND_PLAYERS = MAX_BETS_PER_ROUND / 2;
const GRANT_MINOR = 1_000_000_000n;
const STAKE_MINOR = 100n;
const PAYOUT_MINOR = 150n;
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

type Workload = "sustained" | "burst" | "capacity";
const WORKLOADS: readonly Workload[] = ["sustained", "burst", "capacity"];
type Mix = "losses" | "mixed";
interface BurstPlan {
  readonly sizes: readonly number[];
  readonly mixes: readonly Mix[];
  readonly repeats: number;
  /** When the stakes of the next round begin, for how long, and how many. */
  readonly stakesFromMs: number;
  readonly stakesForMs: number;
  readonly stakesPerSecond: number;
}
const FULL_BURSTS: BurstPlan = {
  sizes: [500, 1_250, BURST.settlements],
  mixes: ["losses", "mixed"],
  repeats: 5,
  stakesFromMs: NEXT_WINDOW_MS,
  stakesForMs: WINDOW_MS,
  stakesPerSecond: TARGET.ratePerSecond / 2,
};
const BURSTS: Readonly<Record<ProfileName, BurstPlan>> = {
  smoke: {
    ...{ sizes: [64], mixes: ["losses", "mixed"], repeats: 1 },
    ...{ stakesFromMs: 50, stakesForMs: 1_000, stakesPerSecond: 50 },
  },
  development: FULL_BURSTS,
  linux: FULL_BURSTS,
};
interface CapacityPlan {
  readonly stakes: number;
  readonly windowMs: number;
  readonly repeats: number;
}
const FULL_ROUND: CapacityPlan = { stakes: MAX_BETS_PER_ROUND, windowMs: WINDOW_MS, repeats: 5 };
const CAPACITY: Readonly<Record<ProfileName, CapacityPlan>> = {
  smoke: { stakes: 50, windowMs: 1_000, repeats: 1 },
  development: FULL_ROUND,
  linux: FULL_ROUND,
};

interface Config extends Profile {
  readonly name: ProfileName;
  readonly workload: Workload;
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
  const workload = WORKLOADS.find((w) => w === (env.AQUADIVE_PERF_WORKLOAD ?? "sustained"));
  if (workload === undefined) {
    throw new Error("AQUADIVE_PERF_WORKLOAD must be sustained, burst or capacity");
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
  return { ...PROFILES[profile], name: profile, workload, pool: Number(pool), environment };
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

interface Limits {
  readonly maxInFlight: number;
  readonly drainMs: number;
}
interface Load extends Limits {
  readonly ratePerSecond: number;
  readonly warmupMs: number;
  readonly durationMs: number;
}

/** `count` arrivals, evenly spaced, the first at `fromMs`. */
const evenly = (count: number, ratePerSecond: number, fromMs = 0) =>
  Array.from({ length: count }, (_, i) => fromMs + (i * 1_000) / ratePerSecond);

/** An evenly spaced load. */
const offer = (load: Load, op: (index: number) => Promise<OpResult>, clock?: Clock) =>
  offerAt(
    evenly(
      Math.round(((load.warmupMs + load.durationMs) * load.ratePerSecond) / 1_000),
      load.ratePerSecond,
    ),
    load,
    op,
    clock,
  );

/**
 * Issues every arrival at its time (ascending, from 0), whatever happened to those before it.
 */
async function offerAt(
  schedule: readonly number[],
  load: Limits,
  op: (index: number) => Promise<OpResult>,
  clock: Clock = REAL_CLOCK,
): Promise<Sample[]> {
  const total = schedule.length;
  const samples: Sample[] = [];
  let inFlight = 0;
  const start = clock.now();
  const now = () => clock.now() - start;
  while (samples.length < total) {
    for (;;) {
      const index = samples.length;
      const scheduledMs = schedule[index] ?? Infinity;
      if (scheduledMs > now()) break;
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

/** What became of a group of arrivals. */
interface Outcome {
  readonly offered: number;
  readonly ok: number;
  readonly failed: number;
  readonly notIssued: number;
  readonly failures: Readonly<Record<string, number>>;
  /** From the scheduled arrival; anything not successful is unbounded. */
  readonly endToEndMs: ReturnType<typeof distribution>;
  /** Of issued arrivals: how late they were issued, their wait for a connection, and the rest. */
  readonly dispatchLagMs: ReturnType<typeof distribution>;
  readonly queueMs: ReturnType<typeof distribution>;
  readonly serviceMs: ReturnType<typeof distribution>;
}
/** The outcome of the arrivals of the measured period. */
interface RunResult extends Outcome {
  readonly offeredPerSecond: number;
  /** Successful transactions that ENDED in the measured period, per second. */
  readonly achievedPerSecond: number;
  /** Failures in the warm-up: not measured, but never hidden. */
  readonly warmupFailed: number;
}

const good = (s: Sample) => s.failure === null && s.endedMs !== null;

function outcomeOf(measured: readonly Sample[]): Outcome {
  const failures: Record<string, number> = {};
  for (const s of measured) {
    if (s.failure !== null) failures[s.failure] = (failures[s.failure] ?? 0) + 1;
  }
  const notIssued = measured.filter((s) => s.startedMs === null).length;
  const ok = measured.filter(good).length;
  const answered = measured.filter((s) => s.startedMs !== null && s.endedMs !== null);
  return {
    offered: measured.length,
    ok,
    failed: measured.length - ok - notIssued,
    notIssued,
    failures,
    endToEndMs: distribution(
      measured.map((s) => (good(s) ? s.endedMs! - s.scheduledMs : Infinity)),
    ),
    dispatchLagMs: distribution(
      measured.flatMap((s) => (s.startedMs === null ? [] : [s.startedMs - s.scheduledMs])),
    ),
    queueMs: distribution(answered.map((s) => s.queueMs)),
    serviceMs: distribution(answered.map((s) => s.endedMs! - s.startedMs! - s.queueMs)),
  };
}

function evaluate(samples: readonly Sample[], load: Load): RunResult {
  const seconds = load.durationMs / 1_000;
  const end = load.warmupMs + load.durationMs;
  const measured = samples.filter((s) => s.scheduledMs >= load.warmupMs);
  return {
    ...outcomeOf(measured),
    offeredPerSecond: measured.length / seconds,
    achievedPerSecond:
      samples.filter((s) => good(s) && s.endedMs! >= load.warmupMs && s.endedMs! < end).length /
      seconds,
    warmupFailed: samples.filter((s) => s.scheduledMs < load.warmupMs && !good(s)).length,
  };
}

/** Arrivals due and without a successful answer, every `stepMs` from 0 until none is left. */
function backlog(samples: readonly Sample[], stepMs: number, untilMs: number) {
  const waiting: number[] = [];
  for (let t = 0; t <= untilMs; t += stepMs) {
    waiting.push(samples.filter((s) => s.scheduledMs <= t && !(good(s) && s.endedMs! <= t)).length);
  }
  return { stepMs, peak: Math.max(0, ...waiting), waiting };
}

interface BurstResult {
  readonly size: number;
  readonly mix: Mix;
  readonly settlements: Outcome;
  /** When the last settlement was answered. Unbounded unless every one succeeded. */
  readonly drainedMs: number;
  readonly settledPerSecond: number;
  /** All stakes of the next round, and those of them that were due before the burst had drained. */
  readonly stakes: Outcome;
  readonly stakesWhileDraining: Outcome;
  readonly backlog: ReturnType<typeof backlog>;
}

/** The first `size` arrivals are the settlements, all due at 0; the others are the stakes. */
function evaluateBurst(samples: readonly Sample[], size: number, mix: Mix): BurstResult {
  const settlements = samples.slice(0, size);
  const stakes = samples.slice(size);
  const drainedMs = Math.max(...settlements.map((s) => (good(s) ? s.endedMs! : Infinity)));
  const last = Math.max(0, ...samples.map((s) => s.endedMs ?? s.scheduledMs));
  return {
    ...{ size, mix, drainedMs },
    settlements: outcomeOf(settlements),
    settledPerSecond: (size * 1_000) / drainedMs,
    stakes: outcomeOf(stakes),
    stakesWhileDraining: outcomeOf(stakes.filter((s) => s.scheduledMs < drainedMs)),
    backlog: backlog(samples, 200, last + 200),
  };
}

/** Fewer arrivals than this have no meaningful p99: it would be their maximum. */
const P99_NEEDS = 100;

/**
 * The owner's criteria, for every burst of every size. The stakes are judged over their whole window,
 * and also over the part that overlapped the burst, so that a quiet rest cannot hide it.
 */
function judgeBursts(
  profile: ProfileName,
  bursts: readonly BurstResult[],
  consistent: boolean,
): Verdict {
  if (profile === "smoke") return { standing: "not-a-measurement", targetMet: null, missed: [] };
  const missed = bursts.flatMap((b, i) => {
    const during = b.stakesWhileDraining;
    return [
      b.settlements.failed > 0 && "failed",
      b.settlements.notIssued > 0 && "not-issued",
      !(b.drainedMs <= BURST.drainedWithinMs) && "drain",
      b.stakes.offered === 0 && "no-stakes",
      b.stakes.failed > 0 && "stake-failed",
      b.stakes.notIssued > 0 && "stake-not-issued",
      !(b.stakes.endToEndMs.p99 <= BURST.stakeP99Ms) && "stake-p99",
      during.offered >= P99_NEEDS &&
        !(during.endToEndMs.p99 <= BURST.stakeP99Ms) &&
        "stake-p99-while-draining",
    ].flatMap((reason) => (reason === false ? [] : [`${i + 1}:${b.size}-${b.mix}:${reason}`]));
  });
  if (!bursts.some((b) => b.size === BURST.settlements)) missed.push("no-full-burst");
  if (!consistent) missed.push("ledger");
  return { standing: standingOf(profile), targetMet: missed.length === 0, missed };
}

interface RoundResult {
  readonly stakes: Outcome;
  readonly offeredPerSecond: number;
  /** Accepted before the betting window closed, and that per second of it. */
  readonly acceptedInWindow: number;
  readonly acceptedPerSecond: number;
  /** When the last stake was answered. Unbounded unless every one was accepted. */
  readonly completedMs: number;
  /** Every stake accepted, and at least 99 % of them before the window closed. */
  readonly keptUp: boolean;
  readonly p99WithinTarget: boolean;
  readonly backlog: ReturnType<typeof backlog>;
}

/** There is no approved criterion for a full round: this reports, and nothing is enforced. */
function evaluateRound(samples: readonly Sample[], windowMs: number): RoundResult {
  const stakes = outcomeOf(samples);
  const inWindow = samples.filter((s) => good(s) && s.endedMs! <= windowMs).length;
  const last = Math.max(0, ...samples.map((s) => s.endedMs ?? s.scheduledMs));
  return {
    stakes,
    offeredPerSecond: (samples.length * 1_000) / windowMs,
    acceptedInWindow: inWindow,
    acceptedPerSecond: (inWindow * 1_000) / windowMs,
    completedMs: Math.max(...samples.map((s) => (good(s) ? s.endedMs! : Infinity))),
    keptUp: stakes.ok === samples.length && inWindow >= samples.length * TARGET.achievedShare,
    p99WithinTarget: stakes.endToEndMs.p99 <= TARGET.p99Ms,
    backlog: backlog(samples, 200, last + 200),
  };
}

interface Verdict {
  readonly standing: "not-a-measurement" | "developmental" | "qualification-candidate";
  /** null: this profile does not offer the target load. */
  readonly targetMet: boolean | null;
  /** Fixed words, `<run>:<reason>`. */
  readonly missed: readonly string[];
}

const standingOf = (profile: ProfileName) =>
  profile === "linux" ? "qualification-candidate" : "developmental";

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
  return { standing: standingOf(profile), targetMet: missed.length === 0, missed };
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
    expect(configOf(complete, "win32")).toMatchObject({
      ...{ name: "development", workload: "sustained", pool: 16 },
    });
    expect(configOf({ ...complete, AQUADIVE_PERF_WORKLOAD: "burst" }, "win32")).toMatchObject({
      ...{ name: "development", workload: "burst" },
    });
    for (const [key, value] of [
      ["AQUADIVE_PG_TEST_URL", undefined],
      ["AQUADIVE_PG_EXPECT_SYSTEM_ID", "any"],
      ["AQUADIVE_PERF_PROFILE", undefined],
      ["AQUADIVE_PERF_PROFILE", "toString"],
      ["AQUADIVE_PERF_WORKLOAD", "bursts"],
      ["AQUADIVE_PERF_WORKLOAD", ""],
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

  it("the burst and the full round are the game's own numbers, and no profile reduces them", () => {
    expect(BURST.settlements).toBe(MAX_BETS_PER_ROUND);
    expect(NEXT_WINDOW_MS).toBe((CRASH_BANNER_TICKS * 1_000) / 60);
    expect(WINDOW_MS).toBe((BETTING_TICKS * 1_000) / 60);
    expect(BURST.drainedWithinMs).toBe(NEXT_WINDOW_MS + WINDOW_MS);
    for (const profile of ["development", "linux"] as const) {
      expect(BURSTS[profile].sizes).toContain(4_096);
      expect(BURSTS[profile]).toMatchObject({
        ...{ mixes: ["losses", "mixed"], repeats: 5, stakesFromMs: 2_400, stakesForMs: 5_000 },
        stakesPerSecond: 250,
      });
      expect(CAPACITY[profile]).toEqual({ stakes: 4_096, windowMs: 5_000, repeats: 5 });
    }
  });

  /** `size` settlements at 0 and 250 stakes/s from 2.4 s, through one line that serves `perMs`. */
  async function virtualBurst(size: number, perMs: number, maxInFlight = Infinity) {
    const { clock, until } = virtualClock();
    const schedule = [...Array.from({ length: size }, () => 0), ...evenly(1_250, 250, 2_400)];
    let free = 0;
    const op = async () => {
      free = Math.max(free, clock.now()) + 1 / perMs;
      await until(free);
      return { failure: null, queueMs: 0 };
    };
    const samples = await offerAt(schedule, { maxInFlight, drainMs: 20_000 }, op, clock);
    return evaluateBurst(samples, size, "losses");
  }

  it("a burst is due at one moment, all of it is issued, and its latency counts from there", async () => {
    const b = await virtualBurst(4_096, 2);
    expect(b.settlements).toMatchObject({ offered: 4_096, ok: 4_096, failed: 0, notIssued: 0 });
    expect(b.settlements.dispatchLagMs.max).toBe(0);
    expect(b.drainedMs).toBe(2_048);
    expect(b.settlements.endToEndMs).toEqual({ p50: 1_024, p95: 1_946, p99: 2_028, max: 2_048 });
    expect(b.settledPerSecond).toBe(2_000);
    expect(b.backlog.waiting.slice(0, 3)).toEqual([4_096, 3_696, 3_296]);
    expect(b.backlog.peak).toBe(4_096);
    expect(b.backlog.waiting.at(-1)).toBe(0);
    expect(b.stakes).toMatchObject({ offered: 1_250, ok: 1_250 });
    expect(b.stakesWhileDraining.offered).toBe(0);
    expect(judgeBursts("linux", [b], true)).toEqual({
      ...{ standing: "qualification-candidate", targetMet: true, missed: [] },
    });
  });

  it("stakes that wait behind the burst miss their own criterion, though the burst is in time", async () => {
    const b = await virtualBurst(4_096, 1);
    expect(b.drainedMs).toBe(4_096);
    expect(b.stakesWhileDraining.offered).toBe(424);
    expect(judgeBursts("linux", [b], true).missed).toEqual([
      ...["1:4096-losses:stake-p99", "1:4096-losses:stake-p99-while-draining"],
    ]);
  });

  it("a slow, a short, a failed or an inconsistent burst is missed, and none is left out", async () => {
    expect(judgeBursts("linux", [await virtualBurst(4_096, 0.5)], true).missed).toContain(
      "1:4096-losses:drain",
    );
    const short = await virtualBurst(4_096, 2, 4_000);
    expect(short.settlements).toMatchObject({ ok: 4_000, failed: 0, notIssued: 96 });
    expect(short.drainedMs).toBe(Infinity);
    expect(judgeBursts("linux", [short], true).missed).toEqual(
      expect.arrayContaining(["1:4096-losses:not-issued", "1:4096-losses:drain"]),
    );
    const small = await virtualBurst(500, 2);
    expect(judgeBursts("linux", [small], false).missed).toEqual(["no-full-burst", "ledger"]);
    expect(judgeBursts("linux", [], true).missed).toEqual(["no-full-burst"]);
    expect(judgeBursts("smoke", [small], true).targetMet).toBeNull();
    const failing = await offerAt(
      [0, 0, 10],
      { maxInFlight: 10, drainMs: 10 },
      async (i) => ({ failure: i === 1 ? "invalid" : null, queueMs: 0 }),
      virtualClock().clock,
    );
    const b = evaluateBurst(failing, 2, "mixed");
    expect(b.settlements).toMatchObject({ ok: 1, failed: 1, failures: { invalid: 1 } });
    expect(b.backlog.waiting.at(-1)).toBe(1); // what failed is never counted as done
    expect(judgeBursts("linux", [b], true).missed).toContain("1:2-mixed:failed");
  });

  it("a full round: 819.2 stakes per second; it kept up only if the window was enough", async () => {
    const round = async (perMs: number) => {
      const { clock, until } = virtualClock();
      let free = 0;
      const op = async () => {
        free = Math.max(free, clock.now()) + 1 / perMs;
        await until(free);
        return { failure: null, queueMs: 0 };
      };
      const { stakes, windowMs } = CAPACITY.linux;
      const schedule = evenly(stakes, (stakes * 1_000) / windowMs);
      expect(schedule.at(-1)).toBeLessThan(windowMs);
      const limits = { maxInFlight: stakes, drainMs: 20_000 };
      return evaluateRound(await offerAt(schedule, limits, op, clock), windowMs);
    };
    const fast = await round(1);
    expect(fast).toMatchObject({ offeredPerSecond: 819.2, keptUp: true, p99WithinTarget: true });
    const slow = await round(0.5);
    expect(slow).toMatchObject({ keptUp: false, p99WithinTarget: false });
    expect(slow.stakes).toMatchObject({ offered: 4_096, ok: 4_096, notIssued: 0 });
    expect(slow.acceptedPerSecond).toBeCloseTo(500, -1);
    expect(slow.completedMs).toBeGreaterThan(8_000);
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
                w.wal_write_time::float8, w.wal_sync_time::float8,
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

  /** Runs `work` on every item, `width` at a time. Not a measured load. */
  async function inParallel<T>(
    items: readonly T[],
    width: number,
    work: (item: T) => Promise<void>,
  ) {
    let next = 0;
    const line = async () => {
      while (next < items.length) await work(items[next++]!);
    };
    await Promise.all(Array.from({ length: width }, line));
  }

  /** Players with money, the wallet under measurement, and a second account of everything it answers. */
  async function fixture(playerCount: number) {
    const { admin, rolePool } = db!;
    await setLease(admin, 1n);
    const players = await addPlayers(admin, playerCount);
    const pool = rolePool("app", { max: config.pool }); // every timeout as in the runtime
    const durable = await pool.query("SELECT current_setting('synchronous_commit') AS v");
    expect(durable.rows).toEqual([{ v: "on" }]);
    const wallet = new InternalLedgerWallet(new PgLedgerStore(measured(pool)));
    const answered = { ok: 0, unknown: 0 };
    const balances = new Map<string, bigint>();
    const own = (playerId: string) => ({
      playerId,
      currency: TEST_CURRENCY,
      authorityEpoch: 1n,
    });
    const playerOf = (bet: number) => players[((bet % playerCount) + playerCount) % playerCount]!;

    async function perform(
      playerId: string,
      change: bigint,
      call: () => Promise<{ status: string; applied?: string; reason?: string }>,
    ): Promise<OpResult> {
      const measuredIn = { queueMs: 0 };
      const r = await context.run(measuredIn, call);
      if (r.status === "ok") {
        answered.ok += 1;
        balances.set(playerId, (balances.get(playerId) ?? 0n) + change);
      }
      if (r.status === "unavailable" && r.applied === "unknown") answered.unknown += 1;
      const failure =
        r.status === "ok" ? null : r.status === "unavailable" ? (r.reason ?? r.status) : r.status;
      return { failure, queueMs: measuredIn.queueMs };
    }
    const stake = (bet: number, betId: string, roundNumber: bigint) => {
      const player = own(playerOf(bet));
      return perform(player.playerId, -STAKE_MINOR, () =>
        wallet.reserveStake({ ...player, betId, stakeMinor: STAKE_MINOR, roundNumber }),
      );
    };
    const settle = (bet: number, betId: string, kind: Settlement) => {
      const bound = { ...own(playerOf(bet)), betId };
      const credit = kind === "loss" ? 0n : kind === "void" ? STAKE_MINOR : PAYOUT_MINOR;
      return perform(bound.playerId, credit, () => {
        if (kind === "loss") return wallet.settleLoss(bound);
        if (kind === "void") return wallet.voidBet(bound);
        return wallet.settleWin({ ...bound, kind, payoutMinor: PAYOUT_MINOR });
      });
    };
    await inParallel(players, Math.min(4, config.pool), async (p) => {
      const r = await perform(p, GRANT_MINOR, () =>
        wallet.grant({ ...own(p), amountMinor: GRANT_MINOR }),
      );
      if (r.failure !== null) throw new Error(`fixture: ${r.failure}`);
    });
    return { admin, pool, players, stake, settle, answered, balances };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** Offers a load and records what the process and the server did meanwhile. */
  async function observe({ admin, pool }: Fixture, work: () => Promise<Sample[]>) {
    // The lease lasts an hour in the fixture; each run renews it first. Every stake needs valid
    // verification evidence (migration 0014), which counts for 180 s. An error here would show as
    // refused stakes, so it is not hidden.
    await setLease(admin, 1n);
    await writeEvidence(admin);
    const evidence = setInterval(() => void writeEvidence(admin).catch(() => undefined), 60_000);
    await admin.query("ANALYZE ledger_accounts, ledger_transactions, ledger_entries");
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
    const startedAt = new Date().toISOString(); // for samples taken outside this process
    const samples = await work().finally(() => {
      clearInterval(watch);
      clearInterval(evidence);
      loop.disable();
    });
    const endedAt = new Date().toISOString();
    const used = process.cpuUsage(cpu);
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // the server reports with a delay
    const after = await counters(admin);
    return {
      samples,
      resources: {
        ...{ startedAt, endedAt },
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
  }

  /**
   * Every committed transaction is stored once, the ledger they make is consistent, no bet has a second
   * stake or settlement (or, with `allSettled`, none), and every balance is what the answers add up to.
   */
  async function reconciled(f: Fixture, allSettled: boolean) {
    const { admin, answered, balances } = f;
    const problems: string[] = [];
    const r = await admin.query(
      `SELECT (SELECT count(*)::int FROM ledger_transactions) AS stored,
              count(*)::int AS bets,
              count(*) FILTER (WHERE stakes <> 1 OR ends > 1)::int AS repeated,
              count(*) FILTER (WHERE ends = 0)::int AS open
         FROM (SELECT count(*) FILTER (WHERE kind = 'stake') AS stakes,
                      count(*) FILTER (WHERE kind <> 'stake') AS ends
                 FROM ledger_transactions WHERE bet_id IS NOT NULL GROUP BY bet_id) AS b`,
    );
    const { stored, bets, repeated, open } = r.rows[0] as Record<string, number>;
    try {
      const examined = await verified(db!.rolePool("auditor", { max: 1 }));
      if (examined !== BigInt(stored!)) problems.push("not every transaction was examined");
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "verification failed");
    }
    if (stored! < answered.ok || stored! > answered.ok + answered.unknown) {
      problems.push("stored and answered differ");
    }
    if (repeated! > 0) problems.push("a bet with more than one stake or settlement");
    if (allSettled && open! > 0) problems.push("a bet without its settlement");
    // An answer that was lost leaves its account's balance undecided, so then only the above counts.
    const accounts = await admin.query(
      "SELECT player_id::text AS p, balance_minor::text AS b FROM ledger_accounts WHERE owner_kind = 'player'",
    );
    const differing = accounts.rows.filter((a) => balances.get(a.p) !== BigInt(a.b)).length;
    if (accounts.rows.length !== balances.size) problems.push("the number of accounts differs");
    if (answered.unknown === 0 && differing > 0) problems.push("balances differ from the answers");
    return {
      ...{ stored, answeredOk: answered.ok, answeredUnknown: answered.unknown, bets, open },
      ...{ repeated, balancesCompared: accounts.rows.length, balancesDiffering: differing },
      problem: problems.length === 0 ? null : problems.join("; "),
    };
  }

  async function report(admin: Pool, players: number, result: Record<string, unknown>) {
    const server = await admin.query(
      `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'shared_buffers',
         'wal_sync_method', 'commit_delay', 'max_wal_size', 'checkpoint_timeout', 'max_connections',
         'track_wal_io_timing')`,
    );
    console.log(
      `PERF-OBS ${print({
        profile: config.name,
        workload: config.workload,
        environment: config.environment,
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
        players,
        ...result,
        sqlStates,
      })}`,
    );
  }

  async function sustained() {
    const f = await fixture(PLAYERS);
    const { admin } = f;
    const lag = config.ratePerSecond / 2; // bets: about one second
    const roundNumber = await addRound(admin, 1n);

    const run = async (load: Load) => {
      const ids = new Map<number, string>();
      const operation = (index: number): Promise<OpResult> => {
        const { kind, bet } = planned(index, lag);
        if (kind === "stake") {
          const betId = randomUUID();
          ids.set(bet, betId);
          return f.stake(bet, betId, roundNumber);
        }
        const betId = ids.get(bet)!;
        ids.delete(bet);
        return f.settle(bet, betId, kind);
      };
      const { samples, resources } = await observe(f, () => offer(load, operation));
      return { load, result: evaluate(samples, load), resources };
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

    const ledger = await reconciled(f, false);
    const verdict = judge(
      config.name,
      runs.map((r) => r.result),
      ledger.problem === null,
    );
    await report(admin, PLAYERS, { target: TARGET, verdict, runs, checkpointSeen, ledger });
    expect(ledger.problem).toBeNull();
    if (config.checkpointRun) expect(checkpointSeen).toBe(true);
    if (config.name === "smoke") {
      // An arrival that was never issued is no failure of a transaction, but the harness did not work.
      expect(runs[0]!.result).toMatchObject({ failed: 0, notIssued: 0, warmupFailed: 0 });
      expect(runs[0]!.result.ok).toBe(runs[0]!.result.offered);
    }
    if (config.name === "linux") expect(verdict).toMatchObject({ targetMet: true, missed: [] });
  }

  const newIds = (count: number) => Array.from({ length: count }, () => randomUUID());

  /**
   * Settles, unmeasured, what a run left open, so that open stakes do not pile up. What failed in the
   * run stays recorded as failed there. A bet that was never stored has nothing to settle.
   */
  async function settleRest(f: Fixture, ids: readonly string[], open: readonly number[]) {
    await inParallel(open, config.pool, async (bet) => {
      const { failure } = await f.settle(bet, ids[bet]!, "loss");
      if (failure !== null && failure !== "unknown-bet" && failure !== "already-settled") {
        throw new Error(`settling the rest: ${failure}`);
      }
    });
  }

  async function bursts() {
    const plan = BURSTS[config.name];
    const f = await fixture(ROUND_PLAYERS);
    const stakes = Math.round((plan.stakesForMs * plan.stakesPerSecond) / 1_000);

    const burst = async (size: number, mix: Mix) => {
      const roundNumber = await addRound(f.admin, 1n);
      const [ids, nextIds] = [newIds(size), newIds(stakes)];
      await inParallel([...ids.keys()], config.pool, async (bet) => {
        const { failure } = await f.stake(bet, ids[bet]!, roundNumber);
        if (failure !== null) throw new Error(`placing the bets of a burst: ${failure}`);
      });
      const nextRound = await addRound(f.admin, 1n);
      const schedule = [
        ...Array.from({ length: size }, () => 0),
        ...evenly(stakes, plan.stakesPerSecond, plan.stakesFromMs),
      ];
      // No limit in flight: a whole round is due at once, and nothing may hold part of it back.
      const limits = { maxInFlight: schedule.length, drainMs: DRAIN_MS };
      const operation = (i: number) =>
        i < size
          ? f.settle(i, ids[i]!, mix === "losses" ? "loss" : settlementOf(i))
          : f.stake(i - size, nextIds[i - size]!, nextRound);
      const { samples, resources } = await observe(f, () => offerAt(schedule, limits, operation));
      const unsettled = [...ids.keys()].filter((i) => !good(samples[i]!));
      await settleRest(f, ids, unsettled);
      await settleRest(f, nextIds, [...nextIds.keys()]);
      return {
        result: evaluateBurst(samples, size, mix),
        settledAfterwards: unsettled.length,
        resources,
      };
    };

    const runs: Awaited<ReturnType<typeof burst>>[] = [];
    for (const size of plan.sizes) {
      for (const mix of plan.mixes) {
        for (let i = 0; i < plan.repeats; i += 1) runs.push(await burst(size, mix));
      }
    }
    const ledger = await reconciled(f, true);
    const results = runs.map((r) => r.result);
    const verdict = judgeBursts(config.name, results, ledger.problem === null);
    await report(f.admin, ROUND_PLAYERS, { target: BURST, verdict, plan, runs, ledger });
    expect(ledger.problem).toBeNull();
    if (config.name === "smoke") {
      for (const r of results) {
        expect(r.settlements).toMatchObject({ ok: r.size, failed: 0, notIssued: 0 });
        expect(r.stakes).toMatchObject({ ok: stakes, failed: 0, notIssued: 0 });
      }
    }
    if (config.name === "linux") expect(verdict).toMatchObject({ targetMet: true, missed: [] });
  }

  async function capacity() {
    const plan = CAPACITY[config.name];
    const f = await fixture(ROUND_PLAYERS);
    const runs = [];
    for (let i = 0; i < plan.repeats; i += 1) {
      const roundNumber = await addRound(f.admin, 1n);
      const ids = newIds(plan.stakes);
      const schedule = evenly(plan.stakes, (plan.stakes * 1_000) / plan.windowMs);
      const limits = { maxInFlight: plan.stakes, drainMs: DRAIN_MS };
      const { samples, resources } = await observe(f, () =>
        offerAt(schedule, limits, (bet) => f.stake(bet, ids[bet]!, roundNumber)),
      );
      await settleRest(f, ids, [...ids.keys()]);
      runs.push({ result: evaluateRound(samples, plan.windowMs), resources });
    }
    const ledger = await reconciled(f, true);
    const verdict = {
      standing: config.name === "smoke" ? "not-a-measurement" : standingOf(config.name),
      enforced: false,
      keptUp: config.name === "smoke" ? null : runs.every((r) => r.result.keptUp),
      p99WithinTarget: config.name === "smoke" ? null : runs.every((r) => r.result.p99WithinTarget),
    };
    await report(f.admin, ROUND_PLAYERS, { target: null, verdict, plan, runs, ledger });
    expect(ledger.problem).toBeNull();
    if (config.name === "smoke") {
      expect(runs[0]!.result.stakes).toMatchObject({ ok: plan.stakes, failed: 0, notIssued: 0 });
    }
  }

  const wanted = process.env.AQUADIVE_PERF_WORKLOAD ?? "sustained";
  const TITLES: Readonly<Record<string, string>> = {
    sustained: "500 transactions per second with p99 ≤ 20 ms",
    burst: "4,096 settlements due together within 7.4 s, new stakes with p99 ≤ 20 ms",
    capacity: "4,096 stakes in a betting window of 5 s (measured, not enforced)",
  };
  it(
    TITLES[wanted] ?? "an unknown workload",
    () => ({ sustained, burst: bursts, capacity })[config.workload](),
    30 * 60_000,
  );
});
