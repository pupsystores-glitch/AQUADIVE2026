// The stop-new-rounds signal of the Authority (P8-9 Economy, Checkpoint 2; Correction B-1, README
// §39.10; owner decisions S2, R-1 … R-3, D-5). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// NOT CONNECTED TO LIVE PLAY. Only the development harness (dev/authority-pg-dev.cjs --reconcile 1)
// constructs it. Connecting it to betting is a P8-10 entry gate with its own authorization.
//
// The Authority verifies nothing itself and cannot write, change or clear what it reads here. It only
// READS the records of the independent verifier (verification-records.ts), every second, in one query,
// and cannot start, stop or steer that verifier.
//
// mayOpenRound() is the signal: synchronous, sends no query, and false unless ALL of this holds:
//   1. no discrepancy, of any epoch, is without a clearance;
//   2. the newest finished FULL run of the own epoch is consistent and began at most `fullStopMs` ago
//      (R-2: 72 hours; from `fullAlertMs`, 24 hours, on it is reported as late);
//   3. the newest finished INCREMENTAL run of the own epoch is consistent, began at most `maxAgeMs` ago
//      (R-1: 180 seconds), and is of the same verifier instance as that full run;
//   4. no run after them was abandoned: begun, without a result, and followed by another one of its
//      kind; and no other verifier instance has begun a run since;
//   5. the last read succeeded and began at most `maxReadAgeMs` (5 seconds) ago. The first failed one
//      ends it at once: what cannot be read proves nothing;
//   6. this process holds the lease, in the epoch it was started in.
// A round that is open is not its business: whoever acts on `false` lets it finish (the harness drains).
//
// Age. A run counts from its BEGINNING, by the database's clock, plus the time since the query that
// read it was SENT, on whichever of this process's clocks says more; and never as younger than the time
// since this process first saw it. Reading again, retrying, reconnecting or a restarted verifier can
// therefore not make evidence younger: only a new run can. Clocks that advanced apart (a suspended
// host, a stepped clock) discard the last read.
//
// Final for this process: a discrepancy, also if it is cleared meanwhile; a lost lease or another
// epoch. A verifier that dies in silence is noticed when its evidence is `maxAgeMs` old (D-5).
//
// Not closed here: between a record and the next read (about a second) a round can still open, and an
// Authority that ignores the signal is not stopped. That needs a rule in the database (P8-10, D-6).

import { sqlState } from "./db";
import type { AdmissionRecords, AdmissionRun } from "./verification-records";

const HOUR = 3_600_000;
export const ADMISSION_DEFAULTS = Object.freeze({
  maxAgeMs: 180_000,
  fullAlertMs: 24 * HOUR,
  fullStopMs: 72 * HOUR,
  readEveryMs: 1_000,
  maxReadAgeMs: 5_000,
  discontinuityMs: 1_000,
  tickMs: 100,
});
type Limits = Record<keyof typeof ADMISSION_DEFAULTS, number>;

export interface AdmissionOptions extends Partial<Limits> {
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
  /** Wall clock in ms (default Date.now). */
  readonly wallNow?: () => number;
}

/** What it needs of the LeaseKeeper. Both send no query. */
export interface AdmissionLease {
  canPublish(): boolean;
  readonly epoch: bigint | null;
}

/** Why no new round may open. */
export type StopReason =
  | "stopped"
  /** The lease is not held, or its epoch is another one: final. */
  | "authority-changed"
  /** Final. */
  | "discrepancy"
  /** No read yet, a failed or old one, or clocks that advanced apart. */
  | "records-unavailable"
  /** This epoch has no consistent full and incremental run (yet). */
  | "not-verified"
  | "full-check-incomplete"
  | "check-incomplete"
  | "check-abandoned"
  | "verifier-restarted"
  | "full-check-overdue"
  | "evidence-expired";
const FINAL: readonly (StopReason | null)[] = ["stopped", "authority-changed", "discrepancy"];

export type AdmissionEvent =
  /** The signal changed to true, or to false. */
  | { readonly type: "allowed" }
  | { readonly type: "stop"; readonly reason: StopReason }
  /** A read failed (a fixed word or a SQLSTATE); once until one succeeds. */
  | { readonly type: "unavailable"; readonly detail: string }
  /** R-2: once until a newer full run. */
  | { readonly type: "full-check-late" };

export interface AdmissionStats {
  readonly mayOpenRound: boolean;
  readonly reason: StopReason | null;
  /** Of the newest finished incremental and full run (null: none). */
  readonly ageMs: number | null;
  readonly fullAgeMs: number | null;
  readonly fullLate: boolean;
  readonly reads: number;
  readonly failedReads: number;
}

