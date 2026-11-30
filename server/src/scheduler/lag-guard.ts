// Tick-lag guard of the offline Global Round Scheduler (P8-4c-1 Stage A). PLAY MONEY ONLY;
// OFFLINE DEVELOPMENT ONLY. Pure: no clock, timer, promise or I/O. The driver (scheduler.ts) feeds
// it one sample per clock-driven catch-up.
//
// A sample is the TICK LAG of one catch-up: how late the oldest due tick is processed,
//
//   lag = reading − instant(cursor + 1)        (ns; taken only when at least one tick is due)
//
// so a timer, poll or command that runs late because the event loop was busy shows that delay
// exactly, and a synthetic clock gives exact, repeatable samples (docs/09 §10.3, §23 `tick_lag_ms`).
//
// Policy LG-1 (docs/09 §10.3; owner default threshold 250 ms; P8-0E C6). A sample ABOVE the
// threshold is a breach. A breach suspends bet ADMISSION (`bet.place`) for the "affected
// subsequent round": the next round to open after the catch-up that observed it, and every round
// the same catch-up opened (their betting windows passed while the loop was stalled). It never
// changes an outcome (scripts are precomputed), never touches an accepted bet, and never blocks a
// cashout (cashouts are judged by receipt tick, docs/09 §11.3). Rounds after the suspended range
// admit bets again unless another breach occurs. The guard keeps no secret: the driver gives it
// public round numbers (the snapshot's `lastRound`) before and after the catch-up.
//
// Bounded: the last LAG_SAMPLE_CAPACITY samples (ring), counters, and at most
// MAX_SUSPENDED_ROUNDS suspended round numbers (older ones are pruned once a later round is
// active; a suspension past the bound fails closed by keeping the newest rounds suspended).
//
// Lag alerts (P8-4c-2 Stage A; docs/09 §10.3 "… and alerts"). DIAGNOSTIC AUDIT RECORDS ONLY: the
// driver records one `lag-alert` per breach, AFTER the breach's suspension is in place. An alert
// is not a public scheduler event: it is never appended to the event log, never part of the log
// digest, never broadcast, routed, logged or persisted, and nothing reads it back (no outcome,
// RNG, fairness, bet, cashout or suspension depends on it). It carries only public tick and round
// numbers and the lag rounded UP to whole milliseconds (never a sub-millisecond processing time):
//
//   { seq, kind: "lag-alert", lateTick, toTick, lagMs, thresholdMs, suspendedFrom, suspendedTo }
//
// `lateTick` is the first due tick of the late catch-up (cursor + 1), `toTick` the tick it caught
// up to, and rounds suspendedFrom … suspendedTo are the LG-1 range it suspended. Delivery is pull
// only (`alerts(afterSeq)`, read by offline diagnostics). Bounded: the last LAG_ALERT_CAPACITY
// alerts (ring; `seq` continues, so a reader sees a gap as a seq jump, and `alertsDropped` counts
// the dropped). Failure handling is explicit: `alert` never throws; a record that is not a valid
// breach (a driver defect) is refused, counted in `alertFailures` and changes nothing else, so an
// alert failure can never halt the scheduler or undo a suspension (LG-1 stays fail closed).

import { SchedulerError } from "./events";

/** Owner default (docs/09 §10.3, OD-default): 250 ms. */
export const DEFAULT_LAG_THRESHOLD_MS = 250;
export const MIN_LAG_THRESHOLD_MS = 1;
export const MAX_LAG_THRESHOLD_MS = 60_000;
/** Samples retained for the percentile observations (the counters cover every sample). */
export const LAG_SAMPLE_CAPACITY = 4096;
/** Suspended round numbers retained (a catch-up opens at most a few rounds). */
export const MAX_SUSPENDED_ROUNDS = 64;
/** P8-4c-2: lag alerts retained (older ones are dropped and counted). */
export const LAG_ALERT_CAPACITY = 256;

const NS_PER_MS = 1_000_000;

