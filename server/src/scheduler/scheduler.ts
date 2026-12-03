// The offline Global Round Scheduler (P8-4b-2; owner decisions SD-1 … SD-10): the driver that
// maps an injected monotonic clock onto the pure core (core.ts) and connects it to the approved
// worker source (source.ts). PLAY MONEY ONLY; OFFLINE DEVELOPMENT ONLY. NOT a production or
// network component: nothing in the server's startup, HTTP routes or WebSocket gateway imports it
// (boundary tests check it), it creates no timer and no loop, and it refuses a production
// NODE_ENV. There is no betting, cashout, wallet or settlement.
//
// Reveal (P8-4b-3; owner decisions RV-1 … RV-16; offline development only). The core's `reveal`
// effect (an ended round) is passed to the source's reveal capability IN EFFECT ORDER, so the
// reveal of round n reaches the worker before the preparation of round n + 2 (core.ts). A source
// result `revealed` / `reveal-failed` is applied like a script: at the tick of its arrival, after
// the catch-up. `reveal(round)` is a read-only lookup of the core's public reveal state (it reads
// no clock and changes nothing). After a GRACEFUL halt, poll() keeps advancing the core's reveal
// frontier and reveal results are still applied until the last ended round's release tick has
// passed (`releasePending`); a `reveal-failed` terminates the source. Reveal timing is bound to
// the same polling: a poll gap that crosses a round's end and its release tick (60 ticks) misses
// the reveal deadline (fail closed), exactly like a gap that crosses an admission deadline.
//
// `GlobalRoundScheduler.create({ clock, source })`:
//
// - accepts exactly `clock` (a MonotonicClock), `source` (a PrepWorkerRoundSource from
//   `PrepWorkerRoundSource.start`, unused; any other object is refused) and optional
//   `eventCapacity`;
// - reads the caller's options exactly ONCE (H-1 correction): the options object must be a plain,
//   non-Proxy object whose keys are own DATA properties (a getter is refused); each value is taken
//   from that one read, the clock's `nowNs` method is taken once, and only these captured,
//   verified references are used afterwards. Nothing of the caller's object is ever read again,
//   so a getter or Proxy cannot show the approved source to the check and another one to the
//   scheduler. Malformed or hostile options are refused with fixed codes before anything starts;
//   a refusal does not use up the process's one scheduler;
// - at most ONE scheduler per process, ever (one global authority; a halted scheduler is never
//   replaced in the same process — that would be a restart): a second `create` is refused with
//   `duplicate-instance`. The record is a non-configurable property of `process` (R-1), shared
//   by every module instance, so a fresh copy of this module (module cache entry deleted) is
//   refused as well; code that pre-sets it only prevents the scheduler (fail closed);
// - verifies the build and this module's loaded closure against the trusted manifest;
// - binds the source through the module-private source binder (R-1; source.ts), claimed as this
//   module loads: a source has no public method that binds a listener or requests a round.
//
// Source authenticity (R-1 correction). A prepared result is admitted only if its seal was made
// by THIS scheduler's source for itself (the binding's `owns`, sealed.ts `sealedBy`); anything
// else — a test seal, another source's seal — is discarded unopened and halts the scheduler as a
// source contract violation (the source is terminated). The scheduler modules' classes,
// prototypes and CommonJS exports are frozen as they load, so no method on the path from the
// source to the disclosure cursor (bind, seal, deliver, open, the event log) can be
// replaced or intercepted afterwards; the preparation and RoundScript modules do the same for
// the controller's verifier path (R-1b correction). NOT covered (no in-process check can be):
// code that rewrites shared built-ins (e.g. EventEmitter or Promise on the worker channel) or
// runs before these modules load, module loader hooks, the inspector, a patched build (server
// README §18, A-1).
//
// `start()` reads the clock once: that reading is the epoch, global tick 0. `poll()` reads the
// clock and lets the core process every tick up to `ticksElapsed(epoch, now)` — a late or
// irregular poll processes more ticks in order. A source result is handled the moment it settles:
// the core is first caught up to the tick of that moment, then the result is applied at that tick
// (so a script that arrives after its admission tick has passed is never admitted). A late poll
// can therefore cross a round's opening and its admission tick in one catch-up, which then halts
// on a missed deadline exactly as a timely poll would have (the request is sent at the opening
// tick, after the catch-up). A worker loss noticed with no request pending (`checkHealth`) is
// applied BEFORE newer ticks are processed. Events never carry a processing time.
//
// Clock safety (L-1 correction). Every reading is checked BEFORE it is used: a clock that throws,
// returns anything but a bigint, a negative value, a value below the previous reading
// (backwards), or one past the largest tick, FAILS CLOSED: nothing of that reading is processed,
// the core halts at once at its last processed tick with `clock-failed` (the active round, if any,
// is interrupted: never "completed"), and `start` / `poll` throw `clock-failed: <fixed reason>`.
// An invalid reading at `start` halts the timeline at tick 0 with nothing requested. A stalled
// clock (equal readings) is valid monotonic time: no ticks pass.
//
// Fail closed on anything unexpected (L-2 correction). Each step (start, poll, stop, a source
// result) runs inside one guard: an error halts the core at once (`internal-error`; the source is
// terminated) or with `clock-failed`, every queued sealed script is discarded unopened, effects
// of the interrupted step are dropped (no request after a halt), and nothing is retried. A
// synchronous call rethrows a fixed-code SchedulerError; an asynchronous source result has no
// caller, so its failure is contained (no unhandled rejection) and visible as the halt. A result
// that settles after the halt is discarded unopened and changes nothing.
//
// Planned drain (OD-18.10): `drain()` hands the core's `drain` input (core.ts) to the core at its
// last processed tick; the clock keeps driving the scheduler (poll) until the active round has
// ended and its release tick has passed, exactly as after any graceful halt.
//
// Halts (core.ts): after a contract violation, a failed reveal or an internal error the source is
// terminated at once; otherwise it is left as it is (after a graceful halt it still answers the
// last ended round's reveal; its chain lives until `close()`). Nothing is restarted or retried.
//
// Synthetic betting (P8-4c-1 Stage A; owner decisions OD-8 = L-0, C4/F1 = ALLOW; OFFLINE
// DEVELOPMENT ONLY, PLAY MONEY ONLY, no wallet, ledger or settlement; not reachable from the
// Authority protocol, the gateway or any network path). `submit(command)` decides one synthetic
// `bet.place` / `bet.cashout` synchronously:
//
// 1. the receipt instant is the FIRST thing read (one checked clock reading, before validation or
//    any other work; docs/09 §11.2); its boundary tick g (bet-book.ts `receiptBoundaryTick`);
// 2. the core is caught up to tick g − 1 only — never to g — so the decision sees the public
//    snapshot at g − 1 (bet-book.ts: the §11.3 rule, m_{k−1}); if a poll or source result at the
//    SAME nanosecond as the receipt already processed tick g (an exact-instant tie, the only way
//    the core can be past g − 1 for a receipt read here), the snapshot kept at g − 1 is used;
// 3. the bet book decides; a lag-suspended round (lag-guard.ts) refuses `bet.place`.
//
// Lag guard (LG-1, lag-guard.ts): every clock-driven catch-up (poll, submit, source result) that
// has a tick due samples its tick lag; a sample above `lagThresholdMs` (default 250) suspends bet
// admission for the next round(s). The catch-up target comes from that ONE reading: no loop
// re-reads the clock, so a catch-up is bounded by the ticks due at the reading. The bet book
// follows the public event log after every step. `bets` / `betStats` / `lagStats` are INTERNAL
// diagnostics (offline tests), never public state.
//
// Lag alerts (P8-4c-2 Stage A; docs/09 §10.3): after a breach's suspension is in place, the
// catch-up records one diagnostic `lag-alert` in the guard (lag-guard.ts `alert`, which never
// throws). `lagAlerts(afterSeq)` is an INTERNAL, read-only, bounded diagnostic pull (offline
// tests): not public state, not an event, not in the event log or its digest, and not connected
// to the Authority protocol, the gateway or any client. No decision reads an alert.
//
// Performance diagnostics (P8-4 PERF closure; PERF-2 / PERF-3; offline development only). The
// driver times, in REAL monotonic time (clock.ts diagnosticNowNs, never the injected clock, which it reads
// no more often than before), (1) each preparation: from the moment it hands round n's request to
// the source until the source delivers round n's VERIFIED sealed script to it (worker derivation,
// transfer and the controller's verification included), and (2) each reveal: from the request of
// round n's reveal until its verified record arrives. The lag guard keeps a full-run tick-lag
// histogram (lag-guard.ts). SD-9 (outcome-latency channel): a preparation time is folded into its
// histogram only once round n's `round.ended` is in the public log; a round that never ends
// (interrupted, or prepared but never played) is only counted (`prepExcluded`), never timed; and
// `perfDiagnostics()` answers only once the scheduler is halted with no release pending (it throws
// `invalid-state: not-halted` before). Nothing reads these figures back: no outcome, event, digest,
// decision, suspension or alert depends on them, and a failure in this bookkeeping is contained.

