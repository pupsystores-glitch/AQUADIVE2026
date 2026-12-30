// P8-9 Economy, Checkpoint 2, Correction B-1: the verifier's schedule (ReconciliationMonitor,
// VerificationService) WITHOUT PostgreSQL, alone and together with the Authority's signal
// (VerificationAdmission). Clocks are the test's; a scripted verifier stands for the ledger, and a
// model in memory for the records and the rules of migration 0013. The model is NOT database evidence:
// that is pg-verification-records.test.ts. What the checks find in a ledger is verification.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPass } from "../../src/ledger/account-verification";
import type { DiscrepancySummary } from "../../src/ledger/reconciliation";
import {
  accountsOf,
  EMPTY_STATE,
  fingerprintOf,
  type HistoryRead,
  type VerificationState,
} from "../../src/ledger/verification";
import type {
  AccountsVerification,
  Comparison,
  HistoryResult,
  HorizonResult,
  PartVerification,
  Verifier,
} from "../../src/persistence/ledger-verifier";
import {
  RECONCILIATION_DEFAULTS,
  ReconciliationMonitor,
  VerificationService,
  type ReconciliationEvent,
  type ReconciliationMonitorOptions,
} from "../../src/persistence/reconciliation-monitor";
import { VerificationAdmission } from "../../src/persistence/verification-admission";
import {
  historyIn,
  withHistory,
  type AdmissionRecords,
  type OpenRecord,
  type RecordedPoint,
  type RunKind,
  type RunResult,
  type VerificationRecorder,
} from "../../src/persistence/verification-records";

const FOUND: readonly DiscrepancySummary[] = [
  { code: "digest-mismatch", currency: "AQC", count: 1n, samples: [7n] },
];
const PRINT = fingerprintOf(FOUND);
const HOUR = 3_600_000;
const chainAt = (seq: bigint) => seq.toString(16).padStart(64, "0");
const pointAt = (seq: bigint): RecordedPoint => ({
  ...{ position: `${seq}`, transactions: `${seq}`, chain: chainAt(seq) },
});

let mono = 0;
let wall = 0;
beforeEach(() => {
  vi.useFakeTimers();
  mono = 1_000;
  wall = 1_800_000_000_000;
});
afterEach(() => void vi.useRealTimers());
/** Both clocks advance in ticks of 250 ms, and every tick's work completes. */
async function pass(ms: number, step = 250): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    mono += Math.min(step, left);
    wall += Math.min(step, left);
    await vi.advanceTimersByTimeAsync(250);
  }
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const pgError = (code: string) => Object.assign(new Error("fake"), { code });

/** A ledger of `length` transactions, valid except where `bad`. */
class ScriptedLedger implements Verifier {
  length = 10n;
  partSize = 1_000n;
  /** This seq has a discrepancy. */
  bad: bigint | null = null;
  /** Every read answers this. */
  failing: "incomplete" | "unavailable" | null = null;
  /** Delays every part until it is resolved. */
  gate: Promise<void> | null = null;
  readonly parts: [from: bigint, to: bigint, compare: string][] = [];
  /** The account pass: its parts, what each answers instead of being consistent, how many it takes. */
  readonly accountParts: bigint[] = [];
  accountResult: Partial<AccountsVerification> | null = null;
  accountsNeed = 1;
  /** Reads of the history again; the first `historyFails` of them fail. */
  historyReads = 0;
  historyFails = 0;
  readonly since = new Set<bigint>();
  constructor(readonly log: string[] = []) {}

  horizon(): Promise<HorizonResult> {
    this.log.push("horizon");
    return Promise.resolve(
      this.failing === null
        ? { status: "ok", horizon: this.length }
        : { status: this.failing, reason: "writers-unsettled", sqlState: null },
    );
  }
  state(position: bigint): VerificationState {
    return { ...EMPTY_STATE, position, transactions: position, chain: chainAt(position) };
  }
  async part(
    state: VerificationState,
    through: bigint,
    compare: Comparison,
    economySinceUs: bigint,
  ): Promise<PartVerification> {
    if ((state.pending === null) !== (compare === "touched")) throw new Error("wrong kind of part");
    this.since.add(economySinceUs);
    await this.gate;
    const none = {
      ...{ reason: null, sqlState: null, discrepancies: [] },
      ...{ state: null, limited: null, evidence: null! },
    };
    if (this.failing !== null) return { ...none, status: this.failing, reason: "query" };
    const end = state.position + this.partSize < through ? state.position + this.partSize : through;
    this.log.push("part");
    this.parts.push([state.position, end, compare]);
    if (this.bad !== null && this.bad > state.position && this.bad <= end) {
      return { ...none, status: "discrepancies", discrepancies: FOUND };
    }
    const next = { ...this.state(end), pending: state.pending };
    return { ...none, status: "consistent", state: next };
  }
  async history(from: HistoryRead, through: bigint): Promise<HistoryResult> {
    this.historyReads += 1;
    if (this.historyReads <= this.historyFails) {
      return { status: "unavailable", reason: "connection-lost", sqlState: null };
    }
    const end = from.position + this.partSize < through ? from.position + this.partSize : through;
    const { position, transactions, chain } = this.state(end);
    return { status: "ok", history: { position, transactions, chain } };
  }
  async accounts(
    state: VerificationState,
    pass: AccountPass | null,
  ): Promise<AccountsVerification> {
    await this.gate;
    this.log.push("accounts");
    this.accountParts.push(state.position);
    const none = {
      ...{ reason: null, sqlState: null, discrepancies: [] },
      ...{ state: null, limited: null, evidence: null! },
    };
    if (this.failing !== null) {
      return { ...none, status: this.failing, reason: "query", pass: null };
    }
    if (this.accountResult !== null) {
      return { ...none, status: "incomplete", pass: null, ...this.accountResult };
    }
    const parts = this.accountParts.filter((p) => p === state.position).length;
    return parts % this.accountsNeed !== 0
      ? { ...none, status: "consistent", pass: pass ?? accountsOf(state) }
      : { ...none, status: "consistent", pass: null, state: { ...state, pending: null } };
  }
}

interface ModelRun {
  readonly id: number;
  readonly instance: string;
  readonly kind: RunKind;
  readonly epoch: bigint;
  readonly at: number;
  result: RunResult | null;
  cleared: boolean;
}
/** The three tables and the rules of 0013 that matter here; they survive every "restart". */
class Records {
  readonly runs: ModelRun[] = [];
  current = 1n;
  economySinceUs: bigint | null = 7n;
  /** These methods fail. */
  failing: ("epoch" | "basis" | "begin" | "finish" | "read")[] = [];
  /** The next finish() is written, but its answer is lost. */
  loseAnswer = false;
  constructor(readonly log: string[] = []) {}

