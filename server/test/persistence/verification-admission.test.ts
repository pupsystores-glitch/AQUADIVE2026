// P8-9 Correction B-1: the Authority's stop-new-rounds signal (VerificationAdmission) and the statements
// of verification-records.ts, WITHOUT PostgreSQL. Clocks are the test's, the records are scripted, the
// pool answers from a script: NOT database evidence (pg-verification-records.test.ts). The signal
// together with the verifier's schedule: reconciliation-monitor.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMISSION_DEFAULTS,
  VerificationAdmission,
  type AdmissionEvent,
  type AdmissionOptions,
  type StopReason,
} from "../../src/persistence/verification-admission";
import {
  clearDiscrepancy,
  openDiscrepancies,
  PgVerificationRecorder,
  readAdmissionRecords,
  RECORDS_STATEMENTS as SQL,
  type AdmissionRecords,
  type AdmissionRun,
  type RunResult,
} from "../../src/persistence/verification-records";

const HOUR = 3_600_000;
const pgError = (code: string) => Object.assign(new Error("driver text"), { code });

let mono = 0;
let wall = 0;
beforeEach(() => {
  vi.useFakeTimers();
  mono = 1_000;
  wall = 1_800_000_000_000;
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  vi.useRealTimers();
});
/** Both clocks advance; every tick's work completes. */
async function pass(ms: number, step = 100): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    mono += Math.min(step, left);
    wall += Math.min(step, left);
    await vi.advanceTimersByTimeAsync(100);
  }
}

/** Records with beginnings on the (database's) clock `mono`; newest first. */
interface Run {
  run: string;
  instance: string;
  at: number;
  outcome: AdmissionRun["outcome"];
}
const run = (n: number, over: Partial<Run> = {}): Run => ({
  run: `${n}`,
  instance: "a",
  at: mono,
  outcome: "consistent",
  ...over,
});
class Scripted {
  open = false;
  full: Run[] = [];
  incremental: Run[] = [];
  /** Subtracted from every age: what a database clock that went back would say. */
  younger = 0;
  failing: unknown = null;
  gate: Promise<void> | null = null;
  readonly epochs: bigint[] = [];
  get reads() {
    return this.epochs.length;
  }
  read = async (epoch: bigint): Promise<AdmissionRecords> => {
    this.epochs.push(epoch);
    if (this.failing !== null) throw this.failing;
    const runs = (list: Run[]) =>
      list.map(({ at, ...r }) => ({ ...r, ageMs: Math.max(0, mono - at - this.younger) }));
    const answer = {
      discrepancyOpen: this.open,
      full: runs(this.full),
      incremental: runs(this.incremental),
    };
    await this.gate;
    return answer;
  };
}
/** A verified epoch, just now. */
const verified = () => {
  const records = new Scripted();
  records.full = [run(1)];
  records.incremental = [run(2)];
  return records;
};
function make(records: Scripted, options: AdmissionOptions = {}) {
  const lease = { epoch: 5n as bigint | null, held: true, canPublish: () => lease.held };
  const admission = new VerificationAdmission(records.read, lease, {
    now: () => mono,
    wallNow: () => wall,
    ...options,
  });
  cleanups.push(() => admission.stop());
  const events: AdmissionEvent[] = [];
  admission.subscribe((e) => events.push(e));
  return { admission, lease, events, reason: () => admission.stats().reason };
}
async function started(records: Scripted, options: AdmissionOptions = {}) {
  const made = make(records, options);
  made.admission.start();
  await vi.advanceTimersByTimeAsync(0);
  return made;
}

