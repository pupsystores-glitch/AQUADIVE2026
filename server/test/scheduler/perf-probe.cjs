// Compiled-runtime probe of the P8-4 PERF closure (GATE-1(b) catch-up equivalence, post-halt
// performance diagnostics). TEST ONLY; run by perf-closure.test.ts in a fresh Node process (one
// scheduler per process, by design):
//
//   node perf-probe.cjs <server build dir> <scenario> <A|B> [expected-record file] [variant]
//
// Scenarios (the public vector chain A / B through the REAL preparation worker and the COMPILED
// driver on a SimulatedClock; the harness waits, clock frozen, for every outstanding worker
// request after each poll, so the timeline is deterministic):
//
//   stall <A|B> <file> <every|edges|dense>
//        GATE-1(b). Polls at chosen ticks only: `every` = every tick (control); `edges` = forced
//        stalls of 2, 5, 60 and 239 ticks placed across round openings, round ends, the admission
//        tick, the betting close / dive start, terminal exits, boosts, the bonus and the chests;
//        `dense` = the whole run as stalls of 1 … 60 ticks (seeded). After EVERY catch-up the
//        live snapshot is compared with the reference model's snapshot at that tick (dive
//        multipliers from the precomputed scripts); at the halt the whole event log and its
//        digest are compared with the model (= the every-tick record). A stall plan is refused
//        if it would cross a hard deadline (admission S + 240, reveal release E + 60): those are
//        designed fail-closed halts (`stall-fail`), not equivalence cases. Also reports each
//        stall's expected LG-1 breach (lag > 250 ms ⇔ L ≥ 17) and the alerts actually recorded.
//   stall-fail <A|B> <file> <release61|admission241>
//        a stall one tick past a hard deadline: must halt (fail closed) with no outcome changed
//        (the event log up to the halt is a prefix of the model's).
//   diag <A|B> <file> <complete|stop>
//        post-halt diagnostics: `perfDiagnostics()` throws `not-halted` while running AND while a
//        release is pending after the graceful halt; afterwards it counts every catch-up and times
//        exactly the rounds that ENDED (`stop`: an owner stop in round 3's dive → the interrupted
//        round and the prepared next round are excluded, never timed).
//
// Math.random and browser globals throw in this thread and are counted; console output counted.
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const out = path.resolve(process.argv[2]);
const scenario = process.argv[3];
const salt = process.argv[4];
const file = process.argv[5];
const variant = process.argv[6];

const counters = { mathRandom: 0, browser: {}, console: 0, unhandled: 0 };
process.on("unhandledRejection", () => {
  counters.unhandled += 1;
});
Math.random = function poisonedRandom() {
  counters.mathRandom += 1;
  throw new Error("Math.random called");
};
for (const name of ["window", "document", "self", "navigator", "localStorage", "fetch"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get() {
      counters.browser[name] = (counters.browser[name] ?? 0) + 1;
      throw new Error(`${name} accessed`);
    },
  });
}
for (const m of ["log", "info", "warn", "error", "debug", "trace"]) {
  console[m] = () => {
    counters.console += 1;
  };
}
const emit = (report) => {
  report.counters = counters;
  process.stdout.write(JSON.stringify(report));
};
const errorOf = (e) => ({ name: e && e.name, code: e && e.code, message: e && e.message });
const turn = () => new Promise((r) => setImmediate(r));
const load = (rel) => require(path.join(out, rel));
const ref = require(path.join(__dirname, "reference-model.cjs"));