import { isProxy as isProxyExport } from "node:util/types";
import { createNodeFairnessCrypto as createNodeFairnessCryptoExport } from "../fairness/crypto-node";
import {
  SchedulerCore,
  type CoreEffect,
  type Residency,
  type RevealLookup,
  type RevealResidency,
  type SchedulerChain,
  type SchedulerSnapshot,
} from "./core";
import { diagnosticNowNs, tickInstantNs, ticksElapsed, type MonotonicClock } from "./clock";
import { SchedulerError, type SchedulerEvent } from "./events";
import {
  BetBook,
  receiptBoundaryTick,
  type BetBookStats,
  type BetDecision,
  type RoundBets,
} from "./bet-book";
import {
  LagGuard,
  LatencyHistogram,
  type HistogramBuckets,
  type LagAlert,
  type LagStats,
  type LatencySummary,
} from "./lag-guard";
import {
  SCHEDULER_DRIVER_LOCATION,
  claimSourceBinder,
  isApprovedSource,
  verifySchedulerBuild,
  type PrepWorkerRoundSource,
  type SourceAccess,
  type SourceEvent,
} from "./source";

/** R-1: external references bound ONCE, as this module loads. */
const isProxy = isProxyExport;
const createNodeFairnessCrypto = createNodeFairnessCryptoExport;
/** R-1: the source binder (source.ts), claimed as this module loads. */
const bindSource = claimSourceBinder();
/** R-1 / A-2: the process-wide record of THE scheduler (every module instance sees it). */
const PROCESS_MARK = Symbol.for("aquadive.offline-global-round-scheduler.v1");
/** P8-4 PERF closure: real monotonic time for the diagnostics only (clock.ts; bound once). */
const hrtime = diagnosticNowNs;

