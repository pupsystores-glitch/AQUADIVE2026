// Part-by-part ledger verification on PostgreSQL (P8-9 Economy, Checkpoint 2; docs/09 §23.3). PLAY
// MONEY ONLY; LOCAL DEVELOPMENT ONLY. The rules are ledger/verification.ts; this file only reads.
//
// Like LedgerReconciler it runs ONLY as aquadive_auditor, every part in one verified, read-only
// snapshot that ends with ROLLBACK (readVerifiedSnapshot(): isolation, role, schema, no write), with
// the same limits. A part holds at most `maxTransactions` transactions; the ledger may hold any number.
//
// Late commits. `seq` is allocated before its transaction commits, so a higher seq can become visible
// first. horizon() reads the highest visible seq and then waits until every transaction that held a
// write lock on ledger_transactions at that moment has ended. An INSERT takes that lock before it
// allocates its seq and keeps it until it ends, so afterwards every seq up to the horizon is either
// committed, hence visible to every later snapshot, or will never exist. If a writer does not end in
// time there is no horizon and no new evidence (`writers-unsettled`). It takes no lock itself and
// blocks nobody.
//
// A result is complete or it is nothing: a stop returns no finding, no state and no consistency.

import {
  compared,
  compareProjections,
  verifyPart,
  type RawTailRow,
  type RawTotalRow,
  type VerificationState,
} from "../ledger/verification";
import type {
  DiscrepancySummary,
  LedgerDataset,
  RawAccountRow,
  ReconciliationStatus,
} from "../ledger/reconciliation";
import { grantKey, parseGrantKey } from "../ledger/keys";
import { accountKey } from "../ledger/types";
import { sqlState } from "./db";
import {
  ACCOUNTS,
  CURRENCIES,
  incomplete,
  int64Key,
  LEASE,
  loadPages,
  MAX_CURRENCIES,
  MAX_LEGS_PER_TRANSACTION,
  readVerifiedSnapshot,
  reconcilerLimits,
  ROUNDS,
  SnapshotStop,
  TRANSACTION_COLUMNS,
  type IncompleteReason,
  type ReconcilerEvidence,
  type ReconcilerLimits,
  type ReconcilerOptions,
  type ReconcilerPool,
  type SnapshotReader,
  type UnavailableReason,
} from "./ledger-reconciler";

/** The highest visible seq (0: none). */
const HIGHEST = "SELECT coalesce(max(seq), 0)::text AS seq FROM ledger_transactions";
/** Every transaction that may hold a seq it has not committed yet. */
const WRITERS = `SELECT DISTINCT l.virtualtransaction AS writer
  FROM pg_locks l
 WHERE l.locktype = 'relation' AND l.relation = 'ledger_transactions'::regclass AND l.granted
   AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
   AND l.mode IN ('RowExclusiveLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')`;

const PART_TRANSACTIONS = `SELECT ${TRANSACTION_COLUMNS}
  FROM ledger_transactions
 WHERE ledger_transactions.seq > $1::bigint AND ledger_transactions.seq <= $2::bigint
 ORDER BY ledger_transactions.seq LIMIT $3::integer`;
const PART_ENTRIES = `SELECT tx_seq::text AS tx_seq, leg::text AS leg, account_id::text AS account_id,
       currency, amount_minor::text AS amount_minor
  FROM ledger_entries
 WHERE (ledger_entries.tx_seq, ledger_entries.account_id) > ($1::bigint, $2::bigint)
   AND ledger_entries.tx_seq <= $3::bigint
 ORDER BY ledger_entries.tx_seq, ledger_entries.account_id LIMIT $4::integer`;
const ACCOUNT_COLUMNS = `id::text AS id, owner_kind, player_id::text AS player_id, currency,
       balance_minor::text AS balance_minor, ledger_seq::text AS ledger_seq`;
const SYSTEM_ACCOUNTS = `SELECT ${ACCOUNT_COLUMNS}
  FROM ledger_accounts WHERE owner_kind <> 'player' ORDER BY ledger_accounts.id LIMIT $1::integer`;
const ACCOUNTS_BY_ID = `SELECT ${ACCOUNT_COLUMNS}
  FROM ledger_accounts WHERE ledger_accounts.id = ANY($1::bigint[]) AND owner_kind = 'player'`;
const ACCOUNTS_BY_PLAYER = `SELECT ${ACCOUNT_COLUMNS}
  FROM ledger_accounts WHERE ledger_accounts.player_id = ANY($1::uuid[]) AND owner_kind = 'player'`;
const UNKNOWN_IN_PART = `SELECT count(*)::text AS transactions,
       coalesce((array_agg(t.seq::text ORDER BY t.seq))[1:20], '{}') AS samples
  FROM ledger_transactions t
 WHERE t.seq > $1::bigint AND t.seq <= $2::bigint
   AND NOT EXISTS (SELECT 1 FROM players p WHERE p.id = t.player_id)`;