/** P8-4c-2 (docs/09 §10.3): one diagnostic audit record of an LG-1 breach. NOT a public event. */
export interface LagAlert {
  /** 1, 2, 3, … for every alert ever recorded (continues after drops). */
  readonly seq: number;
  readonly kind: "lag-alert";
  /** The first due tick of the late catch-up (cursor + 1). */
  readonly lateTick: number;
  /** The tick that catch-up processed up to. */
  readonly toTick: number;
  /** The tick lag, rounded UP to whole milliseconds (always > thresholdMs). */
  readonly lagMs: number;
  readonly thresholdMs: number;
  /** The LG-1 suspension range of this breach (bet.place refused in these rounds). */
  readonly suspendedFrom: number;
  readonly suspendedTo: number;
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Lag observations (ns, whole numbers). Percentiles use the retained samples (nearest rank). */
export interface LagStats {
  readonly thresholdNs: number;
  /** Every sample ever taken. */
  readonly samples: number;
  readonly retained: number;
  readonly p50Ns: number | null;
  readonly p99Ns: number | null;
  readonly maxNs: number | null;
  readonly breaches: number;
  /** Rounds whose bet admission is suspended (ascending). */
  readonly suspendedRounds: readonly number[];
  /** P8-4c-2: lag alerts recorded (the last `seq`). */
  readonly alerts: number;
  /** P8-4c-2: alerts no longer retained (LAG_ALERT_CAPACITY). */
  readonly alertsDropped: number;
  /** P8-4c-2: alert records refused as invalid (never thrown; nothing else changed). */
  readonly alertFailures: number;
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

export class LagGuard {
  readonly thresholdNs: number;
  readonly #ring = new Float64Array(LAG_SAMPLE_CAPACITY);
  #total = 0;
  #max = -1;
  #breaches = 0;
  readonly #suspended = new Set<number>();
  /** P8-4c-2: the alert ring (oldest at #alertHead). */
  readonly #alertRing: (LagAlert | undefined)[] = new Array<LagAlert | undefined>(
    LAG_ALERT_CAPACITY,
  );
  #alertHead = 0;
  #alertSize = 0;
  #alertSeq = 0;
  #alertFailures = 0;

  /** `thresholdMs`: whole milliseconds, 1 … 60,000 (default 250). */
  constructor(thresholdMs: unknown = DEFAULT_LAG_THRESHOLD_MS) {
    if (
      typeof thresholdMs !== "number" ||
      !Number.isSafeInteger(thresholdMs) ||
      thresholdMs < MIN_LAG_THRESHOLD_MS ||
      thresholdMs > MAX_LAG_THRESHOLD_MS
    ) {
      throw new SchedulerError("invalid-argument", "invalid-lag-threshold");
    }
    this.thresholdNs = thresholdMs * NS_PER_MS;
    Object.freeze(this);
  }