interface Instant {
  readonly mono: number;
  readonly wall: number;
}
interface Reading {
  readonly records: AdmissionRecords;
  /** When its query was sent. */
  readonly sent: Instant;
}

const finished = (runs: readonly AdmissionRun[]) => runs.find((r) => r.outcome !== null) ?? null;

export class VerificationAdmission {
  readonly #read: (epoch: bigint) => Promise<AdmissionRecords>;
  readonly #lease: AdmissionLease;
  readonly #o: Limits;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #listeners = new Set<(event: AdmissionEvent) => void>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #begun = false;
  #epoch: bigint | null = null;
  /** The first final reason. */
  #final: StopReason | null = null;
  #last: Reading | null = null;
  #reading = false;
  #lastSent: Instant | null = null;
  #sample: Instant;
  #discontinuities = 0;
  /** When each run of the last reading was first seen, by its id. */
  #seen = new Map<string, Instant>();
  #told: StopReason | null | undefined = undefined;
  #lateTold: string | null = null;
  #failing = false;
  #reads = 0;
  #failedReads = 0;

  /** `read`: readAdmissionRecords() on a pool of the Authority's own login. */
  constructor(
    read: (epoch: bigint) => Promise<AdmissionRecords>,
    lease: AdmissionLease,
    options: AdmissionOptions = {},
  ) {
    const { now, wallNow, ...limits } = options;
    this.#o = { ...ADMISSION_DEFAULTS, ...limits };
    for (const [k, v] of Object.entries(this.#o)) {
      if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(k);
      // The approved values: an option may only be stricter.
      if (v > ADMISSION_DEFAULTS[k as keyof Limits])
        throw new RangeError(`${k} above the approved`);
    }
    if (!(this.#o.readEveryMs < this.#o.maxReadAgeMs && this.#o.fullAlertMs < this.#o.fullStopMs)) {
      throw new RangeError("need readEveryMs < maxReadAgeMs and fullAlertMs < fullStopMs");
    }
    this.#read = read;
    this.#lease = lease;
    this.#now = now ?? (() => performance.now());
    this.#wallNow = wallNow ?? (() => Date.now());
    this.#sample = this.#instant();
  }

  /** Call once, as the lease holder: only runs of the epoch held now will count. Begins to read. */
  start(): void {
    if (this.#begun) throw new Error("verification admission already used");
    this.#begun = true;
    this.#epoch = this.#lease.epoch;
    this.#timer = setInterval(() => this.#tick(), this.#o.tickMs);
    this.#timer.unref();
    this.#tick();
  }

  /** The signal (see the file comment). Synchronous; sends no query. */
  mayOpenRound(): boolean {
    return this.#reason() === null;
  }

  /** Resolves with true as soon as a round may open, or with false once none ever will. */
  async settled(): Promise<boolean> {
    for (;;) {
      const reason = this.#reason();
      if (reason === null) return true;
      if (FINAL.includes(reason)) return false;
      await new Promise<void>((resolve) => {
        const off = this.subscribe((e) => {
          if (e.type !== "allowed" && e.type !== "stop") return;
          off();
          resolve();
        });
      });
    }
  }

  subscribe(listener: (event: AdmissionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Ends the reads; mayOpenRound() stays false. Idempotent. */
  stop(): void {
    this.#final ??= "stopped";
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#notify();
  }

  stats(): AdmissionStats {
    const reason = this.#reason();
    const age = (kind: "full" | "incremental") => {
      const run = finished(this.#last?.records[kind] ?? []);
      return run === null ? null : Math.round(this.#age(run));
    };
    return Object.freeze({
      mayOpenRound: reason === null,
      reason,
      ageMs: age("incremental"),
      fullAgeMs: age("full"),
      fullLate: this.#late() !== null,
      reads: this.#reads,
      failedReads: this.#failedReads,
    });
  }

  #instant(): Instant {
    return { mono: this.#now(), wall: this.#wallNow() };
  }
  /** Elapsed time, by whichever clock says more. */
  #since(i: Instant): number {
    return Math.max(this.#now() - i.mono, this.#wallNow() - i.wall);
  }
  /** Of a run of the last reading (see the file comment). */
  #age(run: AdmissionRun): number {
    const seen = this.#seen.get(run.run);
    return Math.max(
      run.ageMs + Math.max(0, this.#since(this.#last!.sent)),
      seen === undefined ? 0 : this.#since(seen),
    );
  }

  /** Clocks that advanced apart end the last reading, and one that is under way. */
  #observeClocks(): void {
    const next = this.#instant();
    const advanced = next.mono - this.#sample.mono;
    const apart = Math.abs(next.wall - this.#sample.wall - advanced);
    this.#sample = next;
    if (apart < this.#o.discontinuityMs && advanced >= 0) return;
    this.#discontinuities += 1;
    this.#last = null;
  }

  #reason(): StopReason | null {
    this.#observeClocks();
    if (this.#final !== null) return this.#final;
    if (!this.#begun) return "records-unavailable";
    if (!this.#lease.canPublish() || this.#epoch === null || this.#lease.epoch !== this.#epoch) {
      return (this.#final = "authority-changed");
    }
    const last = this.#last;
    if (last === null || this.#since(last.sent) > this.#o.maxReadAgeMs)
      return "records-unavailable";
    const { full, incremental } = last.records;
    // Of the newest two of a kind only the first may still be without a result.
    for (const [first, second] of [full, incremental]) {
      if (first?.outcome === null && second?.outcome === null) return "check-abandoned";
    }
    const [newestFull, newest] = [finished(full), finished(incremental)];
    if (newestFull === null || newestFull.outcome !== "consistent") {
      return newestFull === null ? "not-verified" : "full-check-incomplete";
    }
    // The verifier's instance began something else since, or this evidence is of two instances.
    const { instance } = newestFull;
    if ([...full.slice(0, 1), ...incremental.slice(0, 1)].some((r) => r.instance !== instance)) {
      return "verifier-restarted";
    }
    if (newest === null) return "not-verified";
    if (newest.outcome !== "consistent") return "check-incomplete";
    if (newest.instance !== instance) return "verifier-restarted";
    if (this.#age(newestFull) > this.#o.fullStopMs) return "full-check-overdue";
    if (this.#age(newest) > this.#o.maxAgeMs) return "evidence-expired";
    return null;
  }

  /** The id of the full run that is late, or null. */
  #late(): string | null {
    const run = finished(this.#last?.records.full ?? []);
    return run !== null && this.#age(run) > this.#o.fullAlertMs ? run.run : null;
  }

  #tick(): void {
    this.#notify();
    if (this.#reading || this.#final !== null) return;
    if (this.#lastSent !== null) {
      const { mono, wall } = this.#lastSent;
      // By either clock, whichever way it moved.
      const waited = Math.max(this.#now() - mono, Math.abs(this.#wallNow() - wall));
      if (waited < this.#o.readEveryMs) return;
    }
    void this.#readOnce(this.#epoch!);
  }

  /** One read at a time. Never rejects. */
  async #readOnce(epoch: bigint): Promise<void> {
    const sent = this.#instant();
    const { mono } = sent;
    const discontinuities = this.#discontinuities;
    this.#lastSent = sent;
    this.#reading = true;
    let records: AdmissionRecords | null = null;
    let detail = "failed";
    try {
      records = await this.#read(epoch);
    } catch (error) {
      detail = sqlState(error) ?? (error as { code?: string } | null)?.code ?? "failed";
    }
    this.#reading = false;
    if (this.#final !== null) return;
    if (records === null) {
      this.#failedReads += 1;
      this.#last = null;
      this.#notify(); // the stop first
      if (!this.#failing) this.#emit({ type: "unavailable", detail });
      this.#failing = true;
      return;
    }
    this.#reads += 1;
    this.#failing = false;
    if (records.discrepancyOpen || hasDiscrepancy(records)) {
      this.#final = "discrepancy";
      return this.#notify();
    }
    this.#observeClocks();
    // Sent before the clocks advanced apart: its age is unknown.
    if (this.#discontinuities !== discontinuities || this.#now() < mono) return this.#notify();
    const seen = new Map<string, Instant>();
    for (const r of [...records.full, ...records.incremental]) {
      seen.set(r.run, this.#seen.get(r.run) ?? this.#sample);
    }
    this.#seen = seen;
    this.#last = { records, sent };
    this.#notify();
  }

  /** Tells the listeners when the signal changed, and once that a full check is late. */
  #notify(): void {
    if (!this.#begun) return;
    const reason = this.#reason();
    if (reason !== this.#told) {
      this.#told = reason;
      this.#emit(reason === null ? { type: "allowed" } : { type: "stop", reason });
    }
    const late = this.#final === null ? this.#late() : null;
    if (late !== null && late !== this.#lateTold) {
      this.#lateTold = late;
      this.#emit({ type: "full-check-late" });
    }
  }

  #emit(event: AdmissionEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // a listener must not end the reads
      }
    }
  }
}

/** Of this epoch, cleared or not: it is not verified by what came before. */
const hasDiscrepancy = (records: AdmissionRecords) =>
  [finished(records.full), finished(records.incremental)].some((r) => r?.outcome === "discrepancy");