describe("the rules: what is on record", () => {
  const V = "consistent" as const;
  const I = "incomplete" as const;
  it.each<[string, (r: Scripted) => void, StopReason | null]>([
    ["a full and an incremental run of one instance, both consistent", () => {}, null],
    ["nothing in this epoch", (r) => ((r.full = []), (r.incremental = [])), "not-verified"],
    ["no incremental run", (r) => (r.incremental = []), "not-verified"],
    ["no full run", (r) => (r.full = []), "not-verified"],
    [
      "the first full run is under way",
      (r) => (r.full = [run(1, { outcome: null })]),
      "not-verified",
    ],
    [
      "the first incremental one is",
      (r) => (r.incremental = [run(2, { outcome: null })]),
      "not-verified",
    ],
    ["a later full run is", (r) => r.full.unshift(run(3, { outcome: null })), null],
    ["a later incremental run is", (r) => r.incremental.unshift(run(3, { outcome: null })), null],
    [
      "the newest full run is incomplete",
      (r) => r.full.unshift(run(3, { outcome: I })),
      "full-check-incomplete",
    ],
    [
      "the newest incremental run is",
      (r) => r.incremental.unshift(run(3, { outcome: I })),
      "check-incomplete",
    ],
    [
      "an incomplete one, and the next is under way",
      (r) => (r.incremental = [run(4, { outcome: null }), run(3, { outcome: I })]),
      "check-incomplete",
    ],
    [
      "an incomplete full one, and the next is under way",
      (r) => (r.full = [run(4, { outcome: null }), run(3, { outcome: I })]),
      "full-check-incomplete",
    ],
    [
      "an incomplete one before a consistent one",
      (r) => (r.incremental = [run(3), run(2, { outcome: I })]),
      null,
    ],
    [
      "an abandoned incremental run",
      (r) => (r.incremental = [run(4, { outcome: null }), run(3, { outcome: null })]),
      "check-abandoned",
    ],
    [
      "an abandoned full run",
      (r) => (r.full = [run(4, { outcome: null }), run(3, { outcome: null })]),
      "check-abandoned",
    ],
    [
      "another instance began a full run",
      (r) => r.full.unshift(run(3, { instance: "b", outcome: null })),
      "verifier-restarted",
    ],
    [
      "another instance completed only its full run",
      (r) => r.full.unshift(run(3, { instance: "b" })),
      "verifier-restarted",
    ],
    [
      "both of another instance",
      (r) => (
        r.full.unshift(run(3, { instance: "b" })),
        r.incremental.unshift(run(4, { instance: "b" }))
      ),
      null,
    ],
    [
      "the incremental run is another instance's",
      (r) => (r.incremental = [run(2, { instance: "b" })]),
      "verifier-restarted",
    ],
    [
      "the same, and this instance's own one is under way",
      (r) => (r.incremental = [run(4, { outcome: null }), run(2, { instance: "b" })]),
      "verifier-restarted",
    ],
    ["an open discrepancy of any epoch", (r) => (r.open = true), "discrepancy"],
    [
      "a discrepancy of this epoch, cleared",
      (r) => (r.incremental = [run(3, { outcome: "discrepancy" })]),
      "discrepancy",
    ],
    [
      "the same in a full run",
      (r) => (r.full = [run(3, { outcome: "discrepancy" })]),
      "discrepancy",
    ],
    [
      "a cleared one, then an incomplete run",
      (r) => (r.full = [run(4, { outcome: V }), run(3, { outcome: I })]),
      null,
    ],
  ])("%s → %#", async (_name, change, want) => {
    const records = verified();
    change(records);
    const { admission, reason } = await started(records);
    expect([admission.mayOpenRound(), reason()]).toEqual([want === null, want]);
  });

  it("reads only for the epoch it was started in", async () => {
    const records = verified();
    await started(records);
    await pass(5_000);
    expect(new Set(records.epochs)).toEqual(new Set([5n]));
  });
});