  /**
   * Records one tick-lag sample (bigint ns ≥ 0). Returns true for a breach (lag > threshold).
   * A sample beyond Number.MAX_SAFE_INTEGER ns (≈ 104 days) is recorded as that maximum.
   */
  sample(lagNs: bigint): boolean {
    if (typeof lagNs !== "bigint" || lagNs < 0n) {
      throw new SchedulerError("invalid-argument", "invalid-lag");
    }
    const ns = lagNs > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(lagNs);
    this.#ring[this.#total % LAG_SAMPLE_CAPACITY] = ns;
    this.#total += 1;
    if (ns > this.#max) this.#max = ns;
    const breach = ns > this.thresholdNs;
    if (breach) this.#breaches += 1;
    return breach;
  }

  /**
   * LG-1: a breach was observed by a catch-up that moved the public `lastRound` from `before` to
   * `after` (≥ before): suspends rounds before + 1 … after + 1.
   */
  suspend(before: number, after: number): void {
    if (
      !Number.isSafeInteger(before) ||
      !Number.isSafeInteger(after) ||
      before < 0 ||
      after < before
    ) {
      throw new SchedulerError("invalid-argument", "invalid-round");
    }
    for (let n = before + 1; n <= after + 1; n++) this.#suspended.add(n);
    // Bounded: drop the oldest numbers (keeps the newest suspended; fail closed).
    while (this.#suspended.size > MAX_SUSPENDED_ROUNDS) {
      this.#suspended.delete(Math.min(...this.#suspended));
    }
  }

  /** Whether bet admission is suspended for round `round`. */
  suspends(round: number): boolean {
    return this.#suspended.has(round);
  }

  /** Forgets suspensions of rounds below `round` (they can no longer admit bets). */
  prune(round: number): void {
    for (const n of this.#suspended) if (n < round) this.#suspended.delete(n);
  }

  /**
   * P8-4c-2: records the diagnostic alert of one breach (see the file comment): the catch-up from
   * `lateTick` to `toTick` lagged `lagNs` (> the threshold) and moved the public `lastRound` from
   * `before` to `after`. Returns whether it was recorded. NEVER throws: anything that is not a
   * valid breach is refused and counted in `alertFailures`, and nothing else changes.
   */
  alert(
    lateTick: unknown,
    toTick: unknown,
    lagNs: unknown,
    before: unknown,
    after: unknown,
  ): boolean {
    try {
      if (
        !isCount(lateTick) ||
        lateTick < 1 ||
        !isCount(toTick) ||
        toTick < lateTick ||
        !isCount(before) ||
        !isCount(after) ||
        after < before ||
        after === Number.MAX_SAFE_INTEGER ||
        typeof lagNs !== "bigint" ||
        lagNs <= BigInt(this.thresholdNs)
      ) {
        this.#alertFailures += 1;
        return false;
      }
      const ms = (lagNs + BigInt(NS_PER_MS - 1)) / BigInt(NS_PER_MS);
      const record: LagAlert = Object.freeze({
        seq: this.#alertSeq + 1,
        kind: "lag-alert",
        lateTick,
        toTick,
        lagMs: ms > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ms),
        thresholdMs: this.thresholdNs / NS_PER_MS,
        suspendedFrom: before + 1,
        suspendedTo: after + 1,
      });
      this.#alertRing[(this.#alertHead + this.#alertSize) % LAG_ALERT_CAPACITY] = record;
      if (this.#alertSize < LAG_ALERT_CAPACITY) this.#alertSize += 1;
      else this.#alertHead = (this.#alertHead + 1) % LAG_ALERT_CAPACITY;
      this.#alertSeq = record.seq;
      return true;
    } catch {
      this.#alertFailures += 1;
      return false;
    }
  }

  /**
   * P8-4c-2: the retained alerts with seq > `afterSeq` (a whole number ≥ 0), oldest first, frozen;
   * at most LAG_ALERT_CAPACITY. A read changes nothing.
   */
  alerts(afterSeq: unknown = 0): readonly LagAlert[] {
    if (!isCount(afterSeq)) throw new SchedulerError("invalid-argument", "invalid-seq");
    const out: LagAlert[] = [];
    for (let i = 0; i < this.#alertSize; i++) {
      const a = this.#alertRing[(this.#alertHead + i) % LAG_ALERT_CAPACITY]!;
      if (a.seq > afterSeq) out.push(a);
    }
    return Object.freeze(out);
  }

  stats(): LagStats {
    const retained = Math.min(this.#total, LAG_SAMPLE_CAPACITY);
    const sorted = Array.from(this.#ring.subarray(0, retained)).sort((a, b) => a - b);
    const rank = (p: number): number | null =>
      retained === 0 ? null : sorted[Math.min(retained - 1, Math.ceil(p * retained) - 1)]!;
    return Object.freeze({
      thresholdNs: this.thresholdNs,
      samples: this.#total,
      retained,
      p50Ns: rank(0.5),
      p99Ns: rank(0.99),
      maxNs: this.#total === 0 ? null : this.#max,
      breaches: this.#breaches,
      suspendedRounds: Object.freeze([...this.#suspended].sort((a, b) => a - b)),
      alerts: this.#alertSeq,
      alertsDropped: this.#alertSeq - this.#alertSize,
      alertFailures: this.#alertFailures,
    });
  }

  toJSON(): { lagGuard: string; samples: number; breaches: number } {
    return { lagGuard: "LagGuard", samples: this.#total, breaches: this.#breaches };
  }

  [INSPECT](): string {
    return `LagGuard(${this.#total} samples, ${this.#breaches} breaches)`;
  }
}

// R-1: nothing of this module can be replaced once it has loaded. The compiled build's CommonJS
// exports object is frozen too (an ES module namespace, as under Vitest, is immutable already).
Object.freeze(LagGuard);
Object.freeze(LagGuard.prototype);
if (typeof module === "object" && module !== null) Object.freeze(module.exports);
