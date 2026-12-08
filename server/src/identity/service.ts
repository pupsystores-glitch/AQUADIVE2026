// InternalIdentity: play-money guest accounts, sessions and one-time WebSocket tickets
// (P8-8; docs/09 §9.2 I-1, §9.3, §9.5). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// Lifecycle:
//   POST /auth/guest   → new guest player + session; the token goes ONLY into the cookie
//   any cookie request → authenticateSession: live = not revoked, before absolute expiry (7 d),
//                        seen within the idle timeout (24 h), player active; touches last_seen_at
//   POST /ws-ticket    → one ticket (30 s, single use) for the cookie's live session
//   auth.resume        → redeemTicket: consumed exactly once, session re-checked in the same
//                        statement → PlayerContext; the connection is then bound (bindings.ts)
//   POST /auth/logout  → revokeByToken: revoke the cookie's session (one-way) and close its sockets
//                        with 4003; lockout-exempt, with its own per-address budget (S-3, below)
//
// Guarantees:
//   - Identity comes only from server-issued 256-bit secrets, looked up by SHA-256 digest; a
//     player id is never accepted from a client.
//   - Session fixation: a session token is only ever created by the server; an unknown cookie
//     value is never adopted, and creating a guest while a live session is presented is refused
//     (no second account, no silent replacement).
//   - Every refusal looks the same (no oracle between unknown / expired / revoked / reused).
//   - Brute force: malformed or failed credentials count against the remote address; past the
//     limit every credential from it is refused for the window, valid ones included. The one
//     exception is logout (OD-18.18 S-3), which can still END the presented session, within its
//     own per-address budget: it never authenticates, extends or reveals a session, and a digest
//     no session has still counts as a failure there too.
//   - Per-address limits (guests, failures, logouts) count by addressKey() (OD-18.18 S-4): IPv4,
//     IPv4-mapped IPv6 as its IPv4, other IPv6 by /64, malformed values under one shared key, so
//     neither address rotation inside a /64 nor a different spelling starts a fresh budget.
//   - Nothing here touches balances, bets, cashout, settlement, the round authority or its lease.

import { isWellFormedSecret, newSecret, secretDigest, uuidv7 } from "./tokens";
import { readSessionCookie, SESSION_COOKIE } from "./cookie";
import { SessionBindings, SweepOverdueError, type BindingsOptions } from "./bindings";
import { AddressLimiter, WindowLimiter, type MonotonicMs, type WindowLimit } from "./limits";
import type { AuthenticateOutcome, IdentityPort } from "./port";
import type { IdentityStore } from "./store";

export interface IdentityOptions {
  /** Idle timeout (default 24 h, docs/09 §9.3). */
  readonly sessionIdleSeconds?: number;
  /** Absolute lifetime (default 7 d, docs/09 §9.3; the database caps it at 7 d). */
  readonly sessionAbsoluteSeconds?: number;
  /** Ticket lifetime (default 30 s, docs/09 §9.3; the database caps it at 30 s). */
  readonly ticketTtlSeconds?: number;
  readonly ticketsPerSession?: WindowLimit;
  readonly guestsPerAddress?: WindowLimit;
  readonly failuresPerAddress?: WindowLimit;
  /** Logout statements per address (S-3); PROVISIONAL like the two limits above (limits.ts). */
  readonly logoutsPerAddress?: WindowLimit;
  readonly bindings?: BindingsOptions;
  readonly monotonic?: MonotonicMs;
}

/** Where the service reports operational failures: the app's logger (only `error` is used). */
export interface IdentityLog {
  error(fields: Record<string, unknown>, msg: string): void;
}

export const IDENTITY_DEFAULTS = Object.freeze({
  sessionIdleSeconds: 24 * 3600,
  sessionAbsoluteSeconds: 7 * 24 * 3600,
  ticketTtlSeconds: 30,
  ticketsPerSession: Object.freeze({ max: 10, windowMs: 60_000 }),
  guestsPerAddress: Object.freeze({ max: 5, windowMs: 600_000 }),
  failuresPerAddress: Object.freeze({ max: 20, windowMs: 60_000 }),
  logoutsPerAddress: Object.freeze({ max: 10, windowMs: 60_000 }),
});

export type GuestOutcome =
  | {
      readonly kind: "created";
      readonly token: string;
      readonly playerId: string;
      readonly maxAgeSeconds: number;
    }
  | { readonly kind: "already-authenticated" }
  | { readonly kind: "rate-limited" };

export type TicketOutcome =
  | { readonly kind: "issued"; readonly ticket: string; readonly expiresInMs: number }
  | { readonly kind: "refused" }
  | { readonly kind: "rate-limited" };