/** P8-4 PERF closure: INTERNAL post-halt performance diagnostics (see the file comment). */
export interface PerfDiagnostics {
  /** Full-run tick lag (every catch-up sample) and its non-empty buckets. */
  readonly lag: LatencySummary;
  readonly lagBuckets: HistogramBuckets;
  /** Worker end-to-end preparation latency of every round that ENDED. */
  readonly prep: LatencySummary;
  readonly prepBuckets: HistogramBuckets;
  /** Preparations requested for rounds that never ended (counted, never timed; SD-9). */
  readonly prepExcluded: number;
  /** Reveal latency (request → verified record) and failed reveals. */
  readonly reveal: LatencySummary;
  readonly revealBuckets: HistogramBuckets;
  readonly revealFailures: number;
  /** LG-1 counters (lag-guard.ts stats; no round numbers). */
  readonly lagGuard: {
    readonly thresholdMs: number;
    readonly breaches: number;
    readonly alerts: number;
    readonly alertsDropped: number;
    readonly alertFailures: number;
  };
}

export interface GlobalRoundSchedulerOptions {
  readonly clock: MonotonicClock;
  readonly source: PrepWorkerRoundSource;
  readonly eventCapacity?: number;
  /** P8-4c-1 (LG-1): tick-lag breach threshold, whole ms 1 … 60,000 (default 250). */
  readonly lagThresholdMs?: number;
}

/** The options as read ONCE from the caller and verified (H-1): never the caller's object. */
interface VerifiedOptions {
  readonly clock: object;
  readonly nowNs: (...args: never[]) => unknown;
  readonly source: PrepWorkerRoundSource;
  readonly eventCapacity: unknown;
  readonly lagThresholdMs: unknown;
}

const OPTION_KEYS: readonly string[] = Object.freeze([
  "clock",
  "source",
  "eventCapacity",
  "lagThresholdMs",
]);
const CONSTRUCT: object = Object.freeze(Object.create(null));
const INSPECT = Symbol.for("nodejs.util.inspect.custom");
/** One global authority per process, for the process's lifetime. */
let created = false;

/**
 * Snapshots the caller's options: one ownKeys and one descriptor read per key; Proxies and
 * accessor properties are refused; then the clock's `nowNs` is read once.
 */
