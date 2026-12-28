// Authority lease with fencing (P8-7; docs/09 §21.2 with the P8-0E corrections §34.6 / §34.9 G1, G4;
// clock-discontinuity hardening OD-18.9). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// One row `authority_lease(game='aquadive', holder, epoch, expires_at, renewals)`.
//
// Lock pattern (G1, avoids queueing every write behind a hot row):
//   acquire  = SELECT … FOR UPDATE, then UPDATE holder/epoch+1/renewals+1/expires_at (+ audit row);
//   renew    = plain non-key UPDATE renewals+1/expires_at … WHERE holder, epoch, login, not expired;
//   writes   = `fenced()`: BEGIN + SELECT 1 … WHERE holder, epoch, login, not expired FOR KEY SHARE
//              (one round trip), then the caller's statements, then COMMIT — one transaction.
// FOR KEY SHARE does not conflict with the renewal, but it DOES conflict with the acquirer's
// FOR UPDATE: a takeover waits until every fenced transaction that passed its check has ended, so
// such a write is always ordered BEFORE the new epoch exists, and every fenced transaction that
// starts later sees the new epoch and aborts. A paused writer cannot block a takeover forever:
// `idle_in_transaction_session_timeout` (db.ts) makes the server abort its open transaction. The
// database triggers (migration 0001, F-1) repeat the epoch check on every written row.
//
// Time. No decision compares clocks of different machines, and no TAKEOVER depends on the
// database clock (migration 0002):
//
//   holder   keeps the deadline `validUntil = (local send time of the last successful acquire /
//            renew) + fenceAfterMs` on its MONOTONIC clock, and the same deadline on its WALL clock.
//            Whichever passes first ends the lease (`canPublish()` is checked synchronously right
//            before every publication). The wall clock covers a suspended host, whose monotonic
//            clock may stand still (Linux CLOCK_MONOTONIC excludes suspend); a wall clock stepped
//            forward only ends the lease early (fail closed), one stepped back changes nothing.
//   standby  takes over only after it has SEEN the same (epoch, renewals) for at least ttlMs on
//            its own MONOTONIC clock (measured from the reply that first showed it), or when the
//            lease was released explicitly (expires_at = '-infinity'). The holder sent the renewal
//            that produced that version before the standby read it, so the holder's deadline lies
//            at least ttlMs − fenceAfterMs before the takeover, whatever the database clock did.
//   database `now()` still bounds renewals and fenced writes (`expires_at > now()`, F-1). A
//            forward step of the database clock can only make them fail (the holder self-fences:
//            fail closed); a backward step keeps them valid a little longer, which is harmless
//            because a takeover changes the epoch and the epoch check needs no clock.
//
// Publication proof and discontinuity (OD-18.10, Decision 2). `confirm()` is a renewal that must
// SUCCEED in a statement sent after the call began: the publication gate (publication-gate.ts)
// sends one per batch of queued frames and releases them only on its matched reply, so no frame
// leaves on the strength of an earlier renewal alone. Every check of the local deadlines also
// compares how far the monotonic and the wall clock advanced since the previous check: a
// difference of `discontinuityMs` or more (a host suspend that stopped one clock, a wall clock
// stepped forward OR back) ends the lease (`clock-discontinuity`). An event-loop stall advances
// both clocks alike and is caught by the deadlines instead. `revoke()` ends the lease locally (a
// caller that can no longer prove its ownership, e.g. the publication gate).
//
// Holder binding (migration 0011; HB-1 … HB-6). The lease also records the database LOGIN that
// acquired it (`holder_login` = session_user, which the database checks and no statement can choose).
// The Authority has two login slots, aquadive_app and aquadive_app_b (roles.ts AUTHORITY_SLOTS); the
// database refuses renewals, releases, fenced writes and ledger grants from any other login than the
// holder's. This identifies a LOGIN, not a process:
//   - processes of the same slot (a restart, or two started by mistake) are told apart by holder and
//     epoch, which every statement here presents. Every ledger unit, grants included, presents the
//     epoch its command was authorized under, so an older process of the same slot is refused. The
//     epoch stops a stale process; it is not a secret;
//   - a compromised standby credential can still acquire the lease by force (HB-6, open).
// Both pools must connect as the same slot, or the keeper refuses to acquire (`slot-mismatch`).
//
// LOST is terminal: the keeper never renews or re-acquires; a new authority needs a new keeper
// (new holder id) and gets a new epoch.