const UNKNOWN_ACCOUNTS = `SELECT count(*)::text AS accounts FROM ledger_accounts a
 WHERE a.player_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM players p WHERE p.id = a.player_id)`;
const EARLIER_KEYS = `SELECT idempotency_key AS key FROM ledger_transactions
 WHERE ledger_transactions.idempotency_key = ANY($1::text[]) AND ledger_transactions.seq <= $2::bigint`;
const EARLIER_REPLENISHMENTS = `SELECT player_id::text AS player_id, currency,
       (extract(epoch FROM max(created_at)) * 1000000)::bigint::text AS created_us
  FROM ledger_transactions
 WHERE ledger_transactions.player_id = ANY($1::uuid[]) AND kind = 'grant'
   AND ledger_transactions.seq <= $2::bigint
   AND idempotency_key <> 'grant:' || player_id::text || ':initial'
 GROUP BY ledger_transactions.player_id, currency`;
const TAIL = `SELECT a.player_id::text AS player_id, a.currency, sum(e.amount_minor)::text AS delta,
       max(e.tx_seq)::text AS last_seq
  FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
 WHERE e.tx_seq > $1::bigint AND a.owner_kind = 'player'
 GROUP BY a.id, a.player_id, a.currency LIMIT $2::integer`;
const TOTALS = `SELECT currency, sum(balance_minor)::text AS total FROM ledger_accounts
 WHERE owner_kind = 'player' GROUP BY currency LIMIT $1::integer`;

/** Every statement text this file adds to the reader's (tests check them all). */
export const VERIFIER_STATEMENTS: Readonly<Record<string, string>> = Object.freeze({
  highest: HIGHEST,
  writers: WRITERS,
  transactions: PART_TRANSACTIONS,
  entries: PART_ENTRIES,
  systemAccounts: SYSTEM_ACCOUNTS,
  accountsById: ACCOUNTS_BY_ID,
  accountsByPlayer: ACCOUNTS_BY_PLAYER,
  unknownInPart: UNKNOWN_IN_PART,
  unknownAccounts: UNKNOWN_ACCOUNTS,
  earlierKeys: EARLIER_KEYS,
  earlierReplenishments: EARLIER_REPLENISHMENTS,
  tail: TAIL,
  totals: TOTALS,
});

interface Failure {
  readonly status: "incomplete" | "unavailable";
  readonly reason: IncompleteReason | UnavailableReason;
  readonly sqlState: string | null;
}
export type HorizonResult = { readonly status: "ok"; readonly horizon: bigint } | Failure;

export interface PartVerification {
  readonly status: ReconciliationStatus;
  /** Why it is incomplete or unavailable; null otherwise. */
  readonly reason: IncompleteReason | UnavailableReason | null;
  readonly sqlState: string | null;
  /** Empty unless status = discrepancies. */
  readonly discrepancies: readonly DiscrepancySummary[];
  /** Present exactly for consistent. */
  readonly state: VerificationState | null;
  readonly evidence: ReconcilerEvidence;
}

/** What reconciliation-monitor.ts needs of a verifier. */
export interface Verifier {
  horizon(): Promise<HorizonResult>;
  /**
   * Examines the transactions after `state` up to `through`, at most one part. When it reaches
   * `through` and `compare` is not "none", it also compares the projections (verification.ts).
   * `economySinceUs`: when migration 0012 was applied (the auditor may not read that; the monitor's
   * journal does). It separates historical initial grants from wrong ones.
   */
  part(
    state: VerificationState,
    through: bigint,
    compare: "none" | "touched" | "all",
    economySinceUs: bigint,
  ): Promise<PartVerification>;
}

export interface VerifierOptions extends ReconcilerOptions {
  /** Longest wait for running writers, in ms (default 5,000). */
  readonly settleTimeoutMs?: number;
  /** Period of that wait, in ms (default 50). */
  readonly settlePollMs?: number;
}

const COUNT_TEXT = /^[0-9]{1,19}$/;
function count(v: unknown): bigint {
  if (typeof v !== "string" || !COUNT_TEXT.test(v)) throw new SnapshotStop("unavailable", "query");
  return BigInt(v);
}
const texts = (values: Iterable<unknown>): string[] => [
  ...new Set([...values].filter((v): v is string => typeof v === "string")),
];
type Row = Record<string, unknown>;

export class LedgerVerifier implements Verifier {
  readonly limits: ReconcilerLimits;
  private readonly options: VerifierOptions;

  /** `pool` must connect as aquadive_auditor. One connection is used at a time. */
  constructor(
    private readonly pool: ReconcilerPool,
    options: VerifierOptions = {},
  ) {
    this.limits = reconcilerLimits(options.limits);
    this.options = options;
  }

