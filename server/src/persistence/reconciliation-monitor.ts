// The independent verifier's schedule (P8-9 Economy, Checkpoint 2; Correction B-1, README §39.10).
// PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// NOT PART OF THE AUTHORITY. Only the verifier's own process (dev/ledger-verifier-dev.cjs) constructs
// it, with its own logins: aquadive_auditor reads the ledger, aquadive_verifier writes the records. The
// Authority reads those records and decides about rounds itself (verification-admission.ts); it cannot
// start, stop or steer anything here. This file decides nothing about rounds.
//
// VerificationService reads the authority epoch every second. For every NEW epoch it starts a new
// ReconciliationMonitor, which begins from nothing: a full check of the whole ledger from its first
// transaction, then an incremental one, then incremental every 60 seconds and full every 12 hours. So
// every restart of the verifier, and every start or takeover of an Authority, repeats the whole
// verification (Correction A).
//
// Records. Each check is a run: its BEGINNING is recorded before the ledger is read for it, its END
// with the result. The database stamps both. Evidence counts from the beginning, so nothing that
// happens here can make it look fresher: a failed, late, repeated or restarted check is a new run or
// none. A check counts as consistent here only once that result is on record.
//
// Checks. The incremental one continues from the last verified position up to the horizon below which
// every transaction has ended (ledger-verifier.ts); only having arrived there is a result. The full one
// starts from the first transaction and, after the first, runs in the background, one part at a time
// between incremental checks. On its way it must have the same history as the newest consistent
// position on record, of whichever instance, and as the incremental checks. A ledger that ends before
// either has lost transactions. It has three stages (S-2, README §39.11):
//   transactions   up to the newest horizon, without any player's balance;
//   accounts       the same history again, account by account;
//   rest           what the incremental checks verified meanwhile, with incremental parts, because a
//                  result below the position on record would be refused.
// What the first pass read stays a condition for the next full check, in this epoch and the next, until
// a full check is on record.
//
// If the two passes did not read the same rows, that is a finding too (`pass-disagreement`): only a
// record that a restart cannot forget keeps the rounds closed. An operational failure is not one: it is
// recorded as incomplete, and a new complete check ends it.
//
// Rewritten history. A finding can be the mere consequence of rows that were changed after the first
// pass read them. That is damage no clearance may end (D-3), and only this process still knows what it
// read. So with such a history in memory a finding is recorded at once, which closes the rounds, and
// then the history is read again up to that position, without any rule: if it is another one, that is
// recorded as well, as history-chain-mismatch. This takes a run of its own, begun before the finding is
// recorded, because the database accepts no later one of this instance (AQ050). If the history is the
// same, or cannot be read again before the process ends, the finding stands as it is.
//
// The finding carries that history on record (withHistory()), in the same statement and under the same
// fingerprint, so a process that ends before the second reading takes nothing with it. Every full check,
// of any instance, must have the history of every discrepancy that is not cleared: another one is
// history-chain-mismatch, a ledger that ends before it cursor-ledger-mismatch. A check that finds
// something else first reads the ledger again up to those positions too. A history on record that cannot
// be read: no check is complete. Nothing is cleared here. NOT covered: a process that ends after the
// first pass and before any finding is on record; what it had read is lost.
//
// A full check that fails is recorded as incomplete and started AGAIN
// from the first transaction, as a new run: keeping the verified parts would date them later than they
// are.
//
// Discrepancy. The first one is final for this process: it is recorded (repeated until it is), and no
// further check is begun, in no epoch. Nothing is repaired. A new process verifies everything again.

import type { AccountPass } from "../ledger/account-verification";
import {
  compareHistory,
  fingerprintOf,
  HISTORY_START,
  historyDiscrepancy,
  isPermanent,
  PASS_DISAGREEMENT,
  sameHistoryAt,
  startFullCheck,
  summaryOf,
  type CheckFinding,
  type HistoryPoint,
  type HistoryRead,
  type HistorySummary,
  type VerificationState,
} from "../ledger/verification";
import { sqlState } from "./db";
import type { Comparison, PartVerification, Verifier } from "./ledger-verifier";
import {
  historyIn,
  withHistory,
  type OpenRecord,
  type RecordedFinding,
  type RunKind,
  type RunResult,
  type VerificationRecorder,
} from "./verification-records";