function readOptions(options: unknown): VerifiedOptions {
  const values = new Map<string, unknown>();
  try {
    if (typeof options !== "object" || options === null || isProxy(options)) throw options;
    if (Array.isArray(options)) throw options;
    for (const key of Reflect.ownKeys(options)) {
      if (typeof key !== "string" || !OPTION_KEYS.includes(key)) throw key;
      const d = Reflect.getOwnPropertyDescriptor(options, key);
      if (d === undefined || !Object.hasOwn(d, "value")) throw key; // a getter / setter
      values.set(key, d.value);
    }
  } catch {
    throw new SchedulerError("invalid-argument", "invalid-options");
  }
  const clock = values.get("clock");
  let nowNs: unknown;
  try {
    if (typeof clock !== "object" || clock === null || isProxy(clock)) throw clock;
    nowNs = (clock as { readonly nowNs?: unknown }).nowNs; // read ONCE
  } catch {
    throw new SchedulerError("invalid-argument", "invalid-clock");
  }
  if (typeof nowNs !== "function" || isProxy(nowNs)) {
    throw new SchedulerError("invalid-argument", "invalid-clock");
  }
  const source = values.get("source");
  if (!isApprovedSource(source)) throw new SchedulerError("source-not-approved");
  return Object.freeze({
    clock,
    nowNs: nowNs as VerifiedOptions["nowNs"],
    source,
    eventCapacity: values.get("eventCapacity"),
    lagThresholdMs: values.get("lagThresholdMs"),
  });
}

/** Drops a never-played script unopened (idempotent; a failure event carries none). */
const discardEvent = (event: SourceEvent): void => {
  if (event.kind !== "prepared") return;
  try {
    event.sealed.discard();
  } catch {
    // not a seal: nothing to drop
  }
};

export class GlobalRoundScheduler {
  readonly chain: SchedulerChain;
  readonly #clock: object;
  readonly #nowNs: (...args: never[]) => unknown;
  readonly #source: PrepWorkerRoundSource;
  readonly #core: SchedulerCore;
  #epoch: bigint | null = null;
  /** The last valid clock reading (readings never go backwards). */
  #lastNs: bigint | null = null;
  /** Source events not yet applied (a source may report inside an effect). */
  readonly #inbox: SourceEvent[] = [];
  #busy = false;
  /** Set only if even the fail-closed halt failed: the scheduler then does nothing at all. */
  #broken = false;
  /** The source's request capability and seal check (from its one-time binding; R-1). */
  #access: SourceAccess | null = null;
  /** P8-4c-1: the no-money synthetic bet book and the tick-lag guard. */
  readonly #bets = new BetBook();
  readonly #lag: LagGuard;
  /** P8-4c-1: the public snapshot at tick (core tick − 1), kept by every catch-up. */
  #prevView: SchedulerSnapshot | null = null;
  /** P8-4c-1: the last event `seq` handed to the bet book. */
  #observedSeq = 0;
  /** P8-4 PERF closure (diagnostic only; see the file comment). */
  readonly #prepLatency = new LatencyHistogram();
  readonly #revealLatency = new LatencyHistogram();
  /** The outstanding preparation / reveal request: round and real request instant. */
  #prepAsked: { readonly round: number; readonly at: bigint } | null = null;
  #revealAsked: { readonly round: number; readonly at: bigint } | null = null;
  /** Delivered rounds not yet ended: round → preparation latency (ns); at most 2 (SD-4). */
  readonly #prepUnended = new Map<number, bigint>();
  #prepRequests = 0;
  #prepTimed = 0;
  #revealFailures = 0;