export type LogoutOutcome =
  /**
   * No live session stands behind the request's cookie any more: revoked by this call
   * (`revoked`), already revoked, unknown, or no session cookie was presented. Only this outcome
   * may clear the cookie.
   */
  | { readonly kind: "ended"; readonly revoked: boolean }
  /**
   * The header names the session cookie but holds no single well-formed copy (malformed,
   * duplicated, oversized). Nothing was looked up or revoked, so the cookie must not be cleared.
   */
  | { readonly kind: "unreadable" }
  /** The per-address logout budget is spent. Nothing was looked up or revoked. */
  | { readonly kind: "rate-limited" };

const REFUSED = Object.freeze({ kind: "refused" } as const);
const RATE_LIMITED = Object.freeze({ kind: "rate-limited" } as const);
const ENDED_NOW = Object.freeze({ kind: "ended", revoked: true } as const);
const ENDED_BEFORE = Object.freeze({ kind: "ended", revoked: false } as const);
const UNREADABLE = Object.freeze({ kind: "unreadable" } as const);

/** True if a Cookie header mentions the session cookie at all (readable or not). */
const namesSessionCookie = (cookieHeader: string | string[] | undefined) =>
  (Array.isArray(cookieHeader) ? cookieHeader.join(";") : (cookieHeader ?? "")).includes(
    SESSION_COOKIE,
  );

const seconds = (
  v: number | undefined,
  fallback: number,
  min: number,
  max: number,
  what: string,
) => {
  const n = v ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RangeError(what);
  return n;
};

export class IdentityService implements IdentityPort {
  readonly bindings: SessionBindings;
  private readonly idle: number;
  private readonly absolute: number;
  private readonly ticketTtl: number;
  private readonly tickets: WindowLimiter;
  private readonly guests: AddressLimiter;
  private readonly failures: AddressLimiter;
  private readonly logouts: AddressLimiter;
  private log: IdentityLog | undefined;

  constructor(
    private readonly store: IdentityStore,
    options: IdentityOptions = {},
  ) {
    const d = IDENTITY_DEFAULTS;
    this.absolute = seconds(
      options.sessionAbsoluteSeconds,
      d.sessionAbsoluteSeconds,
      2,
      d.sessionAbsoluteSeconds,
      "absolute",
    );
    this.idle = seconds(options.sessionIdleSeconds, d.sessionIdleSeconds, 1, this.absolute, "idle");
    this.ticketTtl = seconds(
      options.ticketTtlSeconds,
      d.ticketTtlSeconds,
      1,
      d.ticketTtlSeconds,
      "ticket",
    );
    const clock = options.monotonic;
    this.tickets = new WindowLimiter(options.ticketsPerSession ?? d.ticketsPerSession, clock);
    this.guests = new AddressLimiter(options.guestsPerAddress ?? d.guestsPerAddress, clock);
    this.failures = new AddressLimiter(options.failuresPerAddress ?? d.failuresPerAddress, clock);
    this.logouts = new AddressLimiter(options.logoutsPerAddress ?? d.logoutsPerAddress, clock);
    const bindingOptions = options.bindings ?? {};
    this.bindings = new SessionBindings((ids) => this.store.liveSessions(ids, this.idle), {
      ...bindingOptions,
      onSweepError: (error) => this.sweepFailed(error, bindingOptions.onSweepError),
    });
  }

  /** POST /auth/guest. `cookieHeader` is the request's Cookie header. */
  async createGuest(
    cookieHeader: string | string[] | undefined,
    address: string,
  ): Promise<GuestOutcome> {
    const presented = readSessionCookie(cookieHeader);
    if (presented !== null) {
      const current = await this.authenticateSession(presented, address);
      if (current.kind === "rate-limited") return RATE_LIMITED;
      if (current.kind === "ok") return { kind: "already-authenticated" };
      // A dead or unknown cookie is ignored (never adopted) and replaced below.
    }
    if (!this.guests.take(address)) return RATE_LIMITED;
    const token = newSecret();
    const playerId = uuidv7();
    await this.store.createGuest({
      playerId,
      sessionId: uuidv7(),
      tokenHash: secretDigest(token),
      absoluteSeconds: this.absolute,
    });
    return { kind: "created", token, playerId, maxAgeSeconds: this.absolute };
  }

  async authenticateSession(token: string, address: string): Promise<AuthenticateOutcome> {
    if (this.failures.blocked(address)) return RATE_LIMITED;
    if (!isWellFormedSecret(token)) return this.fail(address);
    const session = await this.store.authenticate(secretDigest(token), this.idle);
    return session === null ? this.fail(address) : { kind: "ok", session };
  }

  /** The session of a request's Cookie header; `none` when no session cookie is presented. */
  async sessionFromCookie(
    cookieHeader: string | string[] | undefined,
    address: string,
  ): Promise<AuthenticateOutcome | { readonly kind: "none" }> {
    if (this.failures.blocked(address)) return RATE_LIMITED;
    const token = readSessionCookie(cookieHeader);
    if (token === null) {
      // A header that names the cookie but is malformed or duplicated counts as a failure.
      return namesSessionCookie(cookieHeader) ? this.fail(address) : { kind: "none" };
    }
    return this.authenticateSession(token, address);
  }