export const RECONCILIATION_DEFAULTS = Object.freeze({
  /** R-1: an incremental check begins this long after the last one began. */
  intervalMs: 60_000,
  /** A full check begins this long after the last one began. */
  fullEveryMs: 12 * 3_600_000,
  /** The authority epoch is read this often. */
  epochEveryMs: 1_000,
  tickMs: 250,
});
type Timing = Record<keyof typeof RECONCILIATION_DEFAULTS, number>;

export interface ReconciliationMonitorOptions extends Partial<Timing> {
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
  /** Wall clock in ms (default Date.now). */
  readonly wallNow?: () => number;
}

export type ReconciliationEvent =
  /** A new epoch: its verification begins from nothing. */
  | { readonly type: "epoch"; readonly epoch: string }
  /** A consistent result is on record. */
  | { readonly type: "consistent"; readonly check: RunKind; readonly position: string }
  | {
      readonly type: "discrepancy";
      readonly fingerprint: string;
      /** With the history they were made beside, if there is one (withHistory()). */
      readonly findings: readonly RecordedFinding[];
    }
  /** Every discrepancy is on record, and nothing is left to be read again. */
  | { readonly type: "recorded" }
  /** A check, a record or the epoch could not be completed or read: a fixed word or a SQLSTATE. */
  | {
      readonly type: "unavailable";
      readonly check: RunKind | "record" | "epoch";
      readonly detail: string;
    };

export interface ReconciliationStats {
  readonly epoch: string;
  readonly found: boolean;
  /** Everything up to it was verified in this epoch (null: no full check is complete yet). */
  readonly position: string | null;
  readonly incrementalChecks: number;
  readonly fullChecks: number;
  readonly unavailable: number;
  /** Results that could not be written yet. */
  readonly unrecorded: number;
}

interface Instant {
  readonly mono: number;
  readonly wall: number;
}
interface FullCheck {
  readonly run: string;
  readonly began: Instant;
  /** What it must still reach and have in common, by position. */
  anchors: (HistoryPoint | HistorySummary)[];
  state: VerificationState;
  stage: "transactions" | "accounts" | "rest";
  /** Between two parts of the account pass. */
  accounts: AccountPass | null;
}

/** A history to be read again after a finding. */
interface Reread {
  /** What it must still be compared with, by position. */
  readonly points: HistoryPoint[];
  /** Its own run; null: not begun yet. */
  run: string | null;
  attempts: number;
  read: HistoryRead;
}

const RETRY_MS = 1_000;
/** So often the run of a Reread is tried; then the finding is recorded without it. */
const REREAD_ATTEMPTS = 3;
const at = (p: HistoryPoint) => BigInt(p.position);
const byPosition = <T extends HistoryPoint>(points: T[]): T[] =>
  points.sort((a, b) => (at(a) < at(b) ? -1 : 1));

/** The histories the open discrepancies name; null: one of them cannot be read, or was changed. */
function historiesOf(open: readonly OpenRecord[]): HistoryPoint[] | null {
  const points: HistoryPoint[] = [];
  for (const { fingerprint, findings, imported } of open) {
    const history = historyIn(findings);
    if (history === null && imported) continue;
    if (history === "malformed") return null;
    // Also without a history: it may have been taken out of the record.
    if (fingerprintOf(findings as readonly RecordedFinding[]) !== fingerprint) return null;
    if (history !== null) points.push(history);
  }
  return points;
}
const word = (error: unknown) => sqlState(error) ?? "failed";

function timingOf(options: Partial<Timing>): Timing {
  const o = { ...RECONCILIATION_DEFAULTS, ...options };
  for (const [k, v] of Object.entries(o)) {
    if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(k);
    // An option may only make it stricter.
    if (v > RECONCILIATION_DEFAULTS[k as keyof Timing]) throw new RangeError(`${k} above default`);
  }
  return o;
}

