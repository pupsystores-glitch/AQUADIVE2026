// Authenticated connections by session, and closing them on revocation (P8-8; docs/09 §9.3).
//
// docs/09 §9.3: "Session revocation closes live sockets (4003) within 1 s."
//
// - `revoke(sessionId)` (same process: logout, admin) closes every bound connection at once.
// - `sweep()` runs every `sweepIntervalMs` (default 500 ms) and asks the store which bound
//   sessions are still live; it closes the rest. This covers revocation by ANOTHER process,
//   absolute expiry, idle expiry and a disabled player, within interval + one query.
// - A session revoked in this process is remembered for `revokedMemoryMs`, and `bind` refuses it:
//   that closes the race in which a ticket redemption read the session as live just before a
//   revocation committed and fanned out (the sweep would catch it too, within one interval).
// - A sweep whose store query fails (database unreachable, statement timeout) closes nothing. It
//   is never silent (OD-18.18 N-1): every failure is counted (`sweepFailures`) and reported to
//   `onSweepError` (IdentityService logs it), and the timer keeps running, so the first sweep
//   that succeeds again closes whatever ended meanwhile. While sweeps fail, sessions ended by
//   another process, by expiry or by idleness stay CONNECTED: closing bound connections after
//   repeated failures is still not decided. What R-10 does decide is below.
//
// Privileged eligibility (R-10, fail closed). A bound connection may run a privileged command
// (bet.place, bet.cashout, bonus.pick, wallet operations; gateway/connection.ts
// `authorizePrivileged`) only while `eligibility()` answers "eligible":
//   - The service is running: `start()` was called and `stop()` was not. `stop()` also forgets
//     every verification, so a restart needs a new successful verification.
//   - The connection is still bound to that session (not revoked, unbound or closed).
//   - The session was VERIFIED live by the store no longer than `verificationFreshnessMs`
//     (default 2,000 ms, provisional) ago, on BOTH clocks below.
// A verification is a stamp taken BEFORE the statement that proved liveness was sent:
//   - the ticket redemption (the connection takes the stamp, then redeems; `bind` stores it);
//   - a successful sweep, for the sessions it covered (bound when it started, and still bound to
//     the same binding when it answered), and only those reported live. A store answer that names
//     other sessions proves nothing about them.
// Nothing else refreshes a verification: a failed sweep, a sweep still pending, a sweep that
// answers after `stop()`, and a session bound after the sweep started are left as they were. A
// late answer only ever carries its own (old) start stamp, so it can never make a session look
// fresher than that, and it never re-creates a binding that was revoked or closed meanwhile.
// Clocks: the stamp is kept on the monotonic clock (`now`) AND the wall clock (`wallNow`), and
// both elapsed times must lie in [0, verificationFreshnessMs]. Linux CLOCK_MONOTONIC stands still
// while the host is suspended, the wall clock does not; a wall clock stepped back gives a
// negative elapsed time and fails closed too (as the authority lease does, persistence/lease.ts).
// Recovery is automatic and needs a successful authoritative sweep: there is no other path back
// to "eligible", and a revoked session is never bound again.
//
// Overlap and hangs (R-10). Only one sweep query is ever in flight; a tick while it is pending
// starts nothing. A sweep pending longer than `verificationFreshnessMs` is reported ONCE to
// `onSweepError` as a `SweepOverdueError` (counted in `overdueSweeps`, not in `sweepFailures`,
// because it may still answer) and its sessions are not eligible by then anyway. Nothing is
// cancelled, abandoned or retried here: a query is never raced against a timer, because the work
// behind an abandoned promise would keep running and pile up. Bounding the wait is the store's
// job, where the connection can be released: PgIdentityStore gives the sweep query a client-side
// timeout (R-10 D2, persistence/identity-store.ts) that REJECTS it and destroys its connection, so
// a pending sweep settles as an ordinary failure (counted in `sweepFailures`, refreshing nothing)
// and the next tick can verify again. PostgreSQL's statement_timeout (5 s, persistence/db.ts)
// still ends the statement on the server. A store without such a bound keeps the sweep pending
// while it hangs: eligibility then stays refused.
//
// A connection is anything with `closeForIdentity(code, reason)`; the gateway's connection
// (gateway/connection.ts) implements it and binds itself after a redeemed `auth.resume` ticket
// (P8-8, OD-18.15; server/README.md §25).

export const SESSION_REVOKED_CLOSE = 4003;

/** Default bound on the age of a session verification for privileged commands (R-10). */
export const DEFAULT_VERIFICATION_FRESHNESS_MS = 2_000;

export interface BoundConnection {
  closeForIdentity(code: number, reason: string): void;
}

export type LiveSessions = (sessionIds: readonly string[]) => Promise<ReadonlySet<string>>;

