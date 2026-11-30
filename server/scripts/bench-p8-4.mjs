// P8-4 closeout benchmark harness (P8-4c-2 Stage A): RoundScript precompute latency and the
// offline Global Round Scheduler's idle tick lag. PLAY MONEY ONLY; OFFLINE DEVELOPMENT ONLY;
// DIAGNOSTIC. It opens no socket and makes no network request, writes nothing unless `--out` is
// given, and changes no threshold: the targets below are docs/09 §29 P8-4 / §10.2 constants.
//
//   node scripts/bench-p8-4.mjs [options]          (from server/, after `npm run build`)
//
//   --build-dir <dir>           compiled build (default: ./dist). It must match the trusted
//                               manifest next to it (../integrity/engine-manifest.json): the
//                               runtime refuses any other build before it runs.
//   --precompute-rounds <n>     measured rounds (default 200; 1 … 5,000)
//   --precompute-warmup <n>     discarded first rounds (default 20; 0 … 1,000)
//   --lag-seconds <s>           idle scheduler run (default 60; 5 … 900)
//   --lag-warmup-seconds <s>    discarded first seconds of the run (default 5; 0 … 60, < run)
//   --timer-ms <ms>             poll timer (default 4 = authority/host.ts POLL_INTERVAL_MS; 1 … 50)
//   --threshold-ms <ms>         LG-1 lag threshold passed to the scheduler (default 250)
//   --timer-probe <n>           setTimeout probe iterations (default 300; 0 … 5,000)
//   --no-power                  do not query the power state (reported "not-queried")
//   --out <file>                also write the JSON report to <file>
//
// Output: ONE JSON document on stdout (schema "aquadive.bench.p8-4", version 1). Exit 0 when the
// measurement completed (whether or not a target is met), 1 on a runtime failure, 2 on a usage
// error.
//
// Methodology (also in the report):
//
// - Precompute: OfflineRoundEnvironment.prepareScript on the main thread for consecutive rounds
//   of a fresh random development chain (seed derivation, the sealed engine runner over the
//   betting countdown and the whole dive, RoundScript construction and its checks, offline
//   disposition and audit). Wall time per call from process.hrtime.bigint(); warm-up rounds
//   discarded. Statistics are nearest-rank percentiles (as lag-guard.ts). Measured on the MAIN
//   thread of this process, NOT inside the preparation worker and NOT under concurrent scheduler
//   load (the production placement); the chain is random, so values reproduce statistically only.
// - Tick lag: THE scheduler (GlobalRoundScheduler + the real PrepWorkerRoundSource, development
//   random chain) on the real monotonic clock (createMonotonicClock), polled by an IN-PROCESS
//   model of the Authority host's loop (a chained setTimeout with the same interval, run in this
//   process; NOT the isolated Authority host process), with no bets and no clients ("idle"). A
//   sample is the scheduler's own LG-1 sample: reading − instant(cursor + 1) for a poll that has
//   at least one tick due, where `reading` is the very clock reading the scheduler used (the
//   clock is wrapped to record it) and `cursor` is the public snapshot tick before the poll. The
//   guard's own statistics (lagStats) are reported beside it as a cross-check.
// - Timer resolution: measured setTimeout(timer-ms) delays and the smallest nonzero
//   process.hrtime.bigint() step. On Windows the default timer quantum is ≈ 15.6 ms, which bounds
//   achievable tick lag on this loop; that is a property of the host, reported, not corrected.
//
// Acceptance classification: D7 (tick lag p99 < 10 ms idle) is ALWAYS reported "NOT VERIFIED" by
// this tool. A non-Linux run is diagnostic only; a Linux run is candidate evidence that still
// needs independent review and an owner decision. Precompute < 50 ms is evaluated at p95 and
// reported "PROVISIONAL".

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "aquadive.bench.p8-4";
const SCHEMA_VERSION = 1;
/** docs/09 §29 P8-4 performance: "tick lag p99 < 10 ms idle" (D7). Fixed; not an option. */
const D7_TICK_LAG_P99_MS = 10;
/** docs/09 §10.2 / §29 P8-4 performance: "precompute < 50 ms" (provisional; at p95). Fixed. */
const PRECOMPUTE_TARGET_MS = 50;
const NS_PER_MS = 1e6;

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));

