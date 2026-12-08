// PostgreSQL identity store (P8-8; migration 0005). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// Runs as the least-privilege runtime role (aquadive_app). Every statement is ONE round trip and
// decides validity against the database clock (`now()`), so the answer is consistent across
// concurrent requests and processes:
//
//   createGuest   one statement (CTE) inserts the player and its session: both or neither.
//   authenticate  one UPDATE: matches only a live session of an active player and moves
//                 last_seen_at forward (GREATEST: a stepped-back clock never moves it back).
//   issueTicket   INSERT … SELECT from the session row only if it is live at that instant.
//   redeemTicket  one UPDATE … FROM: sets used_at only where it is NULL, unexpired, and its session
//                 and player are live. Two concurrent redemptions of one ticket serialize on the
//                 row lock; the second re-checks `used_at IS NULL` after the first commits and
//                 matches nothing (READ COMMITTED re-evaluation): exactly one succeeds.
//   revoke        one UPDATE: one-way (the 0005 trigger refuses any change to a revoked session).
//   revokeByToken one statement (logout, OD-18.18 S-3): reads the session by its UNIQUE digest and
//                 revokes it if not yet revoked; last_seen_at is never written. Two concurrent
//                 revocations serialize on the row lock; the second re-checks `revoked_at IS NULL`
//                 after the first commits and reports "already revoked": exactly one revokes.
//
// Identity writes are NOT fenced by the authority lease: identity is not round state, any gateway
// process may serve it, and it never writes a fenced table. The lease and fencing of P8-7 are
// unchanged.

import type { Pool } from "pg";
import type { PlayerKind, SessionRecord } from "../identity/port";
import type { IdentityStore, NewGuest, RevokeReason, TokenRevocation } from "../identity/store";

/** The live-session predicate, on aliases s (sessions) and p (players); $IDLE = idle seconds. */
const LIVE = (idle: string) =>
  `s.revoked_at IS NULL AND s.expires_at > now()
   AND s.last_seen_at > now() - make_interval(secs => ${idle}) AND p.status = 'active'`;

interface SessionRow {
  session_id: string;
  player_id: string;
  tenant_id: string;
  kind: PlayerKind;
  expires_at: Date;
}

const toRecord = (r: SessionRow): SessionRecord =>
  Object.freeze({
    sessionId: r.session_id,
    playerId: r.player_id,
    tenantId: r.tenant_id,
    kind: r.kind,
    expiresAt: r.expires_at,
  });

const idleArg = (idleSeconds: number) => {
  if (!Number.isSafeInteger(idleSeconds) || idleSeconds < 1) throw new RangeError("idle");
  return idleSeconds;
};

export class PgIdentityStore implements IdentityStore {
  constructor(private readonly pool: Pool) {}

  async createGuest(guest: NewGuest): Promise<{ readonly expiresAt: Date }> {
    const r = await this.pool.query(
      `WITH p AS (INSERT INTO players (id, kind) VALUES ($1, 'guest') RETURNING id)
       INSERT INTO sessions (id, player_id, token_hash, expires_at)
       SELECT $2, p.id, $3, now() + make_interval(secs => $4) FROM p
       RETURNING expires_at`,
      [guest.playerId, guest.sessionId, guest.tokenHash, guest.absoluteSeconds],
    );
    return { expiresAt: (r.rows[0] as { expires_at: Date }).expires_at };
  }

  async authenticate(tokenHash: Buffer, idleSeconds: number): Promise<SessionRecord | null> {
    const r = await this.pool.query(
      `UPDATE sessions s SET last_seen_at = GREATEST(s.last_seen_at, now())
         FROM players p
        WHERE s.token_hash = $1 AND p.id = s.player_id AND ${LIVE("$2")}
        RETURNING s.id AS session_id, p.id AS player_id, p.tenant_id, p.kind, s.expires_at`,
      [tokenHash, idleArg(idleSeconds)],
    );
    return r.rowCount === 1 ? toRecord(r.rows[0] as SessionRow) : null;
  }

  async revoke(sessionId: string, reason: RevokeReason): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
        WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId, reason],
    );
    return r.rowCount === 1;
  }

  async revokeByToken(tokenHash: Buffer, reason: RevokeReason): Promise<TokenRevocation | null> {
    // `found` and the UPDATE share the statement's snapshot: `found` reports the row even when the
    // UPDATE skips it because it is (or, after a lock wait, has just been) revoked.
    const r = await this.pool.query(
      `WITH found AS (SELECT id FROM sessions WHERE token_hash = $1),
            revoked AS (
              UPDATE sessions SET revoked_at = now(), revoked_reason = $2
               WHERE token_hash = $1 AND revoked_at IS NULL
               RETURNING id)
       SELECT f.id AS session_id, (r.id IS NOT NULL) AS revoked_now
         FROM found f LEFT JOIN revoked r ON r.id = f.id`,
      [tokenHash, reason],
    );
    if (r.rowCount !== 1) return null;
    const row = r.rows[0] as { session_id: string; revoked_now: boolean };
    return Object.freeze({ sessionId: row.session_id, revokedNow: row.revoked_now === true });
  }

  async issueTicket(
    sessionId: string,
    ticketHash: Buffer,
    ttlSeconds: number,
    idleSeconds: number,
  ): Promise<Date | null> {
    const r = await this.pool.query(
      `INSERT INTO ws_tickets (ticket_hash, session_id, expires_at)
       SELECT $1, s.id, now() + make_interval(secs => $3)
         FROM sessions s JOIN players p ON p.id = s.player_id
        WHERE s.id = $2 AND ${LIVE("$4")}
       RETURNING expires_at`,
      [ticketHash, sessionId, ttlSeconds, idleArg(idleSeconds)],
    );
    return r.rowCount === 1 ? (r.rows[0] as { expires_at: Date }).expires_at : null;
  }

  async redeemTicket(ticketHash: Buffer, idleSeconds: number): Promise<SessionRecord | null> {
    const r = await this.pool.query(
      `UPDATE ws_tickets t SET used_at = now()
         FROM sessions s JOIN players p ON p.id = s.player_id
        WHERE t.ticket_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
          AND s.id = t.session_id AND ${LIVE("$2")}
        RETURNING s.id AS session_id, p.id AS player_id, p.tenant_id, p.kind, s.expires_at`,
      [ticketHash, idleArg(idleSeconds)],
    );
    return r.rowCount === 1 ? toRecord(r.rows[0] as SessionRow) : null;
  }

  async liveSessions(
    sessionIds: readonly string[],
    idleSeconds: number,
  ): Promise<ReadonlySet<string>> {
    if (sessionIds.length === 0) return new Set();
    const r = await this.pool.query(
      `SELECT s.id FROM sessions s JOIN players p ON p.id = s.player_id
        WHERE s.id = ANY($1::uuid[]) AND ${LIVE("$2")}`,
      [sessionIds, idleArg(idleSeconds)],
    );
    return new Set((r.rows as { id: string }[]).map((x) => x.id));
  }
}