  async horizon(): Promise<HorizonResult> {
    const now = this.options.now ?? Date.now;
    const deadline = now() + (this.options.settleTimeoutMs ?? 5_000);
    const pollMs = this.options.settlePollMs ?? 50;
    let client: Awaited<ReturnType<ReconcilerPool["connect"]>>;
    try {
      client = await this.pool.connect();
    } catch (error) {
      return { status: "unavailable", reason: "connect", sqlState: sqlState(error) };
    }
    const onError = () => undefined; // the pending query rejects as well
    client.on("error", onError);
    let destroy = true;
    try {
      // Two statements, each with its own snapshot: first the seq, then who was writing.
      const horizon = count((await client.query(HIGHEST)).rows[0]?.seq);
      const writers = async () =>
        new Set(texts((await client.query(WRITERS)).rows.map((r) => r.writer)));
      let waiting = await writers();
      while (waiting.size > 0) {
        if (now() >= deadline) {
          destroy = false;
          return { status: "incomplete", reason: "writers-unsettled", sqlState: null };
        }
        await new Promise((r) => setTimeout(r, pollMs));
        const still = await writers();
        waiting = new Set([...waiting].filter((w) => still.has(w)));
      }
      destroy = false;
      return { status: "ok", horizon };
    } catch (error) {
      return { status: "unavailable", reason: "query", sqlState: sqlState(error) };
    } finally {
      if (!destroy) client.off("error", onError);
      client.release(destroy);
    }
  }

  async part(
    state: VerificationState,
    through: bigint,
    compare: "none" | "touched" | "all",
    economySinceUs: bigint,
  ): Promise<PartVerification> {
    const read = await readVerifiedSnapshot(this.pool, this.limits, this.options, (reader) =>
      this.readPart(reader, state, through, compare),
    );
    const done = (r: Omit<PartVerification, "evidence">) =>
      Object.freeze({ ...r, evidence: read.evidence() });
    const none = { reason: null, sqlState: null, discrepancies: [], state: null };
    if (read.value === null) {
      const stop = read.stop ?? new SnapshotStop("unavailable", "query");
      return done({ ...none, status: stop.status, reason: stop.reason, sqlState: stop.sqlState });
    }
    // The connection is released: the rest is computation.
    const { part, projections } = read.value;
    const verified = verifyPart(state, { ...part, economySinceUs });
    if (verified.state === null) {
      return done({ ...none, status: "discrepancies", discrepancies: verified.discrepancies });
    }
    if (projections === null) return done({ ...none, status: "consistent", state: verified.state });
    const discrepancies = compareProjections(verified.state, projections);
    return discrepancies.length > 0
      ? done({ ...none, status: "discrepancies", discrepancies })
      : done({ ...none, status: "consistent", state: compared(verified.state) });
  }

  private *chunks(values: readonly string[]): Iterable<string[]> {
    const size = this.limits.pageSize;
    for (let i = 0; i < values.length; i += size) yield values.slice(i, i + size);
  }

  /** The rows of `sql` for each chunk of ids ($1), with `args` after it. */
  private async chunked(
    reader: SnapshotReader,
    table: string,
    sql: string,
    ids: readonly string[],
    args: readonly unknown[] = [],
    rowsPerId = 1,
  ): Promise<Row[]> {
    const all: Row[] = [];
    for (const chunk of this.chunks(ids)) {
      const rows = await reader.query(sql, [chunk, ...args]);
      if (rows.length > chunk.length * rowsPerId) throw incomplete("page-bound");
      for (const row of rows) all.push(row);
      await reader.page(table);
    }
    return all;
  }

  private async allAccounts(reader: SnapshotReader): Promise<RawAccountRow[]> {
    const rows = await loadPages(
      reader,
      "accounts",
      this.limits.pageSize,
      ACCOUNTS,
      (last) => [last === null ? null : last.id],
      (r) => [int64Key(r.id)],
    );
    return rows as unknown as RawAccountRow[];
  }

  private async tail(reader: SnapshotReader, after: string): Promise<RawTailRow[]> {
    const max = this.limits.maxTransactions;
    const rows = await reader.query(TAIL, [after, max + 1]);
    if (rows.length > max) throw incomplete("capacity");
    return rows as unknown as RawTailRow[];
  }

