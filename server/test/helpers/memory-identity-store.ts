// TEST ONLY (P8-8): an in-memory IdentityStore with the decision rules of the PostgreSQL adapter
// (src/persistence/identity-store.ts + migration 0005), for gateway tests on a machine without
// PostgreSQL. It is NOT evidence for the database: the same scenarios run against a real
// PostgreSQL in ws-auth.pg.test.ts (skipped without AQUADIVE_PG_TEST_URL).
//
// Mirrored rules (each decision is one synchronous step after the optional gate, so it is atomic
// like one SQL statement):
//   live session  = not revoked, now < expires_at, now < last_seen_at + idle, player active
//   authenticate  = live → touch last_seen_at
//   issueTicket   = session live at this instant → ticket expires now + ttl
//   redeemTicket  = ticket unused, now < its expiry, session live → used_at = now, return session
//   liveSessions  = the live ones (no touch)
//   revokeByToken = the digest's session whatever its state: revoked_at = now unless already
//                   revoked; last_seen_at untouched (OD-18.18 S-3)
// Its clock is `now()` (ms), settable by tests (the database clock in production).
//
// Test controls:
//   holdRedeem()      the next redemptions wait (BEFORE their check) until the returned release();
//                     several held redemptions resume in call order, like statements queued on a
//                     row lock, and exactly one can consume a ticket.
//   holdAfterCheck()  the next redemption checks and consumes, then waits before answering: the
//                     window between the statement and the gateway's bind.
//   failRedeem        a redemption throws (database fault); hangRedeem: never answers.
//   failRevoke        revokeByToken throws (database fault) and changes nothing.
//   revokeElsewhere / disablePlayer / clock changes: state changes made by "another process",
//                     which never reach this process's bindings directly (only the sweep sees them).
import type { SessionRecord } from "../../src/identity/port";
import type {
  IdentityStore,
  NewGuest,
  RevokeReason,
  TokenRevocation,
} from "../../src/identity/store";

interface Session {
  readonly sessionId: string;
  readonly playerId: string;
  readonly hash: string;
  readonly expiresAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
}

interface Ticket {
  readonly sessionId: string;
  readonly expiresAt: number;
  usedAt: number | null;
}

export class MemoryIdentityStore implements IdentityStore {
  nowMs = Date.now();
  failRedeem = false;
  hangRedeem = false;
  failRevoke = false;
  readonly calls: string[] = [];
  private readonly players = new Map<string, "active" | "disabled">();
  private readonly sessions = new Map<string, Session>();
  private readonly tickets = new Map<string, Ticket>();
  private gate: Promise<void> | null = null;
  private afterCheck: Promise<void> | null = null;

  now(): number {
    return this.nowMs;
  }

  advance(ms: number): void {
    this.nowMs += ms;
  }

  holdRedeem(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>((r) => (release = r));
    return () => {
      this.gate = null;
      release();
    };
  }

  holdAfterCheck(): () => void {
    let release!: () => void;
    this.afterCheck = new Promise<void>((r) => (release = r));
    return () => release();
  }

