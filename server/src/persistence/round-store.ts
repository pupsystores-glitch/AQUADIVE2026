// Durable rounds, chain commitments, reveals and recovery (P8-7). PLAY MONEY ONLY.
//
// Every write runs in a fenced transaction of the current authority (lease.ts) and the database
// re-checks the epoch on every row (migration 0001, F-1). What is stored is PUBLIC at the moment it
// is stored: the scheduler's public events (events.ts: never a future multiplier, terminal tick,
// seed or script), the chain's public commitment, and a reveal record only after the Authority
// released it — which the database accepts only for an already `ended` round (F-3).
//
// Exactly once: `seed_chains.last_seq` records the last scheduler event applied for the chain, in
// the same transaction as the event's effects, so a replayed batch changes nothing.
//
// Admission (P8-9 D-6; migration 0014; README §43). An opening (`round.betting`) is always a
// transaction of its own: what came before it in the batch, the end of the previous round included, is
// committed first, so a refused opening cannot undo it. The database decides (AQ070); `mayOpen` asks the
// Authority's own evidence synchronously before the opening is sent. A refusal is an answer
// (`IngestResult.refused`), not an error, and ends the batch there. Anything else that fails, an
// unanswered COMMIT included, is thrown: the caller must not publish and must not retry.
// The rest of a refused round follows `refuseOpening()`: its events only move the chain's cursor.
//
// Recovery (docs/09 §21.3 – §21.4, OD-11 open; docs/09 §52 SCOPE-2). A new authority, right after
// acquiring the lease and before it opens anything, marks every round of an earlier epoch that is
// not terminal as `interrupted` (reason `authority-failover`), marks every `ended` round whose
// reveal never arrived as reveal `lost` (the previous Authority's chain secret lived only in its
// memory: it cannot be revealed and is never invented) and retires the earlier chains. No round is
// completed, voided, refunded, settled or resumed: those are OD-11 / money decisions. Each step
// writes an audit_log row.

import { PersistenceError, sqlState } from "./db";
import type { FencedTx, LeaseKeeper } from "./lease";

type Event = Readonly<Record<string, unknown>>;

const HEX64 = /^[0-9a-f]{64}$/;
const WORD = /^[a-z][a-z0-9-]{0,63}$/;

const bad = (what: string): never => {
  throw new PersistenceError("invalid-event", `invalid scheduler event: ${what}`);
};
const int = (v: unknown, what: string, min = 0): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min ? v : bad(what);
const num = (v: unknown, what: string): string =>
  typeof v === "number" && Number.isFinite(v) ? String(v) : bad(what);
const word = (v: unknown, what: string): string =>
  typeof v === "string" && WORD.test(v) ? v : bad(what);

export interface ChainFacts {
  readonly chainId: string;
  readonly chainLength: number;
  readonly fv: number;
}

export interface EndedRound {
  /** The scheduler's round number within the chain (relay.reveal takes this). */
  readonly chainRound: number;
  readonly roundNumber: string;
}

export interface RecoveryReport {
  readonly epoch: string;
  readonly interrupted: readonly { roundNumber: string; fromState: string }[];
  readonly revealsLost: readonly string[];
  readonly chainsRetired: readonly string[];
}

export interface IngestResult {
  readonly applied: number;
  /** Rounds that reached `round.ended` with reveal `deferred` in this batch. */
  readonly ended: readonly EndedRound[];
  /** The opening that was not stored; no event from it on was applied. */
  readonly refused: RefusedOpening | null;
}

export interface RefusedOpening {
  /** The scheduler's round number within the chain, and the sequence of its `round.betting`. */
  readonly chainRound: number;
  readonly seq: number;
  /** `database` (AQ070), or the word `mayOpen` gave. */
  readonly reason: string;
}

export interface IngestOptions {
  /**
   * Asked synchronously right before an opening is sent: null, or a fixed word why no round may open.
   * It must not query. If it throws, the opening is refused.
   */
  readonly mayOpen?: () => string | null;
  /** This round was refused: it and any later round are not stored, only passed over. */
  readonly withheldFrom?: number;
}