// ---- Options ---------------------------------------------------------------------------------

class UsageError extends Error {}

const OPTIONS = {
  "--build-dir": { key: "buildDir", kind: "path", def: join(SERVER_DIR, "dist") },
  "--precompute-rounds": { key: "precomputeRounds", kind: "int", def: 200, min: 1, max: 5000 },
  "--precompute-warmup": { key: "precomputeWarmup", kind: "int", def: 20, min: 0, max: 1000 },
  "--lag-seconds": { key: "lagSeconds", kind: "int", def: 60, min: 5, max: 900 },
  "--lag-warmup-seconds": { key: "lagWarmupSeconds", kind: "int", def: 5, min: 0, max: 60 },
  "--timer-ms": { key: "timerMs", kind: "int", def: 4, min: 1, max: 50 },
  "--threshold-ms": { key: "thresholdMs", kind: "int", def: 250, min: 1, max: 60_000 },
  "--timer-probe": { key: "timerProbe", kind: "int", def: 300, min: 0, max: 5000 },
  "--out": { key: "out", kind: "path", def: null },
  "--no-power": { key: "power", kind: "flag-false", def: true },
};

function parseArgs(argv) {
  const o = {};
  for (const spec of Object.values(OPTIONS)) o[spec.key] = spec.def;
  for (let i = 0; i < argv.length; i++) {
    const spec = OPTIONS[argv[i]];
    if (spec === undefined) throw new UsageError(`unknown option ${argv[i]}`);
    if (spec.kind === "flag-false") {
      o[spec.key] = false;
      continue;
    }
    const v = argv[++i];
    if (v === undefined) throw new UsageError(`${argv[i - 1]} needs a value`);
    if (spec.kind === "path") o[spec.key] = resolve(v);
    else {
      if (!/^\d+$/.test(v)) throw new UsageError(`${argv[i - 1]}: whole number expected`);
      const n = Number(v);
      if (n < spec.min || n > spec.max) {
        throw new UsageError(`${argv[i - 1]}: ${spec.min} … ${spec.max}`);
      }
      o[spec.key] = n;
    }
  }
  if (o.lagWarmupSeconds >= o.lagSeconds) {
    throw new UsageError("--lag-warmup-seconds must be below --lag-seconds");
  }
  return o;
}

// ---- Statistics ------------------------------------------------------------------------------

/** Nearest-rank summary in ms of values in ns (as lag-guard.ts); null fields when empty. */
function summary(ns) {
  const n = ns.length;
  if (n === 0)
    return { n: 0, minMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, meanMs: null };
  const a = Float64Array.from(ns).sort();
  const rank = (p) => a[Math.min(n - 1, Math.ceil(p * n) - 1)];
  const ms = (v) => Math.round((v / NS_PER_MS) * 1000) / 1000;
  let sum = 0;
  for (const v of a) sum += v;
  return {
    n,
    minMs: ms(a[0]),
    p50Ms: ms(rank(0.5)),
    p95Ms: ms(rank(0.95)),
    p99Ms: ms(rank(0.99)),
    maxMs: ms(a[n - 1]),
    meanMs: ms(sum / n),
  };
}

// ---- Environment -----------------------------------------------------------------------------

/** Mains power, only where the platform reports it reliably; otherwise "unknown". */
function powerState(enabled) {
  if (!enabled) return { source: "not-queried", state: "unknown" };
  try {
    if (process.platform === "win32") {
      const r = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.SystemInformation]::PowerStatus; " +
            "'{0}|{1}' -f $p.PowerLineStatus.ToString(), $p.BatteryLifePercent",
        ],
        { encoding: "utf8", timeout: 20_000, windowsHide: true },
      );
      const m = /^(Online|Offline|Unknown)\|([\d.,]+)\s*$/.exec((r.stdout ?? "").trim());
      if (r.status !== 0 || m === null) return { source: "win32-powerstatus", state: "unknown" };
      const state = m[1] === "Online" ? "ac" : m[1] === "Offline" ? "battery" : "unknown";
      const pct = Math.round(Number(m[2].replace(",", ".")) * 100);
      return {
        source: "win32-powerstatus",
        state,
        batteryPercent: Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null,
      };
    }
    if (process.platform === "linux") {
      const base = "/sys/class/power_supply";
      if (!existsSync(base)) return { source: "linux-sysfs", state: "unknown" };
      const mains = readdirSync(base).filter((d) => {
        try {
          return readFileSync(join(base, d, "type"), "utf8").trim() === "Mains";
        } catch {
          return false;
        }
      });
      if (mains.length === 0) return { source: "linux-sysfs", state: "unknown" };
      const online = mains.map((d) => readFileSync(join(base, d, "online"), "utf8").trim());
      return {
        source: "linux-sysfs",
        state: online.includes("1") ? "ac" : online.every((v) => v === "0") ? "battery" : "unknown",
      };
    }
  } catch {
    // fall through
  }
  return { source: process.platform, state: "unknown" };
}

