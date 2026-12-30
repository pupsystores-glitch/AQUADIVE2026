// Privilege drift monitor (P8-9 O-6; owner decisions O6-1, O6-4 … O6-6). PLAY MONEY ONLY; LOCAL
// DEVELOPMENT ONLY.
//
// Compares the database with the exact policy (privilege-policy.ts) at startup and then every
// `intervalMs` (start to start), on one connection of an existing pool. A run uses only REPEATABLE
// READ, READ ONLY transactions that are always rolled back: it takes no row lock and no advisory lock,
// and nothing depends on game ticks or on the state of a round. It never changes the database.
//
// Consistency (A10). Some answers describe the current catalog, not the run's snapshot. A run therefore
// passes only between two equal observations of the catalog (CATALOG_STAMP_SQL): the first query of the
// snapshot, and the only query of a new transaction after the last answer. If they differ, a change was
// committed meanwhile: whatever was answered is no evidence, and the earlier evidence, which describes
// an older catalog, is withdrawn too. The whole check is then repeated once, at once, within the same
// `deadlineMs`; once for a run and its confirmation together. If the catalog changes again, the run is
// `unavailable` (`inconsistent`). A deviation found on the way counts in any case. A change committed
// after the second observation is seen by the next run only (README §42.4).
//
// Evidence. A run that passes is evidence FROM ITS START, for `maxAgeMs`, on the monotonic AND the
// wall clock (whichever says more). `fresh()` reads it synchronously, without a query. Nothing else
// refreshes it: not a new connection, not a run that failed, was late (`deadlineMs`, after which its
// connection is destroyed) or was overtaken by a clock discontinuity. A discontinuity (the clocks
// advanced by `discontinuityMs` or more apart, or the monotonic clock went back: a host suspend, a
// stepped wall clock) discards the evidence and causes a run at once.
//
// Drift. The first `stop` finding is final at once (O-6 FIX1): the run ends there, no further query
// is sent or awaited, and nothing is read a second time, so no protected work can happen between the
// finding and a confirmation. A finding that only means `drain` withdraws the evidence and is read
// once more, at once: only a PASSING second run clears it; if the second run refuses, fails or times
// out, the drift is confirmed. Confirmed drift is final for this process (`fresh()` stays false; no
// recovery, no repair). After a `drain` verdict the runs go on, only to raise it to `stop`; after
// `stop` they end.
// The runs are periodic: drift is unknown until the query that shows it has answered. A planned
// hand-over therefore needs a check of its own (`verifyHandover`).
// A run that cannot be completed without a deviation is `unavailable`, never drift: it is retried at
// the next interval, and the evidence expires by itself (`stale`).
//
// Runs never overlap. After `stop()` nothing that completes later changes the state. Events and
// stats carry fixed words, SQLSTATEs, role categories and counters: never an object name, a query, a
// URL or a holder id.
//
// CONTRACT for the ledger (mandatory for P8-10; the ledger is NOT wired, and nothing here enforces
// this yet). The ledger store does not know this monitor: called directly it accepts a new unit after a
// `stop` verdict until the lease expires. Whoever wires it must, for EVERY protected unit:
//   1. call `fresh()` in the same synchronous turn that starts the unit (no await in between) and not
//      start it unless the answer is `true`; an earlier answer is never reused, not for a retry either;
//   2. ask only before a unit. A unit that has begun is left to its own COMMIT or ROLLBACK, and an
//      indeterminate COMMIT keeps its rule (the same command again, by its key), as a new unit (1.);
//   3. never ask selectively by the outcome of a round or the amount of a unit;
//   4. prove 1. to 3. by an integration test against PostgreSQL. Until then the limitation is open.
// To be decided with P8-10: after a `drain` verdict `fresh()` stays false, so settling the bets of
// the round that is still open needs a rule of its own (`stats().response` is `stop` from the first
// such finding on).

import type { Pool, PoolClient } from "pg";
import { sqlState } from "./db";
import {
  CATALOG,
  CATALOG_STAMP_SQL,
  catalogStamp,
  checkPrivilegePolicy,
  POLICY_BEGIN,
  PRIVILEGE_REASONS,
  type DriftResponse,
  type PolicyRuntime,
  type PrivilegeFinding,
} from "./privilege-policy";

