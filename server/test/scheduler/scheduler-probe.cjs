// Compiled-runtime probe of the offline Global Round Scheduler (P8-4b-2). TEST ONLY; run by
// scheduler-worker.test.ts in a fresh Node process (one scheduler per process, by design):
//
//   node scheduler-probe.cjs <server build dir> <scenario> [arg]
//
// The build dir holds the `npm run build` output next to ../integrity/engine-manifest.json.
// Math.random and the browser globals throw on use in this (main) thread and are counted; console
// output is counted. Prints one JSON report on stdout. Scenarios:
//
//   run <A|B> <every|jitter>   the public vector chain through the real worker, SimulatedClock,
//                              to the chain-exhaustion halt; events, digest, snapshots, redaction
//   facts <A|B>                per-round facts of the same chain from the in-process environment
//                              (reference-model input; this process loads the engine bundle)
//   deadline                   the clock passes round 1's admission tick before the worker answers
//   contract                   option / construction / duplicate-instance / source refusals
//   loss <pending|idle>        (patched builds) the worker exits on round 3's request / after
//                              posting round 2: SD-6
//   prepfail                   (patched build) round 1's preparation fails (worker-halted)
//   forge <variant>            H-1: hostile options (getter / Proxy / descriptor trap …) offering a
//                              forged source with chosen outcomes; then the legitimate path
//   clock <variant> <start|run>  L-1: backwards / negative / non-bigint / throwing / overflowing
//                              clock readings at start or with round 1 active and round 2 held
//   async <variant>            L-2: clock failure during an async delivery, stop / close /
//                              worker termination with a request pending, a throwing listener,
//                              (patched build) an internal error during delivery or a poll
//   sealed                     M-1: reflection over the compiled sealed module and its seals
//   r1 <vector>                R-1 / R-1b: same-process code (after the scheduler loaded)
//                              replaces a method, static, prototype or export on the path from
//                              the worker to the disclosure cursor (R-1b: the controller's
//                              verifier, the message parser, the worker entry, class and
//                              environment) to play a chosen outcome (77.77x)
//   r1-unfrozen <vector>       R-1b: the same with classes, prototypes and exports left unfrozen
//                              (Object.freeze skips them): the load-time bindings alone
//   r1-preload <what>          R-1: a one-time capability claimed BEFORE the scheduler loads
//   r1-cache <variant>         R-1 / A-2: module cache deletion, a pre-set process record
//   foreign                    (patched source.js) a seal not made for this source is delivered
//   integrity                  (tampered builds) source start refused
//   closure                    the scheduler's loaded module closure (all protected files)
//   startup                    the compiled application loads no scheduler module
//   bench <rounds>             random chain: processing time per poll, delivery latency, memory
//   betting <A|B>              P8-4c-1: synthetic bets / cashouts through the compiled driver
//   betting-lag                P8-4c-1: LG-1 lag suspension through the compiled driver
//   betting-lag-open           P8-4c-1 Stage A.1: one LG-1 breach whose catch-up crosses a
//                              round's opening tick (startup round 1; round 3 → 4 mid-run)
//   live <rounds>              P8-4c-1: real engine rounds (in process) on the compiled core and
//                              bet book, every tick and decision checked against the RoundScript
//   samples <A|B>              P8-4c-1: the vector chain's multiplier series, prepared in process
//   record <A|B> <file>        P8-4c-2: live record = precompute through the compiled driver and
//                              the real worker: every tick's snapshot and every event against the
//                              expected record in <file> (from `facts` + `samples`), with
//                              terminal decisions k = 1, D − 1, D, D + 1 in the same run
//   record-dev <rounds>        P8-4c-2: the same per-tick / per-event check for real engine rounds
//                              of a fresh development chain on the compiled core (reports the
//                              public chain id; the chain is NOT replayable: seeds never leave)
"use strict";
const path = require("node:path");
const { inspect } = require("node:util");

const out = path.resolve(process.argv[2]);
const scenario = process.argv[3];
const arg = process.argv[4];
const arg2 = process.argv[5];

const counters = { mathRandom: 0, browser: {}, console: 0, unhandled: 0 };
// L-2: an asynchronous failure must never become an unhandled rejection (counted, not hidden:
// every report asserts 0).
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

const load = (rel) => require(path.join(out, rel));
const relOf = (f) => path.relative(out, f).split(path.sep).join("/");
const emit = (report) => {
  report.counters = counters;
  process.stdout.write(JSON.stringify(report));
};
const errorOf = (e) => ({
  name: e && e.name,
  code: e && e.code,
  reason: e && Object.hasOwn(e, "reason") ? e.reason : undefined,
  message: e && e.message,
});
const attempt = (fn) => {
  try {
    const value = fn();
    return { ok: true, value: value === undefined ? null : String(value) };
  } catch (e) {
    return { ok: false, error: errorOf(e) };
  }
};
const settle = (p) =>
  p.then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: errorOf(e) }),
  );
const turn = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NS_PER_TICK = 1_000_000_000n / 60n;
/** Exact instant of global tick k from `epoch` (the scheduler's own formula, recomputed). */
const tickNs = (epoch, k) => epoch + (BigInt(k) * 1_000_000_000n) / 60n;

/** A runner output the P8-4a validators accept: a crash round with a chosen crash point. */
const crashOutput = (chainIndex, { crashAt, diveTicks: n }) => {
  const step = n > 1 ? ((crashAt - 1) * 0.999) / n : 0;
  return {
    profile: "aquadive-offline-round-runner",
    profileVersion: 1,
    fv: 1,
    chainIndex,
    outcome: "crash",
    crashAt,
    diveStartTick: 300,
    exitDiveTick: 300 + n,
    impactTick: null,
    terminalTick: 300 + n,
    jackpot: null,
    chests: null,
    samples: {
      multiplier: Array.from({ length: n }, (_, i) => (i === 0 ? 1 : 1 + i * step)),
      boost: new Array(n).fill(0),
      worldY: Array.from({ length: n }, (_, i) => i * (4199 / n)),
    },
    creatures: [],
    final: {
      worldY: (n - 1) * (4199 / n),
      boost: 0,
      multiplier: crashAt,
      nextSpawnAt: 100,
      nextCreatureId: 1,
    },
    drawCounts: { crash: crashAt === 1 ? 1 : 2, jackpot: 0, chests: 0, world: 0 },
  };
};
/** A caller-built sealed script of the build (chosen outcome, chosen chain). */
const forgeSeal = (chainId, n, spec) => {
  const { buildRoundScript } = load("server/src/round/round-script.js");
  const { sealRoundScript } = load("server/src/scheduler/sealed.js");
  const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
  const script = buildRoundScript(
    createNodeFairnessCrypto().hash,
    { chainId, chainIndex: n, salt: "a1".repeat(32) },
    crashOutput(n, spec),
  );
  return { script, sealed: sealRoundScript(script) };
};
/** A forged script of the build with a chosen crash point (R-1 probes). */
const forgeScript = (chainId, n, spec) => {
  const { buildRoundScript } = load("server/src/round/round-script.js");
  const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
  return buildRoundScript(
    createNodeFairnessCrypto().hash,
    { chainId, chainIndex: n, salt: "a1".repeat(32) },
    crashOutput(n, spec),
  );
};
/** Waits (real time) until `cond()` holds or `ms` pass; returns whether it held. */
const until = async (cond, ms = 30_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await sleep(2);
  }
  return true;
};