function environment(buildDir) {
  const cpus = os.cpus();
  const manifestPath = resolve(buildDir, "..", "integrity", "engine-manifest.json");
  let manifestSha256 = null;
  try {
    manifestSha256 = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  } catch {
    // reported null; the runtime refuses an unverifiable build anyway
  }
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    node: process.version,
    v8: process.versions.v8,
    cpuModel: cpus[0]?.model ?? null,
    logicalCpus: cpus.length,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    loadAvg: process.platform === "win32" ? null : os.loadavg(),
    nodeEnv: process.env.NODE_ENV ?? null,
    trustedManifestSha256: manifestSha256,
  };
}

// ---- Measurements ----------------------------------------------------------------------------

const hr = process.hrtime.bigint;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Smallest nonzero hrtime step and setTimeout(timerMs) delays. */
async function timerResolution(timerMs, iterations) {
  let minStep = null;
  let prev = hr();
  for (let i = 0; i < 200_000; i++) {
    const t = hr();
    const d = t - prev;
    if (d > 0n && (minStep === null || d < minStep)) minStep = d;
    prev = t;
  }
  const delays = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = hr();
    await sleepMs(timerMs);
    delays.push(Number(hr() - t0));
  }
  return {
    hrtimeMinStepNs: minStep === null ? null : Number(minStep),
    setTimeout: { requestedMs: timerMs, iterations, delay: summary(delays) },
  };
}

async function precompute(load, rounds, warmup) {
  const { createOfflineRoundEnvironment } = load("server/src/round/prepare.js");
  const { createNodeFairnessCrypto } = load("server/src/fairness/crypto-node.js");
  const env = createOfflineRoundEnvironment({
    mode: "development",
    crypto: createNodeFairnessCrypto(),
  });
  const total = rounds + warmup;
  const chain = await env.createChain({ length: total });
  const salt = new Uint8Array(32).fill(0x42);
  const all = [];
  const crash = [];
  const floor = [];
  let maxDiveTicks = 0;
  const heapBefore = process.memoryUsage().heapUsed;
  for (let i = 1; i <= total; i++) {
    const t0 = hr();
    const script = await env.prepareScript(chain.chainId, `bench-${i}`, salt);
    const ns = Number(hr() - t0);
    if (i <= warmup) continue;
    // Outcome kind and dive length only (no seed, no sample, no digest leaves this function).
    const sc = script.secretContent();
    all.push(ns);
    (sc.outcome === "floor" ? floor : crash).push(ns);
    maxDiveTicks = Math.max(maxDiveTicks, sc.exitDiveTick - 300);
  }
  env.close();
  return {
    rounds,
    warmup,
    latency: summary(all),
    byOutcome: { crash: summary(crash), floor: summary(floor) },
    maxDiveTicks,
    heapDeltaMB: Math.round(((process.memoryUsage().heapUsed - heapBefore) / 1048576) * 10) / 10,
  };
}