  #step(what: Records["failing"][number]) {
    if (this.failing.includes(what)) throw pgError("57P01");
  }
  get trusted(): RecordedPoint | null {
    let best: (RecordedPoint & { outcome: string }) | null = null;
    for (const { result } of this.runs) {
      if (result?.outcome !== "consistent") continue;
      if (best === null || BigInt(result.position) >= BigInt(best.position)) best = result;
    }
    return best && { position: best.position, transactions: best.transactions, chain: best.chain };
  }
  /** As PostgreSQL returns them: `findings` went through JSON. */
  get open(): OpenRecord[] {
    return this.of("discrepancy")
      .filter((r) => !r.cleared)
      .map(({ result }) => {
        const { fingerprint, findings } = result as Extract<RunResult, { fingerprint: string }>;
        const read = JSON.parse(JSON.stringify(findings, big)) as unknown;
        return { fingerprint, findings: read, imported: false };
      });
  }
  of(outcome: RunResult["outcome"] | null, kind?: RunKind) {
    return this.runs.filter(
      (r) => (r.result?.outcome ?? null) === outcome && (kind === undefined || r.kind === kind),
    );
  }

  recorder(instance: string): VerificationRecorder {
    return {
      epoch: async () => {
        this.#step("epoch");
        return this.current;
      },
      basis: async () => {
        this.#step("basis");
        return { economySinceUs: this.economySinceUs, trusted: this.trusted, open: this.open };
      },
      begin: async (kind, epoch) => {
        this.#step("begin");
        const own = this.runs.filter((r) => r.instance === instance);
        if (epoch !== this.current) throw pgError("AQ050");
        if (own.some((r) => r.result?.outcome === "discrepancy")) throw pgError("AQ050");
        const base = own.some(
          (r) => r.kind === "full" && r.epoch === epoch && r.result?.outcome === "consistent",
        );
        if (kind === "incremental" && !base) throw pgError("AQ050");
        this.log.push(`begin ${kind}`);
        const id = this.runs.length + 1;
        this.runs.push({ id, instance, kind, epoch, at: mono, result: null, cleared: false });
        return `${id}`;
      },
      finish: async (id, result) => {
        this.#step("finish");
        const run = this.runs[Number(id) - 1]!;
        if (run.result !== null) {
          if (JSON.stringify(run.result, big) === JSON.stringify(result, big)) return;
          throw pgError("23505");
        }
        if (result.outcome === "consistent") {
          const later = this.runs.some(
            (r) => r.id > run.id && (r.kind === run.kind || r.instance !== run.instance),
          );
          const trusted = this.trusted;
          if (run.epoch !== this.current || later) throw pgError("AQ051");
          if (trusted !== null) {
            const [now, then] = [BigInt(result.position), BigInt(trusted.position)];
            if (now < then || (now === then && result.chain !== trusted.chain)) {
              throw pgError("AQ051");
            }
          }
        }
        this.log.push(`finish ${run.kind} ${result.outcome}`);
        run.result = result;
        if (!this.loseAnswer) return;
        this.loseAnswer = false;
        throw pgError("08006");
      },
    };
  }

  /** readAdmissionRecords() */
  async read(epoch: bigint): Promise<AdmissionRecords> {
    this.#step("read");
    const newest = (kind: RunKind) =>
      this.runs
        .filter((r) => r.kind === kind && r.epoch === epoch)
        .slice(-2)
        .reverse()
        .map((r) => ({
          run: `${r.id}`,
          instance: r.instance,
          ageMs: mono - r.at,
          outcome: r.result?.outcome ?? null,
        }));
    return {
      discrepancyOpen: this.of("discrepancy").some((r) => !r.cleared),
      full: newest("full"),
      incremental: newest("incremental"),
    };
  }
}
const big = (_k: string, v: unknown) => (typeof v === "bigint" ? `${v}` : v);

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));
const clocks = { now: () => mono, wallNow: () => wall };

/** One monitor of epoch `records.current`. */
function monitorOn(
  ledger: ScriptedLedger,
  records = new Records(),
  options: ReconciliationMonitorOptions = {},
  instance = "a",
) {
  const monitor = new ReconciliationMonitor(ledger, records.recorder(instance), records.current, {
    ...clocks,
    ...options,
  });
  cleanups.push(() => monitor.stop());
  const events: ReconciliationEvent[] = [];
  monitor.subscribe((e) => events.push(e));
  return { monitor, records, events, types: () => events.map((e) => e.type) };
}
/** One start of the verifier process. */
function serviceOn(
  ledger: ScriptedLedger,
  records: Records,
  instance: string,
  options: ReconciliationMonitorOptions = {},
) {
  const service = new VerificationService(ledger, records.recorder(instance), {
    ...clocks,
    ...options,
  });
  cleanups.push(() => void service.close(1));
  const events: ReconciliationEvent[] = [];
  service.subscribe((e) => events.push(e));
  service.start();
  return { service, events };
}
/** One start of an Authority, holding the current epoch. */
function admissionOn(records: Records) {
  const lease = {
    epoch: records.current as bigint | null,
    held: true,
    canPublish: () => lease.held,
  };
  const admission = new VerificationAdmission((e) => records.read(e), lease, clocks);
  cleanups.push(() => admission.stop());
  admission.start();
  return { admission, lease, reason: () => admission.stats().reason };
}