const main = async () => {
  const { SimulatedClock, tickInstantNs } = load("server/src/scheduler/clock.js");
  const { PrepWorkerRoundSource } = load("server/src/scheduler/source.js");
  const { GlobalRoundScheduler } = load("server/src/scheduler/scheduler.js");
  const expected = JSON.parse(fs.readFileSync(file, "utf8"));
  const facts = expected.facts;
  const model = ref.referenceLog(expected.chainId, facts.length, facts);
  const multipliersOf = (n) => expected.multipliers[n - 1];

  const source = await PrepWorkerRoundSource.start({
    mode: "test",
    chain: "public-test-vectors",
    vectorSalt: salt,
  });
  const clock = new SimulatedClock(5_000_000_000n);
  const s = GlobalRoundScheduler.create({ clock, source, eventCapacity: 4096 });
  const epoch = clock.nowNs();
  const T = (k) => tickInstantNs(epoch, k);
  const awaitDelivery = async (limitMs = 30_000) => {
    const t0 = Date.now();
    while (
      (s.residency().next === "requested" && s.state !== "halted") ||
      s.revealResidency() === "requested"
    ) {
      if (Date.now() - t0 > limitMs) throw new Error("delivery timeout");
      await turn();
    }
  };

  // The model's snapshot at tick t (events applied in order; ticks increase).
  const red = ref.snapshotReducer();
  let mi = 0;
  const wantAt = (t) => {
    while (mi < model.events.length && model.events[mi].tick <= t) red.apply(model.events[mi++]);
    const want = red.at(t);
    const r = want.round;
    if (r !== null && r.multiplier === "live") {
      r.multiplier = multipliersOf(r.number)[t - r.openedAtTick - 300];
    }
    return want;
  };
  const mm = { total: 0, firstTick: null, list: [] };
  const bad = (x) => {
    mm.total += 1;
    if (mm.firstTick === null && typeof x.tick === "number") mm.firstTick = x.tick;
    if (mm.list.length < 20) mm.list.push(x);
  };

  // ---- Round geometry (public: opening, exit, bonus, chests, end ticks of the model) ----------
  const geo = facts.map((f, i) => {
    const S = model.opens[i];
    const X = S + f.exitDiveTick;
    const E = S + ref.endOf(f);
    const bonus = f.outcome === "floor" ? X + ref.T.impactToBonus : null;
    const chests = bonus === null ? null : bonus + ref.T.bonusPick;
    return { n: i + 1, S, X, E, bonus, chests, boosts: [...f.boostTicks].sort((a, b) => a - b) };
  });
  const lastEnd = geo[geo.length - 1].E;

  // ---- Stall plans: Map(start tick a → length L): the poll after a is at a + L ------------------
  const plan = new Map();
  let planEnd = -1; // stalls never overlap
  const addStall = (a, L, why) => {
    if (a < planEnd || a < 1 || a + L > lastEnd) return false;
    plan.set(a, { L, why });
    planEnd = a + L;
    return true;
  };
  const geoOf = (t) => geo.find((g) => g.S <= t && t < g.E) ?? null;
  if (scenario === "stall" && variant === "edges") {
    const cycle = [2, 5, 60];
    for (const g of geo) {
      const L0 = cycle[(g.n - 1) % 3];
      if (g.n === 1) addStall(g.S - 1, 239, "open-1+admission-request");
      else addStall(g.S - 1, L0, `open/prev-end(${L0})`);
      addStall(g.S + 70, 239, "admission+betting-close+dive-start");
      if (g.boosts.length > 0) addStall(g.S + g.boosts[0] - 1, 5, "boost");
      addStall(g.X - 1, g.n % 2 === 0 ? 2 : 5, "terminal-exit");
      if (g.bonus !== null) {
        addStall(g.bonus - 1, 60, "bonus-open");
        addStall(g.bonus + 200, 239, "chests");
      }
      addStall(g.E - 62, 60, "pre-end(60)");
    }
    addStall(lastEnd - 2, 2, "final-end");
  } else if (scenario === "stall" && variant === "dense") {
    let seed = 20261201;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    for (let a = 1; a < lastEnd;) {
      const L = 1 + Math.floor(rnd() * 60);
      addStall(a, L, "dense");
      a += L;
    }
  } else if (scenario === "stall-fail" && variant === "release61") {
    addStall(geo[0].E - 1, 61, "release-deadline+1");
  } else if (scenario === "stall-fail" && variant === "admission241") {
    addStall(geo[0].S - 1, 241, "admission-deadline+1");
  } else if (!(scenario === "stall" && variant === "every") && scenario !== "diag") {
    throw new Error(`unknown ${scenario} ${variant}`);
  }
  // Hard-deadline check of the plan (equivalence scenarios only).
  const crossesDeadline = (a, b) =>
    geo.some((g) => (a < g.E && b >= g.E + 60) || (a < g.S && b >= g.S + 240));
  const planViolations = [];
  for (const [a, { L, why }] of plan) {
    if (crossesDeadline(a, a + L)) planViolations.push({ a, L, why });
  }
  if (scenario === "stall" && planViolations.length > 0) {
    await s.close();
    return emit({ refused: "plan-crosses-deadline", planViolations });
  }

  // ---- Drive ----------------------------------------------------------------------------------
  const stallLog = [];
  const notHalted = { running: 0, releasePending: 0, other: [] };
  const tryDiag = (bucket) => {
    try {
      s.perfDiagnostics();
      notHalted.other.push({ bucket, answered: true });
    } catch (e) {
      if (e && e.message === "invalid-state: not-halted") notHalted[bucket] += 1;
      else notHalted.other.push({ bucket, error: errorOf(e) });
    }
  };
  s.start();
  await awaitDelivery();
  const startSnap = s.snapshot();
  if (!isDeepStrictEqual(startSnap, wantAt(0))) bad({ tick: 0, got: startSnap, want: wantAt(0) });
  let t = 0;
  let polls = 0;
  let stopped = null;
  let releaseChecked = false;
  const stopTick = scenario === "diag" && variant === "stop" ? geo[2].S + 300 + 3 : null;
  while (s.state !== "halted" || (scenario === "diag" && s.releasePending)) {
    const st = plan.get(t);
    const next = st === undefined ? t + 1 : t + st.L;
    const before = st === undefined ? null : wantAt(t).lastRound;
    clock.setNs(T(next));
    s.poll();
    polls += 1;
    await awaitDelivery();
    t = next;
    const snap = s.snapshot();
    if (snap.tick !== t && s.state !== "halted") bad({ tick: t, cursor: snap.tick });
    if ((scenario === "stall" || scenario === "diag") && t <= model.end && stopped === null) {
      {
        const want = wantAt(t);
        if (!isDeepStrictEqual(snap, want)) bad({ tick: t, got: snap, want });
        if (st !== undefined) {
          const lagNs = T(t) - T(t - st.L + 1);
          stallLog.push({
            from: t - st.L,
            L: st.L,
            why: st.why,
            breach: lagNs > 250_000_000n,
            lagMs: Number((lagNs + 999_999n) / 1_000_000n),
            suspendedFrom: before + 1,
            suspendedTo: want.lastRound + 1,
          });
        }
      }
    }
    if (scenario === "diag") {
      if (s.state !== "halted") tryDiag("running");
      else if (s.releasePending) {
        tryDiag("releasePending");
        releaseChecked = true;
      }
      if (stopTick !== null && t === stopTick && stopped === null) {
        s.stop();
        stopped = { tick: t, snapshot: s.snapshot() };
      }
    }
    if (t > lastEnd + 400) throw new Error("no halt");
  }
  const final = s.snapshot();
  const events = s.events();
  // Drive the last ended round's release (a graceful halt keeps it pending until E + 60): the
  // diagnostics answer only after it.
  let releasePolls = 0;
  while (s.releasePending) {
    t += 1;
    clock.setNs(T(t));
    s.poll();
    releasePolls += 1;
    await awaitDelivery();
    if (releasePolls > 200) throw new Error("release never passed");
  }
  const report = {
    scenario,
    variant: variant ?? null,
    salt,
    chain: source.chain,
    polls,
    finalTick: final.tick,
    modelEnd: model.end,
    halted: final.halted,
    mismatchTotal: mm.total,
    firstMismatchTick: mm.firstTick,
    mismatches: mm.list,
    eventsEqual: isDeepStrictEqual(events, model.events),
    eventCount: events.length,
    digest: s.digest,
    modelDigest: model.digest,
    stalls: {
      count: stallLog.length,
      byLength: stallLog.reduce((o, x) => ((o[x.L] = (o[x.L] ?? 0) + 1), o), {}),
      byWhy: stallLog.reduce((o, x) => ((o[x.why] = (o[x.why] ?? 0) + 1), o), {}),
      maxL: stallLog.reduce((m, x) => Math.max(m, x.L), 0),
    },
    expectedAlerts: stallLog
      .filter((x) => x.breach)
      .map((x) => ({
        lateTick: x.from + 1,
        toTick: x.from + x.L,
        lagMs: x.lagMs,
        suspendedFrom: x.suspendedFrom,
        suspendedTo: x.suspendedTo,
      })),
    lagAlerts: s.lagAlerts().map((a) => ({
      lateTick: a.lateTick,
      toTick: a.toTick,
      lagMs: a.lagMs,
      suspendedFrom: a.suspendedFrom,
      suspendedTo: a.suspendedTo,
    })),
    lagStats: s.lagStats(),
    releasePolls,
  };
  if (scenario === "stall-fail") {
    // Fail closed: the log up to (excluding) the halting events is a prefix of the model's.
    const firstHalt = events.findIndex(
      (e) => e.type === "scheduler.halting" || e.type === "scheduler.halted",
    );
    const body = firstHalt < 0 ? events : events.slice(0, firstHalt);
    report.prefixOfModel = isDeepStrictEqual(body, model.events.slice(0, body.length));
    report.haltEvents = firstHalt < 0 ? [] : events.slice(firstHalt);
    report.plan = [...plan].map(([a, v]) => ({ a, ...v }));
  }
  try {
    const d = s.perfDiagnostics();
    const bucketSum = (b) => b.reduce((acc, x) => acc + x[2], 0);
    report.diagnostics = {
      lag: d.lag,
      lagBucketSum: bucketSum(d.lagBuckets),
      lagBucketCount: d.lagBuckets.length,
      prep: d.prep,
      prepBucketSum: bucketSum(d.prepBuckets),
      prepExcluded: d.prepExcluded,
      reveal: d.reveal,
      revealBucketSum: bucketSum(d.revealBuckets),
      revealFailures: d.revealFailures,
      lagGuard: d.lagGuard,
      frozen: Object.isFrozen(d) && Object.isFrozen(d.lag) && Object.isFrozen(d.lagBuckets),
      keys: Object.keys(d),
    };
  } catch (e) {
    report.diagnosticsError = errorOf(e);
  }
  if (scenario === "diag") {
    report.notHalted = notHalted;
    report.releaseChecked = releaseChecked;
    report.stopped =
      stopped === null ? null : { tick: stopped.tick, state: stopped.snapshot.state };
    report.endedRounds = events.filter((e) => e.type === "round.ended").length;
    report.interrupted = final.halted?.interruptedRound ?? null;
  }
  await s.close();
  return emit(report);
};

main().catch((e) => {
  emit({ fatal: errorOf(e), stack: String(e && e.stack).slice(0, 2000) });
  process.exitCode = 1;
});