import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type { Pool, PoolClient, QueryResult } from "pg";
import { PersistenceError, sqlState } from "./db";
import { AUTHORITY_SLOTS, ROLES } from "./roles";
import { LatencyWindow, type LatencySummary } from "./stats";

export type LeaseState = "idle" | "held" | "lost" | "released";
export type LostReason =
  /** A renewal matched no row: another holder has the lease, or it expired. */
  | "renew-refused"
  /** No renewal succeeded before the local deadline (database unreachable, slow or stalled). */
  | "renew-timeout"
  /** A fenced transaction found a stale epoch (database fence F-1 or the lease check). */
  | "fenced"
  /** A publication or write was attempted after the monotonic deadline (e.g. after a pause). */
  | "deadline-passed"
  /**
   * The wall-clock deadline passed before the monotonic one, or the two clocks advanced by
   * different amounts (host suspend, a wall clock stepped forward or back; OD-18.10).
   */
  | "clock-discontinuity"
  /** OD-18.10: the publication gate could not prove ownership (`revoke`). */
  | "publication-unconfirmed"
  /** P8-9 O-6: confirmed privilege drift that must not be drained (`revoke`). */
  | "privilege-drift";

export class LeaseLostError extends PersistenceError {
  constructor(readonly reason: LostReason | "not-held") {
    super("lease-lost", `authority lease lost: ${reason}`);
    this.name = "LeaseLostError";
  }
}

export const GAME = "aquadive";
const HOLDER = /^[A-Za-z0-9._:-]{1,128}$/;
/** SQLSTATE of the database fence (migration 0001, fence_epoch). */
const STALE_EPOCH = "AQ001";
/** A database-clock step this large between two renewals is counted (diagnostics only). */
export const DB_CLOCK_JUMP_MS = 1_000;

/** A unique holder id for one keeper (host, process, random): never reused after a loss. */
export function newHolderId(): string {
  const host =
    hostname()
      .replace(/[^A-Za-z0-9.-]/g, "-")
      .slice(0, 48) || "host";
  return `${host}:${process.pid}:${randomBytes(6).toString("hex")}`;
}

/**
 * Listens for `error` on a checked-out client: when the server ends the session (e.g. the
 * idle-in-transaction timeout of a paused authority) node-postgres emits `error` on the client,
 * which would crash the process if nobody listened. The pending query rejects anyway; the client
 * is then discarded instead of returned to the pool.
 */
function guard(client: PoolClient): (() => void) & { failed(): boolean } {
  let failed = false;
  const onError = () => {
    failed = true;
  };
  client.on("error", onError);
  const off = () => {
    client.off("error", onError);
  };
  return Object.assign(off, { failed: () => failed });
}

export interface LeaseOptions {
  readonly holder: string;
  /** Lease time to live (default 5,000 ms). Also the standby's observation period. */
  readonly ttlMs?: number;
  /** Renewal period (default 1,000 ms). */
  readonly renewEveryMs?: number;
  /** Local self-fence deadline after the last successful renewal was SENT (default 3,000 ms). */
  readonly fenceAfterMs?: number;
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
  /** Wall clock in ms (default Date.now): a second, independent deadline (host suspend). */
  readonly wallNow?: () => number;
  /**
   * OD-18.10: monotonic and wall clocks advancing by this much more than each other between two
   * checks end the lease (default 1,000 ms).
   */
  readonly discontinuityMs?: number;
  /** Renew on a timer (default true). Tests may drive `renewOnce()` themselves. */
  readonly autoRenew?: boolean;
  /**
   * P8-9 O-6: asked synchronously right before the statement that takes the lease, while its row is
   * locked, and again right before the COMMIT: it must not query. Anything but `true` (or a throw)
   * leaves the lease untouched (rolled back); the next attempt asks again. Without it no acquisition
   * is refused.
   */
  readonly mayAcquire?: () => boolean;
  /** Called once, synchronously, when the lease is lost. */
  readonly onLost?: (reason: LostReason) => void;
}