/** SQLSTATE of a round the database does not admit (migration 0014). */
export const ROUND_REFUSED = "AQ070";
const OPENING = "round.betting";
/** An event of a refused round: only its place in the sequence is recorded. */
const WITHHELD = "withheld";

function withhold(ev: Event, from: number): Event {
  if (typeof ev.round === "number" && ev.round >= from) {
    return { seq: ev.seq, tick: ev.tick, type: WITHHELD };
  }
  const cut = ev.interruptedRound;
  // To the database the refused round was never open, or is interrupted already.
  return ev.type === "scheduler.halted" && typeof cut === "number" && cut >= from
    ? { ...ev, interruptedRound: null }
    : ev;
}

/** `events` cut so that each opening stands alone. */
function separateOpenings(events: readonly Event[]): Event[][] {
  const parts: Event[][] = [];
  let open = true;
  for (const ev of events) {
    if (open || ev.type === OPENING) parts.push([ev]);
    else parts[parts.length - 1]!.push(ev);
    open = ev.type === OPENING;
  }
  return parts;
}

/** A released reveal record (Authority protocol `aquadive.authority.reveal` v1). */
export type RevealRecord = Readonly<Record<string, unknown>>;

const audit = (
  tx: FencedTx,
  action: string,
  subject: string | null,
  detail: Readonly<Record<string, unknown>> = {},
) =>
  tx.query(
    "INSERT INTO audit_log (actor, write_epoch, action, subject, detail) VALUES ($1, $2, $3, $4, $5)",
    [tx.holder, tx.epoch.toString(), action, subject, JSON.stringify(detail)],
  );

/** SQLSTATE raised by a failed one-trip assumption (migration 0004). */
const FAST_PATH_MISS = "AQ006";

/**
 * A SQL string literal for an ALREADY VALIDATED value (hex ids, words, numbers' text, JSON built
 * from those). Refuses anything that could end or escape a literal or a statement.
 */