describe("one epoch: the first checks", () => {
  it("records the beginning of each check before it reads the ledger, and counts it once its result is on record", async () => {
    const log: string[] = [];
    const ledger = new ScriptedLedger(log);
    ledger.partSize = 4n;
    const { monitor, records, events } = monitorOn(ledger, new Records(log));
    await monitor.start();
    expect(log).toEqual([
      "begin full",
      "horizon",
      "part",
      "part",
      "part",
      "accounts",
      "finish full consistent",
      "begin incremental",
      "horizon",
      "part",
      "finish incremental consistent",
    ]);
    expect(ledger.parts).toEqual([
      [0n, 4n, "totals"],
      [4n, 8n, "totals"],
      [8n, 10n, "totals"],
      [10n, 10n, "touched"],
    ]);
    expect(events).toEqual([
      { type: "consistent", check: "full", position: "10" },
      { type: "consistent", check: "incremental", position: "10" },
    ]);
    const point = { position: "10", transactions: "10", chain: chainAt(10n) };
    expect(records.runs.map((r) => r.result)).toEqual([
      { outcome: "consistent", ...point },
      { outcome: "consistent", ...point },
    ]);
    expect(monitor.stats()).toMatchObject({ fullChecks: 1, incrementalChecks: 1, unrecorded: 0 });
  });

  it("a beginning that cannot be recorded: the ledger is not even read; a later attempt starts over", async () => {
    const { monitor, records, events } = monitorOn(new ScriptedLedger());
    const ledger = new ScriptedLedger();
    const other = monitorOn(ledger, records);
    records.failing = ["begin"];
    await other.monitor.start();
    await pass(130_000, 1_000);
    expect([ledger.parts, ledger.log, records.runs]).toEqual([[], [], []]);
    expect(other.events).toEqual(
      Array.from({ length: 3 }, () => ({ type: "unavailable", check: "record", detail: "57P01" })),
    );
    records.failing = [];
    await pass(61_000);
    expect(other.monitor.stats()).toMatchObject({ fullChecks: 1, incrementalChecks: 1 });
    expect([monitor.found, events]).toEqual([false, []]);
  });

  it("without the time migration 0012 was applied nothing is verified; with it, every part gets it", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    records.economySinceUs = null;
    const { monitor, events } = monitorOn(ledger, records);
    await monitor.start();
    expect(events).toEqual([{ type: "unavailable", check: "full", detail: "economy" }]);
    expect(ledger.parts).toEqual([]);
    expect(records.runs[0]!.result).toEqual({ outcome: "incomplete", reason: "economy" });
    records.economySinceUs = 8n;
    await pass(61_000);
    expect(records.of("consistent")).toHaveLength(2);
    expect([...ledger.since]).toEqual([8n]);
  });

  it("the trusted position cannot be read: the check is incomplete, not made without it", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    records.failing = ["basis"];
    await monitorOn(ledger, records).monitor.start();
    expect([ledger.parts, records.runs[0]!.result]).toEqual([
      [],
      { outcome: "incomplete", reason: "57P01" },
    ]);
  });

  it("the approved periods can be shortened, never lengthened; an epoch is at least 1; used once", async () => {
    expect(RECONCILIATION_DEFAULTS).toEqual({
      intervalMs: 60_000,
      fullEveryMs: 12 * HOUR,
      epochEveryMs: 1_000,
      tickMs: 250,
    });
    for (const k of Object.keys(
      RECONCILIATION_DEFAULTS,
    ) as (keyof typeof RECONCILIATION_DEFAULTS)[]) {
      for (const v of [RECONCILIATION_DEFAULTS[k] + 1, 0, 1.5, Number.NaN]) {
        const o = { [k]: v };
        expect(() => monitorOn(new ScriptedLedger(), undefined, o)).toThrow(RangeError);
        expect(
          () => new VerificationService(new ScriptedLedger(), new Records().recorder("a"), o),
        ).toThrow(RangeError);
      }
      expect(() => monitorOn(new ScriptedLedger(), undefined, { [k]: 1 })).not.toThrow();
    }
    const none = new Records();
    none.current = 0n;
    expect(() => monitorOn(new ScriptedLedger(), none)).toThrow(RangeError);
    const { monitor } = monitorOn(new ScriptedLedger());
    await monitor.start();
    await expect(monitor.start()).rejects.toThrow(/already used/);
  });
});

describe("one epoch: incremental checks", () => {
  it("one every 60 seconds, each its own run, from the last position only; several parts are one run", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    ledger.parts.length = 0;
    ledger.length = 25n;
    ledger.partSize = 5n;
    await pass(59_750);
    expect(ledger.parts).toEqual([]);
    await pass(500);
    expect(ledger.parts).toEqual([
      [10n, 15n, "touched"],
      [15n, 20n, "touched"],
      [20n, 25n, "touched"],
    ]);
    expect(records.of("consistent", "incremental").map((r) => r.at - 1_000)).toEqual([0, 60_000]);
    expect(monitor.stats()).toMatchObject({ position: "25", incrementalChecks: 2 });
  });

  it.each(["incomplete", "unavailable", "throws"] as const)(
    "one that is %s is recorded as incomplete; what was verified before stands, and the next is a new run",
    async (how) => {
      const ledger = new ScriptedLedger();
      const { monitor, records, events } = monitorOn(ledger);
      await monitor.start();
      ledger.length = 20n;
      ledger.partSize = 5n;
      const part = ledger.part.bind(ledger);
      ledger.part = async (state, ...rest) => {
        if (state.position !== 15n) return part(state, ...rest);
        if (how === "throws") throw new Error("fake");
        ledger.failing = how;
        return part(state, ...rest);
      };
      await pass(60_000);
      expect(records.runs.at(-1)!.result).toMatchObject({ outcome: "incomplete" });
      expect(events.at(-1)).toMatchObject({ type: "unavailable", check: "incremental" });
      expect(monitor.stats()).toMatchObject({ position: "15", incrementalChecks: 1 });
      ledger.part = part;
      ledger.failing = null;
      ledger.parts.length = 0;
      await pass(60_000);
      expect(ledger.parts).toEqual([[15n, 20n, "touched"]]);
      expect(records.runs.at(-1)!.result).toMatchObject({ outcome: "consistent", position: "20" });
    },
  );

  it("transactions that disappear are a discrepancy", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    ledger.length = 9n;
    await pass(60_250);
    expect(monitor.found).toBe(true);
    expect(records.of("discrepancy")[0]!.result).toMatchObject({
      findings: [{ code: "cursor-ledger-mismatch" }],
    });
  });
});

describe("publication", () => {
  it("a consistent result that cannot be written does not count; its run is recorded as incomplete once possible", async () => {
    const { monitor, records, events } = monitorOn(new ScriptedLedger());
    await monitor.start();
    records.failing = ["finish"];
    await pass(60_000);
    expect(monitor.stats()).toMatchObject({ incrementalChecks: 1, unrecorded: 1 });
    expect(records.runs.at(-1)!.result).toBeNull();
    expect(events.filter((e) => e.type === "consistent")).toHaveLength(2);
    records.failing = [];
    await pass(1_250);
    expect(records.runs.at(-1)!.result).toEqual({ outcome: "incomplete", reason: "57P01" });
    expect(monitor.stats().unrecorded).toBe(0);
    await pass(60_000);
    expect(monitor.stats().incrementalChecks).toBe(2);
  });

  it("a lost answer: the result on record stays the consistent one, and nothing is written over it", async () => {
    const { monitor, records } = monitorOn(new ScriptedLedger());
    await monitor.start();
    records.loseAnswer = true;
    await pass(62_000);
    expect(records.runs.at(-1)!.result).toMatchObject({ outcome: "consistent" });
    expect(monitor.stats()).toMatchObject({ incrementalChecks: 1, unrecorded: 0 });
  });

  it("the first full check whose result cannot be written: no incremental one follows it", async () => {
    const { monitor, records } = monitorOn(new ScriptedLedger());
    records.failing = ["finish"];
    await monitor.start();
    await pass(30_000);
    expect(records.runs.map((r) => r.kind)).toEqual(["full"]);
    expect(monitor.stats()).toMatchObject({ position: null, fullChecks: 0 });
  });
});