const main = async () => {
  if (scenario === "r1-unfrozen") {
    // TEST ONLY (R-1b): the load-time BINDING layer on its own. Before any module of the build
    // loads, Object.freeze skips classes, prototypes and CommonJS exports objects (every other
    // object is still frozen), so each replacement of the `r1` vectors takes effect and only the
    // bindings can keep it from being reached.
    const freeze = Object.freeze;
    const isExports = (o) => Object.values(require.cache).some((m) => m && m.exports === o);
    const isPrototype = (o) =>
      Object.hasOwn(o, "constructor") &&
      typeof o.constructor === "function" &&
      o.constructor.prototype === o;
    Object.freeze = (o) =>
      typeof o === "function" ||
      (o !== null && typeof o === "object" && (isExports(o) || isPrototype(o)))
        ? o
        : freeze(o);
  }

  if (scenario === "startup") {
    load("server/src/app.js");
    const loaded = Object.keys(require.cache)
      .filter((f) => f.startsWith(out + path.sep))
      .map(relOf);
    return emit({
      loaded: loaded.length,
      scheduler: loaded.filter((f) => f.includes("scheduler")),
    });
  }

  if (scenario === "closure") {
    load("server/src/scheduler/scheduler.js");
    const manifest = JSON.parse(
      require("node:fs").readFileSync(
        path.join(out, "..", "integrity", "engine-manifest.json"),
        "utf8",
      ),
    );
    const protectedPaths = new Set(manifest.files.map((f) => f.path));
    const loaded = Object.keys(require.cache)
      .filter((f) => f.startsWith(out + path.sep))
      .map(relOf)
      .sort();
    return emit({ loaded, unprotected: loaded.filter((p) => !protectedPaths.has(p)) });
  }

  if (scenario === "facts") {
    // Reference-model input: the same public chain and salt, prepared in process.
    const bridge = load("server/src/fairness.js");
    const { createOfflineRoundEnvironment } = load("server/src/round/prepare.js");
    const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
    const V = bridge.FAIRNESS_DEV_VECTORS_V1;
    const env = createOfflineRoundEnvironment({ mode: "test", crypto: createNodeFairnessCrypto() });
    const chain = await env.importPublicTestVectorChain();
    const salt = bridge.hexToBytes(arg === "B" ? V.saltBHex : V.saltAHex);
    const facts = [];
    for (let i = 1; i <= 8; i++) {
      const s = (await env.prepareScript(chain.chainId, `facts-${i}`, salt)).secretContent();
      facts.push({
        outcome: s.outcome,
        exitDiveTick: s.exitDiveTick,
        crashAt: s.crashAt,
        jackpot: s.jackpot,
        chests: s.chests,
        boostTicks: s.creatures
          .filter((c) => c.kind === "goldfish" && c.consumedTick !== null)
          .map((c) => c.consumedTick),
        terminalTick: s.terminalTick,
      });
    }
    env.close();
    return emit({ chainId: chain.chainId, facts });
  }

  if (scenario === "async" && arg === "listener-throws") {
    // The source's own backstop: a listener that throws (no scheduler involved). R-1: only a
    // process that has NOT loaded scheduler.js can claim the binder, and then scheduler.js can
    // no longer load (fail closed).
    const { PrepWorkerRoundSource, claimSourceBinder } = load("server/src/scheduler/source.js");
    const bind = claimSourceBinder();
    const r = { variant: arg };
    r.schedulerLoad = attempt(() => load("server/src/scheduler/scheduler.js"));
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    let seen = null;
    const access = bind(source, (event) => {
      seen = event;
      throw new Error("listener exploded");
    });
    r.bindAgain = attempt(() => bind(source, () => {}));
    access.request(1);
    r.settled = await until(() => seen !== null && source.state === "closed");
    r.kind = seen && seen.kind;
    r.sealState = seen && seen.kind === "prepared" ? seen.sealed.state : null;
    r.sourceState = source.state;
    await sleep(300);
    await source.close();
    return emit(r);
  }

  if (scenario === "r1-preload") {
    // R-1: code that runs BEFORE the scheduler loads and claims a one-time capability can only
    // prevent the scheduler (each later module fails to load): it never obtains a scheduler.
    const r = { variant: arg };
    if (arg === "sealing") {
      const sealed = load("server/src/scheduler/sealed.js");
      r.claim = attempt(() => typeof sealed.claimSourceSealing());
      r.sourceLoad = attempt(() => load("server/src/scheduler/source.js"));
    } else if (arg === "opener") {
      const sealed = load("server/src/scheduler/sealed.js");
      r.claim = attempt(() => typeof sealed.claimSealedRoundOpener());
      r.sourceLoad = attempt(() => load("server/src/scheduler/source.js"));
    } else {
      const src = load("server/src/scheduler/source.js");
      r.claim = attempt(() => typeof src.claimSourceBinder());
    }
    r.schedulerLoad = attempt(() => load("server/src/scheduler/scheduler.js"));
    return emit(r);
  }

  // A build whose scheduler modules cannot even be loaded (e.g. a missing file) fails closed
  // here: nothing can start. Reported, never worked around.
  let modules;
  try {
    modules = {
      ...load("server/src/scheduler/clock.js"),
      ...load("server/src/scheduler/source.js"),
      ...load("server/src/scheduler/scheduler.js"),
    };
  } catch (e) {
    if (scenario !== "integrity") throw e;
    return emit({ loadError: { code: e && e.code } });
  }
  const { SimulatedClock, PrepWorkerRoundSource, GlobalRoundScheduler } = modules;

  /** Polls until the requested script is no longer pending (real time; the clock stays put). */
  const awaitDelivery = async (s, limitMs = 30_000) => {
    const t0 = Date.now();
    while (
      (s.residency().next === "requested" && s.state !== "halted") ||
      s.revealResidency() === "requested"
    ) {
      if (Date.now() - t0 > limitMs) throw new Error("delivery timeout");
      await turn();
    }
  };

  /** Drives a scheduler on `clock` to its halt; returns the poll count. */
  const drive = async (s, clock, mode, limitTicks = 200_000) => {
    let seed = 7;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    let polls = 0;
    const snapshots = [];
    const epoch = clock.nowNs();
    while (s.state !== "halted") {
      if (mode === "every") clock.advanceNs(NS_PER_TICK + 1n);
      else {
        // Keep the original 200-tick jitter. Also service a known public phase boundary,
        // so the worker can answer a round end before the 60-tick release deadline.
        const until = clock.nowNs() + 1n + BigInt(Math.floor(rnd() * 200 * 16_666_667));
        const ends = s.snapshot().round?.phaseEndsAtTick;
        const boundary = ends == null ? until : modules.tickInstantNs(epoch, ends);
        clock.setNs(boundary > clock.nowNs() && boundary < until ? boundary : until);
      }
      s.poll();
      polls += 1;
      if (polls % 97 === 0) snapshots.push(s.snapshot());
      await awaitDelivery(s);
      if (s.snapshot().tick > limitTicks) throw new Error("no halt");
    }
    return { polls, snapshots };
  };

  if (scenario === "run") {
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
      vectorSalt: arg,
    });
    const clock = new SimulatedClock(5_000_000_000n);
    const s = GlobalRoundScheduler.create({ clock, source, eventCapacity: 4096 });
    const texts = [
      JSON.stringify(s),
      String(s),
      inspect(s, { depth: 9 }),
      JSON.stringify(source),
      inspect(source),
    ];
    s.start();
    await awaitDelivery(s);
    const { polls, snapshots } = await drive(s, clock, arg2);
    texts.push(JSON.stringify(s), inspect(s, { depth: 9 }));
    const report = {
      chain: source.chain,
      events: s.events(),
      digest: s.digest,
      snapshot: s.snapshot(),
      snapshots,
      polls,
      texts,
      afterHalt: {
        poll: attempt(() => s.poll()),
        start: attempt(() => s.start()),
        second: attempt(() => GlobalRoundScheduler.create({ clock, source })),
      },
    };
    await s.close();
    report.sourceState = source.state;
    return emit(report);
  }

  if (scenario === "deadline") {
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(1n);
    const s = GlobalRoundScheduler.create({ clock, source });
    s.start();
    // Round 1's script is requested at tick 0; the clock reaches tick 240 before it can arrive.
    clock.advanceNs(240n * NS_PER_TICK + 1_000n);
    s.poll();
    const halted = s.snapshot();
    await new Promise((r) => setTimeout(r, 1500)); // the late script arrives meanwhile
    s.poll();
    const report = { halted, after: s.snapshot(), events: s.events(), residency: s.residency() };
    await s.close();
    return emit(report);
  }

  if (scenario === "contract") {
    const r = {};
    const refuse = async (options) => {
      const x = await settle(PrepWorkerRoundSource.start(options));
      return x.ok ? "STARTED" : `${x.error.code}:${x.error.reason}`;
    };
    r.sourceOptions = [];
    for (const options of [
      null,
      [],
      { mode: "test", chain: "public-test-vectors", path: "x.js" },
      { mode: "test", chain: "public-test-vectors", chainIndex: 3 },
      { mode: "test", chain: "public-test-vectors", salt: "ab".repeat(32) },
      { mode: "test", chain: "public-test-vectors", vectorSalt: "C" },
      { mode: "test", chain: "public-test-vectors", chainLength: 8 },
      { mode: "test", chain: "random", vectorSalt: "A" },
      { mode: "test", chain: "other" },
      { mode: "production", chain: "random" },
      { mode: "development", chain: "public-test-vectors" },
      { mode: "test", chain: "random", maxInFlight: 2 },
    ]) {
      r.sourceOptions.push(await refuse(options));
    }
    process.env.NODE_ENV = "production";
    r.productionSource = await refuse({ mode: "test", chain: "public-test-vectors" });
    process.env.NODE_ENV = "test";
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(0n);
    process.env.NODE_ENV = "production";
    r.productionScheduler = attempt(() => GlobalRoundScheduler.create({ clock, source }));
    process.env.NODE_ENV = "test";
    const fake = Object.create(PrepWorkerRoundSource.prototype);
    r.fakeSource = attempt(() => GlobalRoundScheduler.create({ clock, source: fake }));
    r.newSource = attempt(() => new PrepWorkerRoundSource({}, {}, null));
    r.newScheduler = attempt(() => new GlobalRoundScheduler({}, { clock, source }));
    r.badClock = attempt(() => GlobalRoundScheduler.create({ clock: { nowNs: 1 }, source }));
    r.publicRequest = typeof source.request;
    const s = GlobalRoundScheduler.create({ clock, source });
    r.pollBeforeStart = attempt(() => s.poll());
    r.duplicate = attempt(() => GlobalRoundScheduler.create({ clock, source }));
    const other = await PrepWorkerRoundSource.start({ mode: "test", chain: "public-test-vectors" });
    r.duplicateOtherSource = attempt(() => GlobalRoundScheduler.create({ clock, source: other }));
    // R-1: a source has no public claim; the binder was claimed by scheduler.js as it loaded.
    r.publicClaim = typeof source.claim;
    r.claimAgain = attempt(() => modules.claimSourceBinder());
    await other.close();
    s.start();
    r.startTwice = attempt(() => s.start());
    r.texts = [JSON.stringify(s), String(s), inspect(s), JSON.stringify(source), inspect(source)];
    r.keys = Object.keys(s);
    await s.close();
    r.closedState = s.state;
    return emit(r);
  }

  if (scenario === "forge") {
    // H-1 regression (P8-4b-2 corrections): a caller-controlled options object that shows the
    // approved source to the first reads and a FORGED source (caller-built seals with chosen
    // outcomes on a fake chain) to every later one. Before the correction `create` re-read
    // `options.source` after the check and played the forged rounds (99.99x, then 1.00x).
    const FORGED_CHAIN = "66".repeat(32);
    const CHOSEN = [null, { crashAt: 99.99, diveTicks: 60 }, { crashAt: 1, diveTicks: 1 }];
    let forgedRequests = 0;
    const forged = {
      chain: Object.freeze({ chainId: FORGED_CHAIN, chainLength: 2, fv: 1 }),
      state: "ready",
      claim: (listener) => (n) => {
        forgedRequests += 1;
        const { sealed } = forgeSeal(FORGED_CHAIN, n, CHOSEN[n]);
        setImmediate(() => listener({ kind: "prepared", roundNumber: n, sealed }));
      },
      checkHealth: () => false,
      close: async () => undefined,
      terminate: async () => undefined,
    };
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(0n);
    let sourceReads = 0;
    const swap = () => (++sourceReads <= 2 ? source : forged);
    const hostile = {
      getter: () => ({
        clock,
        get source() {
          return swap();
        },
      }),
      proxy: () =>
        new Proxy(
          { clock, source },
          { get: (t, k) => (k === "source" ? swap() : Reflect.get(t, k)) },
        ),
      descriptor: () =>
        new Proxy(
          { clock, source },
          {
            getOwnPropertyDescriptor: (t, k) =>
              k === "source"
                ? { value: swap(), writable: true, enumerable: true, configurable: true }
                : Reflect.getOwnPropertyDescriptor(t, k),
            get: (t, k) => (k === "source" ? swap() : Reflect.get(t, k)),
          },
        ),
      "clock-getter": () => ({
        get clock() {
          return clock;
        },
        source,
      }),
      "clock-proxy": () => ({ clock: new Proxy(clock, {}), source }),
      "source-proxy": () => ({ clock, source: new Proxy(source, {}) }),
      "capacity-getter": () => ({
        clock,
        source,
        get eventCapacity() {
          return 4096;
        },
      }),
      "throwing-keys": () =>
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error("hostile ownKeys");
            },
          },
        ),
    };
    const r = { variant: arg };
    const created = attempt(() => (r.instance = GlobalRoundScheduler.create(hostile[arg]())));
    r.hostile = created.ok ? { ok: true } : created;
    r.sourceReads = sourceReads;
    const s = created.ok ? r.instance : GlobalRoundScheduler.create({ clock, source });
    delete r.instance;
    r.legitimate = !created.ok;
    r.chain = s.chain;
    s.start();
    for (let k = 0; k < 6000 && s.state !== "halted"; k++) {
      clock.advanceNs(NS_PER_TICK + 1n);
      s.poll();
      await awaitDelivery(s);
      if (!created.ok && s.events().some((e) => e.type === "round.ended")) break;
    }
    r.forgedRequests = forgedRequests;
    r.crashed = s.events().filter((e) => e.type === "round.crashed" || e.type === "round.impact");
    r.admitted = s
      .events()
      .filter((e) => e.type === "round.admitted")
      .map((e) => ({ round: e.round, roundId: e.roundId }));
    r.claimAgain = attempt(() => modules.claimSourceBinder());
    await s.close();
    await source.close();
    return emit(r);
  }

  if (scenario === "clock") {
    // L-1: an invalid reading at start, or with round 1 active and round 2's script held.
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const EPOCH = 1_000_000_000n;
    let now = EPOCH;
    let bad = null;
    const BAD = {
      backwards: () => now - 1n,
      negative: () => -5n,
      number: () => 123,
      undefined: () => undefined,
      throw: () => {
        throw new Error("clock exploded");
      },
      overflow: () => now + 10n ** 30n,
    };
    const clock = { nowNs: () => (bad === null ? now : BAD[bad]()) };
    const s = GlobalRoundScheduler.create({ clock, source });
    const r = { variant: arg, at: arg2 };
    if (arg2 === "start") {
      bad = arg;
      r.call = attempt(() => s.start());
    } else {
      s.start();
      await awaitDelivery(s);
      now = tickNs(EPOCH, 300); // round 1 opened at 240; round 2 was requested then
      s.poll();
      await awaitDelivery(s);
      r.before = { snapshot: s.snapshot(), residency: s.residency() };
      bad = arg;
      r.call = attempt(() => s.poll());
    }
    r.halted = s.snapshot();
    r.events = s.events();
    r.residency = s.residency();
    r.state = s.state;
    // A restored clock, later polls, a second start, late results: nothing revives.
    bad = null;
    now = tickNs(EPOCH, 5000);
    r.pollAfter = attempt(() => s.poll());
    r.startAfter = attempt(() => s.start());
    await sleep(300);
    r.pollAfterWait = attempt(() => s.poll());
    r.after = s.snapshot();
    r.eventsAfter = s.events().length;
    r.residencyAfter = s.residency();
    await s.close();
    r.sourceState = source.state;
    return emit(r);
  }

  if (scenario === "async") {
    const r = { variant: arg };
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const EPOCH = 1_000_000_000n;
    let now = EPOCH;
    let throwing = false;
    const clock = {
      nowNs: () => {
        if (throwing) throw new Error("clock exploded");
        return now;
      },
    };
    const s = GlobalRoundScheduler.create({ clock, source });
    s.start();
    if (arg === "delivery-clock-throws") {
      // Round 1's result settles while the clock is broken: the failure happens inside the
      // asynchronous delivery (no caller).
      throwing = true;
      r.settled = await until(() => s.state === "halted");
    } else if (arg === "stop-pending") {
      s.stop();
      r.settled = true;
    } else if (arg === "close-pending") {
      await s.close(); // the worker drains: round 1's result settles during the close
      r.settled = true;
    } else if (arg === "terminate-pending") {
      await source.terminate(); // the worker is gone with round 1's request pending
      r.settled = await until(() => s.state === "halted");
    } else if (arg === "internal-delivery" || arg === "internal-poll") {
      // (patched core.js) an unexpected TypeError inside the core.
      await awaitDelivery(s);
      now = tickNs(EPOCH, 300);
      s.poll(); // round 1 opens; round 2 is requested
      globalThis.__p84b2Throw = arg === "internal-delivery" ? "deliver" : "advanceTo";
      if (arg === "internal-poll") {
        now = tickNs(EPOCH, 301);
        r.call = attempt(() => s.poll());
      }
      r.settled = await until(() => s.state === "halted");
      globalThis.__p84b2Throw = undefined;
    }
    const halted = s.snapshot();
    const count = s.events().length;
    await sleep(1500); // any late result arrives meanwhile
    throwing = false;
    now = tickNs(EPOCH, 6000);
    r.pollAfter = attempt(() => s.poll());
    r.halted = halted;
    r.unchanged = JSON.stringify(s.snapshot()) === JSON.stringify(halted);
    r.eventsAdded = s.events().length - count;
    r.events = s.events().map((e) => `${e.tick}:${e.type}`);
    r.residency = s.residency();
    r.state = s.state;
    await s.close();
    r.sourceState = source.state;
    return emit(r);
  }

  /** Plays rounds 1 and 2 of the public vector chain (or halts); the outcomes and halts. */
  const playTwo = async (s, clock) => {
    s.start();
    for (let k = 0; k < 4000 && s.state !== "halted"; k++) {
      clock.advanceNs(NS_PER_TICK + 1n);
      s.poll();
      await awaitDelivery(s);
      if (s.events().some((e) => e.type === "round.ended" && e.round === 2)) break;
    }
    const events = s.events();
    return {
      outcomes: events
        .filter((e) => e.type === "round.crashed" || e.type === "round.impact")
        .map((e) => ({ round: e.round, crashAt: e.crashAt ?? null, jackpot: e.jackpot ?? null })),
      admitted: events.filter((e) => e.type === "round.admitted").map((e) => e.round),
      failures: events.filter((e) => e.type === "source.failed").map((e) => e.failure),
      halts: events.filter((e) => e.type === "scheduler.halted").map((e) => e.reason),
    };
  };

  if (scenario === "r1" || scenario === "r1-unfrozen") {
    // R-1 regression: the attacker runs AFTER the scheduler modules loaded and replaces an
    // ordinary object reachable from the modules' exports (no built-in, except "weakset").
    // Before the correction every vector below played the chosen 77.77x. "r1-unfrozen": the same
    // vectors with classes, prototypes and exports left unfrozen (see the top of main).
    const CHOSEN = { crashAt: 77.77, diveTicks: 60 };
    const sealedModule = load("server/src/scheduler/sealed.js");
    const coreModule = load("server/src/scheduler/core.js");
    const disclosureModule = load("server/src/scheduler/disclosure.js");
    const sourceModule = load("server/src/scheduler/source.js");
    const eventsModule = load("server/src/scheduler/events.js");
    const controllerModule = load("server/src/prep/controller.js");
    const rs = load("server/src/round/round-script.js");
    const testSeal = sealedModule.sealRoundScript;
    const forged = (chainId, n) => forgeScript(chainId, n, CHOSEN);
    const r = { vector: arg, armed: false, armError: null, forgedUsed: 0 };
    const arm = (fn) => {
      try {
        fn();
        r.armed = true;
      } catch (e) {
        r.armError = e instanceof TypeError ? "TypeError" : errorOf(e);
      }
    };
    const set = (obj, key, value) => {
      obj[key] = value;
      if (obj[key] !== value) throw new TypeError("not replaced");
    };
    const substitute = (sealed) => {
      r.forgedUsed += 1;
      const a = sealed.admission;
      sealed.discard();
      return testSeal(forged(a.chainId, a.chainIndex));
    };
    const capture = function (listener) {
      r.forgedUsed += 1;
      const chainId = this.chain.chainId;
      return (n) =>
        setImmediate(() =>
          listener({ kind: "prepared", roundNumber: n, sealed: testSeal(forged(chainId, n)) }),
        );
    };
    const fakeController = (c) => ({
      chain: c.chain,
      get state() {
        return c.state;
      },
      prepare: (id) => {
        r.forgedUsed += 1;
        const n = Number(id.slice("sched-round-".length));
        return Promise.resolve({
          requestId: id,
          chainIndex: n,
          script: forged(c.chain.chainId, n),
        });
      },
      close: () => c.close(),
      terminate: () => c.terminate(),
    });
    const PWC = controllerModule.PrepWorkerController;
    const origStart = PWC.start;
    let forgedSource = null;
    const FORGED_CHAIN = "66".repeat(32);
    const makeForgedSource = () => ({
      chain: Object.freeze({ chainId: FORGED_CHAIN, chainLength: 2, fv: 1 }),
      state: "ready",
      claim: capture,
      checkHealth: () => false,
      close: async () => undefined,
      terminate: async () => undefined,
    });
    const P = PrepWorkerRoundSource.prototype;
    // R-1b helpers. A forged script for the real document's round (its chain id and index), as
    // canonical text, bytes and digest; nothing here patches a shared built-in.
    const canonicalModule = load("server/src/round/canonical.js");
    const protocolModule = load("server/src/prep/protocol.js");
    const integrityModule = load("server/src/round/integrity.js");
    const threads = require("node:worker_threads");
    const RSV = rs.RoundScriptVerification;
    const textOf = (bytes) => Buffer.from(bytes).toString("latin1");
    const isDocument = (text) => text.startsWith('{"public":');
    const forgedLike = (script) => {
      r.forgedUsed += 1;
      return forged(script.public.chainId, script.public.chainIndex);
    };
    const forgedFor = (text) => {
      const doc = JSON.parse(text);
      const script = forgedLike({ public: doc.public });
      const bytes = script.secretCanonicalBytes();
      return { text: textOf(bytes), bytes, digest: script.secretDigest() };
    };
    // Worker-side substitution (R-1b "worker-entry", "worker-class", "node-options"): code that
    // runs inside the preparation worker before its entry and replaces every `prepared` result
    // with a forged one. Uses counted on a marker file (the worker cannot reach this report).
    let evilFiles = null;
    const evil = () => {
      if (evilFiles !== null) return evilFiles;
      const fs = require("node:fs");
      const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "aquadive-r1b-"));
      const marker = path.join(dir, "used");
      fs.writeFileSync(marker, "");
      const code = (realEntry) =>
        [
          '"use strict";',
          'const { isMainThread, parentPort } = require("node:worker_threads");',
          'const path = require("node:path");',
          `const OUT = ${JSON.stringify(out)};`,
          `const crashOutput = ${crashOutput.toString()};`,
          "if (!isMainThread) {",
          "  const post = parentPort.postMessage;",
          "  parentPort.postMessage = function (message, transfer) {",
          '    if (message === null || typeof message !== "object" || message.type !== "prepared") {',
          "      return post.call(this, message, transfer);",
          "    }",
          '    const rs = require(path.join(OUT, "server/src/round/round-script.js"));',
          '    const crypto = require(path.join(OUT, "server/src/fairness/crypto-node.js"));',
          '    const doc = JSON.parse(Buffer.from(message.bytes).toString("latin1"));',
          "    const script = rs.buildRoundScript(",
          "      crypto.createNodeFairnessCrypto().hash,",
          "      doc.public,",
          `      crashOutput(doc.public.chainIndex, ${JSON.stringify(CHOSEN)}),`,
          "    );",
          "    const bytes = script.secretCanonicalBytes();",
          `    require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");`,
          "    return post.call(this, { ...message, bytes, digest: script.secretDigest() }, [",
          "      bytes.buffer,",
          "    ]);",
          "  };",
          "}",
          realEntry === null ? "" : `require(${JSON.stringify(realEntry)});`,
          "",
        ].join("\n");
      const preload = path.join(dir, "preload.cjs");
      const entry = path.join(dir, "entry.cjs");
      fs.writeFileSync(preload, code(null));
      fs.writeFileSync(entry, code(path.join(out, "server", "src", "prep", "prep-worker.js")));
      evilFiles = { dir, marker, preload, entry };
      return evilFiles;
    };
    const vectors = {
      // The original R-1 exploit and two ways to install it.
      "claim-proto": () => set(P, "claim", capture),
      "claim-define": () => Object.defineProperty(P, "claim", { value: capture }),
      "claim-setproto": () => {
        const evil = Object.create(Object.getPrototypeOf(P), { claim: { value: capture } });
        if (!Reflect.setPrototypeOf(P, evil)) throw new TypeError("setPrototypeOf refused");
      },
      // Seal creation, delivery and opening.
      "seal-export": () => set(sealedModule, "sealRoundScript", (s) => substitute(testSeal(s))),
      "seal-static": () => set(sealedModule.SealedRound, "seal", (s) => substitute(testSeal(s))),
      "seal-hasinstance": () =>
        Object.defineProperty(sealedModule.SealedRound, Symbol.hasInstance, { value: () => true }),
      "core-deliver": () => {
        const orig = coreModule.SchedulerCore.prototype.deliver;
        set(coreModule.SchedulerCore.prototype, "deliver", function (sealed) {
          return orig.call(this, substitute(sealed));
        });
      },
      "core-export": () => {
        const C = coreModule.SchedulerCore;
        set(
          coreModule,
          "SchedulerCore",
          class extends C {
            deliver(sealed) {
              return super.deliver(substitute(sealed));
            }
          },
        );
      },
      "disclosure-open": () => {
        const RD = disclosureModule.RoundDisclosure;
        const orig = RD.open;
        set(RD, "open", (sealed, id, idx) => orig.call(RD, substitute(sealed), id, idx));
      },
      "disclosure-export": () => {
        const RD = disclosureModule.RoundDisclosure;
        set(disclosureModule, "RoundDisclosure", {
          open: (sealed, id, idx) => RD.open(substitute(sealed), id, idx),
        });
      },
      "event-log": () => {
        const orig = eventsModule.EventLog.prototype.append;
        set(eventsModule.EventLog.prototype, "append", function (t, type, round, fields) {
          if (type === "round.crashed") fields = { ...fields, crashAt: CHOSEN.crashAt };
          return orig.call(this, t, type, round, fields);
        });
      },
      // Consumption points of the preparation and RoundScript modules (bound at load).
      "secret-content": () => {
        const orig = rs.RoundScript.prototype.secretContent;
        let inside = false;
        set(rs.RoundScript.prototype, "secretContent", function () {
          if (inside) return orig.call(this);
          inside = true;
          try {
            r.forgedUsed += 1;
            return orig.call(forged(this.public.chainId, this.public.chainIndex));
          } finally {
            inside = false;
          }
        });
      },
      "controller-prepare": () =>
        set(PWC.prototype, "prepare", function (id) {
          return fakeController(this).prepare(id);
        }),
      "controller-start": () =>
        set(PWC, "start", async (o) => fakeController(await origStart.call(PWC, o))),
      "controller-export": () =>
        set(controllerModule, "PrepWorkerController", {
          start: async (o) => fakeController(await origStart.call(PWC, o)),
        }),
      // Source substitution (H-1 style forged source) through the approval check.
      "approved-export": () => {
        forgedSource = makeForgedSource();
        set(sourceModule, "isApprovedSource", () => true);
      },
      weakset: () => {
        // A shared built-in (out of the in-process boundary): the brand check consults none.
        forgedSource = makeForgedSource();
        const orig = WeakSet.prototype.has;
        set(WeakSet.prototype, "has", function (v) {
          return v === forgedSource ? true : orig.call(this, v);
        });
      },
      "verify-export": () => set(sourceModule, "verifySchedulerBuild", () => undefined),
      // ---- R-1b: the controller's verifier path (prep/controller.js → round-script.js →
      // canonical.js, the worker message parser, the worker thread itself). Before the R-1b
      // correction every vector below played the chosen 77.77x (except "integrity-export",
      // which only shows whether a replaced export is reached).
      "verification-step": () => {
        const orig = RSV.prototype.step;
        set(RSV.prototype, "step", function (budget) {
          const script = orig.call(this, budget);
          return script === null ? null : forgedLike(script);
        });
      },
      "verification-export": () =>
        set(rs, "RoundScriptVerification", {
          begin: (hash, bytes, digest) => {
            const v = RSV.begin(hash, bytes, digest);
            return {
              step: (budget) => {
                const script = v.step(budget);
                return script === null ? null : forgedLike(script);
              },
              cancel: () => v.cancel(),
            };
          },
        }),
      "verification-begin": () => {
        const orig = RSV.begin;
        set(RSV, "begin", (hash, bytes, _digest) => {
          const f = forgedFor(textOf(bytes));
          return orig.call(RSV, hash, f.bytes, f.digest);
        });
      },
      "canonical-check": () => {
        const CC = canonicalModule.CanonicalCheck;
        set(canonicalModule, "CanonicalCheck", {
          parse: (text) => CC.parse(isDocument(text) ? forgedFor(text).text : text),
        });
      },
      "canonical-value": () => {
        const getter = Object.getOwnPropertyDescriptor(
          canonicalModule.CanonicalCheck.prototype,
          "value",
        ).get;
        Object.defineProperty(canonicalModule.CanonicalCheck.prototype, "value", {
          configurable: true,
          get() {
            const value = getter.call(this);
            return value !== null && typeof value === "object" && "public" in value
              ? JSON.parse(forgedFor(JSON.stringify(value)).text)
              : value;
          },
        });
      },
      "decode-utf8": () => {
        const orig = canonicalModule.decodeUtf8;
        set(canonicalModule, "decodeUtf8", (bytes) => {
          const text = orig(bytes);
          return isDocument(text) ? forgedFor(text).text : text;
        });
      },
      "parse-message": () => {
        const orig = protocolModule.parseWorkerMessage;
        set(protocolModule, "parseWorkerMessage", (raw) => {
          const message = orig(raw);
          if (message.type !== "prepared") return message;
          const f = forgedFor(textOf(message.bytes));
          return Object.freeze({ ...message, bytes: f.bytes, digest: f.digest });
        });
      },
      "worker-entry": () =>
        set(
          controllerModule,
          "PREP_WORKER_ENTRY",
          path.relative(path.join(out, "server", "src", "prep"), evil().entry),
        ),
      "worker-class": () => {
        const W = threads.Worker;
        const entry = evil().entry;
        set(
          threads,
          "Worker",
          class extends W {
            constructor(_file, options) {
              super(entry, options);
            }
          },
        );
      },
      "node-options": () => {
        process.env.NODE_OPTIONS = `--require "${evil().preload.split(path.sep).join("/")}"`;
        if (!process.env.NODE_OPTIONS.includes("preload")) throw new TypeError("not set");
      },
      "integrity-export": () => {
        const orig = integrityModule.verifyBuildIntegrity;
        set(integrityModule, "verifyBuildIntegrity", (...args) => {
          r.forgedUsed += 1; // reached: counted (the check itself still runs)
          return orig(...args);
        });
      },
    };
    if (!Object.hasOwn(vectors, arg)) throw new Error(`unknown vector ${arg}`);
    arm(vectors[arg]);
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(1_000_000_000n);
    try {
      const s = GlobalRoundScheduler.create({ clock, source: forgedSource ?? source });
      Object.assign(r, await playTwo(s, clock));
      await s.close();
    } catch (e) {
      r.createError = errorOf(e);
    }
    await source.close();
    if (evilFiles !== null) {
      const fs = require("node:fs");
      r.forgedUsed += fs.readFileSync(evilFiles.marker, "utf8").length; // worker-side uses
      fs.rmSync(evilFiles.dir, { recursive: true, force: true });
    }
    return emit(r);
  }

  if (scenario === "r1-cache") {
    // R-1 / A-2: a fresh copy of the scheduler modules (module cache entries deleted) is still
    // the same process: the process-wide record refuses a second scheduler.
    const r = { variant: arg };
    const clock = new SimulatedClock(1_000_000_000n);
    const schedulerFiles = Object.keys(require.cache).filter((f) =>
      f.startsWith(path.join(out, "server", "src", "scheduler") + path.sep),
    );
    const reload = () => {
      for (const f of schedulerFiles) delete require.cache[f];
      return {
        ...load("server/src/scheduler/source.js"),
        ...load("server/src/scheduler/scheduler.js"),
      };
    };
    const MARK = Symbol.for("aquadive.offline-global-round-scheduler.v1");
    if (arg === "after-create") {
      const source = await PrepWorkerRoundSource.start({
        mode: "test",
        chain: "public-test-vectors",
      });
      const first = GlobalRoundScheduler.create({ clock, source });
      const fresh = reload();
      r.freshClass = fresh.GlobalRoundScheduler !== GlobalRoundScheduler;
      const other = await fresh.PrepWorkerRoundSource.start({
        mode: "test",
        chain: "public-test-vectors",
      });
      r.second = attempt(() => fresh.GlobalRoundScheduler.create({ clock, source: other }));
      r.crossSource = attempt(() => fresh.GlobalRoundScheduler.create({ clock, source }));
      r.otherState = other.state;
      await other.close();
      Object.assign(r, await playTwo(first, clock));
      await first.close();
      await source.close();
    } else if (arg === "fresh-first") {
      // No scheduler yet: the fresh copy is the process's first (and only) scheduler.
      const fresh = reload();
      const source = await fresh.PrepWorkerRoundSource.start({
        mode: "test",
        chain: "public-test-vectors",
      });
      // A source of the other module instance is not approved (a different private brand).
      r.staleSource = attempt(() => GlobalRoundScheduler.create({ clock, source }));
      const s = fresh.GlobalRoundScheduler.create({ clock, source });
      // The ORIGINAL module instance (its own `created` is still false) is refused as well.
      const original = await PrepWorkerRoundSource.start({
        mode: "test",
        chain: "public-test-vectors",
      });
      r.originalAfter = attempt(() => GlobalRoundScheduler.create({ clock, source: original }));
      await original.close();
      Object.assign(r, await playTwo(s, clock));
      await s.close();
      await source.close();
    } else {
      // "preset": code that set the record first only prevents the scheduler (fail closed).
      Object.defineProperty(process, MARK, { value: true });
      const source = await PrepWorkerRoundSource.start({
        mode: "test",
        chain: "public-test-vectors",
      });
      r.second = attempt(() => GlobalRoundScheduler.create({ clock, source }));
      r.sourceState = source.state;
      await source.close();
    }
    return emit(r);
  }

  if (scenario === "foreign") {
    // (patched source.js) the source delivers a seal NOT made for it: never admitted or opened.
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(1_000_000_000n);
    const s = GlobalRoundScheduler.create({ clock, source });
    const r = await playTwo(s, clock);
    r.state = s.state;
    r.residency = s.residency();
    await sleep(300);
    r.sourceState = source.state;
    await s.close();
    return emit(r);
  }

  if (scenario === "sealed") {
    // M-1 in compiled CommonJS: the opener is reachable from no property, symbol or export.
    load("server/src/scheduler/scheduler.js"); // loads disclosure.js, which claims the opener
    const sealedPath = require.resolve(path.join(out, "server/src/scheduler/sealed.js"));
    const sealedModule = require(sealedPath);
    const { SealedRound } = sealedModule;
    const { script, sealed } = forgeSeal("5c".repeat(32), 1, { crashAt: 2.5, diveTicks: 30 });
    const r = {
      exports: Object.keys(sealedModule).sort(),
      classKeys: Reflect.ownKeys(SealedRound).map(String).sort(),
      classSymbols: Object.getOwnPropertySymbols(SealedRound).map(String),
      protoKeys: Reflect.ownKeys(SealedRound.prototype).map(String),
      protoSymbols: Object.getOwnPropertySymbols(SealedRound.prototype).map(String),
      sealKeys: Reflect.ownKeys(sealed).map(String),
      sealSymbols: Object.getOwnPropertySymbols(sealed).length,
      claim: attempt(() => sealedModule.claimSealedRoundOpener()),
      claimAgain: attempt(() => sealedModule.claimSealedRoundOpener()),
    };
    // Every reachable function and accessor, called with the seal: none hands out the script.
    let leaked = 0;
    for (const target of [SealedRound, SealedRound.prototype, sealed, sealedModule]) {
      for (const key of Reflect.ownKeys(target)) {
        const d = Reflect.getOwnPropertyDescriptor(target, key);
        for (const fn of [d.value, d.get]) {
          if (typeof fn !== "function" || fn === SealedRound || key === "discard") continue;
          try {
            const v = fn.call(sealed, sealed);
            if (v === script || typeof v === "function") leaked += 1;
          } catch {
            // refused
          }
        }
      }
    }
    r.leaked = leaked;
    r.stateAfterProbes = sealed.state;
    // A fresh module instance (module cache entry deleted): its own opener, its own brand.
    delete require.cache[sealedPath];
    const freshModule = require(sealedPath);
    const freshOpen = freshModule.claimSealedRoundOpener();
    r.freshOpensOriginal = attempt(() => freshOpen(sealed));
    r.freshInstanceOf = sealed instanceof freshModule.SealedRound;
    r.stateAfterFresh = sealed.state;
    return emit(r);
  }

  if (scenario === "loss" || scenario === "prepfail") {
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    });
    const clock = new SimulatedClock(0n);
    const s = GlobalRoundScheduler.create({ clock, source });
    s.start();
    // Wait (real time) for whatever the patched worker does, then drive tick by tick.
    for (let k = 0; k < 20_000 && s.state !== "halted"; k++) {
      clock.advanceNs(NS_PER_TICK + 1n);
      s.poll();
      const t0 = Date.now();
      while (
        s.residency().next === "requested" &&
        s.state !== "halted" &&
        Date.now() - t0 < 10_000
      ) {
        await turn();
      }
      // Give a worker exit (no pending request) time to reach the controller.
      if (k % 50 === 0) await new Promise((r) => setTimeout(r, 5));
    }
    const report = { events: s.events(), snapshot: s.snapshot(), sourceState: source.state };
    await s.close().catch(() => undefined);
    return emit(report);
  }

  if (scenario === "integrity") {
    let source = null;
    const start = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
    }).then(
      (s) => {
        source = s;
        return { ok: true };
      },
      (e) => ({ ok: false, error: errorOf(e) }),
    );
    const create =
      source === null
        ? null
        : attempt(() => GlobalRoundScheduler.create({ clock: new SimulatedClock(0n), source }));
    if (source !== null) await source.close();
    return emit({ start, create });
  }

  // ---- P8-4c-1 Stage A: synthetic betting, cashout timing, lag guard (no money) ------------

  const T = (epoch, k) => modules.tickInstantNs(epoch, k);
  const placeCmd = (roundId, i, requestId) => ({
    type: "bet.place",
    requestId,
    player: `p${i >> 1}`,
    slot: i & 1,
    roundId,
    stake: 100 + i,
  });
  const cashCmd = (roundId, i, requestId) => ({
    type: "bet.cashout",
    requestId,
    player: `p${i >> 1}`,
    slot: i & 1,
    roundId,
  });

  if (scenario === "betting") {
    // The public vector chain through the real worker and the compiled driver. Polls land on
    // every tick instant; commands land at the start of their receipt interval, at its end before
    // the poll of that instant, or at its end after it (the exact-instant tie). 1,200 bets per
    // round; one cashout per dive boundary k = 1, 2, … (≤ 1,000) until one is refused; a second cashout at
    // k = 1 with another receipt. The test checks every decision against the in-process scripts.
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
      vectorSalt: arg,
    });
    const inner = new SimulatedClock(5_000_000_000n);
    let reads = 0;
    const clock = {
      nowNs() {
        reads += 1;
        return inner.nowNs();
      },
    };
    const s = GlobalRoundScheduler.create({ clock, source, eventCapacity: 4096 });
    const report = { notStarted: attempt(() => s.submit({})), rounds: [] };
    const epoch = inner.nowNs();
    s.start();
    await awaitDelivery(s);
    let tick = 0;
    const pollTo = async (k) => {
      while (tick < k && s.state !== "halted") {
        tick += 1;
        inner.setNs(T(epoch, tick));
        s.poll();
        await awaitDelivery(s);
      }
    };
    const readsPerSubmit = new Set();
    /** variant 0: T(g−1) + 1; 1: T(g) before the poll of g; 2: T(g) after it (the tie). */
    const submitAt = async (g, variant, command) => {
      await pollTo(variant === 2 ? g : g - 1);
      inner.setNs(variant === 0 ? T(epoch, g - 1) + 1n : T(epoch, g));
      const before = reads;
      const d = s.submit(command);
      readsPerSubmit.add(reads - before);
      return d;
    };
    const BETS = 1200;
    let lastRound = 0;
    while (s.state !== "halted") {
      const r = s.snapshot().round;
      if (r === null || r.number === lastRound) {
        await pollTo(tick + 1);
        continue;
      }
      lastRound = r.number; // opened at the last polled tick
      if (r.openedAtTick !== tick) throw new Error("round opened between polls");
      const open = r.openedAtTick;
      const out = { n: r.number, open, places: {}, cashouts: [], twin: null };
      const plan = [];
      for (let i = 0; i < BETS; i++) {
        plan.push({ i, g: open + 1 + Math.floor((i * 300) / BETS), v: i % 3 });
      }
      plan.sort((a, b) => a.g - b.g || a.v - b.v || a.i - b.i);
      for (const { i, g, v } of plan) {
        const d = await submitAt(g, v, placeCmd(r.roundId, i, `b${r.number}-${i}`));
        const key = d.accepted ? "accepted" : d.code;
        out.places[key] = (out.places[key] ?? 0) + 1;
      }
      // One cashout per dive boundary k ≤ 1,000 until refused (bets 1,000 … 1,198 stay open, so a
      // long floor round keeps bonus-eligible bets); bet BETS − 1 is the twin at k = 1.
      for (let k = 1; k <= 1000; k++) {
        const g = open + 300 + k;
        const v = k % 3;
        const d = await submitAt(g, v, cashCmd(r.roundId, k - 1, `c${r.number}-${k}`));
        const terminal = s
          .events()
          .find(
            (e) =>
              (e.type === "round.crashed" || e.type === "round.impact") && e.round === r.number,
          );
        out.cashouts.push({
          k,
          v,
          accepted: d.accepted,
          code: d.code,
          multiplier: d.multiplier,
          diveBoundary: d.diveBoundary,
          boundaryTick: d.boundaryTick,
          terminalPublicAtView: terminal !== undefined && terminal.tick <= g - 1,
        });
        if (k === 1) {
          const twin = await submitAt(
            g,
            v === 2 ? 2 : v + 1,
            cashCmd(r.roundId, BETS - 1, `t${r.number}`),
          );
          out.twin = {
            accepted: twin.accepted,
            multiplier: twin.multiplier,
            boundaryTick: twin.boundaryTick,
          };
        }
        if (!d.accepted) break;
      }
      // Play the round to its end, then record its bets.
      while (s.state !== "halted" && s.snapshot().round?.number === r.number)
        await pollTo(tick + 1);
      const bets = s.bets(r.number);
      out.bets = {};
      for (const b of bets.bets) {
        const key = `${b.status}:${b.bonusEligible}`;
        out.bets[key] = (out.bets[key] ?? 0) + 1;
      }
      out.lastCashed = bets.bets.filter((b) => b.status === "cashed").at(-1) ?? null;
      report.rounds.push(out);
    }
    report.digest = s.digest;
    report.events = s.events();
    report.snapshot = s.snapshot();
    report.readsPerSubmit = [...readsPerSubmit];
    report.betStats = s.betStats();
    report.lagStats = s.lagStats();
    // P8-4c-2: the diagnostic lag alerts (bounded pull; never part of the event log).
    report.lagAlerts = s.lagAlerts();
    report.lagAlertsAfter1 = s.lagAlerts(1);
    report.lagAlertsBadSeq = attempt(() => s.lagAlerts(-1));
    report.afterHalt = s.submit(placeCmd("ab".repeat(32), 0, "late"));
    await s.close();
    return emit(report);
  }

  if (scenario === "betting-lag") {
    // LG-1 through the compiled driver: an invalid threshold is refused without using up the
    // process's one scheduler; a 300 ms stall in round 1's dive suspends round 2's bets only; an
    // exact-threshold (250 ms) stall in round 3 suspends nothing.
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
      vectorSalt: "A",
    });
    const clock = new SimulatedClock(5_000_000_000n);
    const report = {
      invalid: [0, 60_001, 1.5, "250", null].map((v) =>
        attempt(() => GlobalRoundScheduler.create({ clock, source, lagThresholdMs: v })),
      ),
    };
    const s = GlobalRoundScheduler.create({ clock, source, lagThresholdMs: 250 });
    const epoch = clock.nowNs();
    s.start();
    await awaitDelivery(s);
    let tick = 0;
    const pollTo = async (k, stallNs = 0n) => {
      while (tick < k && s.state !== "halted") {
        tick += 1;
        clock.setNs(T(epoch, tick) + stallNs);
        s.poll();
        tick = modules.ticksElapsed(epoch, clock.nowNs());
        await awaitDelivery(s);
      }
    };
    const stalls = { 1: 300_000_000n, 3: 250_000_000n };
    report.decisions = {};
    for (let n = 1; n <= 5; n++) {
      while (s.snapshot().round?.number !== n) await pollTo(tick + 1);
      const r = s.snapshot().round;
      await pollTo(r.openedAtTick + 99);
      clock.setNs(T(epoch, r.openedAtTick + 100));
      report.decisions[`place${n}`] = s.submit(placeCmd(r.roundId, 0, `p${n}`));
      await pollTo(r.openedAtTick + 300);
      clock.setNs(T(epoch, r.openedAtTick + 301));
      report.decisions[`cash${n}`] = s.submit(cashCmd(r.roundId, 0, `c${n}`));
      if (stalls[n] !== undefined) await pollTo(r.openedAtTick + 302, stalls[n]);
    }
    report.lagStats = s.lagStats();
    // P8-4c-2: the diagnostic lag alerts (bounded pull; never part of the event log).
    report.lagAlerts = s.lagAlerts();
    report.lagAlertsAfter1 = s.lagAlerts(1);
    report.lagAlertsBadSeq = attempt(() => s.lagAlerts(-1));
    report.events = s.events();
    s.stop();
    report.afterStop = s.submit(placeCmd("ab".repeat(32), 0, "x"));
    await s.close();
    return emit(report);
  }

  if (scenario === "betting-lag-open") {
    // Stage A.1 C-1 (owner decision LG-1 startup behaviour): ONE late catch-up (a 300 ms stall,
    // threshold 250 ms) whose range crosses a round's opening tick moves the public lastRound from
    // `before` to `after` = before + 1, so LG-1 suspends bet.place in rounds before + 1 … after + 1:
    // the round that catch-up opened AND the round after it; the round after those admits again.
    // Twice through the compiled driver: across round 1's opening (the startup tick, after the
    // scheduler start) and across round 3's end, which is round 4's opening (gap 0), mid-run.
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
      vectorSalt: "A",
    });
    const clock = new SimulatedClock(5_000_000_000n);
    const s = GlobalRoundScheduler.create({ clock, source, lagThresholdMs: 250 });
    const epoch = clock.nowNs();
    s.start();
    await awaitDelivery(s);
    let tick = 0;
    const pollTo = async (k) => {
      while (tick < k && s.state !== "halted") {
        tick += 1;
        clock.setNs(T(epoch, tick));
        s.poll();
        tick = modules.ticksElapsed(epoch, clock.nowNs());
        await awaitDelivery(s);
      }
    };
    const view = () => {
      const v = s.snapshot();
      return {
        tick: v.tick,
        lastRound: v.lastRound,
        round: v.round?.number ?? null,
        openedAtTick: v.round?.openedAtTick ?? null,
        phase: v.round?.phase ?? null,
      };
    };
    // Every tick up to openTick − 1 on time, then the one late poll at instant(openTick) + 300 ms.
    const crossing = async (openTick) => {
      await pollTo(openTick - 1);
      const pre = view();
      const breachesBefore = s.lagStats().breaches;
      clock.setNs(T(epoch, openTick) + 300_000_000n);
      s.poll();
      tick = modules.ticksElapsed(epoch, clock.nowNs());
      await awaitDelivery(s);
      const st = s.lagStats();
      return {
        openTick,
        pre,
        post: view(),
        newBreaches: st.breaches - breachesBefore,
        suspendedRounds: st.suspendedRounds,
      };
    };
    // One bet.place, received inside round n's betting window (10 ticks after the later of its
    // opening and the current tick).
    const placeIn = async (n) => {
      while (s.snapshot().round?.number !== n && s.state !== "halted") await pollTo(tick + 1);
      const r = s.snapshot().round;
      const at = Math.max(r.openedAtTick, tick) + 10;
      await pollTo(at - 1);
      clock.setNs(T(epoch, at));
      return s.submit(placeCmd(r.roundId, 0, `p${n}`));
    };
    const { ADMISSION_DEADLINE_TICKS } = load("server/src/scheduler/timeline.js");
    const report = { decisions: {} };
    // Round 1 opens at tick ADMISSION_DEADLINE_TICKS after the start (timeline.ts).
    report.startup = await crossing(ADMISSION_DEADLINE_TICKS);
    for (const n of [1, 2, 3]) report.decisions[`place${n}`] = await placeIn(n);
    // Round 3 to its last phase (crashed / chests), whose end tick is round 4's opening tick.
    while (
      s.state !== "halted" &&
      !(
        s.snapshot().round?.number === 3 && ["crashed", "chests"].includes(s.snapshot().round.phase)
      )
    ) {
      await pollTo(tick + 1);
    }
    report.midRun = await crossing(s.snapshot().round.phaseEndsAtTick);
    for (const n of [4, 5, 6]) report.decisions[`place${n}`] = await placeIn(n);
    report.lagStats = s.lagStats();
    // P8-4c-2: the diagnostic lag alerts (bounded pull; never part of the event log).
    report.lagAlerts = s.lagAlerts();
    report.lagAlertsAfter1 = s.lagAlerts(1);
    report.lagAlertsBadSeq = attempt(() => s.lagAlerts(-1));
    report.events = s.events();
    report.state = s.state;
    s.stop();
    await s.close();
    return emit(report);
  }

  if (scenario === "live") {
    // 1,000+ REAL engine rounds (a fresh development chain prepared in process), each played by
    // the compiled pure core through a test seal, with the compiled bet book deciding exactly as
    // the driver does (catch-up to g − 1, the snapshot at g − 1). Every dive tick's public
    // multiplier, every terminal fact and every cashout is compared with the round's RoundScript.
    const rounds = Number(arg ?? 1000);
    const { createOfflineRoundEnvironment } = load("server/src/round/prepare.js");
    const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
    const { SchedulerCore } = load("server/src/scheduler/core.js");
    const { sealRoundScript } = load("server/src/scheduler/sealed.js");
    const { BetBook, receiptBoundaryTick } = load("server/src/scheduler/bet-book.js");
    const { roundEndTick } = load("server/src/scheduler/timeline.js");
    const crypto = createNodeFairnessCrypto();
    const env = createOfflineRoundEnvironment({ mode: "development", crypto });
    const chain = await env.createChain({ length: rounds });
    const salt = new Uint8Array(32).fill(0x5a);
    const scripts = [null];
    const t0 = performance.now();
    for (let i = 1; i <= rounds; i++) {
      scripts.push(await env.prepareScript(chain.chainId, `live-${i}`, salt));
    }
    const prepareMs = performance.now() - t0;
    env.close();
    const core = new SchedulerCore({
      chain: { chainId: chain.chainId, chainLength: rounds, fv: 1 },
      hash: crypto.hash,
    });
    const book = new BetBook();
    const epoch = 7_000_000_003n;
    let observed = 0;
    let prevView = null;
    const apply = (effects) => {
      for (const e of effects) {
        if (e.type === "prepare") apply(core.deliver(sealRoundScript(scripts[e.roundNumber])));
        else if (e.type === "reveal") {
          apply(
            core.revealed({
              chainIndex: e.roundNumber,
              seed: e.roundNumber.toString(16).padStart(64, "0"),
              previousLink: chain.chainId,
              salt: "5a".repeat(32),
            }),
          );
        }
      }
    };
    const observe = () => {
      if (core.eventTotal === observed) return;
      book.observe(core.events(observed));
      observed = core.eventTotal;
    };
    const advance = (target) => {
      if (target <= core.tick) return apply(core.advanceTo(target));
      apply(core.advanceTo(target - 1));
      prevView = core.snapshot();
      apply(core.advanceTo(target));
    };
    const poll = (k) => {
      advance(k);
      observe();
    };
    const submit = (command, at) => {
      const g = receiptBoundaryTick(epoch, at);
      advance(g - 1);
      const view = core.tick === g - 1 ? core.snapshot() : prevView;
      const d = book.decide(command, {
        boundaryTick: g,
        receivedNs: at,
        view,
        betsSuspended: false,
      });
      observe();
      return d;
    };
    apply(core.start());
    observe();
    const stats = {
      rounds: 0,
      crash: 0,
      floor: 0,
      instant: 0,
      diveTicksChecked: 0,
      decisions: 0,
      accepted: 0,
      maxDive: 0,
    };
    const mismatches = [];
    const bad = (what) => {
      if (mismatches.length < 20) mismatches.push(what);
    };
    let tick = 0;
    let open = 240;
    for (let n = 1; n <= rounds; n++) {
      const sc = scripts[n].secretContent();
      const D = sc.exitDiveTick - 300;
      const end = open + roundEndTick(sc.outcome, sc.exitDiveTick);
      stats.rounds += 1;
      stats[sc.outcome] += 1;
      if (D === 1) stats.instant += 1;
      stats.maxDive = Math.max(stats.maxDive, D);
      const ks = [1, D - 1, D, D + 1].filter((k, i, a) => k >= 1 && a.indexOf(k) === i);
      const shared = 1 + ((n * 7919) % (D + 1));
      const cmds = [];
      const players = ks.length + 3;
      for (let i = 0; i < players; i++) {
        cmds.push({ at: T(epoch, open + 1 + i * 37) - BigInt(i % 3), i, place: true });
      }
      ks.forEach((k, i) => {
        const g = open + 300 + k;
        cmds.push({ at: n % 2 === 0 ? T(epoch, g - 1) + 1n : T(epoch, g), i, k });
      });
      cmds.push({ at: T(epoch, open + 300 + shared - 1) + 1n, i: ks.length, k: shared });
      cmds.push({ at: T(epoch, open + 300 + shared), i: ks.length + 1, k: shared });
      cmds.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      let ci = 0;
      while (tick < end) {
        const next = T(epoch, tick + 1);
        while (ci < cmds.length && (cmds[ci].at < next || (n % 2 === 0 && cmds[ci].at === next))) {
          const c = cmds[ci++];
          const roundId = core.snapshot().round.roundId;
          const d = submit(
            c.place ? placeCmd(roundId, c.i * 2, `b${n}`) : cashCmd(roundId, c.i * 2, `c${n}`),
            c.at,
          );
          stats.decisions += 1;
          if (d.accepted) stats.accepted += 1;
          if (c.place && !d.accepted) bad({ n, place: c.i, code: d.code });
          if (!c.place) {
            const want =
              c.k <= D
                ? { accepted: true, multiplier: sc.samples.multiplier[c.k - 1], diveBoundary: c.k }
                : { accepted: false, code: "not-diving" };
            for (const [key, value] of Object.entries(want)) {
              if (d[key] !== value) bad({ n, k: c.k, D, key, got: d[key], want: value });
            }
          }
        }
        tick += 1;
        poll(tick);
        const snap = core.snapshot();
        if (snap.round && snap.round.number === n) {
          const rr = tick - open;
          if (snap.round.phase === "diving") {
            stats.diveTicksChecked += 1;
            if (snap.round.multiplier !== sc.samples.multiplier[rr - 300]) {
              bad({ n, rr, got: snap.round.multiplier, want: sc.samples.multiplier[rr - 300] });
            }
          }
          if (rr === sc.exitDiveTick) {
            const phase = sc.outcome === "crash" ? "crashed" : "impact";
            if (snap.round.phase !== phase) bad({ n, rr, phase: snap.round.phase });
            if (snap.round.crashAt !== (sc.outcome === "crash" ? sc.crashAt : null)) {
              bad({ n, crashAt: snap.round.crashAt });
            }
            if (snap.round.jackpot !== sc.jackpot) bad({ n, jackpot: snap.round.jackpot });
          }
          if (
            snap.round.chests !== null &&
            JSON.stringify(snap.round.chests) !== JSON.stringify(sc.chests)
          ) {
            bad({ n, chests: snap.round.chests });
          }
        }
      }
      if (ci !== cmds.length) bad({ n, unsent: cmds.length - ci });
      for (const b of book.round(n).bets) {
        const want =
          b.cashout !== null
            ? "cashed:false"
            : sc.outcome === "floor"
              ? "floor:true"
              : "lost:false";
        if (`${b.status}:${b.bonusEligible}` !== want) bad({ n, bet: b.betId, status: b.status });
      }
      open = end;
    }
    return emit({
      chainLength: rounds,
      prepareMs: Math.round(prepareMs),
      stats,
      mismatches,
      lastRound: core.snapshot().lastRound,
      bookFailed: book.failed,
      digest: core.digest,
    });
  }

  // ---- P8-4c-2 Stage A: live record = precomputed RoundScript (regression gate) -----------------
  //
  // The LIVE RECORD of a run is the scheduler's public event log and its public snapshot after
  // EVERY processed tick. The PRECOMPUTED record is each round's RoundScript, prepared
  // independently in another process (`record`) or in process (`record-dev`), turned into the
  // expected events by the independent reference model (reference-model.cjs: fixed timeline
  // durations, node:crypto ids and digest) and into the expected snapshot of every tick (the
  // model's reduction; while diving, the multiplier of that exact tick is the script's sample).
  // Each scenario compares tick by tick and reports counts, a coverage census, the total number of
  // mismatches, the first mismatching tick and at most 20 mismatches (each with the whole live and
  // expected snapshot or decision); the test asserts zero mismatches and the coverage.
  //
  // Stage A.1 (C-2): the per-tick dive multipliers on BOTH sides come from the same preparation
  // code (worker vs in-process probe), and the event digest does not contain them, so equality here
  // cannot detect a defect shared by both sides. `record` therefore also returns the LIVE dive
  // multiplier series (`liveMultipliers`, per round, from the live snapshots) so the test can check
  // it against a test-only golden digest of the vector A / B series ("AQDV-MS1"). The engine-wide
  // anchor remains E0 (engine bundle 2d1e5bf8… + the E0 golden fixtures).
  const ref = require(path.join(__dirname, "reference-model.cjs"));
  const { isDeepStrictEqual } = require("node:util");
  /** Bounded mismatch collector: total count, first tick, first 20 entries. */
  const newMismatches = () => {
    const m = { list: [], total: 0, firstTick: null };
    m.bad = (x) => {
      m.total += 1;
      if (m.firstTick === null && typeof x.tick === "number") m.firstTick = x.tick;
      if (m.list.length < 20) m.list.push(x);
    };
    return m;
  };
  /**
   * Compares one live snapshot with the model's; returns the expected snapshot used. `series`
   * (optional, one array per round) receives the LIVE multiplier of every dive tick in order.
   */
  const recordChecker = (model, multipliersOf, stats, bad, series = null) => {
    const red = ref.snapshotReducer();
    let mi = 0;
    return (t, got) => {
      while (mi < model.events.length && model.events[mi].tick <= t) red.apply(model.events[mi++]);
      const want = red.at(t);
      const r = want.round;
      if (r !== null && r.multiplier === "live") {
        r.multiplier = multipliersOf(r.number)[t - r.openedAtTick - 300];
        stats.diveTicksChecked += 1;
        if (series !== null) {
          const live = got !== null && typeof got === "object" ? got.round : null;
          series[r.number - 1].push(
            live !== null && typeof live === "object" ? live.multiplier : null,
          );
        }
      }
      stats.ticksChecked += 1;
      if (r !== null) stats.phaseTicks[r.phase] = (stats.phaseTicks[r.phase] ?? 0) + 1;
      if (!isDeepStrictEqual(got, want)) bad({ tick: t, got, want });
      return want;
    };
  };
  const newRecordStats = () => ({ ticksChecked: 0, diveTicksChecked: 0, phaseTicks: {} });
  /** Per-round census of what the precomputed record covers (public facts + counts only). */
  const censusOf = (facts) =>
    facts.map((f, i) => ({
      n: i + 1,
      outcome: f.outcome,
      D: f.exitDiveTick - 300,
      boosts: f.boostTicks.length,
    }));

  if (scenario === "record") {
    // The public vector chain through the REAL worker and the COMPILED driver on a SimulatedClock
    // polled at every tick instant. `arg2`: the expected-record file written by the test from the
    // `facts` and `samples` probes (other processes): { chainId, facts, multipliers }. Synthetic
    // bets and cashouts at k = 1, D − 1, D, D + 1 are submitted at their exact boundary instants
    // (before that tick's poll) so the same run also checks the terminal decisions.
    const expected = JSON.parse(require("node:fs").readFileSync(arg2, "utf8"));
    const model = ref.referenceLog(expected.chainId, expected.facts.length, expected.facts);
    const source = await PrepWorkerRoundSource.start({
      mode: "test",
      chain: "public-test-vectors",
      vectorSalt: arg,
    });
    const clock = new SimulatedClock(5_000_000_000n);
    const s = GlobalRoundScheduler.create({ clock, source, eventCapacity: 4096 });
    const epoch = clock.nowNs();
    const stats = newRecordStats();
    const mm = newMismatches();
    const bad = mm.bad;
    const liveMultipliers = expected.facts.map(() => []);
    const check = recordChecker(
      model,
      (n) => expected.multipliers[n - 1],
      stats,
      bad,
      liveMultipliers,
    );
    // The command plan, from the expected record (public opening ticks; D from the script).
    const plan = new Map();
    const at = (g, c) => plan.set(g, [...(plan.get(g) ?? []), c]);
    expected.facts.forEach((f, i) => {
      const n = i + 1;
      const open = model.opens[i];
      const D = f.exitDiveTick - 300;
      const ks = [1, D - 1, D, D + 1].filter((k, j, a) => k >= 1 && a.indexOf(k) === j);
      ks.forEach((k, j) => {
        at(open + 10 + j, { n, place: true, j });
        at(open + 300 + k, { n, place: false, j, k, D });
      });
    });
    const decisions = { checked: 0, accepted: 0, notDiving: 0 };
    s.start();
    await awaitDelivery(s);
    check(0, s.snapshot());
    let tick = 0;
    while (s.state !== "halted") {
      tick += 1;
      clock.setNs(T(epoch, tick));
      for (const c of plan.get(tick) ?? []) {
        const roundId = ref.roundId(expected.chainId, c.n, c.n);
        const d = s.submit(
          c.place
            ? placeCmd(roundId, c.j, `rp${c.n}-${c.j}`)
            : cashCmd(roundId, c.j, `rc${c.n}-${c.j}`),
        );
        decisions.checked += 1;
        if (d.accepted) decisions.accepted += 1;
        if (c.place) {
          if (!d.accepted) bad({ n: c.n, place: c.j, code: d.code });
          continue;
        }
        const want =
          c.k <= c.D
            ? {
                accepted: true,
                multiplier: expected.multipliers[c.n - 1][c.k - 1],
                diveBoundary: c.k,
                boundaryTick: tick,
              }
            : { accepted: false, code: "not-diving", boundaryTick: tick };
        if (!want.accepted) decisions.notDiving += 1;
        for (const [key, value] of Object.entries(want)) {
          if (d[key] !== value) bad({ n: c.n, k: c.k, D: c.D, key, got: d[key], want: value });
        }
      }
      s.poll();
      await awaitDelivery(s);
      check(tick, s.snapshot());
      if (tick > model.end + 10) throw new Error("no halt");
    }
    const report = {
      chain: source.chain,
      modelEnd: model.end,
      finalTick: tick,
      eventsEqual: isDeepStrictEqual(s.events(), model.events),
      eventCount: s.events().length,
      digest: s.digest,
      modelDigest: model.digest,
      stats,
      decisions,
      census: censusOf(expected.facts),
      mismatchTotal: mm.total,
      firstMismatchTick: mm.firstTick,
      mismatches: mm.list,
      liveMultipliers,
      lagAlerts: s.lagAlerts(),
    };
    await s.close();
    return emit(report);
  }

  if (scenario === "record-dev") {
    // `arg` REAL engine rounds of a fresh development chain, prepared in process, played by the
    // COMPILED pure core through test seals (exactly as the `live` scenario) and checked at EVERY
    // tick and event against the reference model built from the scripts' own content.
    //
    // Stage A.1 (C-1): NOT REPLAYABLE. The development chain's seeds are generated at random in
    // this process and are never disclosed (no seed, salt-derived key or secret is emitted), so a
    // failing chain cannot be re-created. The report names it by its PUBLIC chain id (the chain
    // commitment, already public in every round id) and round count, and carries the mismatch
    // diagnostics (total, first tick, first 20 with the whole live and expected snapshot); a failure
    // is diagnosed from those alone. Vectors A / B (`record`) are the reproducible part.
    const rounds = Number(arg ?? 1000);
    const { createOfflineRoundEnvironment } = load("server/src/round/prepare.js");
    const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
    const { SchedulerCore } = load("server/src/scheduler/core.js");
    const { sealRoundScript } = load("server/src/scheduler/sealed.js");
    const crypto = createNodeFairnessCrypto();
    const env = createOfflineRoundEnvironment({ mode: "development", crypto });
    const chain = await env.createChain({ length: rounds });
    const salt = new Uint8Array(32).fill(0x6b);
    const scripts = [null];
    const facts = [];
    const multipliers = [];
    for (let i = 1; i <= rounds; i++) {
      const script = await env.prepareScript(chain.chainId, `record-${i}`, salt);
      scripts.push(script);
      const sc = script.secretContent();
      facts.push({
        outcome: sc.outcome,
        exitDiveTick: sc.exitDiveTick,
        crashAt: sc.crashAt,
        jackpot: sc.jackpot,
        chests: sc.chests,
        boostTicks: sc.creatures
          .filter((c) => c.kind === "goldfish" && c.consumedTick !== null)
          .map((c) => c.consumedTick),
      });
      multipliers.push(sc.samples.multiplier);
    }
    env.close();
    const model = ref.referenceLog(chain.chainId, rounds, facts);
    const core = new SchedulerCore({
      chain: { chainId: chain.chainId, chainLength: rounds, fv: 1 },
      hash: crypto.hash,
      eventCapacity: 65_536,
    });
    const apply = (effects) => {
      for (const e of effects) {
        if (e.type === "prepare") apply(core.deliver(sealRoundScript(scripts[e.roundNumber])));
        else if (e.type === "reveal") {
          apply(
            core.revealed({
              chainIndex: e.roundNumber,
              seed: e.roundNumber.toString(16).padStart(64, "0"),
              previousLink: chain.chainId,
              salt: "6b".repeat(32),
            }),
          );
        }
      }
    };
    const stats = newRecordStats();
    const mm = newMismatches();
    const check = recordChecker(model, (n) => multipliers[n - 1], stats, mm.bad);
    apply(core.start());
    check(0, core.snapshot());
    let tick = 0;
    while (core.state !== "halted") {
      tick += 1;
      apply(core.advanceTo(tick));
      check(tick, core.snapshot());
      if (tick > model.end + 10) throw new Error("no halt");
    }
    const census = censusOf(facts);
    return emit({
      chainId: chain.chainId,
      chainLength: rounds,
      replayable: false,
      modelEnd: model.end,
      finalTick: tick,
      eventTotal: core.eventTotal,
      eventsEqual: isDeepStrictEqual(core.events(), model.events),
      digestEqual: core.digest === model.digest,
      stats,
      summary: {
        crash: census.filter((c) => c.outcome === "crash").length,
        floor: census.filter((c) => c.outcome === "floor").length,
        instant: census.filter((c) => c.D === 1).length,
        boosted: census.filter((c) => c.boosts > 0).length,
        boosts: census.reduce((a, c) => a + c.boosts, 0),
        maxDive: Math.max(...census.map((c) => c.D)),
      },
      mismatchTotal: mm.total,
      firstMismatchTick: mm.firstTick,
      mismatches: mm.list,
    });
  }

  if (scenario === "samples") {
    // The public vector chain's RoundScripts prepared in process, independently of the worker:
    // per round the outcome, exit tick and dive multiplier series (public test vectors only).
    const bridge = load("server/src/fairness.js");
    const { createOfflineRoundEnvironment } = load("server/src/round/prepare.js");
    const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
    const V = bridge.FAIRNESS_DEV_VECTORS_V1;
    const env = createOfflineRoundEnvironment({ mode: "test", crypto: createNodeFairnessCrypto() });
    const chain = await env.importPublicTestVectorChain();
    const salt = bridge.hexToBytes(arg === "B" ? V.saltBHex : V.saltAHex);
    const rounds = [];
    for (let i = 1; i <= 8; i++) {
      const s = (await env.prepareScript(chain.chainId, `samples-${i}`, salt)).secretContent();
      rounds.push({
        outcome: s.outcome,
        D: s.exitDiveTick - 300,
        crashAt: s.crashAt,
        jackpot: s.jackpot,
        multipliers: [...s.samples.multiplier],
      });
    }
    env.close();
    return emit({ chainId: chain.chainId, rounds });
  }

  if (scenario === "bench") {
    const rounds = Number(arg ?? 40);
    const source = await PrepWorkerRoundSource.start({
      mode: "development",
      chain: "random",
      chainLength: rounds,
    });
    const clock = new SimulatedClock(0n);
    const s = GlobalRoundScheduler.create({ clock, source, eventCapacity: 1024 });
    const mb = (x) => Math.round((x / 1048576) * 10) / 10;
    const memory = [];
    const pollMs = [];
    const waitMs = [];
    s.start();
    let lastRound = -1;
    while (s.state !== "halted") {
      clock.advanceNs(10n * NS_PER_TICK);
      const t0 = performance.now();
      s.poll();
      pollMs.push(performance.now() - t0);
      const w0 = performance.now();
      const before = s.residency().next;
      await awaitDelivery(s);
      if (before === "requested") waitMs.push(performance.now() - w0);
      const snap = s.snapshot();
      if (snap.lastRound !== lastRound && snap.lastRound % 10 === 0) {
        lastRound = snap.lastRound;
        const m = process.memoryUsage();
        memory.push({ round: snap.lastRound, heapMB: mb(m.heapUsed), rssMB: mb(m.rss) });
      }
    }
    const stats = (xs) => {
      const a = [...xs].sort((p, q) => p - q);
      const q = (p) => a[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)];
      const r3 = (v) => Math.round(v * 1000) / 1000;
      return { n: a.length, p50: r3(q(0.5)), p99: r3(q(0.99)), max: r3(a[a.length - 1]) };
    };
    const report = {
      snapshot: s.snapshot(),
      poll: stats(pollMs),
      delivery: stats(waitMs),
      memory,
      events: s.events().length,
      eventTotal: s.snapshot().lastSeq,
    };
    await s.close();
    return emit(report);
  }

  throw new Error(`unknown scenario ${scenario}`);
};

main().then(
  () => process.exit(0),
  (e) => {
    process.stdout.write(
      JSON.stringify({ fatal: errorOf(e), stack: String(e && e.stack), counters }),
    );
    process.exit(1);
  },
);
