// Planned authority drain (docs/09 §21.5; P8-7 hardening OD-18.9; protected Authority drain
// OD-18.10 Decision 1). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// docs/09 §21.5: drain → stop opening new rounds after the current one → release the lease → the
// standby acquires at once; zero voided rounds.
//
// The Authority now has a protected, validated `drain` command (IPC v4; scheduler core `drain()`):
// it stops ADMISSION at the tick it is processed — the round already open plays to its normal end,
// its `deferred` reveal is still released at its own release tick after the halt, and the
// scheduler then halts gracefully (`scheduler.halting` / `scheduler.halted`, reason
// `owner-drained`, interruptedRound null). The round that would have opened on the active round's
// end tick never opens; a next round that was already ADMITTED (round n + 1 is admitted at
// S_n + 240, inside round n's betting window) is withdrawn unopened (`not-opened`), exactly like
// every other graceful halt. A drain processed exactly ON an end tick lands after that tick's
// opening, so the round just opened plays fully. Repeated drains change nothing.
//
// This controller:
//
//   1. records `authority.drain-started` (fenced);
//   2. sends the Authority's drain (idempotent; a refusal or a lost Authority → `failed`);
//   3. waits — bounded by `maxWaitMs` — until the drain is DURABLE: the `scheduler.halted` event
//      of this chain is stored, no round of the chain is open (betting … chests, or admitted), and
//      no ended round still waits for its reveal (each is `revealed`, or `lost` if the Authority
//      says it never will be). The fenced source keeps ingesting while it waits;
//   4. fails closed when that does not happen in time (`timeout`) or the drain was refused
//      (`failed`): the Authority's IMMEDIATE stop (the open round, if any, is interrupted
//      `owner-stopped`), then — bounded by `haltWaitMs` — waits for that halt to be durable;
//   5. a lease lost at any point ends it at once (`lost`): nothing more is written or released.
//
// `completed` means: halt durable, no OPENED round interrupted, no permitted reveal missing or
// lost. The caller releases the lease only for a durable halt (all of this chain is closed in the
// database), and only after it has stopped publishing (publication-gate.ts closed first).

import type { Pool } from "pg";
import { PersistenceError } from "./db";
import type { LeaseKeeper } from "./lease";

export interface DrainAuthority {
  /** The Authority's planned drain (AuthorityRelay.drain, IPC v4). Idempotent. */
  drain(): Promise<unknown>;
  /** The Authority's immediate owner stop (AuthorityRelay.stop): the fail-closed path only. */
  stop(): Promise<unknown>;
}

export interface DrainOptions {
  /** Read access to the rounds of the chain (the Authority's app role). */
  readonly pool: Pool;
  readonly lease: LeaseKeeper;
  readonly chainId: string;
  readonly authority: DrainAuthority;
  /** Longest wait for the drain to be durable (default 45,000 ms ≥ longest round + release). */
  readonly maxWaitMs?: number;
  /** Longest wait for the halt to be durable after a fail-closed stop (default 5,000 ms). */
  readonly haltWaitMs?: number;
  /** Database poll period (default 100 ms). */
  readonly pollMs?: number;
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
}

export type DrainOutcome = "completed" | "timeout" | "failed" | "lost";

export interface DrainReport {
  readonly outcome: DrainOutcome;
  /** The round open in the database when the drain began (null: none open). */
  readonly openAtStart: number | null;
  /** The last round of the chain that was opened (null: none). */
  readonly lastOpened: number | null;
  /** The stored halt reason (`owner-drained` for a completed drain), null if not durable. */
  readonly haltReason: string | null;
  readonly waitedMs: number;
  /** The halt reached the database (and nothing of the chain is open). */
  readonly haltDurable: boolean;
  /** OPENED rounds of the chain that were interrupted (empty for a completed drain). */
  readonly interrupted: readonly { readonly chainRound: number; readonly reason: string }[];
  /** Admitted rounds withdrawn before they opened (`not-opened`; never public as active). */
  readonly notOpened: readonly number[];
  /** Ended rounds whose reveal was marked lost / still deferred at the end. */
  readonly revealsLost: number;
  readonly revealsPending: number;
}