/** When a verification statement was sent, on both clocks (R-10). */
export interface VerificationStamp {
  /** Order of issue (`stamp()` calls of one SessionBindings): the larger was sent later. */
  readonly seq: number;
  readonly mono: number;
  readonly wall: number;
}

/** Why a bound connection may or may not run a privileged command now (R-10). */
export type Eligibility =
  | "eligible"
  /** The sweep is not running (never started, or stopped). */
  | "not-running"
  /** The connection is not bound to this session (revoked, unbound, closed, never bound). */
  | "not-bound"
  /** No verification within the freshness bound (failing, hung or overdue sweeps; clock jump). */
  | "stale";

/** A sweep that has not answered within the freshness bound (reported, never thrown). */
export class SweepOverdueError extends Error {
  constructor() {
    super("identity session sweep overdue");
    this.name = "SweepOverdueError";
  }
}

export interface BindingsOptions {
  readonly sweepIntervalMs?: number;
  readonly revokedMemoryMs?: number;
  readonly maxRevokedRemembered?: number;
  /** R-10: longest age of a verification that still makes a session eligible (ms). */
  readonly verificationFreshnessMs?: number;
  /** Monotonic clock (ms). */
  readonly now?: () => number;
  /** Wall clock (ms since the epoch); R-10 only. */
  readonly wallNow?: () => number;
  readonly onSweepError?: (error: unknown) => void;
}

const UNVERIFIED: VerificationStamp = Object.freeze({
  seq: 0,
  mono: Number.NEGATIVE_INFINITY,
  wall: Number.NEGATIVE_INFINITY,
});

/** The connections of one session and its newest verification. Replaced, never reused. */
interface Binding {
  readonly connections: Set<BoundConnection>;
  verified: VerificationStamp;
}

interface InFlight {
  readonly startedMono: number;
  overdueReported: boolean;
}

export class SessionBindings {
  private readonly bySession = new Map<string, Binding>();
  private readonly revoked = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private inFlight: InFlight | undefined;
  /** Advanced by `stop()`: an answer to a sweep started before it is discarded. */
  private generation = 0;
  private failedSweeps = 0;
  private overdue = 0;
  private stamps = 0;
  private readonly sweepIntervalMs: number;
  private readonly revokedMemoryMs: number;
  private readonly maxRevoked: number;
  private readonly freshnessMs: number;
  private readonly now: () => number;
  private readonly wallNow: () => number;

  constructor(
    private readonly live: LiveSessions,
    private readonly options: BindingsOptions = {},
  ) {
    this.sweepIntervalMs = options.sweepIntervalMs ?? 500;
    this.revokedMemoryMs = options.revokedMemoryMs ?? 60_000;
    this.maxRevoked = options.maxRevokedRemembered ?? 100_000;
    this.freshnessMs = options.verificationFreshnessMs ?? DEFAULT_VERIFICATION_FRESHNESS_MS;
    this.now = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? Date.now;
    if (!(this.sweepIntervalMs >= 10 && this.sweepIntervalMs <= 1000))
      throw new RangeError("sweep");
    // At least two sweep intervals (one slow sweep must not flap eligibility), at most 30 s.
    if (
      !Number.isSafeInteger(this.freshnessMs) ||
      this.freshnessMs < 2 * this.sweepIntervalMs ||
      this.freshnessMs > 30_000
    )
      throw new RangeError("verificationFreshness");
  }

  /** The current time on both clocks: take it BEFORE sending a verifying statement (R-10). */
  stamp(): VerificationStamp {
    this.stamps += 1;
    return Object.freeze({ seq: this.stamps, mono: this.now(), wall: this.wallNow() });
  }

  /**
   * Bind a connection to a session; false (not bound) if the session was revoked here.
   * `verifiedAt`: the stamp taken before the statement that proved the session live (the ticket
   * redemption). Without one the session stays unverified until a sweep verifies it (R-10).
   */
  bind(sessionId: string, connection: BoundConnection, verifiedAt?: VerificationStamp): boolean {
    if (this.recentlyRevoked(sessionId)) return false;
    let binding = this.bySession.get(sessionId);
    if (binding === undefined) {
      binding = { connections: new Set(), verified: UNVERIFIED };
      this.bySession.set(sessionId, binding);
    }
    binding.connections.add(connection);
    if (verifiedAt !== undefined) refresh(binding, verifiedAt);
    return true;
  }

  /** Remove a connection (idempotent). */
  unbind(sessionId: string, connection: BoundConnection): void {
    const binding = this.bySession.get(sessionId);
    if (binding === undefined) return;
    binding.connections.delete(connection);
    if (binding.connections.size === 0) this.bySession.delete(sessionId);
  }

  /** Close every connection of a revoked session with 4003; the number closed. */
  revoke(sessionId: string): number {
    this.remember(sessionId);
    return this.closeSession(sessionId, "session revoked");
  }