  /** POST /ws-ticket. */
  async issueTicket(
    cookieHeader: string | string[] | undefined,
    address: string,
  ): Promise<TicketOutcome> {
    const auth = await this.sessionFromCookie(cookieHeader, address);
    if (auth.kind === "rate-limited") return RATE_LIMITED;
    if (auth.kind !== "ok") return REFUSED;
    if (!this.tickets.take(auth.session.sessionId)) return RATE_LIMITED;
    const ticket = newSecret();
    const expires = await this.store.issueTicket(
      auth.session.sessionId,
      secretDigest(ticket),
      this.ticketTtl,
      this.idle,
    );
    if (expires === null) return REFUSED; // revoked or expired between the two statements
    return { kind: "issued", ticket, expiresInMs: this.ticketTtl * 1000 };
  }

  async redeemTicket(ticket: string, address: string): Promise<AuthenticateOutcome> {
    if (this.failures.blocked(address)) return RATE_LIMITED;
    if (!isWellFormedSecret(ticket)) return this.fail(address);
    const session = await this.store.redeemTicket(secretDigest(ticket), this.idle);
    return session === null ? this.fail(address) : { kind: "ok", session };
  }

  /**
   * POST /auth/logout (OD-18.18 S-3): revoke the session behind the presented cookie and close
   * its sockets here at once. Deliberately NOT an authentication:
   *   - Lockout-exempt: an address in failure lockout can still end its own session. Before S-3
   *     the route cleared the cookie while the session stayed live.
   *   - Bounded instead by its own per-address budget, taken only for a statement, so a lockout
   *     never turns into unlimited lookups through this route.
   *   - One statement on the UNIQUE token digest (revokeByToken). It revokes whatever the
   *     session's state, never touches last_seen_at (a logout cannot extend a session), and
   *     tells the caller nothing about the session.
   *   - A digest no session has counts as a failed credential, as on every other route, so
   *     guesses sent to logout still lead to lockout. A cookie that names the session cookie but
   *     cannot be read counts too, and is never looked up.
   * A store error propagates: whether the revocation committed is then unknown, so the caller
   * must not report a logout (the route answers 503 and keeps the cookie). If it did commit, the
   * bindings sweep closes the sockets within 1 s.
   */
  async logout(
    cookieHeader: string | string[] | undefined,
    address: string,
  ): Promise<LogoutOutcome> {
    const token = readSessionCookie(cookieHeader);
    if (token === null) {
      if (!namesSessionCookie(cookieHeader)) return ENDED_BEFORE; // no session: nothing to end
      this.failures.record(address);
      return UNREADABLE;
    }
    if (!this.logouts.take(address)) return RATE_LIMITED;
    const found = await this.store.revokeByToken(secretDigest(token), "logout");
    if (found === null) {
      this.failures.record(address); // no session has this digest: a failed credential
      return ENDED_BEFORE;
    }
    this.bindings.revoke(found.sessionId); // also when it was already revoked (another process)
    return found.revokedNow ? ENDED_NOW : ENDED_BEFORE;
  }

  /** Revoke a session (any reason) and close its connections here at once. */
  async revokeSession(
    sessionId: string,
    reason: "logout" | "admin" | "security",
  ): Promise<boolean> {
    const changed = await this.store.revoke(sessionId, reason);
    this.bindings.revoke(sessionId);
    return changed;
  }

  /**
   * Start the revocation sweep. `log` (the app passes its logger, app.ts) receives every failed
   * sweep; without it a failure is still counted (`bindings.sweepFailures`) but not logged.
   */
  start(log?: IdentityLog): void {
    if (log !== undefined) this.log = log;
    this.bindings.start();
  }

  stop(): void {
    this.bindings.stop();
  }

  /**
   * A sweep failed (OD-18.18 N-1): log every failure with the error's name and the running count
   * only (a driver's message can carry connection details; tokens never reach the sweep), then
   * the caller's own `bindings.onSweepError`, if any. No connection is closed because of it.
   * A sweep still pending past the verification freshness bound (R-10) is logged once on its own
   * line: privileged commands are refused (bindings.ts `eligibility`) until a sweep succeeds.
   */
  private sweepFailed(error: unknown, also: ((error: unknown) => void) | undefined): void {
    if (error instanceof SweepOverdueError) {
      this.log?.error(
        { errName: error.name, overdueSweeps: this.bindings.overdueSweeps },
        "identity session sweep overdue: privileged commands refused until a sweep succeeds",
      );
      also?.(error);
      return;
    }
    this.log?.error(
      {
        errName: error instanceof Error ? error.name : typeof error,
        sweepFailures: this.bindings.sweepFailures,
      },
      "identity session sweep failed: bound connections not re-checked",
    );
    also?.(error);
  }

  private fail(address: string): AuthenticateOutcome {
    this.failures.record(address); // never dropped, even when the limiter is full (S-5)
    return REFUSED;
  }
}
