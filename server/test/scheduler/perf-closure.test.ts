// P8-4 PERF closure (TEST ONLY; PLAY MONEY ONLY; offline only).
//
// 1. EventLog.since() O(returned) — same result as the former O(retained) filter for every
//    capacity / fill / argument combination below (exhaustive on small rings).
// 2. The full-run latency histogram (lag-guard.ts) and the lag guard's full-run tick-lag figures.
// 3. GATE-1(b) catch-up equivalence (docs/09 §52.3 (b)) through the REAL worker and the COMPILED
//    driver (perf-probe.cjs): forced stalls of 2, 5, 60 and 239 ticks across round openings, round
//    ends, the admission tick, the betting close / dive start, terminal exits, boosts, the bonus and
//    the chests, and a dense run made only of stalls; after every catch-up the live snapshot equals
//    the reference model at that tick, and the whole event log and digest equal the every-tick
//    record (and the pinned vector digests). A stall one tick past a hard deadline fails closed.
//    LG-1: every stall with lag > 250 ms raises exactly the expected alert / suspension.
// 4. Post-halt performance diagnostics: refused (`not-halted`) while running and while a release
//    is pending; afterwards every catch-up is counted and exactly the rounds that ended are timed.
// 5. GATE-1(e) gate sensitivity (docs/09 §52.3 (e)): one-place defects seeded into a copy of the
//    compiled live path (one snapshot field, one event field, a one-ulp multiplier change as
//    control S1), each next to a rehashed manifest (the position of an attacker who rewrote the
//    build AND its manifest, so the live path runs): the live-record gate detects every one; the
//    unpatched rehashed control passes.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as protocol from "../../src/authority/protocol";
import { createNodeFairnessCrypto } from "../../src/fairness/crypto-node";
import { EventLog } from "../../src/scheduler/events";
import {
  HISTOGRAM_BUCKETS,
  LAG_SAMPLE_CAPACITY,
  LagGuard,
  LatencyHistogram,
  histogramBucketBoundsUs,
} from "../../src/scheduler/lag-guard";
import { buildServer, writeRehashedManifest } from "../helpers/engine-build";

const PERF_PROBE = fileURLToPath(new URL("./perf-probe.cjs", import.meta.url));
const SCHED_PROBE = fileURLToPath(new URL("./scheduler-probe.cjs", import.meta.url));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Report = any;

/** The pinned vector event-log digests (scheduler-worker.test.ts PINNED_DIGEST). */
const PINNED_DIGEST: Record<string, string> = {
  A: "0218d4a2d6fb756bf6ed6083961e8d889b0cefa3f7f1fa0810f212c50180dc38",
  B: "816b34082f68ba57bdd5c4440961c1b9b7a996e00d1b718e2978f9c4d9d6305d",
};

let tmp = "";
let dist = "";
const expectedFile: Record<string, string> = {};