describe("a discrepancy", () => {
  it("is final: recorded, and no check begins again, however the ledger looks later", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records, events } = monitorOn(ledger);
    await monitor.start();
    ledger.length = 12n;
    ledger.bad = 12n;
    await pass(60_250);
    expect(events.slice(-2)).toEqual([
      { type: "discrepancy", fingerprint: PRINT, findings: FOUND },
      { type: "recorded" },
    ]);
    expect(records.runs.at(-1)!.result).toEqual({
      outcome: "discrepancy",
      fingerprint: PRINT,
      findings: FOUND,
    });
    expect(monitor.stats()).toMatchObject({ found: true, position: "10" });
    ledger.bad = null;
    const counts = () => [records.runs.length, ledger.parts.length, events.length];
    const before = counts();
    await pass(400_000, 1_000);
    expect(counts()).toEqual(before); // not even an attempt
  });

  it("whose record cannot be written is told at once and written later, before anything else", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records, types } = monitorOn(ledger);
    await monitor.start();
    records.failing = ["finish"];
    await pass(60_000); // an incomplete one is waiting
    ledger.length = 12n;
    ledger.bad = 11n;
    await pass(60_500);
    expect(types()).toContain("discrepancy");
    expect(types()).not.toContain("recorded");
    expect(monitor.stats().unrecorded).toBe(2);
    records.failing = [];
    records.log.length = 0;
    await pass(1_250);
    expect(records.log).toEqual([
      "finish incremental discrepancy",
      "finish incremental incomplete",
    ]);
    expect(types().at(-1)).toBe("recorded");
  });

  it("found by a part that was under way when the process was stopped is still recorded", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    ledger.length = 11n;
    ledger.bad = 11n;
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    await pass(60_250);
    const closed = monitor.close();
    release();
    await closed;
    expect(records.of("discrepancy")).toHaveLength(1);
  });
});

describe("the full check", () => {
  it("again every 12 hours from its last beginning, in the background, one part per turn between incremental checks", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    await pass(12 * HOUR - 20_000, 20_000);
    expect(records.of("consistent", "full")).toHaveLength(1);
    ledger.partSize = 1n;
    ledger.parts.length = 0;
    await pass(20_250);
    expect(records.of(null, "full")).toHaveLength(1); // under way
    await pass(1_000);
    expect(ledger.parts.filter(([, , c]) => c !== "touched").length).toBeLessThan(7);
    await pass(60_000);
    expect(monitor.stats().fullChecks).toBe(2);
    const [first, second] = records.of("consistent", "full");
    // An incremental check that is due at the same moment goes first.
    expect(second!.at - first!.at - 12 * HOUR).toBeOneOf([0, 250]);
  }, 20_000);

  it("finds what the incremental checks have passed", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger, undefined, { fullEveryMs: 100_000 });
    await monitor.start();
    ledger.bad = 3n; // changed long after it was verified
    await pass(99_000);
    expect(monitor.found).toBe(false);
    await pass(2_000);
    expect(records.of("discrepancy", "full")).toHaveLength(1);
  });

  it.each(["incomplete", "unavailable", "throws", "no horizon"] as const)(
    "one that fails (%s) is incomplete and starts again from the first transaction, as a new run, a minute later",
    async (how) => {
      const ledger = new ScriptedLedger();
      const { monitor, records, events } = monitorOn(ledger, undefined, { fullEveryMs: 90_000 });
      await monitor.start();
      ledger.partSize = 4n;
      const [part, horizon] = [ledger.part.bind(ledger), ledger.horizon.bind(ledger)];
      let broken = true;
      ledger.part = async (state, through, compare, since) => {
        const r = await part(state, through, compare, since);
        if (!broken || compare === "touched" || how === "no horizon") return r;
        if (state.position !== 4n) return r;
        if (how === "throws") throw new Error("fake");
        return { ...r, status: how, reason: "query", state: null };
      };
      ledger.horizon = () =>
        how === "no horizon" && broken && records.runs.at(-1)!.kind === "full"
          ? Promise.resolve({ status: "incomplete", reason: "writers-unsettled", sqlState: null })
          : horizon();
      await pass(91_000);
      expect(records.of("incomplete", "full")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "unavailable", check: "full" });
      broken = false;
      ledger.parts.length = 0;
      await pass(58_000);
      expect(ledger.parts.filter(([, , c]) => c !== "touched")).toEqual([]);
      await pass(5_000);
      const again = ledger.parts.filter(([, , c]) => c !== "touched");
      expect(again.map(([from]) => from)).toEqual([0n, 4n, 8n]);
      const [first, second] = records.of("consistent", "full");
      expect(second!.at).toBeGreaterThan(first!.at + 145_000); // dated by its own beginning
    },
  );
});