describe("time", () => {
  it("R-1, D-5: valid for 180 s from the BEGINNING of the check, to the millisecond, however often it is read", async () => {
    const records = verified();
    records.full[0]!.at = records.incremental[0]!.at = mono - 30_000;
    const { admission, reason } = await started(records);
    await pass(150_000);
    expect(records.reads).toBeGreaterThan(100);
    expect(admission.mayOpenRound()).toBe(true);
    mono += 1;
    wall += 1;
    expect(admission.mayOpenRound()).toBe(false); // synchronously, no timer and no query
    expect(reason()).toBe("evidence-expired");
    records.incremental.unshift(run(3)); // only a new run renews it
    await pass(1_100);
    expect(admission.mayOpenRound()).toBe(true);
  });

  it("a database clock that goes back does not make a run younger than the time since it was first seen", async () => {
    const records = verified();
    const { admission, reason } = await started(records);
    await pass(10_000);
    records.younger = 1e12; // every age reads 0
    await pass(170_000);
    expect(admission.mayOpenRound()).toBe(true);
    await pass(200);
    expect(reason()).toBe("evidence-expired");
  });

  it("R-2: a full run is late after 24 hours (told once), and ends the signal after 72", async () => {
    const records = verified();
    const { admission, events, reason } = await started(records);
    const step = 900; // fresh incremental runs throughout
    const until = async (at: number) => {
      const from = records.full[0]!.at;
      while (mono - from < at) {
        records.incremental = [run(2 + mono, { at: mono })];
        // Long waits in one read interval: the clocks advance together.
        await pass(Math.min(step, at - (mono - from)), step);
      }
    };
    records.full[0]!.at = mono - 24 * HOUR + 5_000;
    await until(24 * HOUR);
    expect([events.filter((e) => e.type === "full-check-late").length, reason()]).toEqual([
      0,
      null,
    ]);
    await pass(2_000);
    expect(events.filter((e) => e.type === "full-check-late")).toHaveLength(1);
    expect(admission.stats()).toMatchObject({ mayOpenRound: true, fullLate: true });
    records.full[0]!.at = mono - 72 * HOUR + 5_000;
    await until(72 * HOUR - 100);
    expect(admission.mayOpenRound()).toBe(true);
    await until(72 * HOUR + 2_000);
    expect(reason()).toBe("full-check-overdue");
    expect(events.filter((e) => e.type === "full-check-late")).toHaveLength(1);
    records.full = [run(9)];
    await pass(1_200);
    expect(admission.stats()).toMatchObject({ mayOpenRound: true, fullLate: false });
  });

  it("a suspended host or a stepped clock ends it until the next read", async () => {
    for (const [m, w] of [
      [0, 5_000],
      [0, -5_000],
      [5_000, 0],
      [5_001, 5_001], // together: the last read is too old
    ] as const) {
      const { admission, reason } = await started(verified());
      expect(admission.mayOpenRound()).toBe(true);
      mono += m;
      wall += w;
      expect([m, w, reason()]).toEqual([m, w, "records-unavailable"]);
      await pass(1_200);
      expect([m, w, admission.mayOpenRound()]).toEqual([m, w, true]);
      admission.stop();
    }
  });

  it("an answer whose query was sent before the clocks stepped apart is not used", async () => {
    const records = verified();
    const { admission, reason } = await started(records);
    let release = () => {};
    records.gate = new Promise((r) => (release = r));
    await pass(1_100); // the next read is under way
    wall -= 60_000; // backwards: the answer would look fresh
    expect(reason()).toBe("records-unavailable");
    release();
    records.gate = null;
    await vi.advanceTimersByTimeAsync(0);
    expect(reason()).toBe("records-unavailable");
    await pass(1_200);
    expect(admission.mayOpenRound()).toBe(true);
  });

  it("the approved limits can be lowered, never raised; their order is checked", () => {
    expect(ADMISSION_DEFAULTS).toEqual({
      maxAgeMs: 180_000,
      fullAlertMs: 24 * HOUR,
      fullStopMs: 72 * HOUR,
      readEveryMs: 1_000,
      maxReadAgeMs: 5_000,
      discontinuityMs: 1_000,
      tickMs: 100,
    });
    for (const k of Object.keys(ADMISSION_DEFAULTS) as (keyof typeof ADMISSION_DEFAULTS)[]) {
      for (const v of [ADMISSION_DEFAULTS[k] + 1, 0, 1.5, Number.NaN]) {
        expect(() => make(verified(), { [k]: v })).toThrow(RangeError);
      }
    }
    expect(() => make(verified(), { maxReadAgeMs: 1_000 })).toThrow(RangeError);
    expect(() => make(verified(), { fullStopMs: 24 * HOUR })).toThrow(RangeError);
    expect(() => make(verified(), { maxAgeMs: 1_000 })).not.toThrow();
  });
});