/** The verification of ONE epoch. Use VerificationService, unless in a test. */
export class ReconciliationMonitor {
  readonly #verifier: Verifier;
  readonly #recorder: VerificationRecorder;
  readonly #epoch: bigint;
  readonly #o: Timing;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #listeners = new Set<(event: ReconciliationEvent) => void>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #begun = false;
  #stopped = false;
  #found = false;
  /** "recorded" was told. */
  #told = false;
  #busy: Promise<void> | null = null;
  /** The incremental checks: verified up to its position. Null until a full check is on record. */
  #state: VerificationState | null = null;
  /** The highest horizon seen. */
  #horizon = 0n;
  #economySinceUs = 0n;
  #full: FullCheck | null = null;
  /** What the last transaction pass read, until a full check is on record. */
  #read: HistorySummary | null;
  /** The histories of the open discrepancies, until a transaction pass has met them all. */
  #recorded: readonly HistoryPoint[] = [];
  /** When the last full check on record began. */
  #fullAt: Instant | null = null;
  #fullFailedAt: Instant | null = null;
  /** When the last incremental check, or an attempt at the first full one, began. */
  #lastStart: Instant | null = null;
  /** Results still to be written: first those of failed runs, last the discrepancy. */
  readonly #unrecorded: { readonly run: string; readonly result: RunResult }[] = [];
  #reread: Reread | null = null;
  #retryAt: Instant | null = null;
  #checks = 0;
  #fullChecks = 0;
  #unavailable = 0;

  constructor(
    verifier: Verifier,
    recorder: VerificationRecorder,
    epoch: bigint,
    options: ReconciliationMonitorOptions = {},
    /** `unconfirmed` of the monitor of the epoch before. */
    unconfirmed: HistorySummary | null = null,
  ) {
    const { now, wallNow, ...timing } = options;
    if (epoch < 1n) throw new RangeError("epoch");
    this.#o = timingOf(timing);
    this.#verifier = verifier;
    this.#recorder = recorder;
    this.#epoch = epoch;
    this.#read = unconfirmed;
    this.#now = now ?? (() => performance.now());
    this.#wallNow = wallNow ?? (() => Date.now());
  }