/** Exit code of a process that ends because of confirmed privilege drift (O6-6). */
export const PRIVILEGE_DRIFT_EXIT_CODE = 8;

/** Provisional (O6-4): to be qualified against PostgreSQL. */
export const PRIVILEGE_MONITOR_DEFAULTS = Object.freeze({
  intervalMs: 10_000,
  statementTimeoutMs: 2_000,
  deadlineMs: 5_000,
  maxAgeMs: 30_000,
  discontinuityMs: 1_000,
  tickMs: 250,
});

export interface PrivilegeMonitorOptions extends Partial<
  Record<keyof typeof PRIVILEGE_MONITOR_DEFAULTS, number>
> {
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
  /** Wall clock in ms (default Date.now). */
  readonly wallNow?: () => number;
}

export interface PrivilegeDrift {
  readonly response: DriftResponse;
  /** Distinct findings of both runs, `stop` first. */
  readonly findings: readonly PrivilegeFinding[];
  /**
   * `immediate`: a `stop` finding of the first run, never read again. Otherwise the second run found
   * drift too (`refused`) or could not be completed (`unavailable`).
   */
  readonly confirmation: "immediate" | "refused" | "unavailable";
}

export type PrivilegeOutcome =
  | { readonly status: "pass" }
  | { readonly status: "unavailable"; readonly detail: string }
  | { readonly status: "drift"; readonly drift: PrivilegeDrift };

export type PrivilegeEvent =
  /** A run could not be completed: a SQLSTATE, `query-failed`, `deadline`, `clock` or `inconsistent`. */
  | { readonly type: "unavailable"; readonly detail: string }
  /** A deviation that only means `drain` was found; the confirmation run follows. */
  | { readonly type: "suspect"; readonly findings: readonly PrivilegeFinding[] }
  | { readonly type: "cleared" }
  /** The evidence expired (once per expiry), and the pass that ended it. */
  | { readonly type: "stale" }
  | { readonly type: "recovered" }
  /** Confirmed drift; again only if a `drain` rises to `stop`. */
  | { readonly type: "drift"; readonly drift: PrivilegeDrift };

export type PrivilegeState =
  "unverified" | "verified" | "suspect" | "expired" | "drift" | "stopped";
export const PRIVILEGE_STATES: readonly PrivilegeState[] = [
  "unverified",
  "verified",
  "suspect",
  "expired",
  "drift",
  "stopped",
];

export interface PrivilegeStats {
  readonly state: PrivilegeState;
  /** Age of the last evidence (null: none). */
  readonly ageMs: number | null;
  readonly passes: number;
  readonly unavailable: number;
  readonly suspected: number;
  readonly cleared: number;
  readonly response: DriftResponse | null;
  readonly reason: PrivilegeFinding["reason"] | null;
}

/**
 * What the Authority does about an event (O6-5). A drain needs a publishing authority that holds the
 * lease; if there is none to drain, confirmed drift stops at once. Expired evidence is no finding: a
 * standby only stops acquiring, but a holder that has not begun to publish stops.
 */
export function authorityAction(
  event: PrivilegeEvent,
  authority: { readonly held: boolean; readonly publishing: boolean },
): "none" | DriftResponse {
  const publishing = authority.held && authority.publishing;
  if (event.type === "drift") {
    return event.drift.response === "drain" && publishing ? "drain" : "stop";
  }
  if (event.type === "stale" && authority.held) return publishing ? "drain" : "stop";
  return "none";
}

type RunResult =
  | { readonly status: "pass"; readonly mono: number; readonly wall: number }
  | { readonly status: "unavailable"; readonly detail: string }
  | { readonly status: "drift"; readonly findings: readonly PrivilegeFinding[] };

function distinct(findings: readonly PrivilegeFinding[]): readonly PrivilegeFinding[] {
  const seen = new Map<string, PrivilegeFinding>();
  for (const f of findings) seen.set(`${f.reason} ${f.role}`, Object.freeze({ ...f }));
  const rank = (f: PrivilegeFinding) => (PRIVILEGE_REASONS[f.reason] === "stop" ? 0 : 1);
  return Object.freeze([...seen.values()].sort((a, b) => rank(a) - rank(b)));
}
const responseTo = (findings: readonly PrivilegeFinding[]): DriftResponse =>
  findings.some((f) => PRIVILEGE_REASONS[f.reason] !== "drain") ? "stop" : "drain";