describe("the account pass of a full check", () => {
  const DISAGREE = { reason: "pass-disagreement" } as const;
  const full = (l: ScriptedLedger) => l.parts.filter(([, , c]) => c !== "touched");
  /** FOUND, made while the history up to 10 was read but not confirmed. */
  const beside = withHistory(FOUND, pointAt(10n));
  const BESIDE = { outcome: "discrepancy", fingerprint: fingerprintOf(beside), findings: beside };

  it("one part per turn; what incremental checks verified meanwhile is caught up before the result", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger, undefined, { fullEveryMs: 90_000 });
    await monitor.start();
    ledger.accountsNeed = 200; // 50 seconds of turns: an incremental check runs in between
    await pass(100_000);
    ledger.length = 25n;
    ledger.partSize = 4n;
    await pass(60_000);
    const [, second] = records.of("consistent", "full");
    expect(second!.result).toMatchObject({ position: "25", chain: chainAt(25n) });
    expect(ledger.accountParts.filter((p) => p === 10n).length).toBe(200);
    const caughtUp = ledger.parts.filter(([from, , c]) => from >= 10n && c === "touched");
    const inFull = caughtUp.slice(-4);
    expect(inFull).toEqual([
      [10n, 14n, "touched"],
      [14n, 18n, "touched"],
      [18n, 22n, "touched"],
      [22n, 25n, "touched"],
    ]);
    expect([monitor.found, monitor.stats().unavailable]).toEqual([false, 0]);
  });

  it("a finding of it is recorded and final", async () => {
    const ledger = new ScriptedLedger();
    ledger.accountResult = { status: "discrepancies", discrepancies: FOUND };
    const { monitor, records, types } = monitorOn(ledger);
    await monitor.start();
    expect([monitor.found, types()]).toEqual([true, ["discrepancy", "recorded"]]);
    expect(records.runs.map((r) => r.result)).toEqual([
      BESIDE,
      { outcome: "incomplete", reason: "history-unchanged" },
    ]);
  });

  it.each([
    ["is interrupted", { status: "unavailable", reason: "connection-lost" }, "connection-lost"],
    ["gives neither a next part nor a state", { status: "consistent" }, "failed"],
  ] as const)(
    "that %s: incomplete, no round at once, no finding; a new full check from the first transaction opens again",
    async (_what, result, reason) => {
      const ledger = new ScriptedLedger();
      const records = new Records();
      serviceOn(ledger, records, "a", { fullEveryMs: 90_000 });
      const { admission, reason: closed } = admissionOn(records);
      await pass(3_000);
      expect(admission.mayOpenRound()).toBe(true);
      ledger.accountResult = result;
      await pass(90_000);
      expect(records.of("incomplete", "full")[0]!.result).toEqual({
        outcome: "incomplete",
        reason,
      });
      expect([admission.mayOpenRound(), closed()]).toEqual([false, "full-check-incomplete"]);
      ledger.accountResult = null;
      ledger.parts.length = 0;
      await pass(65_000);
      expect(full(ledger)[0]![0]).toBe(0n);
      expect(records.of("discrepancy")).toEqual([]);
      expect(admission.mayOpenRound()).toBe(true);
    },
  );

  const rewrite = (l: ScriptedLedger) => {
    l.state = (p) => ({ ...EMPTY_STATE, position: p, transactions: p });
  };
  const codes = (records: Records) =>
    records.runs.map(({ result: r }) =>
      r?.outcome === "discrepancy" ? r.findings[0]!.code : r?.outcome === "incomplete" && r.reason,
    );

  it("disagrees, or finds something: on record at once; then the history is read again, and if it was rewritten, that is on record too (D-3)", async () => {
    for (const [result, code] of [
      [DISAGREE, "pass-disagreement"],
      [{ status: "discrepancies", discrepancies: FOUND }, "digest-mismatch"],
    ] as const) {
      for (const rewritten of [false, true]) {
        const ledger = new ScriptedLedger();
        const { monitor, records, types } = monitorOn(ledger);
        ledger.accountResult = result;
        const history = ledger.history.bind(ledger);
        const before: unknown[] = [];
        ledger.partSize = 4n;
        ledger.history = (...args) => {
          before.push(codes(records)[0]); // the finding is on record before the first read
          if (rewritten) rewrite(ledger);
          return history(...args);
        };
        await monitor.start();
        expect(before).toEqual([code, code, code]);
        expect(codes(records)).toEqual([
          code,
          rewritten ? "history-chain-mismatch" : "history-unchanged",
        ]);
        const told = rewritten ? ["discrepancy", "discrepancy"] : ["discrepancy"];
        expect(types()).toEqual([...told, "recorded"]);
        await pass(130_000);
        expect(records.runs).toHaveLength(2); // final
      }
    }
  });

  it("a verifier that restarts after a disagreement, even before the history was read again: no round until it is cleared", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    ledger.accountResult = DISAGREE;
    ledger.historyFails = Infinity;
    const first = monitorOn(ledger, records);
    await first.monitor.start();
    first.monitor.stop(); // as if it were killed: nothing more is written
    expect(codes(records)).toEqual(["pass-disagreement", false]);
    expect(first.types()).not.toContain("recorded");

    ledger.accountResult = null;
    await monitorOn(ledger, records, {}, "b").monitor.start();
    expect(records.of("consistent")).toHaveLength(2);
    const { admission, reason } = admissionOn(records);
    await pass(2_000);
    expect([admission.mayOpenRound(), reason()]).toEqual([false, "discrepancy"]);
    records.of("discrepancy")[0]!.cleared = true;
    const next = admissionOn(records).admission;
    await pass(2_000);
    expect(next.mayOpenRound()).toBe(true);
  });

  it("the history cannot be read again, or the epoch changes meanwhile: tried again until it is known", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    ledger.accountResult = DISAGREE;
    ledger.historyFails = 3;
    const { monitor, types } = monitorOn(ledger, records);
    const accounts = ledger.accounts.bind(ledger);
    ledger.accounts = (...args) => {
      records.current = 2n; // the run of the reading is of the epoch that is current then
      rewrite(ledger);
      return accounts(...args);
    };
    await monitor.start();
    expect(monitor.stats().unrecorded).toBe(1);
    await pass(5_000);
    expect(codes(records)).toEqual(["pass-disagreement", "history-chain-mismatch"]);
    expect(records.runs.map((r) => r.epoch)).toEqual([1n, 2n]);
    expect([types().at(-1), monitor.stats().unrecorded]).toEqual(["recorded", 0]);
  });

  it("no run for the reading: tried three times, then the finding is recorded without it", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    ledger.accountResult = DISAGREE;
    const accounts = ledger.accounts.bind(ledger);
    ledger.accounts = (...args) => {
      records.failing = ["begin"];
      return accounts(...args);
    };
    await monitor.start();
    expect(codes(records)).toEqual([false]);
    await pass(3_000);
    expect(codes(records)).toEqual(["pass-disagreement"]);
    expect([ledger.historyReads, monitor.stats().unrecorded]).toEqual([0, 0]);
  });

  it("an incremental check finds something during the account pass: the open run of the full check serves", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger, undefined, { fullEveryMs: 90_000 });
    await monitor.start();
    ledger.accountsNeed = 1_000;
    await pass(100_000);
    ledger.length = 12n;
    ledger.bad = 11n;
    await pass(61_000);
    expect(codes(records).slice(-2)).toEqual(["history-unchanged", "digest-mismatch"]);
    expect(records.of(null)).toEqual([]);
  });

  it("what an interrupted check has read is a condition in the next epoch too, and for a ledger that has become shorter", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    ledger.accountResult = { status: "unavailable", reason: "connection-lost" };
    serviceOn(ledger, records, "a");
    await pass(2_000);
    expect(records.of("incomplete", "full")).toHaveLength(1);
    ledger.accountResult = null;
    ledger.length = 9n;
    records.current = 2n;
    await pass(3_000);
    expect(records.of("discrepancy")[0]).toMatchObject({
      epoch: 2n,
      result: { findings: [{ code: "cursor-ledger-mismatch" }] },
    });
  });

  it("stopped during it: recorded as such, never as consistent", async () => {
    const ledger = new ScriptedLedger();
    ledger.accountsNeed = 2;
    const accounts = ledger.accounts.bind(ledger);
    const { monitor, records } = monitorOn(ledger);
    ledger.accounts = async (...args) => {
      const r = await accounts(...args);
      monitor.stop();
      return r;
    };
    await monitor.start();
    await monitor.close();
    expect(records.runs.map((r) => r.result)).toEqual([
      { outcome: "incomplete", reason: "stopped" },
    ]);
  });

  it("too many open stakes: incomplete and no round, until a check is below the limit again", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    serviceOn(ledger, records, "a");
    const { admission, reason } = admissionOn(records);
    await pass(3_000);
    const part = ledger.part.bind(ledger);
    ledger.part = async (...args) => ({
      ...(await part(...args)),
      ...{ status: "incomplete", reason: "open-stake-limit", state: null },
    });
    await pass(61_000);
    expect(records.of("incomplete", "incremental")[0]!.result).toEqual({
      outcome: "incomplete",
      reason: "open-stake-limit",
    });
    expect([admission.mayOpenRound(), reason()]).toEqual([false, "check-incomplete"]);
    ledger.part = part;
    await pass(61_000);
    expect(admission.mayOpenRound()).toBe(true);
  });
});