async function tickLag(load, o) {
  const { createMonotonicClock, tickInstantNs, ticksElapsed } = load(
    "server/src/scheduler/clock.js",
  );
  const { PrepWorkerRoundSource } = load("server/src/scheduler/source.js");
  const { GlobalRoundScheduler } = load("server/src/scheduler/scheduler.js");
  // A round lasts at least 445 ticks (7.4 s): enough chain for the whole run, bounded.
  const chainLength = Math.min(512, Math.ceil(o.lagSeconds / 7.4) + 4);
  const source = await PrepWorkerRoundSource.start({
    mode: "development",
    chain: "random",
    chainLength,
  });
  const real = createMonotonicClock();
  let lastReading = 0n;
  const clock = {
    nowNs() {
      lastReading = real.nowNs();
      return lastReading;
    },
  };
  const s = GlobalRoundScheduler.create({ clock, source, lagThresholdMs: o.thresholdMs });
  const samples = [];
  const warmSamples = [];
  const pollNs = [];
  const intervals = [];
  let polls = 0;
  let pollsWithTickDue = 0;
  let maxTicksPerCatchUp = 0;
  s.start();
  const epoch = lastReading;
  const warmEnd = epoch + BigInt(o.lagWarmupSeconds) * 1_000_000_000n;
  const runEnd = epoch + BigInt(o.lagSeconds) * 1_000_000_000n;
  let haltedEarly = null;
  await new Promise((done) => {
    let last = hr();
    const step = () => {
      const fired = hr();
      intervals.push(Number(fired - last));
      last = fired;
      const cursor = s.snapshot().tick;
      const t0 = hr();
      try {
        s.poll();
      } catch {
        // failed closed: reported through the state below
      }
      pollNs.push(Number(hr() - t0));
      polls += 1;
      const reached = ticksElapsed(epoch, lastReading);
      if (reached > cursor) {
        pollsWithTickDue += 1;
        maxTicksPerCatchUp = Math.max(maxTicksPerCatchUp, reached - cursor);
        const lag = Number(lastReading - tickInstantNs(epoch, cursor + 1));
        (lastReading < warmEnd ? warmSamples : samples).push(lag);
      }
      if (s.state === "halted") {
        haltedEarly = s.snapshot().halted;
        return done();
      }
      if (lastReading >= runEnd) return done();
      setTimeout(step, o.timerMs);
    };
    setTimeout(step, o.timerMs);
  });
  const snapshot = s.snapshot();
  const guard = s.lagStats();
  const alerts = s.lagAlerts();
  try {
    s.stop();
  } catch {
    // already halted
  }
  await s.close();
  return {
    chainLength,
    timerMs: o.timerMs,
    thresholdMs: o.thresholdMs,
    seconds: o.lagSeconds,
    warmupSeconds: o.lagWarmupSeconds,
    polls,
    pollsWithTickDue,
    maxTicksPerCatchUp,
    lastTick: snapshot.tick,
    roundsOpened: snapshot.lastRound,
    haltedEarly,
    tickLag: summary(samples),
    warmupTickLag: summary(warmSamples),
    pollProcessing: summary(pollNs),
    timerInterval: summary(intervals),
    guard: {
      samples: guard.samples,
      retained: guard.retained,
      p50Ms: guard.p50Ns === null ? null : guard.p50Ns / NS_PER_MS,
      p99Ms: guard.p99Ns === null ? null : guard.p99Ns / NS_PER_MS,
      maxMs: guard.maxNs === null ? null : guard.maxNs / NS_PER_MS,
      breaches: guard.breaches,
      alerts: guard.alerts,
      alertsDropped: guard.alertsDropped,
      alertFailures: guard.alertFailures,
      // The guard also samples catch-ups run when a worker result arrives (not a poll), so it
      // may hold a few more samples than the harness: those are reported, never mixed in.
      harnessSamples: samples.length + warmSamples.length,
      guardOnlySamples: guard.samples - (samples.length + warmSamples.length),
      sampleCountConsistent: guard.samples >= samples.length + warmSamples.length,
    },
    lagAlerts: alerts,
  };
}

