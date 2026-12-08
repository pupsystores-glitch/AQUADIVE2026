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
//   is never silent (OD-18.18 N-1, R-10): every failure is counted (`sweepFailures`) and reported
//   to `onSweepError` (IdentityService logs it), and the timer keeps running, so the first sweep
//   that succeeds again closes whatever ended meanwhile. While sweeps fail, sessions ended by
//   another process, by expiry or by idleness stay connected: closing bound connections after
//   repeated failures (fail closed) is NOT decided (R-10: before money commands exist, P8-9).
//
// A connection is anything with `closeForIdentity(code, reason)`; the gateway's connection
// (gateway/connection.ts) implements it and binds itself after a redeemed `auth.resume` ticket
// (P8-8, OD-18.15; server/README.md §25).

export const SESSION_REVOKED_CLOSE = 4003;

export interface BoundConnection {
  closeForIdentity(code: number, reason: string): void;
}

export type LiveSessions = (sessionIds: readonly string[]) => Promise<ReadonlySet<string>>;

export interface BindingsOptions {
  readonly sweepIntervalMs?: number;
  readonly revokedMemoryMs?: number;
  readonly maxRevokedRemembered?: number;
  readonly now?: () => number;
  readonly onSweepError?: (error: unknown) => void;
}

export class SessionBindings {
  private readonly bySession = new Map<string, Set<BoundConnection>>();
  private readonly revoked = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private failedSweeps = 0;
  private readonly sweepIntervalMs: number;
  private readonly revokedMemoryMs: number;
  private readonly maxRevoked: number;
  private readonly now: () => number;

  constructor(
    private readonly live: LiveSessions,
    private readonly options: BindingsOptions = {},
  ) {
    this.sweepIntervalMs = options.sweepIntervalMs ?? 500;
    this.revokedMemoryMs = options.revokedMemoryMs ?? 60_000;
    this.maxRevoked = options.maxRevokedRemembered ?? 100_000;
    this.now = options.now ?? (() => performance.now());
    if (!(this.sweepIntervalMs >= 10 && this.sweepIntervalMs <= 1000))
      throw new RangeError("sweep");
  }

  /** Bind a connection to a session; false (not bound) if the session was revoked here. */
  bind(sessionId: string, connection: BoundConnection): boolean {
    if (this.recentlyRevoked(sessionId)) return false;
    let set = this.bySession.get(sessionId);
    if (set === undefined) this.bySession.set(sessionId, (set = new Set()));
    set.add(connection);
    return true;
  }

  /** Remove a connection (idempotent). */
  unbind(sessionId: string, connection: BoundConnection): void {
    const set = this.bySession.get(sessionId);
    if (set === undefined) return;
    set.delete(connection);
    if (set.size === 0) this.bySession.delete(sessionId);
  }

  /** Close every connection of a revoked session with 4003; the number closed. */
  revoke(sessionId: string): number {
    this.remember(sessionId);
    return this.closeSession(sessionId, "session revoked");
  }

  /** Check every bound session against the store and close the dead ones; the number closed. */
  async sweep(): Promise<number> {
    if (this.sweeping || this.bySession.size === 0) return 0;
    this.sweeping = true;
    try {
      const ids = [...this.bySession.keys()];
      const alive = await this.live(ids);
      let closed = 0;
      for (const id of ids) if (!alive.has(id)) closed += this.closeSession(id, "session ended");
      return closed;
    } catch (error) {
      this.failedSweeps++;
      throw error;
    } finally {
      this.sweeping = false;
    }
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      this.sweep().catch((error: unknown) => {
        try {
          this.options.onSweepError?.(error);
        } catch {
          // A failing report must not become an unhandled rejection (which ends the process)
          // or stop the timer; the failure itself is already counted.
        }
      });
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Bound connections (for tests and metrics). */
  get connectionCount(): number {
    let n = 0;
    for (const set of this.bySession.values()) n += set.size;
    return n;
  }

  /** Sweeps whose store query failed, since construction (OD-18.18 N-1; for logs and metrics). */
  get sweepFailures(): number {
    return this.failedSweeps;
  }

  private closeSession(sessionId: string, reason: string): number {
    const set = this.bySession.get(sessionId);
    if (set === undefined) return 0;
    this.bySession.delete(sessionId);
    for (const connection of set) {
      try {
        connection.closeForIdentity(SESSION_REVOKED_CLOSE, reason);
      } catch {
        // One faulty connection must not keep the others of a revoked session open.
      }
    }
    return set.size;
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