  private constructor(capability: unknown, verified: VerifiedOptions) {
    if (capability !== CONSTRUCT) throw new SchedulerError("invalid-state", "construction-refused");
    this.#clock = verified.clock;
    this.#nowNs = verified.nowNs;
    this.#source = verified.source;
    this.chain = verified.source.chain;
    this.#lag = new LagGuard(verified.lagThresholdMs);
    // The core keeps its own hash provider instance (the build's verified fairness crypto).
    this.#core = new SchedulerCore({
      chain: this.chain,
      hash: createNodeFairnessCrypto().hash,
      ...(verified.eventCapacity === undefined
        ? {}
        : { eventCapacity: verified.eventCapacity as number }),
    });
    Object.freeze(this);
  }

  /** Creates THE scheduler of this process (see the file comment). */
  static create(options: GlobalRoundSchedulerOptions): GlobalRoundScheduler {
    if (process.env.NODE_ENV === "production") {
      throw new SchedulerError("development-only", "production-refused");
    }
    const verified = readOptions(options);
    const source = verified.source;
    if (source.state !== "ready") throw new SchedulerError("invalid-state", "source-not-ready");
    if (created || Object.hasOwn(process, PROCESS_MARK)) {
      throw new SchedulerError("duplicate-instance");
    }
    verifySchedulerBuild([SCHEDULER_DRIVER_LOCATION]);
    // Constructed and bound first: an invalid option must not use up the process's one scheduler.
    const scheduler = new GlobalRoundScheduler(CONSTRUCT, verified);
    const access = bindSource(source, (event) => scheduler.#receive(event));
    created = true;
    const marked = Reflect.defineProperty(process, PROCESS_MARK, {
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    if (!marked) {
      void source.terminate(); // bound to a scheduler that is never returned
      throw new SchedulerError("duplicate-instance");
    }
    scheduler.#access = access;
    return scheduler;
  }

  get state(): SchedulerSnapshot["state"] {
    return this.#broken ? "halted" : this.#core.state;
  }

  /** Running SHA-256 over every public event. */
  get digest(): string {
    return this.#core.digest;
  }

  /** Starts the timeline: the clock's reading now is global tick 0. */
  start(): void {
    if (this.#busy) throw new SchedulerError("invalid-state", "re-entrant");
    if (this.#broken || this.#core.state !== "created") {
      throw new SchedulerError("invalid-state", "started");
    }
    let epoch: bigint;
    this.#busy = true;
    try {
      epoch = this.#read();
    } catch (error) {
      // Never started on an invalid reading: the timeline halts at tick 0, nothing is requested.
      try {
        this.#core.start();
        this.#core.fault("clock-failed");
      } catch {
        this.#broken = true;
      }
      throw error;
    } finally {
      this.#busy = false;
    }
    this.#epoch = epoch;
    this.#run(() => this.#core.start());
  }

  /**
   * Processes every tick up to the clock's current reading (no-op once halted, except that the
   * reveal frontier still advances while `releasePending`; P8-4b-3).
   */
  poll(): void {
    if (!this.#broken && this.#core.state === "created") {
      throw new SchedulerError("invalid-state", "not-started");
    }
    if (!this.#live() && !this.#revealLive()) return;
    const epoch = this.#epoch!;
    this.#run(() => {
      const now = this.#read(); // first: an invalid reading processes nothing
      const tick = this.#tickOf(epoch, now);
      this.#checkHealth();
      this.#advance(epoch, now, tick);
      return [];
    });
  }

  /**
   * P8-4c-1: decides one synthetic `bet.place` / `bet.cashout` at its receipt boundary (see the
   * file comment). The receipt is the first clock reading; nothing else is read before it. A
   * scheduler that is not running refuses without a receipt (`no-round`). A failing clock fails
   * the scheduler closed exactly like `poll` (and throws `clock-failed`).
   */
  submit(command: unknown): BetDecision {
    if (!this.#broken && this.#core.state === "created") {
      throw new SchedulerError("invalid-state", "not-started");
    }
    if (!this.#live()) return this.#bets.refuse(command);
    const epoch = this.#epoch!;
    let decision: BetDecision | null = null;
    this.#run(() => {
      const now = this.#read(); // FIRST: the receipt instant (docs/09 §11.2)
      const g = this.#boundaryOf(epoch, now);
      this.#checkHealth();
      this.#advance(epoch, now, g - 1); // to g − 1 only: the decision's snapshot
      decision = this.#decide(command, g, now);
      return [];
    });
    return decision!;
  }

  /** INTERNAL diagnostics (offline tests): the synthetic bets of `round` (no money). */
  bets(round: number): RoundBets | null {
    return this.#bets.round(round);
  }

  /** INTERNAL diagnostics (offline tests): bet book counters. */
  betStats(): BetBookStats {
    return this.#bets.stats();
  }

  /** INTERNAL diagnostics (offline tests, provisional observations): tick-lag samples. */
  lagStats(): LagStats {
    return this.#lag.stats();
  }

  /**
   * INTERNAL diagnostics (offline tests; P8-4c-2): the retained lag alerts with seq > `afterSeq`
   * (lag-guard.ts `alerts`; bounded, read-only). Throws `invalid-argument: invalid-seq` for an
   * `afterSeq` that is not a whole number ≥ 0.
   */
  lagAlerts(afterSeq: number = 0): readonly LagAlert[] {
    return this.#lag.alerts(afterSeq);
  }

  /**
   * INTERNAL diagnostics (P8-4 PERF closure; offline measurement): full-run tick lag, worker
   * end-to-end preparation latency of the rounds that ended, reveal latency. Answers only once
   * the scheduler is halted with no release pending (SD-9); throws `invalid-state: not-halted`
   * before. Read-only.
   */
  perfDiagnostics(): PerfDiagnostics {
    if (this.state !== "halted" || this.releasePending) {
      throw new SchedulerError("invalid-state", "not-halted");
    }
    const g = this.#lag.stats();
    return Object.freeze({
      lag: this.#lag.histogramSummary(),
      lagBuckets: this.#lag.histogramBuckets(),
      prep: this.#prepLatency.summary(),
      prepBuckets: this.#prepLatency.buckets(),
      prepExcluded: this.#prepRequests - this.#prepTimed,
      reveal: this.#revealLatency.summary(),
      revealBuckets: this.#revealLatency.buckets(),
      revealFailures: this.#revealFailures,
      lagGuard: Object.freeze({
        thresholdMs: g.thresholdNs / 1_000_000,
        breaches: g.breaches,
        alerts: g.alerts,
        alertsDropped: g.alertsDropped,
        alertFailures: g.alertFailures,
      }),
    });
  }

  /** Owner stop: immediate halt (the active round is interrupted). The source stays open. */
  stop(): void {
    if (!this.#broken && this.#core.state === "created") {
      throw new SchedulerError("invalid-state", "not-started");
    }
    if (!this.#live() && !this.#revealLive()) return;
    this.#run(() => this.#core.stop()); // P8-4b-3: also cancels a reveal pending after a halt
  }

  /**
   * OD-18.10 planned drain (core.ts `drain`): stop admitting at the last processed tick; the
   * active round plays to its end and keeps its reveal; then a graceful halt (`owner-drained`).
   * Like `stop`, it reads no clock (the caller polls first). Idempotent: a halting or halted
   * scheduler is left exactly as it is (a pending reveal is never cancelled).
   */
  drain(): void {
    if (!this.#broken && this.#core.state === "created") {
      throw new SchedulerError("invalid-state", "not-started");
    }
    if (this.#broken || this.#core.state !== "running") return;
    this.#run(() => this.#core.drain());
  }

  /** Owner shutdown: stops (if still running) and closes the source. */
  async close(): Promise<void> {
    if (this.#live() || this.#revealLive()) {
      try {
        this.stop();
      } catch {
        // #run failed closed: the core is halted
      }
    }
    await this.#source.close();
  }

  snapshot(): SchedulerSnapshot {
    return this.#core.snapshot();
  }

  events(afterSeq = 0): readonly SchedulerEvent[] {
    return this.#core.events(afterSeq);
  }

  /** INTERNAL diagnostics (offline tests only): NOT public state (it reflects arrival times). */
  residency(): Residency {
    return this.#core.residency();
  }

  /**
   * P8-4b-3: the reveal status of `round` at the last processed tick (core.ts `reveal`): a
   * read-only lookup of public state; throws `invalid-argument: invalid-round` outside the chain.
   */
  reveal(round: number): RevealLookup {
    return this.#core.reveal(round);
  }

  /** P8-4b-3: an ended round's release tick has not been processed yet (public tick state). */
  get releasePending(): boolean {
    return !this.#broken && this.#core.revealOutstanding;
  }

  /** INTERNAL diagnostics (offline tests, replay pacing): NOT public state (arrival times). */
  revealResidency(): RevealResidency {
    return this.#core.revealResidency();
  }

  toJSON(): { scheduler: string; state: SchedulerSnapshot["state"] } {
    return { scheduler: "GlobalRoundScheduler", state: this.state };
  }

  [INSPECT](): string {
    return `GlobalRoundScheduler(${this.state})`;
  }

  /** Running or halting (not created, not halted, not broken). */
  #live(): boolean {
    const s = this.#core.state;
    return !this.#broken && (s === "running" || s === "halting");
  }

  /** P8-4b-3: gracefully halted, with an ended round's release still to come. */
  #revealLive(): boolean {
    return !this.#broken && this.#core.state === "halted" && this.#core.revealOutstanding;
  }

  /** Whether a source event is still applied (a reveal result also after a graceful halt). */
  #accepts(event: SourceEvent): boolean {
    return this.#live() || (this.#revealLive() && event.kind !== "prepared");
  }

  /** One checked clock reading (see the file comment); throws `clock-failed` otherwise. */
  #read(): bigint {
    let now: unknown;
    try {
      now = Reflect.apply(this.#nowNs, this.#clock, []);
    } catch {
      throw new SchedulerError("clock-failed", "clock-threw");
    }
    if (typeof now !== "bigint") throw new SchedulerError("clock-failed", "invalid-reading");
    if (now < 0n) throw new SchedulerError("clock-failed", "negative-reading");
    if (this.#lastNs !== null && now < this.#lastNs) {
      throw new SchedulerError("clock-failed", "clock-backwards");
    }
    this.#lastNs = now;
    return now;
  }

  /** The global tick of a checked reading. */
  #tickOf(epoch: bigint, now: bigint): number {
    try {
      return ticksElapsed(epoch, now);
    } catch {
      throw new SchedulerError("clock-failed", "tick-overflow");
    }
  }

  /** P8-4c-1: the receipt boundary tick g of a checked reading (bet-book.ts). */
  #boundaryOf(epoch: bigint, now: bigint): number {
    try {
      return receiptBoundaryTick(epoch, now);
    } catch {
      throw new SchedulerError("clock-failed", "tick-overflow");
    }
  }

  /**
   * Catches the core up to `target` (from the one reading `now`). P8-4c-1: a catch-up with a
   * tick due samples its tick lag first (LG-1), stops at target − 1 to keep that snapshot (the
   * exact-instant tie of `submit`), then processes target. Splitting the catch-up changes no
   * event, effect or effect order: the core processes the same ticks one at a time either way.
   */
  #advance(epoch: bigint, now: bigint, target: number): void {
    const cursor = this.#core.tick;
    if (!this.#live() || target <= cursor) {
      this.#apply(this.#core.advanceTo(target));
      return;
    }
    const lagNs = now - tickInstantNs(epoch, cursor + 1);
    const breach = this.#lag.sample(lagNs);
    const before = this.#core.snapshot().lastRound;
    this.#apply(this.#core.advanceTo(target - 1));
    this.#prevView = this.#core.snapshot();
    this.#apply(this.#core.advanceTo(target));
    const after = this.#core.snapshot().lastRound;
    if (breach) this.#lag.suspend(before, after);
    // P8-4c-2: the diagnostic alert, after the suspension (never throws; changes nothing else).
    if (breach) this.#lag.alert(cursor + 1, target, lagNs, before, after);
    this.#lag.prune(after);
  }

  /** P8-4c-1: the decision of `submit` against the snapshot at g − 1 (see the file comment). */
  #decide(command: unknown, g: number, now: bigint): BetDecision {
    const cursor = this.#core.tick;
    let view: SchedulerSnapshot | null = null;
    if (!this.#live() || cursor === g - 1) view = this.#core.snapshot();
    else if (cursor === g && this.#prevView !== null && this.#prevView.tick === g - 1) {
      view = this.#prevView; // the exact-instant tie
    }
    const round = view?.round?.number;
    return this.#bets.decide(command, {
      boundaryTick: g,
      receivedNs: now,
      view,
      betsSuspended: round !== undefined && this.#lag.suspends(round),
    });
  }

  /** P8-4c-1: hands the bet book every public event it has not seen (in seq order). */
  #observe(): void {
    try {
      if (this.#core.eventTotal === this.#observedSeq) return;
      const events = this.#core.events(this.#observedSeq);
      this.#foldEnded(events);
      this.#bets.observe(events);
      this.#observedSeq = this.#core.eventTotal;
    } catch {
      // the book is pure; a failure here leaves it as it was (never a scheduler fault)
    }
  }

  /** P8-4 PERF closure (SD-9): a round's preparation time is timed once its end is public. */
  #foldEnded(events: readonly SchedulerEvent[]): void {
    try {
      for (const e of events) {
        if (e.type !== "round.ended" || e.round === null) continue;
        const ns = this.#prepUnended.get(e.round);
        if (ns === undefined) continue;
        this.#prepUnended.delete(e.round);
        this.#prepLatency.record(ns);
        this.#prepTimed += 1;
      }
    } catch {
      // diagnostic bookkeeping only: never a scheduler fault
    }
  }

  /** P8-4 PERF closure: a source result arrived (real time; before anything else is done). */
  #timeArrival(event: SourceEvent): void {
    try {
      const now = hrtime();
      const p = this.#prepAsked;
      if (p !== null && p.round === event.roundNumber) {
        if (event.kind === "prepared") {
          this.#prepAsked = null;
          // Bounded: at most the active and the next round are ever delivered and unended.
          if (this.#prepUnended.size < 4) this.#prepUnended.set(p.round, now - p.at);
        } else if (event.kind === "failed") {
          this.#prepAsked = null;
        }
      }
      const r = this.#revealAsked;
      if (r !== null && r.round === event.roundNumber) {
        if (event.kind === "revealed") {
          this.#revealAsked = null;
          this.#revealLatency.record(now - r.at);
        } else if (event.kind === "reveal-failed") {
          this.#revealAsked = null;
          this.#revealFailures += 1;
        }
      }
    } catch {
      // diagnostic bookkeeping only: never a scheduler fault
    }
  }

  /** Runs one core step, then every queued source event, strictly one at a time; fails closed. */
  #run(step: () => readonly CoreEffect[]): void {
    if (this.#busy) throw new SchedulerError("invalid-state", "re-entrant");
    this.#busy = true;
    try {
      this.#apply(step());
      while (this.#inbox.length > 0) this.#handle(this.#inbox.shift()!);
    } catch (error) {
      throw this.#failClosed(error);
    } finally {
      this.#busy = false;
      this.#observe();
    }
  }

  /**
   * An error interrupted a step: halt at once (`clock-failed` or `internal-error`), discard every
   * queued script unopened, never apply the step's remaining effects. Returns the error to throw.
   */
  #failClosed(error: unknown): SchedulerError {
    const clock = error instanceof SchedulerError && error.code === "clock-failed";
    for (const event of this.#inbox.splice(0)) discardEvent(event);
    try {
      this.#core.fault(clock ? "clock-failed" : "internal-error");
    } catch {
      this.#broken = true;
    }
    if (!clock || this.#broken) void this.#source.terminate();
    return error instanceof SchedulerError
      ? error
      : new SchedulerError("invalid-state", "internal-error");
  }

  #receive(event: SourceEvent): void {
    this.#timeArrival(event); // P8-4 PERF closure: never throws
    try {
      if (!this.#accepts(event)) return discardEvent(event);
      this.#inbox.push(event);
      if (!this.#busy) this.#run(() => []);
    } catch {
      // #run already failed closed (halted, queued scripts discarded). An asynchronous result has
      // no caller to report to: the halt is visible in the state and the event log.
      discardEvent(event);
    }
  }

  /** Applies one source event at the tick of this moment (catching the core up first). */
  #handle(event: SourceEvent): void {
    if (!this.#accepts(event)) return discardEvent(event);
    try {
      const epoch = this.#epoch!;
      const now = this.#read(); // first: an invalid reading processes nothing
      const tick = this.#tickOf(epoch, now);
      // A loss noticed now is applied first: a script delivered by a lost worker is never played.
      this.#checkHealth();
      this.#advance(epoch, now, tick);
      if (event.kind === "revealed") {
        this.#apply(this.#core.revealed(event.record));
      } else if (event.kind === "reveal-failed") {
        this.#apply(this.#core.revealFailed());
        void this.#source.terminate(); // also after a graceful halt (no `halted` effect then)
      } else if (event.kind !== "prepared") {
        this.#apply(this.#core.sourceFailed(event.failure));
      } else if (!this.#access!.owns(event.sealed)) {
        // R-1: not sealed by THIS scheduler's source: never admitted, never opened.
        discardEvent(event);
        this.#apply(this.#core.sourceFailed("contract-violation"));
      } else {
        this.#apply(this.#core.deliver(event.sealed));
      }
    } catch (error) {
      discardEvent(event);
      throw error;
    }
  }

  // A malformed reveal terminates both worker lanes. The order of their promise callbacks
  // must never turn that terminal fault into a preparation failure or a graceful worker loss.
  #checkHealth(): void {
    if (this.#access!.revealProtocolFailed()) this.#apply(this.#core.revealFailed());
    else if (this.#source.checkHealth()) this.#apply(this.#core.sourceFailed("lost"));
  }

  #apply(effects: readonly CoreEffect[]): void {
    // In effect order: a `reveal` of the same step always precedes its `prepare` (core.ts).
    for (const effect of effects) {
      if (effect.type === "prepare") {
        // P8-4 PERF closure: the real instant the request is handed to the source.
        this.#prepAsked = Object.freeze({ round: effect.roundNumber, at: hrtime() });
        this.#prepRequests += 1;
        this.#access!.request(effect.roundNumber);
      } else if (effect.type === "reveal") {
        this.#revealAsked = Object.freeze({ round: effect.roundNumber, at: hrtime() });
        this.#access!.reveal(effect.roundNumber);
      } else if (
        effect.reason === "source-contract-violation" ||
        effect.reason === "reveal-failed"
      ) {
        void this.#source.terminate();
      }
    }
  }
}

// R-1: nothing of this module can be replaced once it has loaded. The compiled build's CommonJS
// exports object is frozen too (an ES module namespace, as under Vitest, is immutable already).
Object.freeze(GlobalRoundScheduler);
Object.freeze(GlobalRoundScheduler.prototype);
if (typeof module === "object" && module !== null) Object.freeze(module.exports);
