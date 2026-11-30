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

import { SchedulerError } from "./events";

/** Owner default (docs/09 §10.3, OD-default): 250 ms. */
export const DEFAULT_LAG_THRESHOLD_MS = 250;
export const MIN_LAG_THRESHOLD_MS = 1;
export const MAX_LAG_THRESHOLD_MS = 60_000;
/** Samples retained for the percentile observations (the counters cover every sample). */
export const LAG_SAMPLE_CAPACITY = 4096;
/** Suspended round numbers retained (a catch-up opens at most a few rounds). */
export const MAX_SUSPENDED_ROUNDS = 64;

const NS_PER_MS = 1_000_000;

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
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

export class LagGuard {
  readonly thresholdNs: number;
  readonly #ring = new Float64Array(LAG_SAMPLE_CAPACITY);
  #total = 0;
  #max = -1;
  #breaches = 0;
  readonly #suspended = new Set<number>();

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