function lit(v: string): string {
  if (/['\\;\0]/.test(v)) throw new PersistenceError("invalid-literal");
  return `'${v}'`;
}
const sqlInt = (v: number): string => {
  if (!Number.isSafeInteger(v)) bad("integer");
  return String(v);
};

/**
 * The one-trip statements of one event: the same writes as RoundStore#apply, with the row checks
 * #apply makes in TypeScript made by aquadive_assert (AQ006 → the batch repeats on #apply's path).
 */
function oneTripStatements(
  chainId: string,
  ev: Event,
  epoch: string,
  holder: string,
): { statements: string[]; endedRound: number | null } {
  const type = ev.type;
  const tick = int(ev.tick, "tick");
  const auditSql = (action: string, subject: string, detail: Readonly<Record<string, unknown>>) =>
    `INSERT INTO audit_log (actor, write_epoch, action, subject, detail) VALUES (${lit(holder)}, ${epoch}, ${lit(action)}, ${subject}, ${lit(JSON.stringify(detail))}::jsonb)`;
  if (type === "round.admitted") {
    const round = int(ev.round, "round", 1);
    const id = ev.roundId;
    if (typeof id !== "string" || !HEX64.test(id)) bad("roundId");
    return {
      statements: [
        `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch, state, admitted_tick)
         VALUES (${lit(id as string)}, ${lit(chainId)}, ${sqlInt(round)}, ${sqlInt(int(ev.chainIndex, "chainIndex", 1))}, ${epoch}, ${epoch}, 'admitted', ${sqlInt(tick)})`,
      ],
      endedRound: null,
    };
  }
  if (typeof type === "string" && Object.hasOwn(PHASE, type)) {
    const round = int(ev.round, "round", 1);
    const set: string[] = [`state = ${lit(PHASE[type]!)}`, `write_epoch = ${epoch}`];
    let match = "count(*) = 1";
    let auditCte = "";
    let endedRound: number | null = null;
    switch (type) {
      case "round.betting":
        if (ev.roundId !== undefined) {
          if (typeof ev.roundId !== "string" || !HEX64.test(ev.roundId)) bad("roundId");
          match += ` AND bool_and(round_id = ${lit(ev.roundId as string)})`;
        }
        set.push(`opened_tick = ${sqlInt(tick)}`);
        set.push(`betting_closes_tick = ${sqlInt(int(ev.closesAtTick, "closesAtTick"))}`);
        break;
      case "round.crashed":
        set.push(`crash_at = ${lit(num(ev.crashAt, "crashAt"))}`);
        break;
      case "round.impact":
        set.push(`jackpot = ${lit(num(ev.jackpot, "jackpot"))}`);
        break;
      case "round.chests": {
        const ch = ev.chests;
        if (!Array.isArray(ch) || ch.length !== 3) bad("chests");
        set.push(
          `chests = ARRAY[${(ch as unknown[]).map((x) => lit(num(x, "chests"))).join(", ")}]::text[]`,
        );
        break;
      }
      case "round.ended": {
        const outcome = ev.outcome;
        if (outcome !== "crash" && outcome !== "floor") bad("outcome");
        const reveal = ev.reveal;
        if (reveal !== "deferred" && reveal !== "unavailable") bad("reveal");
        set.push(`outcome = ${lit(outcome as string)}`);
        set.push(`ended_tick = ${sqlInt(tick)}`);
        set.push(`reveal_status = ${lit(reveal as string)}`);
        auditCte = `, a AS (INSERT INTO audit_log (actor, write_epoch, action, subject, detail)
            SELECT ${lit(holder)}, ${epoch}, 'round.ended', u.round_number::text, ${lit(JSON.stringify({ outcome, reveal }))}::jsonb FROM u)`;
        if (reveal === "deferred") endedRound = round;
        break;
      }
    }
    return {
      statements: [
        `WITH u AS (UPDATE rounds SET ${set.join(", ")} WHERE chain_id = ${lit(chainId)} AND chain_round = ${sqlInt(round)}
           RETURNING round_number, round_id)${auditCte}
         SELECT aquadive_assert(${match}, 'AQ006', 'event mismatch'), max(round_number)::text AS n FROM u`,
      ],
      endedRound,
    };
  }
  if (type === "scheduler.halted") {
    const reason = word(ev.reason, "reason");
    const interrupted = ev.interruptedRound;
    const statements: string[] = [];
    if (interrupted !== null) {
      statements.push(
        `UPDATE rounds SET state = 'interrupted', interrupted_reason = ${lit(reason)}, write_epoch = ${epoch}
          WHERE chain_id = ${lit(chainId)} AND chain_round = ${sqlInt(int(interrupted, "interruptedRound", 1))} AND state NOT IN ('ended', 'interrupted')`,
      );
    }
    statements.push(
      `UPDATE rounds SET state = 'interrupted', interrupted_reason = 'not-opened', write_epoch = ${epoch}
        WHERE chain_id = ${lit(chainId)} AND state = 'admitted'`,
    );
    statements.push(
      auditSql("scheduler.halted", lit(chainId), { reason, interruptedRound: interrupted }),
    );
    return { statements, endedRound: null };
  }
  if (type === "scheduler.halting") {
    return {
      statements: [
        auditSql("scheduler.halting", lit(chainId), { reason: word(ev.reason, "reason") }),
      ],
      endedRound: null,
    };
  }
  if (type === "source.failed") {
    return {
      statements: [
        auditSql("source.failed", lit(chainId), { failure: word(ev.failure, "failure") }),
      ],
      endedRound: null,
    };
  }
  if (type === "scheduler.started" || type === "round.boost" || type === WITHHELD)
    return { statements: [], endedRound: null };
  return bad("type");
}

/** What one transaction of a batch did. */
type Stored = Omit<IngestResult, "refused">;

/** A fixed word why no round may open, or null. A check that fails, or answers oddly, refuses. */
function mayNotOpen(check: (() => string | null) | undefined): string | null {
  if (check === undefined) return null;
  try {
    const reason: unknown = check();
    if (reason === null) return null;
    return typeof reason === "string" && WORD.test(reason) ? reason : "check-failed";
  } catch {
    return "check-failed";
  }
}

/** Phase events: the state they move the round to, and their extra columns. */
const PHASE: Readonly<Record<string, string>> = Object.freeze({
  "round.betting": "betting",
  "round.dive": "diving",
  "round.crashed": "crashed",
  "round.impact": "impact",
  "round.bonus": "bonus",
  "round.chests": "chests",
  "round.ended": "ended",
});

export interface RoundStoreOptions {
  /** Use the one-round-trip path once a chain's cursor is known (default true). */
  readonly singleTrip?: boolean;
}

export class RoundStore {
  readonly #lease: LeaseKeeper;
  readonly #singleTrip: boolean;
  /** The last committed scheduler sequence per chain, as this process wrote it. */
  readonly #cursor = new Map<string, number>();
  #fallbacks = 0;
  #oneTrips = 0;

  constructor(lease: LeaseKeeper, options: RoundStoreOptions = {}) {
    this.#lease = lease;
    this.#singleTrip = options.singleTrip ?? true;
  }

  /** Recovery after acquisition (see the file comment). Run before registering a new chain. */
  async recover(): Promise<RecoveryReport> {
    return this.#lease.fenced(async (tx) => {
      const e = tx.epoch.toString();
      const interrupted = await tx.query(
        `WITH open AS (
           SELECT round_number, state FROM rounds
            WHERE state NOT IN ('ended', 'interrupted') FOR UPDATE)
         UPDATE rounds r
            SET state = 'interrupted', interrupted_reason = 'authority-failover', write_epoch = $1
           FROM open WHERE r.round_number = open.round_number
         RETURNING r.round_number::text AS n, open.state AS from_state, r.authority_epoch::text AS epoch`,
        [e],
      );
      const lost = await tx.query(
        `UPDATE rounds SET reveal_status = 'lost', write_epoch = $1
          WHERE state = 'ended' AND reveal_status = 'deferred'
        RETURNING round_number::text AS n`,
        [e],
      );
      const retired = await tx.query(
        `UPDATE seed_chains SET retired_at = now(), retired_reason = 'authority-failover', write_epoch = $1
          WHERE retired_at IS NULL RETURNING chain_id`,
        [e],
      );
      for (const r of interrupted.rows) {
        await audit(tx, "recovery.round-interrupted", String(r.n), {
          fromState: r.from_state,
          roundEpoch: r.epoch,
          reason: "authority-failover",
        });
      }
      for (const r of lost.rows) {
        await audit(tx, "recovery.reveal-lost", String(r.n), {
          reason: "chain-secret-not-durable",
        });
      }
      for (const r of retired.rows) {
        await audit(tx, "recovery.chain-retired", String(r.chain_id), {
          reason: "authority-failover",
        });
      }
      const report: RecoveryReport = Object.freeze({
        epoch: e,
        interrupted: Object.freeze(
          interrupted.rows.map((r) =>
            Object.freeze({ roundNumber: String(r.n), fromState: String(r.from_state) }),
          ),
        ),
        revealsLost: Object.freeze(lost.rows.map((r) => String(r.n))),
        chainsRetired: Object.freeze(retired.rows.map((r) => String(r.chain_id))),
      });
      await audit(tx, "recovery.completed", null, {
        interrupted: report.interrupted.length,
        revealsLost: report.revealsLost.length,
        chainsRetired: report.chainsRetired.length,
      });
      return report;
    });
  }

  /** Durably records the chain's public commitment before any of its rounds is published. */
  async registerChain(chain: ChainFacts): Promise<void> {
    if (!HEX64.test(chain.chainId)) throw new PersistenceError("invalid-chain");
    int(chain.chainLength, "chainLength", 1);
    int(chain.fv, "fv", 1);
    try {
      await this.#lease.fenced(async (tx) => {
        const e = tx.epoch.toString();
        await tx.query(
          `INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch)
           VALUES ($1, $2, $3, $4, $4)`,
          [chain.chainId, chain.fv, chain.chainLength, e],
        );
        await audit(tx, "chain.committed", chain.chainId, {
          chainLength: chain.chainLength,
          fv: chain.fv,
        });
      });
    } catch (error) {
      // A commitment already on record is never used again: its rounds (and, once revealed, its
      // seeds) are known, so replaying it would replay known outcomes.
      if (sqlState(error) === "23505")
        throw new PersistenceError("chain-reused", "chain commitment already used");
      throw error;
    }
  }

  /**
   * Applies a batch of the chain's scheduler events (in sequence order) in fenced transactions: one,
   * plus one for each opening and for what follows it (see the file comment). Events at or below the
   * chain's `last_seq` are skipped; a gap or an event that does not fit the stored round fails closed
   * (PersistenceError) and nothing of its transaction, or of a later one, commits.
   *
   * Latency (OD-18.9). Once the chain's cursor is known (after the first batch), a batch is sent as
   * ONE fenced message (lease.ts fencedScript): the cursor is checked and advanced in SQL, and each
   * event's statement asserts that it matched its round. If any such assumption fails (AQ006: the
   * cursor moved, a replayed or unexpected event) the message rolls back as a whole and the batch
   * is repeated on the multi-round-trip path below, which is authoritative: it applies, skips or
   * refuses exactly as before. Same statements, same triggers (F-1 … F-4), same durability.
   */
  async ingest(
    chainId: string,
    events: readonly Event[],
    options: IngestOptions = {},
  ): Promise<IngestResult> {
    if (!HEX64.test(chainId)) throw new PersistenceError("invalid-chain");
    const from = options.withheldFrom;
    const parts = separateOpenings(
      from === undefined ? events : events.map((ev) => withhold(ev, from)),
    );
    let applied = 0;
    let refused: RefusedOpening | null = null;
    const ended: EndedRound[] = [];
    for (const part of parts) {
      const opening = part[0]!.type === OPENING ? part[0]! : null;
      const refuse = (reason: string): RefusedOpening =>
        Object.freeze({
          chainRound: int(opening!.round, "round", 1),
          seq: int(opening!.seq, "seq", 1),
          reason,
        });
      // One that is stored already is only skipped below, whatever holds now.
      if (opening !== null && int(opening.seq, "seq", 1) > (this.#cursor.get(chainId) ?? 0)) {
        const reason = mayNotOpen(options.mayOpen);
        if (reason !== null) {
          refused = refuse(reason);
          break;
        }
      }
      try {
        const done = await this.#ingestPart(chainId, part);
        applied += done.applied;
        ended.push(...done.ended);
      } catch (error) {
        if (opening === null || sqlState(error) !== ROUND_REFUSED) throw error;
        refused = refuse("database");
        break;
      }
    }
    return Object.freeze({ applied, ended: Object.freeze(ended), refused });
  }

  /**
   * The safe end of a round whose opening was refused, or was stored but may not be published any more:
   * whatever the database has of it (`admitted`, or `betting`) becomes `interrupted`, with an audit row.
   * Nobody was shown the round. True if its opening had been stored. If this fails, the caller must stop
   * without a release: the next Authority's recovery interrupts the round.
   */
  async refuseOpening(chainId: string, chainRound: number, reason: string): Promise<boolean> {
    if (!HEX64.test(chainId)) throw new PersistenceError("invalid-chain");
    int(chainRound, "round", 1);
    word(reason, "reason");
    return this.#lease.fenced(async (tx) => {
      const r = await tx.query(
        `UPDATE rounds SET write_epoch = $3, state = 'interrupted', interrupted_reason =
                CASE state WHEN 'betting' THEN 'opening-withdrawn' ELSE 'opening-refused' END
          WHERE chain_id = $1 AND chain_round = $2 AND state IN ('admitted', 'betting')
        RETURNING round_number::text AS n, opened_tick IS NOT NULL AS opened`,
        [chainId, chainRound, tx.epoch.toString()],
      );
      if (r.rowCount !== 1) throw new PersistenceError("event-mismatch", "no round to refuse");
      const { n, opened } = r.rows[0]!;
      await audit(tx, "round.opening-refused", String(n), { chainRound, reason, stored: opened });
      return opened === true;
    });
  }

  /** One transaction. */
  async #ingestPart(chainId: string, events: readonly Event[]): Promise<Stored> {
    const cursor = this.#cursor.get(chainId);
    if (this.#singleTrip && cursor !== undefined) {
      const pending = events.filter((ev) => int(ev.seq, "seq", 1) > cursor);
      if (pending.length === 0) return Object.freeze({ applied: 0, ended: Object.freeze([]) });
      // Only a gap-free continuation of the known cursor goes the one-trip way; anything else
      // (a gap included) is decided by the authoritative path.
      if (pending.every((ev, i) => ev.seq === cursor + 1 + i)) {
        try {
          return await this.#ingestOneTrip(chainId, cursor, pending);
        } catch (error) {
          if (sqlState(error) !== FAST_PATH_MISS) throw error;
          this.#cursor.delete(chainId);
          this.#fallbacks += 1;
        }
      }
    }
    return this.#ingestMultiTrip(chainId, events);
  }

  /** Batches repeated on the multi-round-trip path after a one-trip assumption failed. */
  get fallbacks(): number {
    return this.#fallbacks;
  }

  /** Batches committed on the one-round-trip path. */
  get oneTripBatches(): number {
    return this.#oneTrips;
  }

  async #ingestMultiTrip(chainId: string, events: readonly Event[]): Promise<Stored> {
    // Round trips: 1. BEGIN + fence check + chain row lock; 2. one statement per event; 3. the
    // chain's last_seq update together with COMMIT. The literals are a validated 64-hex chain id
    // and integers only.
    let committed: number | null = null;
    const result = await this.#lease.fenced(
      async (tx) => {
        const e = tx.epoch.toString();
        const c = tx.prelude;
        if (c.length !== 1 || c[0]!.retired) throw new PersistenceError("chain-not-active");
        let last = Number(c[0]!.s);
        let applied = 0;
        const ended: EndedRound[] = [];
        for (const ev of events) {
          const seq = int(ev.seq, "seq", 1);
          if (seq <= last) continue;
          if (seq !== last + 1) throw new PersistenceError("event-gap", `event gap after ${last}`);
          const done = await this.#apply(tx, chainId, ev, e);
          if (done !== null) ended.push(done);
          last = seq;
          applied += 1;
        }
        if (applied > 0) {
          if (!Number.isSafeInteger(last) || !/^[1-9][0-9]*$/.test(e)) bad("seq");
          tx.atCommit(
            `UPDATE seed_chains SET last_seq = ${last}, write_epoch = ${e} WHERE chain_id = '${chainId}'`,
          );
        }
        committed = last;
        return Object.freeze({ applied, ended: Object.freeze(ended) });
      },
      {
        prelude: `SELECT last_seq::text AS s, retired_at IS NOT NULL AS retired FROM seed_chains WHERE chain_id = '${chainId}' FOR UPDATE`,
      },
    );
    if (committed !== null) this.#cursor.set(chainId, committed);
    return result;
  }

  /** The one-message path (see ingest). `events` all lie above `cursor`, in order, gap-free. */
  async #ingestOneTrip(chainId: string, cursor: number, events: readonly Event[]): Promise<Stored> {
    const e = this.#lease.epoch;
    if (e === null) throw new PersistenceError("lease-lost");
    const epoch = e.toString();
    const holder = this.#lease.holder;
    let last = cursor;
    const statements: string[] = [];
    const endedAt: { index: number; chainRound: number }[] = [];
    for (const ev of events) {
      const seq = int(ev.seq, "seq", 1);
      if (seq !== last + 1) throw new PersistenceError("event-gap", `event gap after ${last}`); // unreachable (ingest checks)
      const built = oneTripStatements(chainId, ev, epoch, holder);
      for (const st of built.statements) statements.push(st);
      if (built.endedRound !== null) {
        endedAt.push({ index: statements.length, chainRound: built.endedRound });
      }
      last = seq;
    }
    // The cursor first: checks it (a moved cursor means a replay or another writer: AQ006), locks
    // the chain row and refuses a retired chain, exactly where the multi-trip path reads it.
    const all = [
      `WITH c AS (UPDATE seed_chains SET last_seq = ${last}, write_epoch = ${epoch}
          WHERE chain_id = '${chainId}' AND last_seq = ${cursor} AND retired_at IS NULL RETURNING 1)
        SELECT aquadive_assert(count(*) = 1, 'AQ006', 'chain cursor') FROM c`,
      ...statements,
    ];
    const rows = await this.#lease.fencedScript(all);
    this.#cursor.set(chainId, last);
    this.#oneTrips += 1;
    const ended: EndedRound[] = endedAt.map((x) =>
      Object.freeze({ chainRound: x.chainRound, roundNumber: String(rows[x.index]![0]!.n) }),
    );
    return Object.freeze({ applied: events.length, ended: Object.freeze(ended) });
  }

  /**
   * Stores a reveal the Authority released (the relay has verified its link). The database accepts
   * it only for an `ended` round with reveal `deferred` at the same chain position (F-3).
   */
  async recordReveal(chainId: string, record: RevealRecord): Promise<string> {
    const round = int(record.round, "reveal round", 1);
    const index = int(record.chainIndex, "reveal index", 1);
    for (const k of ["seed", "previousLink", "salt"] as const) {
      if (typeof record[k] !== "string" || !HEX64.test(record[k] as string)) bad(`reveal ${k}`);
    }
    if (record.chainId !== chainId) bad("reveal chain");
    return this.#lease.fenced(async (tx) => {
      const e = tx.epoch.toString();
      const r = await tx.query(
        "SELECT round_number::text AS n FROM rounds WHERE chain_id = $1 AND chain_round = $2",
        [chainId, round],
      );
      if (r.rowCount !== 1) throw new PersistenceError("reveal-unknown-round");
      const n = String(r.rows[0]!.n);
      await tx.query(
        `INSERT INTO round_reveals (round_number, chain_id, chain_index, seed, previous_link, salt, record, write_epoch)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          n,
          chainId,
          index,
          record.seed,
          record.previousLink,
          record.salt,
          JSON.stringify(record),
          e,
        ],
      );
      await tx.query(
        "UPDATE rounds SET reveal_status = 'revealed', write_epoch = $2 WHERE round_number = $1",
        [n, e],
      );
      await audit(tx, "round.revealed", n, { chainRound: round });
      return n;
    });
  }

  /** The Authority will never release this round's reveal (`expired` / `unavailable`). */
  async markRevealLost(chainId: string, chainRound: number, status: string): Promise<void> {
    await this.#lease.fenced(async (tx) => {
      const r = await tx.query(
        `UPDATE rounds SET reveal_status = 'lost', write_epoch = $3
          WHERE chain_id = $1 AND chain_round = $2 AND state = 'ended' AND reveal_status = 'deferred'
        RETURNING round_number::text AS n`,
        [chainId, chainRound, tx.epoch.toString()],
      );
      if (r.rowCount === 1)
        await audit(tx, "round.reveal-lost", String(r.rows[0]!.n), {
          status: word(status, "status"),
        });
    });
  }

  async #apply(tx: FencedTx, chainId: string, ev: Event, e: string): Promise<EndedRound | null> {
    const type = ev.type;
    const tick = int(ev.tick, "tick");
    if (type === "round.admitted") {
      const round = int(ev.round, "round", 1);
      const id = ev.roundId;
      if (typeof id !== "string" || !HEX64.test(id)) bad("roundId");
      await tx.query(
        `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch, state, admitted_tick)
         VALUES ($1, $2, $3, $4, $5, $5, 'admitted', $6)`,
        [id, chainId, round, int(ev.chainIndex, "chainIndex", 1), e, tick],
      );
      return null;
    }
    if (typeof type === "string" && Object.hasOwn(PHASE, type)) {
      const round = int(ev.round, "round", 1);
      const set: string[] = ["state = $3", "write_epoch = $4"];
      const values: unknown[] = [chainId, round, PHASE[type], e];
      const col = (name: string, value: unknown) => {
        values.push(value);
        set.push(`${name} = $${values.length}`);
      };
      let ended: EndedRound | null = null;
      switch (type) {
        case "round.betting":
          if (
            ev.roundId !== undefined &&
            (typeof ev.roundId !== "string" || !HEX64.test(ev.roundId))
          )
            bad("roundId");
          col("opened_tick", tick);
          col("betting_closes_tick", int(ev.closesAtTick, "closesAtTick"));
          break;
        case "round.crashed":
          col("crash_at", num(ev.crashAt, "crashAt"));
          break;
        case "round.impact":
          col("jackpot", num(ev.jackpot, "jackpot"));
          break;
        case "round.chests": {
          const ch = ev.chests;
          if (!Array.isArray(ch) || ch.length !== 3) bad("chests");
          col(
            "chests",
            (ch as unknown[]).map((x) => num(x, "chests")),
          );
          break;
        }
        case "round.ended": {
          const outcome = ev.outcome;
          if (outcome !== "crash" && outcome !== "floor") bad("outcome");
          const reveal = ev.reveal;
          if (reveal !== "deferred" && reveal !== "unavailable") bad("reveal");
          col("outcome", outcome);
          col("ended_tick", tick);
          col("reveal_status", reveal);
          break;
        }
      }
      const r = await tx.query(
        `UPDATE rounds SET ${set.join(", ")} WHERE chain_id = $1 AND chain_round = $2
         RETURNING round_number::text AS n, round_id`,
        values,
      );
      if (r.rowCount !== 1)
        throw new PersistenceError("event-mismatch", `no stored round for ${type}`);
      if (
        type === "round.betting" &&
        ev.roundId !== undefined &&
        r.rows[0]!.round_id !== ev.roundId
      ) {
        throw new PersistenceError("event-mismatch", "round id");
      }
      if (type === "round.ended") {
        await audit(tx, "round.ended", String(r.rows[0]!.n), {
          outcome: ev.outcome,
          reveal: ev.reveal,
        });
        if (ev.reveal === "deferred")
          ended = Object.freeze({ chainRound: round, roundNumber: String(r.rows[0]!.n) });
      }
      return ended;
    }
    if (type === "scheduler.halted") {
      const reason = word(ev.reason, "reason");
      const interrupted = ev.interruptedRound;
      if (interrupted !== null) {
        await tx.query(
          `UPDATE rounds SET state = 'interrupted', interrupted_reason = $3, write_epoch = $4
            WHERE chain_id = $1 AND chain_round = $2 AND state NOT IN ('ended', 'interrupted')`,
          [chainId, int(interrupted, "interruptedRound", 1), reason, e],
        );
      }
      // An admitted round that never opened is discarded unopened by the scheduler.
      await tx.query(
        `UPDATE rounds SET state = 'interrupted', interrupted_reason = 'not-opened', write_epoch = $2
          WHERE chain_id = $1 AND state = 'admitted'`,
        [chainId, e],
      );
      await audit(tx, "scheduler.halted", chainId, { reason, interruptedRound: interrupted });
      return null;
    }
    if (type === "scheduler.halting") {
      await audit(tx, "scheduler.halting", chainId, { reason: word(ev.reason, "reason") });
      return null;
    }
    if (type === "source.failed") {
      await audit(tx, "source.failed", chainId, { failure: word(ev.failure, "failure") });
      return null;
    }
    if (type === "scheduler.started" || type === "round.boost" || type === WITHHELD) return null;
    return bad("type");
  }
}
