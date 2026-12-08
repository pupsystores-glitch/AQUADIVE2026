// What IdentityService needs from storage (P8-8). PLAY MONEY ONLY.
//
// The PostgreSQL adapter is src/persistence/identity-store.ts (the only place `pg` may be imported).
// Every validity decision (expiry, idle timeout, revocation, single use) is made INSIDE the
// database statement against the database clock, so concurrent requests and several processes see
// one consistent answer and no application clock is trusted.

import type { SessionRecord } from "./port";

export interface NewGuest {
  readonly playerId: string;
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly absoluteSeconds: number;
}

export type RevokeReason = "logout" | "admin" | "security";

/** The session a token digest named in revokeByToken. */
export interface TokenRevocation {
  readonly sessionId: string;
  /** True if THIS call revoked it; false if it was already revoked. */
  readonly revokedNow: boolean;
}

export interface IdentityStore {
  /** Create a guest player and its first session atomically. */
  createGuest(guest: NewGuest): Promise<{ readonly expiresAt: Date }>;
  /** The live session with this token digest (touching last_seen_at), or null. */
  authenticate(tokenHash: Buffer, idleSeconds: number): Promise<SessionRecord | null>;
  /** Revoke a live session; false if it was already revoked or does not exist. */
  revoke(sessionId: string, reason: RevokeReason): Promise<boolean>;
  /**
   * Logout (OD-18.18 S-3): revoke the session with this token digest in ONE statement, whatever
   * its state (expired, idle and disabled-player sessions included: revoking a dead session is
   * harmless), never touching last_seen_at; null if no session has this digest.
   */
  revokeByToken(tokenHash: Buffer, reason: RevokeReason): Promise<TokenRevocation | null>;
  /** Store a ticket for a session that is live at this instant; its expiry, or null if not live. */
  issueTicket(
    sessionId: string,
    ticketHash: Buffer,
    ttlSeconds: number,
    idleSeconds: number,
  ): Promise<Date | null>;
  /** Consume an unused, unexpired ticket of a live session exactly once; its session, or null. */
  redeemTicket(ticketHash: Buffer, idleSeconds: number): Promise<SessionRecord | null>;
  /** Of `sessionIds`, the ones that are live now (no touch). */
  liveSessions(sessionIds: readonly string[], idleSeconds: number): Promise<ReadonlySet<string>>;
}