  /**
   * R-10: may `connection`, bound to `sessionId`, run a privileged command now? Computed on every
   * call from the bindings' own state; nothing the connection holds can make it "eligible".
   */
  eligibility(sessionId: string, connection: BoundConnection): Eligibility {
    if (this.timer === undefined) return "not-running";
    const binding = this.bySession.get(sessionId);
    if (binding === undefined || !binding.connections.has(connection)) return "not-bound";
    if (this.recentlyRevoked(sessionId)) return "not-bound"; // unreachable: revoke() unbinds
    const mono = this.now() - binding.verified.mono;
    const wall = this.wallNow() - binding.verified.wall;
    const fresh = mono >= 0 && mono <= this.freshnessMs && wall >= 0 && wall <= this.freshnessMs;
    return fresh ? "eligible" : "stale";
  }

  /** Check every bound session against the store and close the dead ones; the number closed. */
  async sweep(): Promise<number> {
    if (this.inFlight !== undefined || this.bySession.size === 0) return 0;
    const generation = this.generation;
    const at = this.stamp(); // before the query is sent
    const covered = [...this.bySession];
    const inFlight: InFlight = { startedMono: at.mono, overdueReported: false };
    this.inFlight = inFlight;
    try {
      const alive = await this.live(covered.map(([id]) => id));
      if (generation !== this.generation) return 0; // stopped meanwhile: proves nothing now
      let closed = 0;
      for (const [id, binding] of covered) {
        if (!alive.has(id)) closed += this.closeSession(id, "session ended");
        else if (this.bySession.get(id) === binding) refresh(binding, at);
        // else: revoked, unbound or bound anew since the query was sent: left as it is.
      }
      return closed;
    } catch (error) {
      this.failedSweeps++;
      throw error;
    } finally {
      if (this.inFlight === inFlight) this.inFlight = undefined;
    }
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      this.checkOverdue();
      this.sweep().catch((error: unknown) => this.report(error));
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  /** Stop sweeping. Every verification is forgotten: nothing is eligible until a new one (R-10). */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    // A pending query stays in flight (no second one starts until it settles); its answer is
    // discarded (generation), so it can neither refresh nor close anything after the stop.
    this.generation++;
    for (const binding of this.bySession.values()) binding.verified = UNVERIFIED;
  }

  /** Bound connections (for tests and metrics). */
  get connectionCount(): number {
    let n = 0;
    for (const binding of this.bySession.values()) n += binding.connections.size;
    return n;
  }

  /** Sweeps whose store query failed, since construction (OD-18.18 N-1; for logs and metrics). */
  get sweepFailures(): number {
    return this.failedSweeps;
  }

  /** Sweeps reported overdue (pending past the freshness bound), since construction (R-10). */
  get overdueSweeps(): number {
    return this.overdue;
  }

  private checkOverdue(): void {
    const pending = this.inFlight;
    if (pending === undefined || pending.overdueReported) return;
    if (!(this.now() - pending.startedMono > this.freshnessMs)) return;
    pending.overdueReported = true;
    this.overdue++;
    this.report(new SweepOverdueError());
  }

  private report(error: unknown): void {
    try {
      this.options.onSweepError?.(error);
    } catch {
      // A failing report must not become an unhandled rejection (which ends the process)
      // or stop the timer; the failure itself is already counted.
    }
  }

  private closeSession(sessionId: string, reason: string): number {
    const binding = this.bySession.get(sessionId);
    if (binding === undefined) return 0;
    this.bySession.delete(sessionId);
    for (const connection of binding.connections) {
      try {
        connection.closeForIdentity(SESSION_REVOKED_CLOSE, reason);
      } catch {
        // One faulty connection must not keep the others of a revoked session open.
      }
    }
    return binding.connections.size;
  }

  private recentlyRevoked(sessionId: string): boolean {
    const until = this.revoked.get(sessionId);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.revoked.delete(sessionId);
    return false;
  }

  private remember(sessionId: string): void {
    const t = this.now();
    if (this.revoked.size >= this.maxRevoked) {
      for (const [k, until] of this.revoked) if (until <= t) this.revoked.delete(k);
      // Still full: drop the oldest entry. Safe: the sweep still closes a late binding.
      if (this.revoked.size >= this.maxRevoked) {
        const oldest = this.revoked.keys().next().value;
        if (oldest !== undefined) this.revoked.delete(oldest);
      }
    }
    this.revoked.delete(sessionId);
    this.revoked.set(sessionId, t + this.revokedMemoryMs);
  }
}

/**
 * Keep the newer of two verifications; never move one back. Newer = the statement SENT later
 * (`seq`), not the later clock reading: after a suspend the monotonic clock may not have moved and
 * after a wall step the wall clock may read earlier, yet the later verification must win.
 */
function refresh(binding: Binding, at: VerificationStamp): void {
  if (at.seq > binding.verified.seq) binding.verified = at;
}
