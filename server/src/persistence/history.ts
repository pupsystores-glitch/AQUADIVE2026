// Read-only public round history from PostgreSQL (P8-7). PLAY MONEY ONLY.
//
// Everything in these tables is public at the time it was stored (round-store.ts), so a reader
// sees at most what spectators already saw, plus reveals the Authority released after each round's
// end. No lease is needed to read.

import type { Pool } from "pg";

export interface HistoryRound {
  readonly roundNumber: string;
  readonly roundId: string;
  readonly chainId: string;
  readonly chainRound: number;
  readonly authorityEpoch: string;
  readonly state: string;
  readonly outcome: string | null;
  readonly crashAt: string | null;
  readonly jackpot: string | null;
  readonly revealStatus: string | null;
  readonly interruptedReason: string | null;
  readonly reveal: {
    readonly seed: string;
    readonly salt: string;
    readonly previousLink: string;
  } | null;
}

/** The latest `limit` rounds (1 … 200), newest first. */
export async function latestRounds(pool: Pool, limit = 20): Promise<HistoryRound[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError("limit");
  const r = await pool.query(
    `SELECT r.round_number::text AS n, r.round_id, r.chain_id, r.chain_round, r.authority_epoch::text AS epoch,
            r.state, r.outcome, r.crash_at, r.jackpot, r.reveal_status, r.interrupted_reason,
            v.seed, v.salt, v.previous_link
       FROM rounds r LEFT JOIN round_reveals v USING (round_number)
      ORDER BY r.round_number DESC LIMIT $1`,
    [limit],
  );
  return r.rows.map((x) =>
    Object.freeze({
      roundNumber: x.n,
      roundId: x.round_id,
      chainId: x.chain_id,
      chainRound: x.chain_round,
      authorityEpoch: x.epoch,
      state: x.state,
      outcome: x.outcome,
      crashAt: x.crash_at,
      jackpot: x.jackpot,
      revealStatus: x.reveal_status,
      interruptedReason: x.interrupted_reason,
      reveal:
        x.seed === null
          ? null
          : Object.freeze({ seed: x.seed, salt: x.salt, previousLink: x.previous_link }),
    }),
  );
}