  revokeElsewhere(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s && s.revokedAt === null) s.revokedAt = this.nowMs;
  }

  disablePlayer(playerId: string): void {
    this.players.set(playerId, "disabled");
  }

  sessionOf(playerId: string): string {
    for (const s of this.sessions.values()) if (s.playerId === playerId) return s.sessionId;
    throw new Error("no session");
  }

  usedTickets(): number {
    return [...this.tickets.values()].filter((t) => t.usedAt !== null).length;
  }

  /** A copy of a session's moving timestamps (store clock, ms). */
  sessionState(sessionId: string): { lastSeenAt: number; revokedAt: number | null } {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error("no session");
    return { lastSeenAt: s.lastSeenAt, revokedAt: s.revokedAt };
  }

  async createGuest(g: NewGuest): Promise<{ readonly expiresAt: Date }> {
    this.calls.push("createGuest");
    const expiresAt = this.nowMs + g.absoluteSeconds * 1000;
    this.players.set(g.playerId, "active");
    this.sessions.set(g.sessionId, {
      sessionId: g.sessionId,
      playerId: g.playerId,
      hash: g.tokenHash.toString("hex"),
      expiresAt,
      lastSeenAt: this.nowMs,
      revokedAt: null,
    });
    return { expiresAt: new Date(expiresAt) };
  }

  async authenticate(tokenHash: Buffer, idleSeconds: number): Promise<SessionRecord | null> {
    this.calls.push("authenticate");
    const hex = tokenHash.toString("hex");
    for (const s of this.sessions.values()) {
      if (s.hash !== hex) continue;
      if (!this.live(s, idleSeconds)) return null;
      s.lastSeenAt = Math.max(s.lastSeenAt, this.nowMs);
      return this.record(s);
    }
    return null;
  }

  async revoke(sessionId: string, _reason: RevokeReason): Promise<boolean> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revokedAt !== null) return false;
    s.revokedAt = this.nowMs;
    return true;
  }

  async revokeByToken(tokenHash: Buffer, _reason: RevokeReason): Promise<TokenRevocation | null> {
    this.calls.push("revokeByToken");
    if (this.failRevoke) throw new Error("simulated database fault");
    const hex = tokenHash.toString("hex");
    for (const s of this.sessions.values()) {
      if (s.hash !== hex) continue;
      if (s.revokedAt !== null) return { sessionId: s.sessionId, revokedNow: false };
      s.revokedAt = this.nowMs;
      return { sessionId: s.sessionId, revokedNow: true };
    }
    return null;
  }

  async issueTicket(
    sessionId: string,
    ticketHash: Buffer,
    ttlSeconds: number,
    idleSeconds: number,
  ): Promise<Date | null> {
    const s = this.sessions.get(sessionId);
    if (!s || !this.live(s, idleSeconds)) return null;
    const expiresAt = this.nowMs + ttlSeconds * 1000;
    this.tickets.set(ticketHash.toString("hex"), { sessionId, expiresAt, usedAt: null });
    return new Date(expiresAt);
  }

  async redeemTicket(ticketHash: Buffer, idleSeconds: number): Promise<SessionRecord | null> {
    this.calls.push("redeemTicket");
    if (this.gate) await this.gate;
    if (this.failRedeem) throw new Error("simulated database fault");
    if (this.hangRedeem) return new Promise<never>(() => undefined);
    // One atomic step (no await between check and consume).
    const t = this.tickets.get(ticketHash.toString("hex"));
    let result: SessionRecord | null = null;
    if (t && t.usedAt === null && this.nowMs < t.expiresAt) {
      const s = this.sessions.get(t.sessionId);
      if (s && this.live(s, idleSeconds)) {
        t.usedAt = this.nowMs;
        result = this.record(s);
      }
    }
    const hold = this.afterCheck;
    if (hold) {
      this.afterCheck = null;
      await hold;
    }
    return result;
  }

  async liveSessions(
    sessionIds: readonly string[],
    idleSeconds: number,
  ): Promise<ReadonlySet<string>> {
    return new Set(
      sessionIds.filter((id) => {
        const s = this.sessions.get(id);
        return s !== undefined && this.live(s, idleSeconds);
      }),
    );
  }

  private live(s: Session, idleSeconds: number): boolean {
    return (
      s.revokedAt === null &&
      this.nowMs < s.expiresAt &&
      this.nowMs < s.lastSeenAt + idleSeconds * 1000 &&
      this.players.get(s.playerId) === "active"
    );
  }

  private record(s: Session): SessionRecord {
    return {
      sessionId: s.sessionId,
      playerId: s.playerId,
      tenantId: "default",
      kind: "guest",
      expiresAt: new Date(s.expiresAt),
    };
  }
}