/** The statements a fenced transaction may run (no transaction control). */
export interface FencedTx {
  readonly epoch: bigint;
  readonly holder: string;
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
  /**
   * Sends `sql` together with the COMMIT, in the same round trip, after the final publish-gate
   * check. Simple protocol: `sql` must be built ONLY from validated literals (hex ids, integers),
   * never from caller-supplied text. A failure aborts the whole transaction.
   */
  atCommit(sql: string): void;
  /** The rows of the `prelude` statement (FencedOptions), or [] without one. */
  readonly prelude: readonly Record<string, unknown>[];
}

export interface FencedOptions {
  /**
   * One statement sent in the same round trip as BEGIN and the fence check (e.g. a row lock the
   * transaction needs first). Simple protocol: built ONLY from validated literals.
   */
  readonly prelude?: string;
}

/** Operational counters and latencies (no holder id, query text or connection detail). */
export interface LeaseStats {
  readonly state: LeaseState;
  readonly epoch: string | null;
  readonly remainingMs: number;
  readonly lostReason: LostReason | null;
  readonly acquireAttempts: number;
  readonly renew: {
    readonly ok: number;
    readonly refused: number;
    readonly failed: number;
    readonly latencyMs: LatencySummary;
  };
  readonly fenced: {
    readonly ok: number;
    readonly refused: number;
    readonly failed: number;
    readonly latencyMs: LatencySummary;
  };
  /** OD-18.10: publication proofs (`confirm`). */
  readonly confirm: {
    readonly ok: number;
    readonly refused: number;
    readonly failed: number;
    readonly latencyMs: LatencySummary;
  };
  readonly dbClock: {
    /** Renewals whose database-clock advance differed from the local one by ≥ DB_CLOCK_JUMP_MS. */
    readonly jumps: number;
    /** The last such difference (database − local, ms; positive = database stepped forward). */
    readonly lastJumpMs: number | null;
  };
}

/** The logins that may hold the lease (migration 0011's CHECK on holder_login). */
const SLOT_LOGINS: readonly unknown[] = Object.values(AUTHORITY_SLOTS).map((key) => ROLES[key]);

const posInt = (v: number, what: string): number => {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(what);
  return v;
};

export class LeaseKeeper {
  readonly holder: string;
  readonly ttlMs: number;
  readonly renewEveryMs: number;
  readonly fenceAfterMs: number;
  readonly discontinuityMs: number;
  readonly #leasePool: Pool;
  readonly #dataPool: Pool;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #autoRenew: boolean;
  readonly #mayAcquire: (() => boolean) | undefined;
  readonly #onLost: ((reason: LostReason) => void) | undefined;
  #state: LeaseState = "idle";
  #epoch: bigint | null = null;
  #validUntil = -Infinity;
  #validUntilWall = -Infinity;
  #lostReason: LostReason | null = null;
  /** OD-18.10: the clocks at the previous deadline check (discontinuity detection). */
  #sample: { mono: number; wall: number } | null = null;
  #confirmOk = 0;
  #confirmRefused = 0;
  #confirmFailed = 0;
  readonly #confirmLatency = new LatencyWindow();
  #renewing = false;
  #renewTimer: ReturnType<typeof setInterval> | null = null;
  #watchdog: ReturnType<typeof setInterval> | null = null;
  /** Standby: the lease version first seen, and the local monotonic time of that reply. */
  #observed: { epoch: string; renewals: string; at: number } | null = null;
  /** The previous successful renewal (local send time, database time) for jump diagnostics. */
  #clockRef: { sent: number; db: number } | null = null;
  #acquireAttempts = 0;
  #slotChecked = false;
  #renewOk = 0;
  #renewRefused = 0;
  #renewFailed = 0;
  #fencedOk = 0;
  #fencedRefused = 0;
  #fencedFailed = 0;
  #dbJumps = 0;
  #lastJumpMs: number | null = null;
  readonly #renewLatency = new LatencyWindow();
  readonly #fencedLatency = new LatencyWindow();