describe("the history a discrepancy was found beside", () => {
  const LOST = { reason: "pass-disagreement" } as const;
  const codes = (records: Records) =>
    records.runs.map(({ result: r }) =>
      r?.outcome === "discrepancy" ? r.findings.map((f) => f.code) : (r?.outcome ?? null),
    );
  const WITH = ["pass-disagreement", "unconfirmed-history"];
  /** A verifier that is killed after its finding is on record, before it reads the history again. */
  async function killed(ledger: ScriptedLedger, records = new Records(), instance = "a") {
    ledger.accountResult = LOST;
    ledger.historyFails = Infinity;
    const { monitor } = monitorOn(ledger, records, {}, instance);
    await monitor.start();
    monitor.stop();
    ledger.accountResult = null;
    ledger.historyFails = 0;
    ledger.parts.length = 0;
    return records;
  }
  const chainFrom = (l: ScriptedLedger, chain: string) => {
    l.state = (p) => ({ ...EMPTY_STATE, position: p, transactions: p, chain });
  };
  const next = async (ledger: ScriptedLedger, records: Records, instance = "b") => {
    const made = monitorOn(ledger, records, {}, instance);
    await made.monitor.start();
    return made;
  };

  it("is in the same record and under its fingerprint", async () => {
    const records = await killed(new ScriptedLedger());
    expect(codes(records)).toEqual([WITH, null]);
    const [open] = records.open;
    expect(historyIn(open!.findings)).toEqual(pointAt(10n));
    const { findings } = records.runs[0]!.result as Extract<RunResult, { fingerprint: string }>;
    expect(open!.fingerprint).toBe(fingerprintOf(findings));
    expect(open!.fingerprint).not.toBe(fingerprintOf(findings.slice(0, 1)));
  });

  it("unchanged: the next verifier goes exactly there first, is consistent, and clears nothing", async () => {
    const ledger = new ScriptedLedger();
    const records = await killed(ledger);
    ledger.length = 14n;
    await next(ledger, records);
    expect(ledger.parts.slice(0, 2)).toEqual([
      [0n, 10n, "none"],
      [10n, 14n, "totals"],
    ]);
    expect(records.of("consistent")).toHaveLength(2);
    expect(records.open).toHaveLength(1);
    const { admission, reason } = admissionOn(records);
    await pass(2_000);
    expect([admission.mayOpenRound(), reason()]).toEqual([false, "discrepancy"]);
  });

  it("rewritten: a permanent stop, in every later start, although the ledger is valid in itself", async () => {
    const ledger = new ScriptedLedger();
    const records = await killed(ledger);
    chainFrom(ledger, "e".repeat(64));
    for (const instance of ["b", "c"]) await next(ledger, records, instance);
    expect(codes(records).slice(2)).toEqual([
      ["history-chain-mismatch"],
      ["history-chain-mismatch"],
    ]);
    expect(records.of("consistent")).toEqual([]);
  });

  it("shortened: a permanent stop before anything is read, also with new transactions up to the same seq", async () => {
    const ledger = new ScriptedLedger();
    const records = await killed(ledger);
    ledger.length = 9n;
    await next(ledger, records);
    expect([codes(records)[2], ledger.parts]).toEqual([["cursor-ledger-mismatch"], []]);
    const grown = new ScriptedLedger();
    const others = await killed(grown);
    grown.length = 14n;
    grown.state = (p) => ({
      ...{ ...EMPTY_STATE, position: p, transactions: p - 1n },
      chain: chainAt(p),
    });
    await next(grown, others);
    expect(codes(others)[2]).toEqual(["history-chain-mismatch"]);
  });

  it("several open discrepancies: each of their histories is compared, whichever is the wrong one; a cleared one is not", async () => {
    for (const wrong of [10n, 12n, null]) {
      const ledger = new ScriptedLedger();
      const records = await killed(ledger);
      ledger.length = 12n;
      await killed(ledger, records, "b");
      expect(records.open.map((o) => historyIn(o.findings))).toEqual([pointAt(10n), pointAt(12n)]);
      ledger.length = 14n;
      const state = ledger.state.bind(ledger);
      ledger.state = (p) => (p === wrong ? { ...state(p), chain: "e".repeat(64) } : state(p));
      const { monitor } = await next(ledger, records, "c");
      expect([wrong, monitor.found]).toEqual([wrong, wrong !== null]);
      if (wrong === null) continue;
      expect(codes(records).at(-1)).toEqual(["history-chain-mismatch"]);
      for (const r of records.of("discrepancy")) r.cleared = true;
      expect((await next(ledger, records, "d")).monitor.found).toBe(false);
    }
  });

  it("malformed or changed on record: no check is complete, no round, no finding; readable again: verified", async () => {
    const damage: ((o: { fingerprint: string; findings: never }) => unknown)[] = [
      (o) => ({ ...o, fingerprint: "0".repeat(64) }),
      (o) => ({ ...o, findings: "x" }),
      (o) => ({ ...o, findings: (o.findings as unknown[]).slice(1) }),
      (o) => ({ ...o, findings: (o.findings as unknown[]).slice(0, 1) }), // the history is gone
      (o) => {
        const findings = structuredClone(o.findings) as { samples: string[] }[];
        findings[1]!.samples[9] = "11"; // another chain, well-formed
        return { ...o, findings };
      },
    ];
    for (const change of damage) {
      const ledger = new ScriptedLedger();
      const records = await killed(ledger);
      const [good] = records.open;
      const open = vi.spyOn(records, "open", "get");
      open.mockReturnValue([change(good as never) as OpenRecord]);
      const { monitor } = await next(ledger, records);
      expect(records.runs.at(-1)!.result).toEqual({
        outcome: "incomplete",
        reason: "recorded-history-malformed",
      });
      expect([monitor.found, ledger.parts]).toEqual([false, []]);
      open.mockRestore();
      await pass(61_000);
      expect(monitor.stats().fullChecks).toBe(1);
    }
  });

  it("a restart that finds something before it gets there: the recorded history is read again as well", async () => {
    for (const rewritten of [false, true]) {
      const ledger = new ScriptedLedger();
      const records = await killed(ledger);
      ledger.bad = 5n;
      if (rewritten) chainFrom(ledger, "e".repeat(64));
      await next(ledger, records);
      // It has confirmed nothing itself, so its own finding carries no history.
      expect(codes(records).slice(2)).toEqual([
        ["digest-mismatch"],
        rewritten ? ["history-chain-mismatch"] : "incomplete",
      ]);
    }
  });

  it("a record without a history (of an older build, or imported) sets no condition and stays open", async () => {
    const ledger = new ScriptedLedger();
    ledger.bad = 5n;
    const records = new Records();
    await next(ledger, records, "a");
    expect(codes(records)).toEqual([["digest-mismatch"]]);
    ledger.bad = null;
    const { monitor } = await next(ledger, records);
    expect([monitor.found, records.of("consistent").length, records.open.length]).toEqual([
      ...[false, 2, 1],
    ]);
  });

  it("an imported record sets no condition, although its fingerprint fits nothing", async () => {
    const ledger = new ScriptedLedger();
    const records = await killed(ledger);
    const findings = (records.open[0]!.findings as unknown[]).slice(0, 1);
    const open = vi.spyOn(records, "open", "get");
    open.mockReturnValue([{ fingerprint: "0".repeat(64), findings, imported: true }]);
    await next(ledger, records);
    expect(records.of("consistent")).toHaveLength(2);
  });

  it("NOT covered: killed after the first pass, before any finding is on record", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    ledger.accountResult = LOST;
    records.failing = ["finish"];
    const { monitor } = monitorOn(ledger, records);
    await monitor.start();
    monitor.stop();
    expect([monitor.found, records.runs[0]!.result]).toEqual([true, null]);
    records.failing = [];
    ledger.accountResult = null;
    chainFrom(ledger, "e".repeat(64));
    expect((await next(ledger, records)).monitor.found).toBe(false); // a known limitation
  });

  it("too many open stakes exactly at a recorded position: another history there is still told", async () => {
    for (const rewritten of [false, true]) {
      const ledger = new ScriptedLedger();
      const records = await killed(ledger);
      if (rewritten) chainFrom(ledger, "e".repeat(64));
      ledger.length = 14n;
      const part = ledger.part.bind(ledger);
      ledger.part = async (...args) => {
        const r = await part(...args);
        const refused = { status: "incomplete", reason: "open-stake-memory-limit" } as const;
        return { ...r, ...refused, state: null, limited: r.state };
      };
      const { monitor } = await next(ledger, records);
      expect([monitor.found, codes(records).at(-1)]).toEqual(
        rewritten ? [true, ["history-chain-mismatch"]] : [false, "incomplete"],
      );
      expect(records.of("consistent")).toEqual([]);
    }
  });
});