describe("reading", () => {
  it("before start() and before the first answer: no round", async () => {
    const records = verified();
    let release = () => {};
    records.gate = new Promise((r) => (release = r));
    const { admission, reason } = make(records);
    expect([admission.mayOpenRound(), reason(), records.reads]).toEqual([
      false,
      "records-unavailable",
      0,
    ]);
    admission.start();
    expect(() => admission.start()).toThrow(/already used/);
    await pass(500);
    expect(reason()).toBe("records-unavailable");
    release();
    await pass(100);
    expect(admission.mayOpenRound()).toBe(true);
  });

  it("the first failed read ends it at once, whatever was read before; told once; the next good one allows again", async () => {
    const records = verified();
    const { admission, events, reason } = await started(records);
    records.failing = pgError("57P01");
    await pass(1_000);
    expect(reason()).toBe("records-unavailable");
    expect(events.slice(-2)).toEqual([
      { type: "stop", reason: "records-unavailable" },
      { type: "unavailable", detail: "57P01" },
    ]);
    await pass(5_000);
    expect(events.filter((e) => e.type === "unavailable")).toHaveLength(1);
    expect(admission.stats().failedReads).toBeGreaterThan(4);
    records.failing = null;
    await pass(1_000);
    expect(admission.mayOpenRound()).toBe(true);
    records.failing = "not even an error";
    await pass(1_000);
    expect(events.at(-1)).toEqual({ type: "unavailable", detail: "failed" });
    expect(JSON.stringify(events)).not.toContain("driver text");
  });

  it("a read that hangs ends it 5 s after the last good one was sent; there is never a second one at a time", async () => {
    const records = verified();
    const { admission, reason } = await started(records);
    records.gate = new Promise(() => {});
    await pass(5_000);
    expect([admission.mayOpenRound(), records.reads]).toEqual([true, 2]);
    await pass(100);
    expect(reason()).toBe("records-unavailable");
    await pass(60_000);
    expect(records.reads).toBe(2);
  });

  it("a late answer counts from when it was asked for", async () => {
    const records = verified();
    let release = () => {};
    records.gate = new Promise((r) => (release = r));
    const { reason } = await started(records);
    await pass(5_500);
    release();
    records.gate = null;
    await vi.advanceTimersByTimeAsync(0);
    expect(reason()).toBe("records-unavailable");
    await pass(200);
    expect(reason()).toBeNull();
  });
});