const critical = (findings: readonly PrivilegeFinding[]) => responseTo(findings) === "stop";

export class PrivilegeMonitor {
  readonly #pool: Pick<Pool, "connect">;
  readonly #runtime: PolicyRuntime;
  readonly #o: Record<keyof typeof PRIVILEGE_MONITOR_DEFAULTS, number>;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #listeners = new Set<(event: PrivilegeEvent) => void>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #started = false;
  #stopped = false;
  /** The cycle in progress (a run and, after a finding, its confirmation). */
  #active: Promise<PrivilegeOutcome> | null = null;
  /** Ends the run in progress at once. */
  #abort: ((detail: string) => void) | null = null;
  #lastStart = -Infinity;
  /** Start of the last passing run that still counts; null: none, or withdrawn. */
  #evidence: { readonly mono: number; readonly wall: number } | null = null;
  #everPassed = false;
  #staleReported = false;
  #suspect = false;
  #drift: PrivilegeDrift | null = null;
  #sample: { readonly mono: number; readonly wall: number };
  /** Counts clock discontinuities: a run that saw one cannot pass. */
  #discontinuities = 0;
  #rerun = false;
  /** The cycle's one repeat after an inconsistent observation is still unused. */
  #mayRepeat = false;
  /** The last run was completed in time and showed no `stop` finding. */
  #trusted = false;
  #passes = 0;
  #unavailable = 0;
  #suspected = 0;
  #cleared = 0;