  /** Call once. The first full and incremental check, then the periodic ones. Never rejects. */
  async start(): Promise<void> {
    if (this.#begun) throw new Error("reconciliation monitor already used");
    this.#begun = true;
    await this.#exclusive(() => this.#incremental());
    if (this.#stopped) return;
    this.#timer = setInterval(() => this.#tick(), this.#o.tickMs);
    this.#timer.unref();
  }

  /** A discrepancy was found: no further check. */
  get found(): boolean {
    return this.#found;
  }

  /** A history that a full check read without coming to a result: a condition for the next one. */
  get unconfirmed(): HistorySummary | null {
    return this.#read;
  }

  subscribe(listener: (event: ReconciliationEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** No further check is begun. What the current part finds is still recorded. Idempotent. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** stop(), then waits for the current part and makes one attempt at every open record. */
  async close(waitMs = 45_000): Promise<void> {
    this.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
    await Promise.race([this.#busy, waited]);
    clearTimeout(timer);
    if (this.#busy === null) await this.flush();
  }

  /** One attempt at every result that is not on record yet. */
  async flush(): Promise<void> {
    await this.#exclusive(() => this.#flush());
  }

  stats(): ReconciliationStats {
    return Object.freeze({
      epoch: this.#epoch.toString(),
      found: this.#found,
      position: this.#state?.position.toString() ?? null,
      incrementalChecks: this.#checks,
      fullChecks: this.#fullChecks,
      unavailable: this.#unavailable,
      unrecorded: this.#open,
    });
  }

  /** Results still to be written. */
  get #open(): number {
    return this.#unrecorded.length + (this.#reread === null ? 0 : 1);
  }

  #instant(): Instant {
    return { mono: this.#now(), wall: this.#wallNow() };
  }
  /** By whichever clock says more (null: long ago): a check is rather begun early than late. */
  #age(i: Instant | null): number {
    if (i === null) return Infinity;
    return Math.max(this.#now() - i.mono, this.#wallNow() - i.wall);
  }

  #tick(): void {
    if (this.#busy !== null || this.#stopped) return;
    if (this.#open > 0 && this.#age(this.#retryAt) >= RETRY_MS) {
      return void this.#exclusive(() => this.#flush());
    }
    if (this.#found) return;
    if (this.#age(this.#lastStart) >= this.#o.intervalMs) {
      return void this.#exclusive(() => this.#incremental());
    }
    if (this.#state === null) return; // the first full check: #incremental()
    if (this.#full === null) {
      if (this.#age(this.#fullAt) < this.#o.fullEveryMs) return;
      if (this.#age(this.#fullFailedAt) < this.#o.intervalMs) return;
    }
    void this.#exclusive(async () => {
      if (this.#full === null && !(await this.#beginFull())) return;
      await this.#fullPart();
    });
  }

  /** One operation at a time. Never rejects. */
  async #exclusive(work: () => Promise<void>): Promise<void> {
    while (this.#busy !== null) await this.#busy;
    this.#busy = work()
      .catch(() => {
        // Unexpected: its run keeps no result, which counts against it.
        this.#full = null;
        this.#fullFailedAt = this.#instant();
        this.#unavailableEvent("record", "failed");
      })
      .finally(() => (this.#busy = null));
    await this.#busy;
  }

  /** The id of a new run, or null. */
  async #begin(kind: RunKind): Promise<string | null> {
    try {
      const run = await this.#recorder.begin(kind, this.#epoch);
      if (!this.#stopped) return run;
      this.#close(run, "stopped");
    } catch (error) {
      this.#unavailableEvent("record", word(error));
    }
    return null;
  }

  async #incremental(): Promise<void> {
    this.#lastStart = this.#instant();
    if (this.#state === null && !(await this.#firstFull())) return this.#flush();
    if (this.#stopped) return;
    const run = await this.#begin("incremental");
    if (run === null) return this.#flush();
    if (!(await this.#updateHorizon(run, "incremental", this.#state!.position))) {
      return this.#flush();
    }
    do {
      const next = await this.#part(run, this.#state!, this.#horizon, "touched", "incremental");
      if (next === null) return this.#flush();
      this.#state = next;
    } while (this.#state.position !== this.#horizon);
    if (await this.#publish(run, "incremental", this.#state!)) this.#checks += 1;
    await this.#flush();
  }

  /** The first full check of this epoch, without a pause, to its end. */
  async #firstFull(): Promise<boolean> {
    if (this.#full === null && !(await this.#beginFull())) return false;
    for (;;) {
      const outcome = await this.#fullPart();
      if (outcome !== "more") return outcome === "complete";
    }
  }

  async #beginFull(): Promise<boolean> {
    const began = this.#instant();
    const run = await this.#begin("full");
    if (run === null) {
      this.#fullFailedAt = this.#instant();
      return false;
    }
    let anchors: FullCheck["anchors"];
    try {
      const { economySinceUs, trusted, open } = await this.#recorder.basis();
      if (economySinceUs === null) {
        this.#fail(run, "full", "economy");
        return false;
      }
      this.#economySinceUs = economySinceUs;
      const recorded = historiesOf(open);
      if (recorded === null) {
        this.#fail(run, "full", "recorded-history-malformed");
        return false;
      }
      this.#recorded = recorded;
      anchors = byPosition<HistoryPoint | HistorySummary>([
        ...recorded,
        ...(trusted === null ? [] : [trusted]),
        ...(this.#state === null ? [] : [summaryOf(this.#state)]),
        ...(this.#read === null ? [] : [this.#read]),
      ]);
    } catch (error) {
      this.#fail(run, "full", word(error));
      return false;
    }
    const last = anchors.at(-1);
    const reached = last === undefined ? 0n : at(last);
    if (!(await this.#updateHorizon(run, "full", reached))) return false;
    const state = startFullCheck();
    this.#full = { run, began, anchors, state, stage: "transactions", accounts: null };
    return true;
  }

  /** `reached`: up to where the history was verified before. */
  async #updateHorizon(run: string, kind: RunKind, reached: bigint): Promise<boolean> {
    const r = await this.#verifier.horizon().catch(() => null);
    if (r === null || r.status !== "ok") {
      this.#fail(run, kind, r === null ? "failed" : (r.sqlState ?? r.reason));
      return false;
    }
    if (r.horizon < reached || r.horizon < this.#horizon) {
      this.#block(run, historyDiscrepancy("cursor-ledger-mismatch")); // verified history is gone
      return false;
    }
    this.#horizon = r.horizon;
    if (!this.#stopped) return true;
    this.#close(run, "stopped");
    return false;
  }

  /** Examines one part; null: it was not completed, or a discrepancy was found. */
  async #part(
    run: string,
    state: VerificationState,
    through: bigint,
    compare: Comparison,
    kind: RunKind,
  ): Promise<VerificationState | null> {
    const part = this.#verifier.part(state, through, compare, this.#economySinceUs);
    const r = await this.#judge(run, kind, part);
    if (r === null) return null;
    if (r.state !== null) return r.state;
    this.#fail(run, kind, "failed");
    return null;
  }

  /** The result, if it is consistent. Anything else ends the run. */
  async #judge<T extends PartVerification>(
    run: string,
    kind: RunKind,
    part: Promise<T>,
  ): Promise<T | null> {
    const r = await part.catch(() => null);
    // Found is found, even if the process is about to end.
    if (r?.status === "discrepancies") {
      this.#block(run, r.discrepancies);
      return null;
    }
    if (r?.reason === "pass-disagreement") {
      this.#block(run, PASS_DISAGREEMENT);
      return null;
    }
    // Too many open stakes: another history is told first.
    const full = this.#full;
    if (r?.limited && full?.run === run && !this.#meets(full, r.limited)) return null;
    if (this.#stopped) {
      this.#close(run, "stopped");
      return null;
    }
    if (r === null || r.status !== "consistent") {
      this.#fail(run, kind, r?.sqlState ?? r?.reason ?? "failed");
      return null;
    }
    return r;
  }

  /** The next part of the full check. */
  async #fullPart(): Promise<"more" | "complete" | "failed"> {
    const full = this.#full!;
    const outcome =
      full.stage === "accounts" ? await this.#accountPart(full) : await this.#seqPart(full);
    if (outcome === "more") return outcome;
    this.#full = null;
    if (outcome === "failed" || !(await this.#publish(full.run, "full", full.state))) {
      await this.#flush();
      return "failed";
    }
    // The incremental checks continue from the first one's state.
    this.#state ??= full.state;
    this.#read = null;
    this.#fullAt = full.began;
    this.#fullFailedAt = null;
    this.#fullChecks += 1;
    return "complete";
  }

  /** Compares a state with everything that must be the same at its position; false: it is not. */
  #meets(full: FullCheck, state: VerificationState): boolean {
    while (full.anchors[0] !== undefined && at(full.anchors[0]) === state.position) {
      const found = compareHistory(state, full.anchors.shift()!);
      if (found.length === 0) continue;
      this.#block(full.run, found);
      return false;
    }
    return true;
  }

  /** By transaction: the first stage and the last. */
  async #seqPart(full: FullCheck): Promise<"more" | "complete" | "failed"> {
    // First exactly to each earlier position, then to the horizon.
    const anchor = full.anchors[0];
    const through = anchor === undefined ? this.#horizon : at(anchor);
    const last = through === this.#horizon;
    const compare = full.stage === "rest" ? "touched" : last ? "totals" : "none";
    const next = await this.#part(full.run, full.state, through, compare, "full");
    if (next === null) return "failed";
    full.state = next;
    if (next.position !== through) return "more";
    if (!this.#meets(full, next)) return "failed";
    if (!last) return "more";
    if (full.stage === "rest") return "complete";
    full.stage = "accounts";
    this.#read = summaryOf(next);
    this.#recorded = []; // met on the way
    return "more";
  }

  /** By account. */
  async #accountPart(full: FullCheck): Promise<"more" | "complete" | "failed"> {
    const part = this.#verifier.accounts(full.state, full.accounts);
    const r = await this.#judge(full.run, "full", part);
    if (r === null) return "failed";
    full.accounts = r.pass;
    if (r.pass !== null) return "more";
    if (r.state === null) {
      this.#fail(full.run, "full", "failed");
      return "failed";
    }
    full.state = r.state;
    full.stage = "rest";
    return full.state.position === this.#horizon ? "complete" : "more";
  }

  /** A consistent result. It counts only if it is on record. */
  async #publish(run: string, kind: RunKind, state: VerificationState): Promise<boolean> {
    if (state.pending !== null) throw new Error("accounts not verified"); // cannot happen
    const { position, transactions, chain } = summaryOf(state);
    try {
      await this.#recorder.finish(run, { outcome: "consistent", position, transactions, chain });
    } catch (error) {
      this.#fail(run, kind, word(error));
      return false;
    }
    this.#emit({ type: "consistent", check: kind, position });
    return true;
  }

  #block(run: string, found: readonly CheckFinding[]): void {
    if (this.#found) return;
    this.#found = true;
    if (found.some(isPermanent)) return this.#discrepancy(run, found);
    const points = byPosition([...this.#recorded, ...(this.#read === null ? [] : [this.#read])]);
    if (points.length > 0) {
      // A full check that is under way does not go on: its run serves.
      const own = this.#full !== null && this.#full.run !== run ? this.#full.run : null;
      this.#reread = { points, run: own, attempts: 0, read: HISTORY_START };
    }
    this.#discrepancy(run, this.#read === null ? found : withHistory(found, this.#read));
  }

  #discrepancy(run: string, found: readonly RecordedFinding[]): void {
    const fingerprint = fingerprintOf(found);
    this.#unrecorded.push({
      run,
      result: { outcome: "discrepancy", fingerprint, findings: found },
    });
    this.#emit({ type: "discrepancy", fingerprint, findings: found });
  }

  #fail(run: string, kind: RunKind, detail: string): void {
    if (kind === "full") this.#fullFailedAt = this.#instant();
    this.#close(run, detail);
    this.#unavailableEvent(kind, detail);
  }
  #close(run: string, reason: string): void {
    this.#unrecorded.push({ run, result: { outcome: "incomplete", reason } });
  }
  #unavailableEvent(check: RunKind | "record", detail: string): void {
    this.#unavailable += 1;
    this.#emit({ type: "unavailable", check, detail });
  }

  /** Writes the open results; what fails is tried again later. The discrepancy first. */
  async #flush(): Promise<void> {
    if (!(await this.#beginReread())) return;
    if (!(await this.#write())) return;
    if (this.#reread !== null && !((await this.#readAgain()) && (await this.#write()))) return;
    if (this.#found && !this.#told) this.#emit({ type: "recorded" });
    this.#told = this.#found;
  }

  /** The run of a Reread, before the finding is on record. False: to be tried again first. */
  async #beginReread(): Promise<boolean> {
    const reread = this.#reread;
    if (reread === null || reread.run !== null) return true;
    try {
      // Of the current epoch, which may have changed: another one would be refused.
      reread.run = await this.#recorder.begin("full", await this.#recorder.epoch());
      return true;
    } catch (error) {
      this.#retryAt = this.#instant();
      this.#unavailableEvent("record", word(error));
      reread.attempts += 1;
      if (reread.attempts < REREAD_ATTEMPTS) return false;
      this.#reread = null;
      return true;
    }
  }

  /** Reads the history again, to the end. False: it could not be read; the next attempt goes on. */
  async #readAgain(): Promise<boolean> {
    const reread = this.#reread!;
    const { points, run } = reread;
    while (points[0] !== undefined) {
      if (reread.read.position === at(points[0])) {
        if (!sameHistoryAt(reread.read, points[0])) break;
        points.shift();
        continue;
      }
      const r = await this.#verifier.history(reread.read, at(points[0])).catch(() => null);
      if (r?.status !== "ok") {
        this.#retryAt = this.#instant();
        this.#unavailableEvent("full", r?.sqlState ?? r?.reason ?? "failed");
        return false;
      }
      reread.read = r.history;
    }
    if (points.length === 0) this.#close(run!, "history-unchanged");
    else this.#discrepancy(run!, historyDiscrepancy("history-chain-mismatch"));
    this.#reread = null;
    return true;
  }

  async #write(): Promise<boolean> {
    const order = (r: RunResult) => (r.outcome === "discrepancy" ? 0 : 1);
    this.#unrecorded.sort((a, b) => order(a.result) - order(b.result));
    for (const entry of [...this.#unrecorded]) {
      const { run, result } = entry;
      try {
        await this.#recorder.finish(run, result);
      } catch (error) {
        // A failed run may have its consistent result after all: the answer to it was lost.
        if (!(result.outcome === "incomplete" && sqlState(error) === "23505")) {
          this.#retryAt = this.#instant();
          this.#unavailableEvent("record", word(error));
          return false;
        }
      }
      this.#unrecorded.splice(this.#unrecorded.indexOf(entry), 1);
    }
    return true;
  }

  #emit(event: ReconciliationEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // a listener must not end the checks
      }
    }
  }
}

/** One ReconciliationMonitor per authority epoch, one after the other (see the file comment). */
export class VerificationService {
  readonly #verifier: Verifier;
  readonly #recorder: VerificationRecorder;
  readonly #options: ReconciliationMonitorOptions;
  readonly #epochEveryMs: number;
  readonly #listeners = new Set<(event: ReconciliationEvent) => void>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #begun = false;
  #stopped = false;
  #turn: Promise<void> | null = null;
  #epoch = 0n;
  #monitor: ReconciliationMonitor | null = null;

  constructor(
    verifier: Verifier,
    recorder: VerificationRecorder,
    options: ReconciliationMonitorOptions = {},
  ) {
    const { now: _now, wallNow: _wallNow, ...timing } = options;
    this.#epochEveryMs = timingOf(timing).epochEveryMs;
    this.#verifier = verifier;
    this.#recorder = recorder;
    this.#options = options;
  }

  start(): void {
    if (this.#begun) throw new Error("verification service already used");
    this.#begun = true;
    this.#next(0);
  }

  subscribe(listener: (event: ReconciliationEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Ends the checks and waits for the current part and its record, at most `waitMs`. */
  async close(waitMs = 45_000): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const monitor = this.#monitor;
    monitor?.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
    await Promise.race([
      (async () => {
        await this.#turn;
        await (this.#monitor ?? monitor)?.close(waitMs);
      })(),
      waited,
    ]);
    clearTimeout(timer);
  }

  /** Of the current epoch; null: there was none yet. */
  stats(): ReconciliationStats | null {
    return this.#monitor?.stats() ?? null;
  }

  #next(delayMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#turn = this.#look().finally(() => {
        this.#turn = null;
        this.#next(this.#epochEveryMs);
      });
    }, delayMs);
  }

  async #look(): Promise<void> {
    let epoch: bigint;
    try {
      epoch = await this.#recorder.epoch();
    } catch (error) {
      return this.#emit({ type: "unavailable", check: "epoch", detail: word(error) });
    }
    if (this.#stopped || epoch < 1n || epoch === this.#epoch) return;
    if (this.#monitor?.found) return; // final, in every epoch
    // What the current part finds belongs on record before the new epoch begins.
    await this.#monitor?.close();
    if (this.#stopped || this.#monitor?.found) return this.#keep();
    this.#epoch = epoch;
    this.#emit({ type: "epoch", epoch: epoch.toString() });
    const monitor = new ReconciliationMonitor(
      this.#verifier,
      this.#recorder,
      epoch,
      this.#options,
      this.#monitor?.unconfirmed ?? null,
    );
    monitor.subscribe((event) => this.#emit(event));
    this.#monitor = monitor;
    void monitor.start();
  }

  /** The closed monitor found something while it ended: its record is repeated until it is written. */
  #keep(): void {
    const monitor = this.#monitor;
    if (monitor === null || this.#stopped || monitor.stats().unrecorded === 0) return;
    const again = setTimeout(() => void monitor.flush().then(() => this.#keep()), RETRY_MS);
    again.unref();
  }

  #emit(event: ReconciliationEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // a listener must not end the service
      }
    }
  }
}