describe("final states", () => {
  it("a discrepancy: no further read, not even once it is cleared", async () => {
    const records = verified();
    const { admission, events, reason } = await started(records);
    records.open = true;
    await pass(1_000);
    expect(reason()).toBe("discrepancy");
    const { reads } = records;
    records.open = false;
    records.incremental = [run(9)];
    await pass(10_000);
    expect([admission.mayOpenRound(), records.reads]).toEqual([false, reads]);
    expect(events).toEqual([
      { type: "stop", reason: "records-unavailable" }, // before the first answer
      { type: "allowed" },
      { type: "stop", reason: "discrepancy" },
    ]);
  });

  it("a lost lease or another epoch, also between two ticks and also if it comes back", async () => {
    for (const change of ["held", "epoch", "none"] as const) {
      const { admission, lease, reason } = await started(verified());
      expect(admission.mayOpenRound()).toBe(true);
      if (change === "held") lease.held = false;
      else lease.epoch = change === "epoch" ? 6n : null;
      expect(admission.mayOpenRound()).toBe(false);
      lease.held = true;
      lease.epoch = 5n;
      await pass(2_000);
      expect([change, reason()]).toEqual([change, "authority-changed"]);
    }
  });

  it("started without a lease: never", async () => {
    const records = verified();
    const { admission, lease } = make(records);
    lease.epoch = null;
    admission.start();
    lease.epoch = 5n;
    await pass(3_000);
    expect([admission.mayOpenRound(), records.reads]).toEqual([false, 0]);
  });

  it("stop(): for good, also for an answer that is still to come", async () => {
    const records = verified();
    let release = () => {};
    records.gate = new Promise((r) => (release = r));
    const { admission, events, reason } = await started(records);
    admission.stop();
    release();
    await pass(2_000);
    expect([reason(), records.reads]).toEqual(["stopped", 1]);
    expect(events.at(-1)).toEqual({ type: "stop", reason: "stopped" });
  });
});

describe("settled() and the listeners", () => {
  it("true once a round may open; false once none ever will", async () => {
    const records = new Scripted();
    const { admission } = await started(records);
    const seen: boolean[] = [];
    void admission.settled().then((v) => seen.push(v));
    await pass(3_000);
    records.failing = pgError("57P01");
    await pass(2_000);
    expect(seen).toEqual([]); // waits through passing states
    records.failing = null;
    records.full = [run(1)];
    records.incremental = [run(2)];
    await pass(1_100);
    expect(seen).toEqual([true]);
    for (const end of ["discrepancy", "lease", "stop"] as const) {
      const other = new Scripted();
      const made = await started(other);
      const answer = made.admission.settled();
      if (end === "discrepancy") other.open = true;
      if (end === "lease") made.lease.held = false;
      if (end === "stop") made.admission.stop();
      await pass(1_100);
      expect([end, await answer]).toEqual([end, false]);
    }
  });

  it("a listener that throws ends nothing; one that left is not told", async () => {
    const records = verified();
    const { admission } = make(records);
    admission.subscribe(() => {
      throw new Error("listener");
    });
    let told = 0;
    admission.subscribe(() => (told += 1))();
    admission.start();
    await pass(2_000);
    expect([admission.mayOpenRound(), told]).toEqual([true, 0]);
  });
});

// ── verification-records.ts on a scripted pool ─────────────────────────────────────────────────────

type Row = Record<string, unknown>;
function pool(...answers: (Row[] | Error)[]) {
  const sent: [string, unknown[]][] = [];
  return {
    sent,
    query: (async (text: string, values: unknown[] = []) => {
      sent.push([text, values]);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("unexpected query");
      if (answer instanceof Error) throw answer;
      return { rows: answer };
    }) as never,
  };
}
const CHAIN = "ab".repeat(32);