  private async readPart(
    reader: SnapshotReader,
    state: VerificationState,
    through: bigint,
    compare: "none" | "touched" | "all",
  ) {
    const { pageSize, maxTransactions } = this.limits;
    const after = state.position.toString();
    const currencies = await reader.query(CURRENCIES, [null, MAX_CURRENCIES + 1]);
    const systemMax = 3 * MAX_CURRENCIES;
    const system = await reader.query(SYSTEM_ACCOUNTS, [systemMax + 1]);
    if (currencies.length > MAX_CURRENCIES || system.length > systemMax) {
      throw incomplete("capacity");
    }

    // The transactions, up to `through` or the size of a part.
    const transactions: Row[] = [];
    let last = state.position;
    let complete = false;
    while (!complete && transactions.length < maxTransactions) {
      const left = maxTransactions - transactions.length;
      const size = left < pageSize ? left : pageSize;
      const rows = await reader.query(PART_TRANSACTIONS, [`${last}`, `${through}`, size]);
      if (rows.length > size) throw incomplete("page-bound");
      for (const row of rows) {
        const seq = int64Key(row.seq);
        if (seq <= last || seq > through) throw incomplete("page-order");
        last = seq;
        transactions.push(row);
      }
      // A part that is exactly full may end at `through` too, and is then complete.
      complete = rows.length < size || last === through;
      await reader.page("transactions");
    }
    const end = complete ? through : last;

    const entries: Row[] = [];
    let key: readonly [string, string] = [after, "9223372036854775807"];
    for (;;) {
      const rows = await reader.query(PART_ENTRIES, [...key, `${end}`, pageSize]);
      if (rows.length > pageSize) throw incomplete("page-bound");
      for (const row of rows) {
        const [seq, account] = [int64Key(row.tx_seq), int64Key(row.account_id)];
        const [s, a] = [BigInt(key[0]), BigInt(key[1])];
        if (seq < s || (seq === s && account <= a) || seq > end) throw incomplete("page-order");
        key = [`${seq}`, `${account}`];
        entries.push(row);
      }
      if (entries.length > maxTransactions * MAX_LEGS_PER_TRANSACTION) throw incomplete("capacity");
      await reader.page("entries");
      if (rows.length < pageSize) break;
    }

    const systemIds = new Set(system.map((a) => a.id));
    const ids = texts(entries.map((e) => e.account_id)).filter((id) => !systemIds.has(id));
    const accounts = await this.chunked(reader, "accounts", ACCOUNTS_BY_ID, ids);
    const roundIds = texts(transactions.map((t) => t.round_number));
    const rounds = await this.chunked(reader, "rounds", ROUNDS, roundIds);
    const leases = await reader.query(LEASE);

    // What the part needs to know of the history before it.
    const replenished = new Set<string>();
    for (const t of transactions) {
      const grant = typeof t.key === "string" ? parseGrantKey(t.key) : null;
      if (grant !== null && grant.requestId !== null) replenished.add(grant.playerId);
    }
    const keys = new Set<string>();
    const replenishedAtUs = new Map<string, bigint>();
    if (state.position > 0n) {
      const wanted = texts([...transactions.map((t) => t.key), ...[...replenished].map(grantKey)]);
      for (const r of await this.chunked(reader, "earlier", EARLIER_KEYS, wanted, [after])) {
        keys.add(String(r.key));
      }
      const own = [...replenished];
      const perPlayer = MAX_CURRENCIES;
      for (const r of await this.chunked(
        reader,
        "earlier",
        EARLIER_REPLENISHMENTS,
        own,
        [after],
        perPlayer,
      )) {
        const account = { owner: "player", playerId: `${r.player_id}`, currency: `${r.currency}` };
        replenishedAtUs.set(accountKey(account as never), count(r.created_us));
      }
    }

    const [unknown] = await reader.query(UNKNOWN_IN_PART, [after, `${end}`]);
    if (!Array.isArray(unknown?.samples)) throw new SnapshotStop("unavailable", "query");
    let unknownAccounts = 0n;
    let projections = null;
    if (compare !== "none" && complete) {
      const all = compare === "all";
      if (all) unknownAccounts = count((await reader.query(UNKNOWN_ACCOUNTS))[0]?.accounts);
      const players = texts([
        ...transactions.map((t) => t.player_id),
        ...[...state.touched].map((k) => k.split(":")[1]),
      ]);
      const stored = all
        ? await this.allAccounts(reader)
        : await this.chunked(reader, "accounts", ACCOUNTS_BY_PLAYER, players, [], MAX_CURRENCIES);
      const totals = await reader.query(TOTALS, [MAX_CURRENCIES + 1]);
      if (totals.length > MAX_CURRENCIES) throw incomplete("capacity");
      projections = {
        scope: compare,
        accounts: stored as unknown as RawAccountRow[],
        tail: await this.tail(reader, `${end}`),
        totals: totals as unknown as RawTotalRow[],
      };
    }

    const dataset = {
      currencies,
      accounts: [...system, ...accounts],
      transactions,
      entries,
      rounds,
      leases,
      unknownPlayers: {
        accounts: unknownAccounts,
        transactions: count(unknown.transactions),
        transactionSamples: unknown.samples as unknown[],
      },
    } as unknown as LedgerDataset;
    return { part: { dataset, through: end, earlier: { keys, replenishedAtUs } }, projections };
  }
}