describe("the history on record", () => {
  /** A verifier that ended, with position 10 on record. */
  async function earlier(ledger: ScriptedLedger) {
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    monitor.stop();
    ledger.parts.length = 0;
    return records;
  }

  it("a restart verifies the whole ledger, exactly to the trusted position first, then the rest", async () => {
    const ledger = new ScriptedLedger();
    const records = await earlier(ledger);
    ledger.length = 14n;
    await monitorOn(ledger, records, {}, "b").monitor.start();
    expect(ledger.parts).toEqual([
      [0n, 10n, "none"],
      [10n, 14n, "totals"],
      [14n, 14n, "touched"],
    ]);
  });

  it("a ledger that ends before it has lost transactions", async () => {
    const ledger = new ScriptedLedger();
    const records = await earlier(ledger);
    ledger.length = 9n;
    const { monitor } = monitorOn(ledger, records, {}, "b");
    await monitor.start();
    expect(monitor.found).toBe(true);
    expect(ledger.parts).toEqual([]);
    expect(records.of("discrepancy")[0]!.result).toMatchObject({
      findings: [{ code: "cursor-ledger-mismatch" }],
    });
  });

  it("another history at its position is a discrepancy, before anything after it is examined", async () => {
    for (const patch of [{ chain: "f".repeat(64) }, { transactions: "9" }]) {
      const ledger = new ScriptedLedger();
      const records = await earlier(ledger);
      for (const r of records.runs) r.result = { ...r.result, ...patch } as RunResult;
      ledger.length = 14n;
      const { monitor } = monitorOn(ledger, records, {}, "b");
      await monitor.start();
      expect(monitor.found).toBe(true);
      expect(ledger.parts).toEqual([[0n, 10n, "none"]]);
      expect(records.of("discrepancy")[0]!.result).toMatchObject({
        findings: [{ code: "history-chain-mismatch" }],
      });
    }
  });

  it("stays a condition when the check fails before or after it: the next attempt compares it again", async () => {
    for (const failsAt of [0n, 10n]) {
      const ledger = new ScriptedLedger();
      const records = await earlier(ledger);
      ledger.length = 14n;
      const part = ledger.part.bind(ledger);
      ledger.part = async (state, ...rest) => {
        if (state.position === failsAt) throw new Error("fake");
        return part(state, ...rest);
      };
      const { monitor } = monitorOn(ledger, records, {}, "b");
      await monitor.start();
      expect(monitor.stats().fullChecks).toBe(0);
      ledger.part = part;
      for (const r of records.of("consistent")) {
        r.result = { ...r.result, chain: "f".repeat(64) } as RunResult;
      }
      await pass(61_000);
      expect([failsAt, monitor.found]).toEqual([failsAt, true]);
    }
  });

  it("the later full checks also meet the incremental ones", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger, undefined, { fullEveryMs: 90_000 });
    await monitor.start();
    // The ledger is rewritten: the full check now has another chain at every position. The trusted
    // position is taken away, so only the incremental checks' state is left to compare with.
    const part = ledger.part.bind(ledger);
    ledger.part = async (state, through, compare, since) => {
      const r = await part(state, through, compare, since);
      if (compare === "touched") return r;
      return { ...r, state: { ...r.state!, chain: "e".repeat(64) } };
    };
    vi.spyOn(records, "trusted", "get").mockReturnValue(null);
    await pass(92_000);
    expect(records.of("discrepancy")[0]!.result).toMatchObject({
      findings: [{ code: "history-chain-mismatch" }],
    });
    expect(monitor.found).toBe(true);
  });
});

describe("stop and close", () => {
  it("a check under way when stopped is recorded as such, never as consistent", async () => {
    const ledger = new ScriptedLedger();
    const { monitor, records } = monitorOn(ledger);
    await monitor.start();
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    await pass(60_250);
    const closed = monitor.close();
    release();
    await closed;
    expect(records.runs.at(-1)!.result).toEqual({ outcome: "incomplete", reason: "stopped" });
    const runs = records.runs.length;
    await pass(130_000, 1_000);
    expect(records.runs).toHaveLength(runs);
  });

  it("close() does not wait for a check that never ends; a listener that throws ends nothing", async () => {
    const ledger = new ScriptedLedger();
    const { monitor } = monitorOn(ledger);
    monitor.subscribe(() => {
      throw new Error("listener");
    });
    await monitor.start();
    expect(monitor.stats().incrementalChecks).toBe(1);
    ledger.gate = new Promise(() => {});
    await pass(60_250);
    const closed = monitor.close(500);
    await vi.advanceTimersByTimeAsync(500);
    await closed;
  });
});