describe("the verifier's records", () => {
  it("epoch, basis and beginning: exact values, or a failure", async () => {
    const p = pool(
      [{ epoch: "7" }],
      [{ since_us: "1800000000000001" }],
      [{ position: "9007199254740993", transactions: "12", chain: CHAIN }],
      [],
      [],
      [{ id: "31" }],
    );
    const r = new PgVerificationRecorder(p, "i-1");
    expect(await r.epoch()).toBe(7n);
    expect(await r.basis()).toEqual({
      economySinceUs: 1_800_000_000_000_001n,
      trusted: { position: "9007199254740993", transactions: "12", chain: CHAIN },
    });
    expect(await r.basis()).toEqual({ economySinceUs: null, trusted: null });
    expect(await r.begin("full", 7n)).toBe("31");
    expect(p.sent.at(-1)).toEqual([SQL.begin, ["i-1", "full", "7"]]);
  });

  it("a trusted position that cannot be read is a failure, never 'none'", async () => {
    for (const bad of [
      { position: null, transactions: "1", chain: CHAIN },
      { position: "1", transactions: "-1", chain: CHAIN },
      { position: "1", transactions: "1", chain: "x" },
    ]) {
      const r = new PgVerificationRecorder(pool([{ since_us: "1" }], [bad]));
      await expect(r.basis()).rejects.toMatchObject({ code: "records-malformed" });
    }
    for (const rows of [[], [{ epoch: 7 }], [{ epoch: "7" }, { epoch: "8" }]]) {
      await expect(new PgVerificationRecorder(pool(rows)).epoch()).rejects.toMatchObject({
        code: "records-malformed",
      });
    }
    await expect(new PgVerificationRecorder(pool([])).begin("full", 1n)).rejects.toThrow();
  });

  it("two starts are two instances", () => {
    const [a, b] = [new PgVerificationRecorder(pool()), new PgVerificationRecorder(pool())];
    expect(a.instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.instance).not.toBe(b.instance);
  });

  const results: [RunResult, unknown[]][] = [
    [
      { outcome: "consistent", position: "3", transactions: "3", chain: CHAIN },
      ["5", "consistent", "3", "3", CHAIN, null, null, null],
    ],
    [
      { outcome: "incomplete", reason: "57014" },
      ["5", "incomplete", null, null, null, null, null, "57014"],
    ],
    [
      {
        outcome: "discrepancy",
        fingerprint: CHAIN,
        findings: [{ code: "digest-mismatch", currency: null, count: 2n, samples: [4n, 5n] }],
      },
      [
        "5",
        "discrepancy",
        null,
        null,
        null,
        CHAIN,
        '[{"code":"digest-mismatch","currency":null,"count":"2","samples":["4","5"]}]',
        null,
      ],
    ],
  ];
  it.each(results)("an end is one INSERT of exactly its fields (%#)", async (result, values) => {
    const p = pool([]);
    await new PgVerificationRecorder(p).finish("5", result);
    expect(p.sent).toEqual([[SQL.finish, values]]);
  });

  it("written twice: resolved only if exactly this result is on record; any other failure is one", async () => {
    const [result, values] = results[0]!;
    const same = pool(pgError("23505"), [{}]);
    await new PgVerificationRecorder(same).finish("5", result);
    expect(same.sent[1]).toEqual([SQL.recorded, values]);
    for (const p of [pool(pgError("23505"), []), pool(pgError("AQ051")), pool(pgError("08006"))]) {
      await expect(new PgVerificationRecorder(p).finish("5", result)).rejects.toThrow();
    }
  });
});

describe("the Authority's read", () => {
  const row = (kind: string, over: Row = {}): Row => ({
    kind,
    open: false,
    run: "3",
    instance: "a",
    age_ms: "1500",
    outcome: "consistent",
    ...over,
  });
  const none = (kind: string) =>
    row(kind, { run: null, instance: null, age_ms: null, outcome: null });

  it("one query for one epoch; runs newest first", async () => {
    const p = pool([
      row("full"),
      row("incremental", { run: "10", outcome: null }),
      row("incremental", { run: "9" }),
    ]);
    expect(await readAdmissionRecords(p, 5n)).toEqual({
      discrepancyOpen: false,
      full: [{ run: "3", instance: "a", ageMs: 1_500, outcome: "consistent" }],
      incremental: [
        { run: "10", instance: "a", ageMs: 1_500, outcome: null },
        { run: "9", instance: "a", ageMs: 1_500, outcome: "consistent" },
      ],
    });
    expect(p.sent).toEqual([[SQL.admission, ["5"]]]);
    expect(await readAdmissionRecords(pool([none("full"), none("incremental")]), 5n)).toEqual({
      discrepancyOpen: false,
      full: [],
      incremental: [],
    });
  });

  it.each<[string, Row[]]>([
    ["no rows", []],
    ["one kind only", [row("full")]],
    ["no answer about discrepancies", [row("full", { open: null }), row("incremental")]],
    ["two answers about them", [row("full"), row("incremental", { open: true })]],
    ["a negative age", [row("full", { age_ms: "-1" }), row("incremental")]],
    ["no age", [row("full", { age_ms: null }), row("incremental")]],
    ["an age as a number", [row("full", { age_ms: 5 }), row("incremental")]],
    ["an unknown outcome", [row("full", { outcome: "fine" }), row("incremental")]],
    ["no instance", [row("full", { instance: null }), row("incremental")]],
    ["the wrong order", [row("full"), row("full", { run: "4" }), row("incremental")]],
    ["the same run twice", [row("full"), row("full"), row("incremental")]],
    [
      "three runs",
      [row("full", { run: "9" }), row("full", { run: "8" }), row("full"), row("incremental")],
    ],
  ])("malformed: %s → a failure", async (_n, rows) => {
    await expect(readAdmissionRecords(pool(rows), 5n)).rejects.toMatchObject({
      code: "records-malformed",
    });
  });
});