// ---- Main ------------------------------------------------------------------------------------

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`bench-p8-4: ${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
  if (process.env.NODE_ENV === "production") {
    process.stderr.write("bench-p8-4: refused under NODE_ENV=production (development only)\n");
    process.exit(2);
  }
  const requireBuild = createRequire(join(o.buildDir, "package.json"));
  const load = (rel) => requireBuild(join(o.buildDir, rel));
  const started = new Date().toISOString();
  const t0 = hr();
  const report = {
    schema: SCHEMA,
    version: SCHEMA_VERSION,
    tool: "server/scripts/bench-p8-4.mjs",
    started,
    environment: environment(o.buildDir),
    power: { start: powerState(o.power) },
    configuration: {
      buildDir: o.buildDir,
      precomputeRounds: o.precomputeRounds,
      precomputeWarmup: o.precomputeWarmup,
      lagSeconds: o.lagSeconds,
      lagWarmupSeconds: o.lagWarmupSeconds,
      timerMs: o.timerMs,
      thresholdMs: o.thresholdMs,
      timerProbeIterations: o.timerProbe,
    },
  };
  report.timerResolution = await timerResolution(o.timerMs, o.timerProbe);
  report.precompute = await precompute(load, o.precomputeRounds, o.precomputeWarmup);
  report.tickLag = await tickLag(load, o);
  report.power.end = powerState(o.power);
  const usage = process.resourceUsage();
  report.resources = {
    wallSeconds: Math.round(Number(hr() - t0) / 1e7) / 100,
    userCpuSeconds: Math.round(usage.userCPUTime / 1e4) / 100,
    systemCpuSeconds: Math.round(usage.systemCPUTime / 1e4) / 100,
    maxRssMB: Math.round(usage.maxRSS / 1024),
    // Resource kinds still active at the end (a TCP / UDP / DNS kind would mean network use).
    activeResources: [...new Set(process.getActiveResourcesInfo())].sort(),
  };
  const linux = process.platform === "linux";
  const p99 = report.tickLag.tickLag.p99Ms;
  const p95 = report.precompute.latency.p95Ms;
  const powered = report.power.start.state === "ac" && report.power.end.state === "ac";
  report.acceptance = {
    classification: linux ? "linux-candidate-evidence" : "diagnostic-only",
    d7: {
      requirement: `scheduler tick lag p99 < ${D7_TICK_LAG_P99_MS} ms, idle (docs/09 §29 P8-4)`,
      observedP99Ms: p99,
      withinTarget: p99 !== null && p99 < D7_TICK_LAG_P99_MS,
      status: "NOT VERIFIED",
      reason: linux
        ? "Linux run: candidate evidence only; formal D7 acceptance needs independent review and an owner decision"
        : `${process.platform} run: diagnostic only; D7 is judged on the owner-approved Linux test`,
    },
    precompute: {
      requirement: `RoundScript precompute < ${PRECOMPUTE_TARGET_MS} ms (docs/09 §10.2, §29 P8-4; evaluated at p95)`,
      observedP95Ms: p95,
      withinTarget: p95 !== null && p95 < PRECOMPUTE_TARGET_MS,
      status: "PROVISIONAL",
    },
    caveats: [
      powered
        ? null
        : "mains power not confirmed at start and end (battery or unknown): timings are not representative",
      report.tickLag.haltedEarly === null ? null : "the scheduler halted before the end of the run",
      report.tickLag.guard.sampleCountConsistent
        ? null
        : "the guard took fewer samples than the harness's polls (inconsistent measurement)",
    ].filter((c) => c !== null),
  };
  report.methodology = [
    "precompute: OfflineRoundEnvironment.prepareScript wall time per round on the main thread (hrtime), not inside the preparation worker and not under concurrent scheduler load, development random chain, warm-up rounds discarded, nearest-rank percentiles",
    "tick lag: GlobalRoundScheduler + real PrepWorkerRoundSource on createMonotonicClock, polled by an in-process model of the authority/host.ts loop (chained setTimeout(timer-ms) in this process, not the isolated Authority host process), no bets, no clients; sample = the scheduler's own reading − instant(cursor + 1) for polls with a tick due; warm-up seconds discarded; guard statistics as cross-check",
    "timer resolution: smallest nonzero hrtime step over 200,000 reads; measured setTimeout(timer-ms) delays",
    "power: Windows SystemInformation.PowerStatus or Linux /sys/class/power_supply Mains; otherwise unknown",
    "limitations: one process, one host; other processes on the host are not controlled; GC is not isolated; the event-loop timer bounds achievable lag on Windows (≈ 15.6 ms quantum)",
  ];
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (o.out !== null) writeFileSync(o.out, text);
  process.stdout.write(text);
}

main().then(
  () => process.exit(0),
  (e) => {
    process.stderr.write(`bench-p8-4: failed: ${e && e.code ? e.code : ""} ${e && e.message}\n`);
    process.exit(1);
  },
);