  /** `pool` must be a pool of `runtime.role`; one connection is used while a run lasts. */
  constructor(
    pool: Pick<Pool, "connect">,
    runtime: PolicyRuntime,
    options: PrivilegeMonitorOptions = {},
  ) {
    const { now, wallNow, ...timing } = options;
    this.#o = { ...PRIVILEGE_MONITOR_DEFAULTS, ...timing };
    for (const v of Object.values(this.#o)) {
      if (!Number.isSafeInteger(v) || v < 1) throw new RangeError("timing");
    }
    if (this.#o.deadlineMs > this.#o.intervalMs || this.#o.intervalMs >= this.#o.maxAgeMs) {
      throw new RangeError("need deadlineMs <= intervalMs < maxAgeMs");
    }
    this.#pool = pool;
    this.#runtime = Object.freeze({
      role: runtime.role,
      migrations: Object.freeze(
        runtime.migrations.map(({ version, sha256 }) => Object.freeze({ version, sha256 })),
      ),
    });
    this.#now = now ?? (() => performance.now());
    this.#wallNow = wallNow ?? (() => Date.now());
    this.#sample = { mono: this.#now(), wall: this.#wallNow() };
  }

  /** The startup check. The periodic checks begin only if it passes. Call once. */
  async start(): Promise<PrivilegeOutcome> {
    if (this.#started) throw new Error("privilege monitor already started");
    this.#started = true;
    const outcome = await this.verifyNow();
    if (outcome.status === "pass" && !this.#stopped) {
      this.#timer = setInterval(() => this.#tick(), this.#o.tickMs);
      this.#timer.unref();
    }
    return outcome;
  }

  /** A check that begins after this call (a running one is awaited, never shared). */
  async verifyNow(): Promise<PrivilegeOutcome> {
    while (this.#active !== null) await this.#active;
    if (this.#stopped) return { status: "unavailable", detail: "stopped" };
    if (this.#drift !== null) return { status: "drift", drift: this.#drift };
    return this.#begin();
  }

  /**
   * For a planned hand-over, right before the lease is released: a check that begins after this call.
   * True only if it was completed and showed nothing that means `stop` (a `drain` verdict, old or new,
   * does not prevent the release). False: do not release, let the lease expire.
   */
  async verifyHandover(): Promise<boolean> {
    while (this.#active !== null) await this.#active;
    if (this.#stopped || this.#drift?.response === "stop") return false;
    await this.#begin();
    return this.#trusted && !this.#stopped;
  }

  /** True only on current evidence, without suspicion or drift. Synchronous; sends no query. */
  fresh(): boolean {
    this.#observeClocks();
    return this.#state() === "verified";
  }

  /** Listens for events; a confirmed drift is told at once. Returns the unsubscribe function. */
  subscribe(listener: (event: PrivilegeEvent) => void): () => void {
    this.#listeners.add(listener);
    if (this.#drift !== null) this.#tell(listener, { type: "drift", drift: this.#drift });
    return () => void this.#listeners.delete(listener);
  }

  /** Ends the checks: a run in progress is abandoned and its connection destroyed. Idempotent. */
  stop(): void {
    this.#stopped = true;
    this.#endTimer();
    this.#abort?.("stopped");
  }

  stats(): PrivilegeStats {
    const age = this.#ageMs();
    return Object.freeze({
      state: this.#state(),
      ageMs: age === null ? null : Math.max(0, Math.round(age)),
      passes: this.#passes,
      unavailable: this.#unavailable,
      suspected: this.#suspected,
      cleared: this.#cleared,
      response: this.#drift?.response ?? null,
      reason: this.#drift?.findings[0]?.reason ?? null,
    });
  }

  #state(): PrivilegeState {
    if (this.#drift !== null) return "drift";
    if (this.#stopped) return "stopped";
    if (this.#suspect) return "suspect";
    const age = this.#ageMs();
    if (age !== null && age <= this.#o.maxAgeMs) return "verified";
    return this.#everPassed ? "expired" : "unverified";
  }

  #ageMs(): number | null {
    const e = this.#evidence;
    return e === null ? null : Math.max(this.#now() - e.mono, this.#wallNow() - e.wall);
  }

  #observeClocks(): void {
    const mono = this.#now();
    const wall = this.#wallNow();
    const advanced = mono - this.#sample.mono;
    const apart = Math.abs(wall - this.#sample.wall - advanced);
    this.#sample = { mono, wall };
    if (apart < this.#o.discontinuityMs && advanced >= 0) return;
    this.#discontinuities += 1;
    this.#evidence = null;
    this.#rerun = true;
  }

  #tick(): void {
    this.#observeClocks();
    const age = this.#ageMs();
    if (age !== null && age > this.#o.maxAgeMs) this.#reportStale();
    if (this.#active !== null) return;
    if (this.#rerun || this.#now() - this.#lastStart >= this.#o.intervalMs) void this.#begin();
  }

  #reportStale(): void {
    if (this.#staleReported || !this.#everPassed || this.#drift !== null) return;
    this.#staleReported = true;
    this.#emit({ type: "stale" });
  }

  /** Starts a cycle; the caller has checked that none is active. Never rejects. */
  #begin(): Promise<PrivilegeOutcome> {
    const cycle = this.#cycle().finally(() => {
      this.#active = null;
    });
    this.#active = cycle;
    return cycle;
  }

  async #cycle(): Promise<PrivilegeOutcome> {
    this.#mayRepeat = true;
    const first = await this.#run();
    if (this.#stopped) return { status: "unavailable", detail: "stopped" };
    if (first.status !== "drift") return this.#settle(first);
    if (critical(first.findings)) return this.#confirm(first.findings, "immediate");

    // Withdrawn before the confirmation: meanwhile nothing is acquired or accepted on it.
    this.#suspect = true;
    this.#evidence = null;
    this.#suspected += 1;
    this.#emit({ type: "suspect", findings: distinct(first.findings) });
    if (this.#stopped) return { status: "unavailable", detail: "stopped" }; // by a listener
    const second = await this.#run();
    if (this.#stopped) return { status: "unavailable", detail: "stopped" };
    this.#suspect = false;
    if (second.status === "pass") {
      this.#cleared += 1;
      this.#emit({ type: "cleared" });
      return this.#settle(second);
    }
    return second.status === "drift"
      ? this.#confirm([...first.findings, ...second.findings], "refused")
      : this.#confirm(first.findings, "unavailable");
  }

  #confirm(
    found: readonly PrivilegeFinding[],
    confirmation: PrivilegeDrift["confirmation"],
  ): PrivilegeOutcome {
    const before = this.#drift;
    const findings = distinct([...(before?.findings ?? []), ...found]);
    const drift: PrivilegeDrift = Object.freeze({
      response: responseTo(findings),
      findings,
      confirmation,
    });
    if (before === null || before.response !== drift.response) {
      this.#drift = drift;
      if (drift.response === "stop") this.#endTimer();
      this.#emit({ type: "drift", drift });
    }
    return { status: "drift", drift: this.#drift! };
  }

  #settle(result: Exclude<RunResult, { status: "drift" }>): PrivilegeOutcome {
    // Confirmed drift is final: a later pass or failure changes nothing.
    if (this.#drift !== null) return { status: "drift", drift: this.#drift };
    if (result.status === "unavailable") {
      this.#unavailable += 1;
      this.#emit({ type: "unavailable", detail: result.detail });
      // The evidence was discarded (discontinuity, changed catalog) and could not be renewed.
      if (this.#evidence === null) this.#reportStale();
      return result;
    }
    this.#evidence = { mono: result.mono, wall: result.wall };
    this.#everPassed = true;
    this.#passes += 1;
    if (this.#staleReported) {
      this.#staleReported = false;
      this.#emit({ type: "recovered" });
    }
    return { status: "pass" };
  }

  /** One run, its repeat included. Never rejects, and settles within `deadlineMs` whatever happens. */
  async #run(): Promise<RunResult> {
    this.#observeClocks();
    this.#rerun = false;
    this.#trusted = false;
    const { mono, wall } = this.#sample;
    const discontinuities = this.#discontinuities;
    this.#lastStart = mono;
    const found: PrivilegeFinding[] = [];
    let client: PoolClient | null = null;
    let over = false;
    const onError = () => undefined; // a lost connection also rejects the pending query
    const release = (destroy: boolean) => {
      const c = client;
      client = null;
      if (c === null) return;
      if (!destroy) c.off("error", onError); // otherwise it may still fail while it is destroyed
      c.release(destroy);
    };
    // The first `stop` finding ends the run: a later query could only delay the response to it.
    const endIfCritical = () => {
      if (critical(found)) throw new Error("critical finding");
    };
    const work = async (): Promise<string | null> => {
      try {
        const c = await this.#pool.connect();
        client = c;
        c.on("error", onError);
        if (over) {
          release(true); // connected too late: nobody waits for this run any more
          return null;
        }
        const query = (text: string) => {
          endIfCritical();
          if (over) throw new Error("run is over"); // nobody waits for it: no repeat either
          return c.query(text);
        };
        /** Opens a transaction; its snapshot is taken by the stamp. */
        const observe = async () => {
          await query(POLICY_BEGIN(this.#o.statementTimeoutMs));
          const stamp = catalogStamp(await query(CATALOG_STAMP_SQL));
          if (stamp === null) found.push(CATALOG);
          return stamp;
        };
        for (;;) {
          const before = await observe();
          await checkPrivilegePolicy({ query }, this.#runtime, found);
          await query("ROLLBACK");
          const after = await observe();
          await query("ROLLBACK");
          if (before === after || over) return null;
          this.#evidence = null;
          if (!this.#mayRepeat) return "inconsistent";
          this.#mayRepeat = false;
        }
      } catch (error) {
        return sqlState(error) ?? "query-failed";
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const aborted = new Promise<string>((resolve) => {
      this.#abort = resolve;
      timer = setTimeout(() => resolve("deadline"), this.#o.deadlineMs);
    });
    let failure = await Promise.race([work(), aborted]);
    clearTimeout(timer);
    this.#abort = null;
    over = true;
    // Rolled back and idle: returned. Anything else is destroyed, which ends its transaction.
    release(failure !== null);

    this.#observeClocks();
    const elapsed = Math.max(this.#sample.mono - mono, this.#sample.wall - wall);
    if (failure === null && this.#discontinuities !== discontinuities) failure = "clock";
    if (failure === null && elapsed > this.#o.deadlineMs) failure = "deadline"; // a late timer
    this.#trusted = failure === null && !critical(found);
    // What was found counts even if the run was not completed.
    if (found.length > 0) return { status: "drift", findings: found.slice() };
    if (failure !== null) return { status: "unavailable", detail: failure };
    return { status: "pass", mono, wall };
  }

  #endTimer(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  #emit(event: PrivilegeEvent): void {
    for (const listener of [...this.#listeners]) this.#tell(listener, event);
  }

  #tell(listener: (event: PrivilegeEvent) => void, event: PrivilegeEvent): void {
    try {
      listener(event);
    } catch {
      // a listener must not end the checks
    }
  }
}