const run = (probePath: string, buildDir: string, ...args: string[]): Report => {
  const r = spawnSync(process.execPath, [probePath, buildDir, ...args], {
    encoding: "utf8",
    timeout: 240_000,
  });
  const report = JSON.parse(r.stdout);
  expect(report.fatal, r.stdout.slice(0, 2000)).toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  expect(r.stderr).toBe("");
  expect(report.counters).toEqual({ mathRandom: 0, browser: {}, console: 0, unhandled: 0 });
  return report;
};
const perf = (buildDir: string, ...args: string[]) => run(PERF_PROBE, buildDir, ...args);
const sched = (buildDir: string, ...args: string[]) => run(SCHED_PROBE, buildDir, ...args);

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aquadive-p8-4-perf-"));
  dist = buildServer(tmp);
  // The expected record of each vector chain, from the accepted `facts` / `samples` probes.
  for (const salt of ["A", "B"]) {
    const facts = sched(dist, "facts", salt);
    const samples = sched(dist, "samples", salt);
    expect(samples.chainId).toBe(facts.chainId);
    const file = join(tmp, `expected-${salt}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        chainId: facts.chainId,
        facts: facts.facts,
        multipliers: samples.rounds.map((r: Report) => r.multipliers),
      }),
    );
    expectedFile[salt] = file;
  }
}, 420_000);

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// ---- 1. EventLog.since() --------------------------------------------------------------------

describe("EventLog.since() is O(returned) and returns exactly what the former filter returned", () => {
  const hash = createNodeFairnessCrypto().hash;
  /** The former implementation, over an independent copy of everything appended. */
  const formerSince = (all: readonly { seq: number }[], capacity: number, after: unknown) =>
    all.slice(Math.max(0, all.length - capacity)).filter((e) => e.seq > (after as number));

  it("every capacity / fill / argument (incl. NaN, ±Infinity, −0, fractions, out of range)", () => {
    let comparisons = 0;
    const failures: string[] = [];
    for (const capacity of [16, 17, 64]) {
      const log = new EventLog(hash, capacity);
      const all: { seq: number }[] = [];
      for (let fill = 0; fill <= 3 * capacity + 2; fill++) {
        if (fill > 0) all.push(log.append(fill, "round.dive", 1, {}));
        const total = log.total;
        const args: unknown[] = [NaN, -Infinity, Infinity, -0, -1, 0.5, total + 1, total + 0.5];
        for (let k = -2; k <= total + 2; k++) args.push(k, k + 0.25, k - 0.75);
        for (const a of args) {
          const got = log.since(a as number);
          const want = formerSince(all, capacity, a);
          // The same frozen event objects, in the same order.
          const same =
            Object.isFrozen(got) &&
            got.length === want.length &&
            got.every((e, i) => e === want[i]);
          if (!same) failures.push(`${capacity}/${fill}/${String(a)}`);
          comparisons += 1;
        }
      }
      expect(log.dropped).toBe(Math.max(0, log.total - capacity));
    }
    expect(failures).toEqual([]);
    expect(comparisons).toBeGreaterThan(20_000);
    // Default argument: everything retained.
    const log = new EventLog(hash, 16);
    for (let i = 1; i <= 20; i++) log.append(i, "round.dive", 1, {});
    expect(log.since().map((e) => e.seq)).toEqual(Array.from({ length: 16 }, (_, i) => i + 5));
  });

  it("a read of the newest events no longer scans the whole ring (65,536 retained)", () => {
    const log = new EventLog(hash, 65_536);
    for (let i = 1; i <= 65_600; i++) log.append(i, "round.dive", 1, {});
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) log.since(log.total - 8);
    const perCallUs = Number(process.hrtime.bigint() - t0) / 2000 / 1000;
    expect(log.since(log.total - 8).map((e) => e.seq)).toEqual([
      65_593, 65_594, 65_595, 65_596, 65_597, 65_598, 65_599, 65_600,
    ]);
    // Former: ≈ 400 µs per call on the development machine (outputs/since-profile-base.json).
    expect(perCallUs).toBeLessThan(50);
  });
});

// ---- 2. Full-run latency histogram ------------------------------------------------------------

describe("LatencyHistogram (aquadive.latency-histogram.v1)", () => {
  it("2,801 contiguous buckets: 10 µs to 10 ms, 100 µs to 100 ms, 1 ms to 1 s, overflow", () => {
    expect(HISTOGRAM_BUCKETS).toBe(2801);
    let lower = 0;
    for (let i = 0; i < HISTOGRAM_BUCKETS; i++) {
      const [lo, hi] = histogramBucketBoundsUs(i);
      expect(lo).toBe(lower);
      if (i < HISTOGRAM_BUCKETS - 1) lower = hi!;
      else expect(hi).toBeNull();
    }
    expect(histogramBucketBoundsUs(999)).toEqual([9990, 10_000]);
    expect(histogramBucketBoundsUs(1000)).toEqual([10_000, 10_100]);
    expect(histogramBucketBoundsUs(1899)).toEqual([99_900, 100_000]);
    expect(histogramBucketBoundsUs(2799)).toEqual([999_000, 1_000_000]);
    expect(() => histogramBucketBoundsUs(2801)).toThrow("invalid-argument: invalid-bucket");
  });

  it("edges land in the right bucket; percentiles are conservative upper bounds", () => {
    const h = new LatencyHistogram();
    for (const ns of [0n, 9_999n, 10_000n, 9_999_999n, 10_000_000n, 999_999_999n, 1_000_000_000n]) {
      h.record(ns);
    }
    expect(h.buckets()).toEqual([
      [0, 10, 2],
      [10, 20, 1],
      [9990, 10_000, 1],
      [10_000, 10_100, 1],
      [999_000, 1_000_000, 1],
      [1_000_000, null, 1],
    ]);
    const s = h.summary();
    expect(s).toMatchObject({ count: 7, minNs: 0, maxNs: 1_000_000_000, invalid: 0 });
    expect(s.p999Us).toBe(1_000_000); // overflow bucket: the exact max, rounded up to whole µs
    // Random samples: every reported percentile is ≥ the true nearest-rank value and within one
    // bucket width of it.
    let seed = 99;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const g = new LatencyHistogram();
    const xs: number[] = [];
    for (let i = 0; i < 50_000; i++) {
      const ns = Math.floor(rnd() ** 3 * 200_000_000); // 0 … 200 ms, skewed low
      xs.push(ns);
      g.record(ns);
    }
    xs.sort((a, b) => a - b);
    const sum = g.summary();
    expect(sum.sumNs).toBe(xs.reduce((a, b) => a + b, 0));
    for (const [p, key] of [
      [0.5, "p50Us"],
      [0.95, "p95Us"],
      [0.99, "p99Us"],
      [0.999, "p999Us"],
    ] as const) {
      const trueUs = xs[Math.ceil(p * xs.length) - 1]! / 1000;
      const reported = sum[key]!;
      expect(reported).toBeGreaterThan(trueUs);
      const width = trueUs < 10_000 ? 10 : trueUs < 100_000 ? 100 : 1000;
      expect(reported - trueUs).toBeLessThanOrEqual(width);
    }
    expect(g.buckets().reduce((a, b) => a + b[2], 0)).toBe(50_000);
  });

  it("never throws: invalid values are only counted; outputs are frozen", () => {
    const h = new LatencyHistogram();
    for (const v of [-1n, -1, 1.5, NaN, "5", null, undefined, {}]) h.record(v);
    h.record(2n ** 70n); // saturates at 2^53 − 1 ns (overflow bucket)
    const s = h.summary();
    expect(s.invalid).toBe(8);
    expect(s.count).toBe(1);
    expect(s.maxNs).toBe(Number.MAX_SAFE_INTEGER);
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(h.buckets())).toBe(true);
    expect(Object.isFrozen(h.buckets()[0])).toBe(true);
    expect(new LatencyHistogram().summary()).toEqual({
      count: 0,
      minNs: null,
      maxNs: null,
      sumNs: 0,
      p50Us: null,
      p95Us: null,
      p99Us: null,
      p999Us: null,
      invalid: 0,
    });
  });

  it("the lag guard's histogram covers EVERY sample (the ring keeps the last 4,096)", () => {
    const g = new LagGuard();
    const n = 3 * LAG_SAMPLE_CAPACITY + 17;
    // The first 100 samples are 300 ms (breaches), the rest 1 ms: the ring forgets the breaches,
    // the full-run histogram does not.
    for (let i = 0; i < n; i++) g.sample(i < 100 ? 300_000_000n : 1_000_000n);
    const st = g.stats();
    expect(st.samples).toBe(n);
    expect(st.retained).toBe(LAG_SAMPLE_CAPACITY);
    expect(st.p99Ns).toBe(1_000_000);
    const h = g.histogramSummary();
    expect(h.count).toBe(n);
    expect(h.maxNs).toBe(300_000_000);
    expect(h.p99Us).toBe(1010); // 100 / 12,305 < 1 %: still 1 ms (upper bound of [1000, 1010))
    expect(h.p999Us).toBe(301_000);
    expect(g.histogramBuckets()).toEqual([
      [1000, 1010, n - 100],
      [300_000, 301_000, 100],
    ]);
    expect(st.breaches).toBe(100);
  });
});

// ---- 3. GATE-1(b) catch-up equivalence --------------------------------------------------------

describe("GATE-1(b): forced stalls and catch-up equal the every-tick record (real worker)", () => {
  it.each([
    ["A", "every"],
    ["B", "every"],
    ["A", "edges"],
    ["B", "edges"],
    ["A", "dense"],
    ["B", "dense"],
  ])(
    "salt %s, %s: snapshot after every catch-up = reference; log and digest = record",
    (salt, variant) => {
      const r = perf(dist, "stall", salt, expectedFile[salt]!, variant);
      expect(r.refused).toBeUndefined();
      expect(r.mismatches).toEqual([]);
      expect(r.mismatchTotal).toBe(0);
      expect(r.eventsEqual).toBe(true);
      expect(r.digest).toBe(r.modelDigest);
      expect(r.digest).toBe(PINNED_DIGEST[salt]);
      expect(r.finalTick).toBe(r.modelEnd);
      expect(r.halted).toEqual({
        reason: "chain-exhausted",
        tick: r.modelEnd,
        interruptedRound: null,
      });
      if (variant === "every") {
        expect(r.polls).toBe(r.modelEnd);
        expect(r.stalls.count).toBe(0);
      } else {
        expect(r.polls).toBeLessThan(r.modelEnd);
      }
      if (variant === "edges") {
        // Every length of §52.3 (b), and stalls across openings, ends, exits and the bonus.
        for (const L of ["2", "5", "60", "239"]) expect(r.stalls.byLength[L]).toBeGreaterThan(0);
        for (const why of [
          "open-1+admission-request",
          "admission+betting-close+dive-start",
          "terminal-exit",
          "pre-end(60)",
          "final-end",
        ]) {
          expect(r.stalls.byWhy[why], why).toBeGreaterThan(0);
        }
        expect(Object.keys(r.stalls.byWhy).some((k) => k.startsWith("open/prev-end"))).toBe(true);
        expect(r.stalls.byWhy["open/prev-end(60)"]).toBeGreaterThan(0);
        expect(r.stalls.byWhy["bonus-open"]).toBeGreaterThan(0);
        expect(r.stalls.byWhy["chests"]).toBeGreaterThan(0);
        expect(r.stalls.maxL).toBe(239);
      }
      if (variant === "dense") {
        expect(r.stalls.count).toBeGreaterThan(200);
        expect(r.stalls.maxL).toBe(60);
      }
      // LG-1 through the compiled driver: one alert per stall with lag > 250 ms (L ≥ 17), with
      // the expected public range; nothing else. Diagnostics count every catch-up.
      expect(r.lagAlerts).toEqual(r.expectedAlerts);
      expect(r.lagStats.breaches).toBe(r.expectedAlerts.length);
      expect(r.diagnostics.lag.count).toBe(r.polls);
      expect(r.diagnostics.lagBucketSum).toBe(r.polls);
      expect(r.diagnostics.lagGuard.alerts).toBe(r.expectedAlerts.length);
      expect(r.diagnostics.prep).toMatchObject({ count: 8, invalid: 0 });
      expect(r.diagnostics.prepExcluded).toBe(0);
    },
    240_000,
  );

  it.each([
    ["A", "release61", "reveal-deadline-missed"],
    ["A", "admission241", "deadline-missed"],
  ])(
    "salt %s, %s: one tick past a hard deadline fails closed; no outcome changed",
    (salt, variant, reason) => {
      const r = perf(dist, "stall-fail", salt, expectedFile[salt]!, variant);
      expect(r.prefixOfModel).toBe(true);
      expect(r.halted).not.toBeNull();
      expect(JSON.stringify(r.haltEvents)).toContain(reason);
    },
    240_000,
  );
});

// ---- 4. Post-halt diagnostics -----------------------------------------------------------------

describe("perfDiagnostics(): only after the halt; times only rounds that ended (SD-9)", () => {
  it.each(["A", "B"])(
    "salt %s, complete run",
    (salt) => {
      const r = perf(dist, "diag", salt, expectedFile[salt]!, "complete");
      expect(r.mismatchTotal).toBe(0);
      expect(r.notHalted.running).toBe(r.modelEnd - 1); // every poll before the halt tick
      expect(r.notHalted.releasePending).toBeGreaterThan(0);
      expect(r.notHalted.other).toEqual([]);
      expect(r.releaseChecked).toBe(true);
      const d = r.diagnostics;
      expect(d.frozen).toBe(true);
      expect(d.keys).toEqual([
        "lag",
        "lagBuckets",
        "prep",
        "prepBuckets",
        "prepExcluded",
        "reveal",
        "revealBuckets",
        "revealFailures",
        "lagGuard",
      ]);
      expect(r.endedRounds).toBe(8);
      expect(d.prep.count).toBe(8);
      expect(d.prepBucketSum).toBe(8);
      expect(d.prepExcluded).toBe(0);
      expect(d.reveal.count).toBe(8);
      expect(d.revealBucketSum).toBe(8);
      expect(d.revealFailures).toBe(0);
      // One sample per poll up to the halt; the release polls after it take no sample.
      expect(d.lag.count).toBe(r.modelEnd);
      expect(r.polls).toBe(r.modelEnd + 60);
      expect(d.lag.maxNs).toBeLessThanOrEqual(16_666_667); // one tick per poll
      expect(d.lagGuard).toEqual({
        thresholdMs: 250,
        breaches: 0,
        alerts: 0,
        alertsDropped: 0,
        alertFailures: 0,
      });
    },
    240_000,
  );

  it("owner stop in round 3: the interrupted and the prepared next round are never timed", () => {
    const r = perf(dist, "diag", "A", expectedFile.A!, "stop");
    expect(r.stopped).toMatchObject({ state: "halted" });
    expect(r.interrupted).toBe(3);
    expect(r.endedRounds).toBe(2);
    expect(r.diagnostics.prep.count).toBe(2);
    expect(r.diagnostics.prepExcluded).toBeGreaterThanOrEqual(1);
    expect(r.diagnostics.prep.count + r.diagnostics.prepExcluded).toBeLessThanOrEqual(4);
    expect(r.mismatchTotal).toBe(0);
  }, 240_000);
});

// ---- 5. GATE-1(e) gate sensitivity ------------------------------------------------------------

describe("GATE-1(e): seeded one-place defects in the compiled live path are each detected", () => {
  /** A copy of the build with anchor replacements (each anchor exactly once), manifest rehashed. */
  const patchedBuild = (name: string, patches: readonly [string, string, string][]): string => {
    const copy = join(tmp, name, "dist");
    cpSync(dist, copy, { recursive: true });
    writeFileSync(join(tmp, name, "package.json"), '{ "type": "commonjs" }\n');
    for (const [file, anchor, replacement] of patches) {
      const path = join(copy, ...file.split("/"));
      const code = readFileSync(path, "utf8");
      expect(code.split(anchor).length - 1, `${file}: ${anchor}`).toBe(1);
      writeFileSync(path, code.replace(anchor, replacement));
    }
    writeRehashedManifest(copy);
    return copy;
  };
  const CORE = "server/src/scheduler/core.js";
  const DEFECTS: Record<string, [string, string, string][]> = {
    // E1 — one EVENT field: round 3's round.betting closesAtTick + 1.
    "event-field": [
      [
        CORE,
        "closesAtTick: a.openedAt + fact.closesAt,\n",
        "closesAtTick: a.openedAt + fact.closesAt + (n === 3 ? 1 : 0),\n",
      ],
    ],
    // S2 — one SNAPSHOT field only (no event): round 2's phaseEndsAtTick + 1 while betting.
    "snapshot-field": [
      [
        CORE,
        "phaseEndsAtTick: v.phaseEndsAtTick === null ? null : a.openedAt + v.phaseEndsAtTick,",
        'phaseEndsAtTick: v.phaseEndsAtTick === null ? null : a.openedAt + v.phaseEndsAtTick + (a.round === 2 && v.phase === "betting" ? 1 : 0),',
      ],
    ],
    // S1 (control) — the public multiplier of ONE tick (round 1, dive boundary 5) moved by one ulp.
    "multiplier-ulp": [
      [
        CORE,
        "multiplier: v.multiplier,",
        "multiplier: a.round === 1 && this.#cursor === a.openedAt + 305\n" +
          "                    ? ((f) => ((new BigUint64Array(f.buffer)[0] += 1n), f[0]))(new Float64Array([v.multiplier]))\n" +
          "                    : v.multiplier,",
      ],
    ],
  };
  /** The live-record gate's verdict: any snapshot, decision or event-log difference. */
  const detected = (r: Report) =>
    r.mismatchTotal > 0 || r.eventsEqual !== true || r.digest !== r.modelDigest;

  it("control: an unpatched copy with a rehashed manifest passes the live-record gate", () => {
    const copy = patchedBuild("control", []);
    const r = sched(copy, "record", "A", expectedFile.A!);
    expect(r.mismatchTotal).toBe(0);
    expect(r.eventsEqual).toBe(true);
    expect(r.digest).toBe(PINNED_DIGEST.A);
  }, 240_000);

  it.each(Object.keys(DEFECTS))(
    "%s: detected by the live-record gate",
    (name) => {
      const copy = patchedBuild(name, DEFECTS[name]!);
      const r = sched(copy, "record", "A", expectedFile.A!);
      expect(detected(r), name).toBe(true);
      const first = r.mismatches[0];
      if (name === "event-field") {
        // An event-only field: the snapshot is unaffected; the event log and its digest differ.
        expect(r.mismatchTotal).toBe(0);
        expect(r.eventsEqual).toBe(false);
        expect(r.digest).not.toBe(r.modelDigest);
        expect(r.digest).not.toBe(PINNED_DIGEST.A);
      } else {
        // Snapshot-only defects never reach the event log: the snapshot comparison catches them.
        expect(r.eventsEqual).toBe(true);
        expect(r.digest).toBe(PINNED_DIGEST.A);
      }
      if (name === "snapshot-field") {
        expect(first.got.round.number).toBe(2);
        expect(first.got.round.phaseEndsAtTick - first.want.round.phaseEndsAtTick).toBe(1);
      }
      if (name === "multiplier-ulp") {
        expect(r.mismatchTotal).toBe(1);
        expect(first.got.round.number).toBe(1);
        expect(first.got.round.multiplier).not.toBe(first.want.round.multiplier);
        const a = new Float64Array([first.got.round.multiplier, first.want.round.multiplier]);
        const b = new BigUint64Array(a.buffer);
        expect(b[0]! - b[1]!).toBe(1n);
      }
      // The catch-up gate (every tick) detects it too.
      const s = perf(copy, "stall", "A", expectedFile.A!, "every");
      expect(detected(s), `${name} stall/every`).toBe(true);
    },
    240_000,
  );
});

// ---- 6. IPC v3 `diagnostics` contract (protocol.ts, pure) --------------------------------------

describe("IPC v3: the `diagnostics` command and its strictly validated, bounded reply", () => {
  const enc = (o: object) => new TextEncoder().encode(JSON.stringify(o));
  const summaryOf = (n: number) => ({
    count: n,
    minNs: n === 0 ? null : 1,
    maxNs: n === 0 ? null : 2,
    sumNs: n * 2,
    p50Us: n === 0 ? null : 10,
    p95Us: n === 0 ? null : 10,
    p99Us: n === 0 ? null : 10,
    p999Us: n === 0 ? null : 10,
    invalid: 0,
  });
  const summary = {
    state: "halted",
    tick: 100,
    lag: summaryOf(5),
    prep: summaryOf(0),
    prepExcluded: 1,
    reveal: summaryOf(0),
    revealFailures: 0,
    loop: summaryOf(3),
    lagGuard: { thresholdMs: 250, breaches: 0, alerts: 0, alertsDropped: 0, alertFailures: 0 },
    process: Object.fromEntries(
      protocol.PROCESS_KEYS.map((k) => [k, k === "eluUtilization" ? 0.25 : 7]),
    ),
  };
  const reply = (result: object, v = 4) =>
    protocol.parseReply(enc({ v, type: "result", re: 1, result }), "diagnostics");

  it("version 3; the command takes exactly one known section", () => {
    expect(protocol.AUTHORITY_PROTOCOL_VERSION).toBe(4); // OD-18.10: v4 (drain)
    expect(protocol.ARGUMENT_KEYS.diagnostics).toEqual(["section"]);
    for (const section of protocol.DIAGNOSTICS_SECTIONS) {
      expect(protocol.parseCommand(enc({ v: 4, id: 4, op: "diagnostics", section }))).toEqual({
        ok: true,
        command: { id: 4, op: "diagnostics", section },
      });
    }
    for (const bad of [
      { v: 4, id: 4, op: "diagnostics" },
      { v: 4, id: 4, op: "diagnostics", section: "all" },
      { v: 4, id: 4, op: "diagnostics", section: null },
      { v: 4, id: 4, op: "diagnostics", section: "lag", round: 1 },
    ]) {
      expect(protocol.parseCommand(enc(bad))).toEqual({
        ok: false,
        id: 4,
        code: "invalid-arguments",
      });
    }
    expect(() =>
      protocol.parseCommand(enc({ v: 2, id: 4, op: "diagnostics", section: "lag" })),
    ).toThrow("frame-invalid-version");
    expect(protocol.REJECTION_CODES).toContain("not-halted");
  });

  it("a worst-case histogram section (all 2,801 buckets, maximal counts) fits one reply", () => {
    const buckets = Array.from({ length: protocol.HISTOGRAM_MAX_BUCKETS }, (_, i) => [
      i < 2800 ? 1_000_000_000 + i : 9_007_199_254_740_000,
      i < 2800 ? 1_000_000_001 + i : null,
      Number.MAX_SAFE_INTEGER,
    ]);
    const frame = protocol.encodeResult(1, "diagnostics", {
      section: "lag",
      data: { layout: protocol.HISTOGRAM_LAYOUT, buckets },
    });
    expect(frame).not.toBeNull();
    expect(frame!.length).toBeLessThan(protocol.MAX_REPLY_BYTES);
  });

  it("strict reply shapes: valid summary / histogram accepted, anything else is a frame error", () => {
    expect(reply({ section: "summary", data: summary })).toMatchObject({ type: "result" });
    const hist = {
      layout: protocol.HISTOGRAM_LAYOUT,
      buckets: [
        [0, 10, 3],
        [1_000_000, null, 1],
      ],
    };
    expect(reply({ section: "lag", data: hist })).toMatchObject({ type: "result" });
    expect(() => reply({ section: "summary", data: summary }, 2)).toThrow("frame-invalid-version");
    const invalid: object[] = [
      { section: "summary", data: { ...summary, state: "running" } },
      { section: "summary", data: { ...summary, round: 3 } },
      { section: "summary", data: { ...summary, lag: { ...summaryOf(5), p99Us: null } } },
      { section: "summary", data: { ...summary, prep: { ...summaryOf(0), minNs: 1 } } },
      { section: "summary", data: { ...summary, process: { ...summary.process, rssBytes: -1 } } },
      { section: "summary", data: { ...summary, lagGuard: { ...summary.lagGuard, seed: "00" } } },
      { section: "lag", data: { ...hist, layout: "v0" } },
      {
        section: "lag",
        data: {
          ...hist,
          buckets: [
            [10, 20, 1],
            [0, 10, 1],
          ],
        },
      }, // not ascending
      { section: "lag", data: { ...hist, buckets: [[0, 10, 0]] } }, // empty bucket listed
      { section: "lag", data: { ...hist, buckets: [[10, 5, 1]] } },
      { section: "lag", data: { ...hist, buckets: [[0, 10, 1, "x"]] } },
      { section: "other", data: hist },
      { section: "lag", data: hist, extra: 1 },
    ];
    for (const result of invalid) {
      expect(() => reply(result), JSON.stringify(result).slice(0, 120)).toThrow(
        "frame-invalid-reply",
      );
    }
  });
});