  /**
   * `leasePool` carries acquisition and renewal only (keep it small and separate, so busy writers
   * never delay a renewal); `dataPool` carries the fenced transactions.
   */
  constructor(leasePool: Pool, dataPool: Pool, options: LeaseOptions) {
    if (!HOLDER.test(options.holder)) throw new RangeError("holder");
    this.holder = options.holder;
    this.ttlMs = posInt(options.ttlMs ?? 5_000, "ttlMs");
    this.renewEveryMs = posInt(options.renewEveryMs ?? 1_000, "renewEveryMs");
    this.fenceAfterMs = posInt(options.fenceAfterMs ?? 3_000, "fenceAfterMs");
    if (!(this.renewEveryMs < this.fenceAfterMs && this.fenceAfterMs < this.ttlMs)) {
      throw new RangeError("need renewEveryMs < fenceAfterMs < ttlMs");
    }
    this.discontinuityMs = posInt(options.discontinuityMs ?? 1_000, "discontinuityMs");
    this.#leasePool = leasePool;
    this.#dataPool = dataPool;
    this.#now = options.now ?? (() => performance.now());
    this.#wallNow = options.wallNow ?? (() => Date.now());
    this.#autoRenew = options.autoRenew ?? true;
    this.#mayAcquire = options.mayAcquire;
    this.#onLost = options.onLost;
  }

  get state(): LeaseState {
    return this.#state;
  }

  /** The fencing epoch while held (and after a loss, for diagnostics); null before. */
  get epoch(): bigint | null {
    return this.#epoch;
  }

  get lostReason(): LostReason | null {
    return this.#lostReason;
  }