describe("the service: one verification per epoch", () => {
  it("waits for the first epoch; every new one begins from the first transaction, and the old one ends", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    records.current = 0n;
    const { service, events } = serviceOn(ledger, records, "a");
    await pass(5_000);
    expect([service.stats(), records.runs]).toEqual([null, []]);
    records.current = 1n;
    await pass(2_000);
    expect(records.of("consistent").map((r) => [r.epoch, r.kind])).toEqual([
      [1n, "full"],
      [1n, "incremental"],
    ]);
    records.current = 2n;
    ledger.parts.length = 0;
    await pass(2_000);
    expect(ledger.parts[0]![0]).toBe(0n);
    expect(service.stats()).toMatchObject({ epoch: "2", fullChecks: 1, incrementalChecks: 1 });
    await pass(125_000, 1_000);
    expect(records.runs.filter((r) => r.epoch === 1n)).toHaveLength(2);
    expect(
      events.filter((e) => e.type === "epoch").map((e) => e.type === "epoch" && e.epoch),
    ).toEqual(["1", "2"]);
  });

  it("a check that ends after the epoch changed gives no evidence, in neither epoch", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    serviceOn(ledger, records, "a");
    await pass(1_000);
    records.current = 2n;
    await pass(3_000);
    expect(records.runs).toHaveLength(1);
    release();
    ledger.gate = null;
    await pass(3_000);
    expect(records.runs[0]).toMatchObject({ epoch: 1n, result: { outcome: "incomplete" } });
    expect(records.of("consistent").map((r) => r.epoch)).toEqual([2n, 2n]);
  });

  it("an epoch that cannot be read changes nothing and is told", async () => {
    const records = new Records();
    records.failing = ["epoch"];
    const { events } = serviceOn(new ScriptedLedger(), records, "a");
    await pass(3_000);
    expect(records.runs).toEqual([]);
    expect(events[0]).toEqual({ type: "unavailable", check: "epoch", detail: "57P01" });
    records.failing = [];
    await pass(2_000);
    expect(records.of("consistent")).toHaveLength(2);
  });

  it("a discrepancy is final in every later epoch: only a new process verifies again", async () => {
    const ledger = new ScriptedLedger();
    ledger.bad = 5n;
    const records = new Records();
    serviceOn(ledger, records, "a");
    await pass(2_000);
    expect(records.of("discrepancy")).toHaveLength(1);
    ledger.bad = null;
    records.current = 2n;
    await pass(200_000, 1_000);
    expect(records.runs).toHaveLength(1);
    serviceOn(ledger, records, "b");
    await pass(2_000);
    expect(records.of("consistent").map((r) => r.instance)).toEqual(["b", "b"]);
  });

  it("one found while the old epoch ends is recorded, also if that takes several attempts", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    serviceOn(ledger, records, "a");
    await pass(1_000);
    records.current = 2n;
    await pass(2_000);
    ledger.bad = 5n;
    records.failing = ["finish"];
    release();
    await pass(4_000);
    expect(records.of("discrepancy")).toEqual([]);
    records.failing = [];
    await pass(3_000);
    expect(records.of("discrepancy")).toHaveLength(1);
    expect(records.runs).toHaveLength(1); // epoch 2 was never begun
  });

  it("close(): nothing begins afterwards; start() only once", async () => {
    const records = new Records();
    const { service } = serviceOn(new ScriptedLedger(), records, "a");
    expect(() => service.start()).toThrow(/already used/);
    await pass(2_000);
    const closed = service.close();
    await settle();
    await closed;
    const runs = records.runs.length;
    records.current = 2n;
    await pass(130_000, 1_000);
    expect(records.runs).toHaveLength(runs);
  });
});

describe("together with the Authority's signal", () => {
  it("no round before this epoch's full AND incremental check, whatever earlier epochs left on record", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    serviceOn(ledger, records, "a");
    await pass(2_000);
    expect(records.of("consistent")).toHaveLength(2); // of epoch 1, seconds old
    records.current = 2n;
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    const { admission, reason } = admissionOn(records);
    await pass(30_000);
    expect([admission.mayOpenRound(), reason()]).toEqual([false, "not-verified"]);
    release();
    ledger.gate = null;
    await pass(2_000);
    expect(admission.mayOpenRound()).toBe(true);
    await pass(HOUR, 1_000);
    expect(admission.mayOpenRound()).toBe(true); // renewed every minute
  }, 20_000);

  it("no verifier: no round, for any time; one that dies in silence: none after 180 s from its last beginning (D-5)", async () => {
    const records = new Records();
    const { admission } = admissionOn(records);
    await pass(2 * HOUR, 5_000 - 1);
    expect(admission.mayOpenRound()).toBe(false);
    const ledger = new ScriptedLedger();
    serviceOn(ledger, records, "a");
    await pass(62_000);
    expect(admission.mayOpenRound()).toBe(true);
    const last = records.of("consistent", "incremental").at(-1)!.at;
    records.failing = ["epoch", "basis", "begin", "finish"]; // it can say nothing any more
    await pass(last + 180_000 - mono);
    expect(admission.mayOpenRound()).toBe(true);
    await pass(1, 1);
    expect(admission.stats()).toMatchObject({ mayOpenRound: false, reason: "evidence-expired" });
  }, 20_000);

  it("a verifier that restarts, or whose check fails, closes it until the new checks are complete", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    const first = serviceOn(ledger, records, "a");
    const { admission, reason } = admissionOn(records);
    await pass(3_000);
    expect(admission.mayOpenRound()).toBe(true);
    void first.service.close();
    let release = () => {};
    ledger.gate = new Promise((r) => (release = r));
    serviceOn(ledger, records, "b");
    await pass(3_000);
    expect(reason()).toBe("verifier-restarted");
    release();
    ledger.gate = null;
    await pass(3_000);
    expect(admission.mayOpenRound()).toBe(true);
    ledger.failing = "incomplete";
    await pass(60_000);
    expect(reason()).toBe("check-incomplete");
    ledger.failing = null;
    await pass(61_000);
    expect(admission.mayOpenRound()).toBe(true);
  });

  it("evidence that cannot be published is a failed check: closed once that is on record, or at the next beginning", async () => {
    const records = new Records();
    serviceOn(new ScriptedLedger(), records, "a");
    const { admission, reason } = admissionOn(records);
    await pass(3_000);
    records.failing = ["finish"];
    await pass(122_000); // two checks begun, neither with a result
    expect(reason()).toBe("check-abandoned");
    records.failing = [];
    await pass(3_000);
    expect(reason()).toBe("check-incomplete");
    await pass(61_000);
    expect(admission.mayOpenRound()).toBe(true);
  });

  it("a discrepancy: closed for good, also once it is cleared; the next Authority needs a clearance and a new verification", async () => {
    const ledger = new ScriptedLedger();
    const records = new Records();
    serviceOn(ledger, records, "a");
    const { admission, reason } = admissionOn(records);
    await pass(3_000);
    ledger.length = 11n;
    ledger.bad = 11n;
    await pass(62_000);
    expect(reason()).toBe("discrepancy");
    expect(await admission.settled()).toBe(false);
    ledger.bad = null; // repaired; a new verifier and a new Authority
    records.current = 2n;
    serviceOn(ledger, records, "b");
    await pass(3_000);
    expect(records.of("consistent").at(-1)!.epoch).toBe(2n);
    expect(admissionOn(records).admission.mayOpenRound()).toBe(false);
    const open = admissionOn(records);
    await pass(2_000);
    expect(open.reason()).toBe("discrepancy"); // consistent again is not enough
    for (const r of records.of("discrepancy")) r.cleared = true;
    const next = admissionOn(records);
    await pass(2_000);
    expect(next.admission.mayOpenRound()).toBe(true);
    expect([reason(), open.reason()]).toEqual(["discrepancy", "discrepancy"]);
  });
});
