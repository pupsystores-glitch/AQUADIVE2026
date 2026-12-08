// IdentityPort (P8-8; docs/09 §4.3, §9.2–§9.4). PLAY MONEY ONLY.
//
// The round authority, the gateway and (later) settlement learn WHO a caller is only through this
// port, and only from a credential the server itself issued: a session token (HTTP cookie) or a
// one-time WebSocket ticket. A player id is never taken from the client (§9.4).
//
// `PlayerContext` carries identity only. docs/09 §4.3 sketches `currency` and `limits` on it too;
// both belong to the wallet (OD-15 currency, OD-12 limits, P8-9 / P8-10) and are deliberately
// absent: identity stays separate from balances, betting and settlement.
//
// Implemented adapter: `InternalIdentity` = `IdentityService` (service.ts) with guest accounts
// only (I-1). OD-13 (identity methods) is NOT decided; OAuth (I-3), password (I-2) and operator
// (I-4) adapters are not built.

/** Who an authenticated caller is. */
export interface PlayerContext {
  readonly playerId: string;
  readonly tenantId: string;
  readonly kind: PlayerKind;
}

export type PlayerKind = "guest" | "oauth" | "password" | "operator";

/** A live, server-side session as the store reports it. */
export interface SessionRecord extends PlayerContext {
  readonly sessionId: string;
  /** Absolute expiry (database clock). */
  readonly expiresAt: Date;
}

export interface IdentityPort {
  /** The session behind a session token, or null (unknown, expired, idle, revoked, disabled). */
  authenticateSession(token: string, address: string): Promise<AuthenticateOutcome>;
  /** Consume a one-time WebSocket ticket (exactly once) and return its session, or a refusal. */
  redeemTicket(ticket: string, address: string): Promise<AuthenticateOutcome>;
}

export type AuthenticateOutcome =
  | { readonly kind: "ok"; readonly session: SessionRecord }
  | { readonly kind: "refused" }
  | { readonly kind: "rate-limited" };