  /** Remaining ms before the earlier local self-fence deadline (≤ 0: none). */
  remainingMs(): number {
    if (this.#state !== "held") return 0;
    return Math.min(this.#validUntil - this.#now(), this.#validUntilWall - this.#wallNow());
  }

  /**
   * Both pools must be the same Authority slot: otherwise the lease would be bound to a login whose
   * fenced writes the database then refuses. Checked once (a pool's credentials never change).
   */
  async #assertOneSlot(): Promise<void> {
    if (this.#slotChecked) return;
    const logins: unknown[] = [];
    for (const pool of [this.#leasePool, this.#dataPool]) {
      const r = await pool.query("SELECT session_user::text AS login");
      logins.push((r.rows[0] as { login?: unknown } | undefined)?.login);
    }
    if (logins[0] !== logins[1] || !SLOT_LOGINS.includes(logins[0])) {
      throw new PersistenceError(
        "slot-mismatch",
        "the lease and data pools must connect as the same Authority login slot",
      );
    }
    this.#slotChecked = true;
  }

  /**
   * One acquisition attempt. True if this keeper now holds the lease with a new epoch. A lease
   * that is not released is taken only after this keeper has seen it unchanged for ttlMs on its
   * own monotonic clock (see the file comment): a fresh standby's first attempt only observes.
   * Rejects with `slot-mismatch` if the pools are not one Authority login slot.
   */
  async tryAcquire(): Promise<boolean> {
    if (this.#state !== "idle") throw new LeaseLostError("not-held");
    this.#acquireAttempts += 1;
    await this.#assertOneSlot();
    const sentAt = this.#now();
    const sentWall = this.#wallNow();
    const client = await this.#leasePool.connect();
    const unguard = guard(client);
    let broken = false;
    try {
      await client.query("BEGIN");
      const cur = await client.query(
        `SELECT holder, epoch::text AS epoch, renewals::text AS renewals,
                expires_at = '-infinity' AS released
           FROM authority_lease WHERE game = $1 FOR UPDATE`,
        [GAME],
      );
      // Taken after the reply: never earlier than the commit of the version it shows.
      const seenAt = this.#now();
      if (cur.rowCount !== 1) throw new PersistenceError("lease-row-missing");
      const row = cur.rows[0] as {
        holder: string | null;
        epoch: string;
        renewals: string;
        released: boolean;
      };
      const free = row.released || row.holder === null;
      const o = this.#observed;
      const same = o !== null && o.epoch === row.epoch && o.renewals === row.renewals;
      if (!free && !(same && seenAt - o.at >= this.ttlMs)) {
        if (!same) this.#observed = { epoch: row.epoch, renewals: row.renewals, at: seenAt };
        await client.query("ROLLBACK");
        return false;
      }
      if (!this.#acquisitionAllowed()) {
        await client.query("ROLLBACK");
        return false;
      }
      const upd = await client.query(
        `UPDATE authority_lease
            SET holder = $2, epoch = epoch + 1, renewals = renewals + 1,
                expires_at = now() + make_interval(secs => $3::double precision / 1000),
                acquired_at = now(), holder_login = session_user
          WHERE game = $1
        RETURNING epoch::text AS epoch, extract(epoch FROM now()) * 1000 AS db_ms`,
        [GAME, this.holder, this.ttlMs],
      );
      const epoch = BigInt(upd.rows[0].epoch as string);
      await client.query(
        `INSERT INTO audit_log (actor, write_epoch, action, subject, detail)
         VALUES ($1, $2, 'authority.acquired', $3, $4)`,
        [
          this.holder,
          epoch.toString(),
          GAME,
          JSON.stringify({
            previousHolder: row.holder,
            previousEpoch: row.epoch,
            takeover: free ? "released" : "observed-stale",
            ttlMs: this.ttlMs,
          }),
        ],
      );
      // Asked again: drift found since the first answer must not end in an acquisition.
      if (!this.#acquisitionAllowed()) {
        await client.query("ROLLBACK");
        return false;
      }
      await client.query("COMMIT");
      this.#epoch = epoch;
      this.#validUntil = sentAt + this.fenceAfterMs;
      this.#validUntilWall = sentWall + this.fenceAfterMs;
      this.#clockRef = { sent: sentAt, db: Number(upd.rows[0].db_ms) };
      this.#observed = null;
      this.#sample = { mono: sentAt, wall: sentWall };
      this.#state = "held";
      this.#startTimers();
      // A slow acquisition may already be past its own deadline: then it is lost right away.
      this.#checkDeadline();
      return this.#state === "held";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      unguard();
      client.release(broken || unguard.failed());
    }
  }

  #acquisitionAllowed(): boolean {
    if (this.#mayAcquire === undefined) return true;
    try {
      return this.#mayAcquire() === true;
    } catch {
      return false; // fail closed
    }
  }

  /**
   * Standby: polls every `pollMs` (default 1,000) until this keeper holds the lease. Rejects with
   * `aborted` when `signal` aborts, and with `slot-mismatch` at once. Database errors while polling
   * are retried (standby only).
   */
  async acquire(options: { pollMs?: number; signal?: AbortSignal } = {}): Promise<bigint> {
    const pollMs = posInt(options.pollMs ?? 1_000, "pollMs");
    for (;;) {
      if (options.signal?.aborted) throw new PersistenceError("aborted");
      try {
        if (await this.tryAcquire()) return this.#epoch!;
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        // A wrong configuration does not heal: do not poll with it.
        if (error instanceof PersistenceError && error.code === "slot-mismatch") throw error;
        // Not authority yet: nothing to fence; try again at the next poll.
      }
      if (this.#state !== "idle") throw new LeaseLostError(this.#lostReason ?? "not-held");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        options.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** One renewal. False if the lease is (now) lost. */
  async renewOnce(): Promise<boolean> {
    if (this.#state !== "held") return false;
    if (this.#renewing) return true;
    this.#renewing = true;
    const sentAt = this.#now();
    const sentWall = this.#wallNow();
    try {
      const r = await this.#leasePool.query(
        `UPDATE authority_lease
            SET expires_at = now() + make_interval(secs => $4::double precision / 1000),
                renewals = renewals + 1
          WHERE game = $1 AND holder = $2 AND epoch = $3 AND expires_at > now()
            AND holder_login = session_user
        RETURNING extract(epoch FROM now()) * 1000 AS db_ms`,
        [GAME, this.holder, this.#epoch!.toString(), this.ttlMs],
      );
      this.#renewLatency.add(this.#now() - sentAt);
      if (this.#state !== "held") return false;
      if (r.rowCount !== 1) {
        this.#renewRefused += 1;
        this.#lose("renew-refused");
        return false;
      }
      this.#renewOk += 1;
      this.#noteDbClock(sentAt, Number(r.rows[0].db_ms));
      // Only a renewal SENT before the deadline extends it (a reply after a pause does not help:
      // the deadline then lies in the past anyway).
      this.#validUntil = Math.max(this.#validUntil, sentAt + this.fenceAfterMs);
      this.#validUntilWall = Math.max(this.#validUntilWall, sentWall + this.fenceAfterMs);
      this.#checkDeadline();
      return this.#state === "held";
    } catch {
      this.#renewFailed += 1;
      this.#checkDeadline();
      return this.#state === "held";
    } finally {
      this.#renewing = false;
    }
  }

  /**
   * OD-18.10 publication proof: one renewal (the same statement as `renewOnce`, on the lease pool)
   * SENT after this call began, whose reply must MATCH this holder, this epoch and an unexpired
   * lease. True only if it matched and the lease is still held before both local deadlines when
   * the reply is processed. A refusal ends the lease (`renew-refused`); a database error returns
   * false and leaves the decision to the caller (the publication gate fails closed). Never shares
   * an earlier renewal's reply.
   */
  async confirm(): Promise<boolean> {
    if (!this.canPublish()) return false;
    const sentAt = this.#now();
    const sentWall = this.#wallNow();
    let r: QueryResult;
    try {
      r = await this.#leasePool.query(
        `UPDATE authority_lease
            SET expires_at = now() + make_interval(secs => $4::double precision / 1000),
                renewals = renewals + 1
          WHERE game = $1 AND holder = $2 AND epoch = $3 AND expires_at > now()
            AND holder_login = session_user
        RETURNING extract(epoch FROM now()) * 1000 AS db_ms`,
        [GAME, this.holder, this.#epoch!.toString(), this.ttlMs],
      );
    } catch {
      this.#confirmFailed += 1;
      this.#checkDeadline();
      return false;
    }
    this.#confirmLatency.add(this.#now() - sentAt);
    if (this.#state !== "held") return false;
    if (r.rowCount !== 1) {
      this.#confirmRefused += 1;
      this.#lose("renew-refused");
      return false;
    }
    this.#confirmOk += 1;
    this.#noteDbClock(sentAt, Number(r.rows[0].db_ms));
    this.#validUntil = Math.max(this.#validUntil, sentAt + this.fenceAfterMs);
    this.#validUntilWall = Math.max(this.#validUntilWall, sentWall + this.fenceAfterMs);
    this.#checkDeadline();
    return this.#state === "held";
  }

  /** OD-18.10: ends a held lease locally at once (terminal, like any loss). Idempotent. */
  revoke(reason: LostReason = "publication-unconfirmed"): void {
    this.#lose(reason);
  }

  /**
   * The publish gate (G4): true only while held and before both local deadlines. Call it
   * synchronously right before each publication; past a deadline it marks the lease lost.
   */
  canPublish(): boolean {
    this.#checkDeadline();
    return this.#state === "held";
  }

  /** Throws LeaseLostError unless `canPublish()`. */
  assertPublish(): void {
    if (!this.canPublish()) throw new LeaseLostError(this.#lostReason ?? "not-held");
  }

  /**
   * Runs `fn` inside one transaction that first proves this keeper's epoch is current (see the
   * file comment). A stale epoch marks the lease lost and rejects with LeaseLostError; nothing of
   * the transaction commits. The transaction also refuses to COMMIT past a local deadline.
   */
  async fenced<T>(fn: (tx: FencedTx) => Promise<T>, options: FencedOptions = {}): Promise<T> {
    const prelude = options.prelude;
    if (prelude !== undefined && prelude.includes(";")) {
      throw new PersistenceError("invalid-statement");
    }
    this.assertPublish();
    const epoch = this.#epoch!;
    const t0 = this.#now();
    const client: PoolClient = await this.#dataPool.connect();
    const unguard = guard(client);
    let broken = false;
    const finals: string[] = [];
    try {
      // One round trip for BEGIN and the fence check (simple protocol). The literals are the
      // constructor-validated holder ([A-Za-z0-9._:-] only) and a bigint: nothing else.
      const results = (await client.query(
        `BEGIN; SELECT 1 FROM authority_lease WHERE game = '${GAME}' AND holder = '${this.holder}'
           AND epoch = ${epoch.toString()} AND expires_at > now()
           AND holder_login = session_user FOR KEY SHARE${
             prelude === undefined ? "" : `; ${prelude}`
           }`,
      )) as unknown as QueryResult[];
      const check = results[1]!;
      const pre = prelude === undefined ? [] : (results[2]!.rows as Record<string, unknown>[]);
      if (check.rowCount !== 1) {
        this.#fencedRefused += 1;
        this.#lose("fenced");
        throw new LeaseLostError("fenced");
      }
      const tx: FencedTx = Object.freeze({
        epoch,
        holder: this.holder,
        prelude: pre,
        query: async (text: string, values: readonly unknown[] = []) => {
          const r = await client.query(text, values as unknown[]);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount ?? 0 };
        },
        atCommit: (sql: string) => {
          if (sql.includes(";")) throw new PersistenceError("invalid-statement");
          finals.push(sql);
        },
      });
      const out = await fn(tx);
      this.assertPublish();
      await client.query(finals.length === 0 ? "COMMIT" : `${finals.join("; ")}; COMMIT`);
      this.#fencedOk += 1;
      this.#fencedLatency.add(this.#now() - t0);
      return out;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      if (sqlState(error) === STALE_EPOCH) {
        this.#fencedRefused += 1;
        this.#lose("fenced");
        throw new LeaseLostError("fenced");
      }
      if (!(error instanceof LeaseLostError)) this.#fencedFailed += 1;
      throw error;
    } finally {
      unguard();
      client.release(broken || unguard.failed());
    }
  }

  /**
   * One fenced transaction in ONE round trip (OD-18.9 latency): `BEGIN; fence check; statements;
   * COMMIT` as a single simple-protocol message. The fence check RAISES (aquadive_assert, migration
   * 0004, SQLSTATE AQ001) instead of returning a row count, so a stale epoch aborts everything
   * after it; the publish gate is checked right before the message is sent. Statements must be
   * built ONLY from validated literals and must not contain `;`. Returns each statement's rows.
   */
  async fencedScript(
    statements: readonly string[],
  ): Promise<readonly (readonly Record<string, unknown>[])[]> {
    for (const s of statements) {
      if (s.includes(";")) throw new PersistenceError("invalid-statement");
    }
    this.assertPublish();
    const epoch = this.#epoch!;
    const t0 = this.#now();
    const client: PoolClient = await this.#dataPool.connect();
    const unguard = guard(client);
    let broken = false;
    try {
      // The holder is constructor-validated ([A-Za-z0-9._:-] only), the epoch a bigint.
      const fence = `SELECT aquadive_assert(count(*) = 1, 'AQ001', 'stale authority epoch') FROM (
          SELECT 1 FROM authority_lease WHERE game = '${GAME}' AND holder = '${this.holder}'
             AND epoch = ${epoch.toString()} AND expires_at > now()
             AND holder_login = session_user FOR KEY SHARE) AS lease`;
      this.assertPublish();
      const results = (await client.query(
        ["BEGIN", fence, ...statements, "COMMIT"].join(";\n"),
      )) as unknown as QueryResult[];
      this.#fencedOk += 1;
      this.#fencedLatency.add(this.#now() - t0);
      return Object.freeze(
        results.slice(2, 2 + statements.length).map((r) => r.rows as Record<string, unknown>[]),
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      if (sqlState(error) === STALE_EPOCH) {
        this.#fencedRefused += 1;
        this.#lose("fenced");
        throw new LeaseLostError("fenced");
      }
      if (!(error instanceof LeaseLostError)) this.#fencedFailed += 1;
      throw error;
    } finally {
      unguard();
      client.release(broken || unguard.failed());
    }
  }

  /**
   * Planned hand-over (docs/09 §21.5): records the release, expires the lease at once (holder and
   * epoch stay for the audit trail) and stops. A standby may then acquire immediately. A lease
   * already past its local deadline is not released (it is lost; it simply expires): no error.
   */
  async release(detail: Readonly<Record<string, unknown>> = {}): Promise<void> {
    if (!this.canPublish()) {
      this.#stopTimers();
      return;
    }
    try {
      await this.fenced(async (tx) => {
        await tx.query(
          `INSERT INTO audit_log (actor, write_epoch, action, subject, detail)
           VALUES ($1, $2, 'authority.released', $3, $4)`,
          [this.holder, tx.epoch.toString(), GAME, JSON.stringify(detail)],
        );
        await tx.query(
          `UPDATE authority_lease SET expires_at = '-infinity'
            WHERE game = $1 AND holder = $2 AND epoch = $3 AND holder_login = session_user`,
          [GAME, this.holder, tx.epoch.toString()],
        );
      });
      this.#state = "released";
    } catch (error) {
      // Lost while releasing (deadline or fence): nothing was released; the lease expires.
      if (!(error instanceof LeaseLostError)) throw error;
    } finally {
      this.#stopTimers();
    }
  }

  /** Stops the timers without releasing (the lease then simply expires). */
  close(): void {
    this.#stopTimers();
  }

  stats(): LeaseStats {
    return Object.freeze({
      state: this.#state,
      epoch: this.#epoch === null ? null : this.#epoch.toString(),
      remainingMs: Math.max(0, Math.round(this.remainingMs())),
      lostReason: this.#lostReason,
      acquireAttempts: this.#acquireAttempts,
      renew: Object.freeze({
        ok: this.#renewOk,
        refused: this.#renewRefused,
        failed: this.#renewFailed,
        latencyMs: this.#renewLatency.summary(),
      }),
      fenced: Object.freeze({
        ok: this.#fencedOk,
        refused: this.#fencedRefused,
        failed: this.#fencedFailed,
        latencyMs: this.#fencedLatency.summary(),
      }),
      confirm: Object.freeze({
        ok: this.#confirmOk,
        refused: this.#confirmRefused,
        failed: this.#confirmFailed,
        latencyMs: this.#confirmLatency.summary(),
      }),
      dbClock: Object.freeze({ jumps: this.#dbJumps, lastJumpMs: this.#lastJumpMs }),
    });
  }

  toJSON(): { lease: string; state: LeaseState } {
    return { lease: "LeaseKeeper", state: this.#state };
  }

  #noteDbClock(sentAt: number, dbMs: number): void {
    if (!Number.isFinite(dbMs)) return;
    const ref = this.#clockRef;
    this.#clockRef = { sent: sentAt, db: dbMs };
    if (ref === null) return;
    const skew = dbMs - ref.db - (sentAt - ref.sent);
    if (Math.abs(skew) >= DB_CLOCK_JUMP_MS) {
      this.#dbJumps += 1;
      this.#lastJumpMs = Math.round(skew);
    }
  }

  #checkDeadline(): void {
    if (this.#state !== "held") return;
    const mono = this.#now();
    const wall = this.#wallNow();
    const prev = this.#sample;
    this.#sample = { mono, wall };
    // OD-18.10: the two clocks must advance alike between checks (a stall moves both).
    if (prev !== null && Math.abs(wall - prev.wall - (mono - prev.mono)) >= this.discontinuityMs) {
      this.#lose("clock-discontinuity");
    } else if (mono >= this.#validUntil) this.#lose("deadline-passed");
    else if (wall >= this.#validUntilWall) this.#lose("clock-discontinuity");
  }

  #lose(reason: LostReason): void {
    if (this.#state !== "held") return;
    this.#state = "lost";
    this.#lostReason = reason;
    this.#stopTimers();
    try {
      this.#onLost?.(reason);
    } catch {
      // A failing callback cannot un-lose the lease.
    }
  }

  #startTimers(): void {
    this.#watchdog = setInterval(() => this.#checkDeadline(), Math.min(100, this.renewEveryMs));
    this.#watchdog.unref();
    if (this.#autoRenew) {
      this.#renewTimer = setInterval(() => void this.renewOnce(), this.renewEveryMs);
      this.#renewTimer.unref();
    }
  }

  #stopTimers(): void {
    if (this.#renewTimer !== null) clearInterval(this.#renewTimer);
    if (this.#watchdog !== null) clearInterval(this.#watchdog);
    this.#renewTimer = null;
    this.#watchdog = null;
  }
}