export type DrainState = "idle" | "waiting" | "stopping" | "done";

const HEX64 = /^[0-9a-f]{64}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DrainController {
  readonly #o: Required<Omit<DrainOptions, "now">> & { now: () => number };
  #state: DrainState = "idle";
  #report: DrainReport | null = null;
  #run: Promise<DrainReport> | null = null;

  constructor(options: DrainOptions) {
    if (!HEX64.test(options.chainId)) throw new PersistenceError("invalid-chain");
    const ms = (v: number | undefined, d: number, what: string) => {
      const n = v ?? d;
      if (!Number.isSafeInteger(n) || n < 1 || n > 600_000) throw new RangeError(what);
      return n;
    };
    this.#o = {
      ...options,
      maxWaitMs: ms(options.maxWaitMs, 45_000, "maxWaitMs"),
      haltWaitMs: ms(options.haltWaitMs, 5_000, "haltWaitMs"),
      pollMs: ms(options.pollMs, 100, "pollMs"),
      now: options.now ?? (() => performance.now()),
    };
  }

  get state(): DrainState {
    return this.#state;
  }

  get report(): DrainReport | null {
    return this.#report;
  }

  /** Runs the drain once; every later call returns the same report (idempotent). */
  run(): Promise<DrainReport> {
    this.#run ??= this.#drain();
    return this.#run;
  }

  async #drain(): Promise<DrainReport> {
    this.#state = "waiting";
    const { lease } = this.#o;
    const t0 = this.#o.now();
    const openAtStart = await this.#openRound();
    if (lease.canPublish()) {
      await this.#audit("authority.drain-started", {
        openAtStart,
        maxWaitMs: this.#o.maxWaitMs,
      }).catch(() => undefined);
    }
    let outcome: DrainOutcome = "completed";
    let accepted = true;
    try {
      await this.#o.authority.drain();
    } catch {
      accepted = false;
      outcome = "failed";
    }
    if (accepted) {
      for (;;) {
        if (!lease.canPublish()) {
          outcome = "lost";
          break;
        }
        if (await this.#settled()) break;
        if (this.#o.now() - t0 >= this.#o.maxWaitMs) {
          outcome = "timeout";
          break;
        }
        await sleep(this.#o.pollMs);
      }
    }
    const waitedMs = Math.round(this.#o.now() - t0);
    let haltDurable = outcome === "completed";
    if (outcome === "timeout" || outcome === "failed") {
      // Fail closed: the immediate stop (interrupts the open round), then a bounded durable wait.
      this.#state = "stopping";
      await this.#o.authority.stop().catch(() => undefined);
      const t1 = this.#o.now();
      while (this.#o.now() - t1 < this.#o.haltWaitMs && lease.canPublish()) {
        if (await this.#settled(true)) {
          haltDurable = true;
          break;
        }
        await sleep(this.#o.pollMs);
      }
    }
    const report = await this.#summary(outcome, openAtStart, waitedMs, haltDurable);
    if (lease.canPublish()) {
      await this.#audit("authority.drain-finished", {
        outcome: report.outcome,
        haltReason: report.haltReason,
        lastOpened: report.lastOpened,
        waitedMs,
        haltDurable: report.haltDurable,
        interrupted: report.interrupted.length,
        notOpened: report.notOpened.length,
        revealsLost: report.revealsLost,
      }).catch(() => undefined);
    }
    this.#report = report;
    this.#state = "done";
    return report;
  }

  async #summary(
    outcome0: DrainOutcome,
    openAtStart: number | null,
    waitedMs: number,
    haltDurable: boolean,
  ): Promise<DrainReport> {
    const chainId = this.#o.chainId;
    const r = await this.#o.pool.query(
      `SELECT chain_round, state, interrupted_reason AS reason, opened_tick IS NOT NULL AS opened,
              reveal_status
         FROM rounds WHERE chain_id = $1 ORDER BY chain_round`,
      [chainId],
    );
    const rows = r.rows as {
      chain_round: number;
      state: string;
      reason: string | null;
      opened: boolean;
      reveal_status: string | null;
    }[];
    const interrupted = rows
      .filter((x) => x.state === "interrupted" && x.opened)
      .map((x) => Object.freeze({ chainRound: Number(x.chain_round), reason: String(x.reason) }));
    const notOpened = rows
      .filter((x) => x.state === "interrupted" && !x.opened)
      .map((x) => Number(x.chain_round));
    const opened = rows.filter((x) => x.opened).map((x) => Number(x.chain_round));
    const revealsLost = rows.filter(
      (x) => x.state === "ended" && x.reveal_status === "lost",
    ).length;
    const revealsPending = rows.filter(
      (x) => x.state === "ended" && x.reveal_status === "deferred",
    ).length;
    const haltReason = haltDurable ? await this.#haltReason() : null;
    let outcome = outcome0;
    if (
      outcome === "completed" &&
      (interrupted.length > 0 || revealsLost > 0 || revealsPending > 0 || haltReason === null)
    ) {
      outcome = "failed"; // durable, but not a clean drain (e.g. a reveal failed meanwhile)
    }
    return Object.freeze({
      outcome,
      openAtStart,
      lastOpened: opened.length > 0 ? opened[opened.length - 1]! : null,
      haltReason,
      waitedMs,
      haltDurable,
      interrupted: Object.freeze(interrupted),
      notOpened: Object.freeze(notOpened),
      revealsLost,
      revealsPending,
    });
  }

  /** The round open in the database (betting … chests), else null. */
  async #openRound(): Promise<number | null> {
    const r = await this.#o.pool.query(
      `SELECT max(chain_round) AS open FROM rounds
        WHERE chain_id = $1 AND state NOT IN ('admitted', 'ended', 'interrupted')`,
      [this.#o.chainId],
    );
    const v = (r.rows[0] as { open: number | null }).open;
    return v === null ? null : Number(v);
  }

  /**
   * The halt is stored and nothing of the chain is open; unless `haltOnly`, also no ended round
   * still waits for its reveal.
   */
  async #settled(haltOnly = false): Promise<boolean> {
    const r = await this.#o.pool.query(
      `SELECT EXISTS (SELECT 1 FROM audit_log WHERE action = 'scheduler.halted' AND subject = $1) AS halted,
              (SELECT count(*)::int FROM rounds WHERE chain_id = $1
                 AND state NOT IN ('ended', 'interrupted')) AS open,
              (SELECT count(*)::int FROM rounds WHERE chain_id = $1
                 AND state = 'ended' AND reveal_status = 'deferred') AS deferred`,
      [this.#o.chainId],
    );
    const row = r.rows[0] as { halted: boolean; open: number; deferred: number };
    return row.halted && row.open === 0 && (haltOnly || row.deferred === 0);
  }

  async #haltReason(): Promise<string | null> {
    const r = await this.#o.pool.query(
      `SELECT detail ->> 'reason' AS reason FROM audit_log
        WHERE action = 'scheduler.halted' AND subject = $1 ORDER BY id DESC LIMIT 1`,
      [this.#o.chainId],
    );
    return (r.rows[0] as { reason: string } | undefined)?.reason ?? null;
  }

  #audit(action: string, detail: Readonly<Record<string, unknown>>): Promise<void> {
    return this.#o.lease.fenced(async (tx) => {
      await tx.query(
        "INSERT INTO audit_log (actor, write_epoch, action, subject, detail) VALUES ($1, $2, $3, $4, $5)",
        [tx.holder, tx.epoch.toString(), action, this.#o.chainId, JSON.stringify(detail)],
      );
    });
  }
}