describe("the owner's side", () => {
  const good = { result: "4", fingerprint: CHAIN, cleanRun: "9", approval: "OWNER-2026-001" };
  it("clears one named record, or says why not; other failures reject", async () => {
    const p = pool([{ id: "1" }]);
    expect(await clearDiscrepancy(p, good)).toEqual({ status: "cleared", clearance: "1" });
    expect(p.sent).toEqual([[SQL.clear, ["4", CHAIN, "9", "OWNER-2026-001"]]]);
    const refused = async (error: string) => clearDiscrepancy(pool(pgError(error)), good);
    expect(await refused("AQ052")).toEqual({ status: "refused", reason: "rule" });
    expect(await refused("23505")).toEqual({ status: "refused", reason: "already-cleared" });
    await expect(refused("42501")).rejects.toMatchObject({ code: "42501" });
  });

  it("nothing is sent for a name that is not exact: no list, no wildcard, no missing approval", async () => {
    for (const patch of [
      { result: "0" },
      { result: "4,5" },
      { result: "%" },
      { result: "" },
      { fingerprint: "ab" },
      { fingerprint: CHAIN.toUpperCase() },
      { cleanRun: "latest" },
      { approval: "" },
      { approval: "ok" },
      { approval: "two words" },
    ]) {
      const p = pool();
      expect(await clearDiscrepancy(p, { ...good, ...patch })).toEqual({
        status: "refused",
        reason: "invalid",
      });
      expect(p.sent).toEqual([]);
    }
  });

  it("lists every open one and the newest full result", async () => {
    const findings = [{ code: "digest-mismatch" }];
    const p = pool(
      [{ result: "4", fingerprint: CHAIN, imported: "77", recorded_at: "t", findings }],
      [{ run: "9", outcome: "consistent", began_at: "t2" }],
    );
    expect(await openDiscrepancies(p)).toEqual({
      open: [{ result: "4", fingerprint: CHAIN, importedFrom: "77", recordedAt: "t", findings }],
      newestFull: { run: "9", outcome: "consistent", beganAt: "t2" },
    });
    expect(await openDiscrepancies(pool([], []))).toEqual({ open: [], newestFull: null });
  });
});

describe("the statements", () => {
  it("three INSERTs, each into its own table and never of a stamped column; all others only read", () => {
    const writes = Object.entries(SQL).filter(([, q]) =>
      /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/.test(q),
    );
    expect(writes.map(([k]) => k).sort()).toEqual(["begin", "clear", "finish"]);
    for (const [, q] of writes) {
      expect(q).toMatch(/^INSERT INTO verification_(runs|results|clearances)\s/);
      expect(q).not.toMatch(
        /\b(began_at|recorded_at|cleared_at|db_login|legacy_record|ON CONFLICT)\b/,
      );
    }
    for (const q of Object.values(SQL)) expect(q).not.toMatch(/audit_log|ledger_transactions|;/);
  });
});
