// Part-by-part ledger verification on PostgreSQL (P8-9 Economy, Checkpoint 2; docs/09 §23.3). PLAY
// MONEY ONLY; LOCAL DEVELOPMENT ONLY. The rules are ledger/verification.ts and
// ledger/account-verification.ts; this file only reads.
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
// Both passes of a full check (S-2) read up to the same horizon, in as many snapshots as they need.
// Below it nothing is written any more, so each of them sees the same history there, whatever is
// written meanwhile; the checksum of both proves that they did. An account that is created during the
// account pass has entries only after the horizon, so it does not matter whether the pass meets it. A
// stored balance is compared within one snapshot, with the account's entries after the horizon.
//
// Memory: a part holds at most maxTransactions transactions, their entries and the accounts they
// name, or that many accounts; nothing here is kept between two parts. The open stakes a part starts
// with come on top, and while it is examined up to one more for each of its transactions.
//
// A result is complete or it is nothing: a stop returns no finding, no state and no consistency.

import {
  verifyAccounts,
  type AccountPass,
  type AccountSlice,
  type RawSumRow,
} from "../ledger/account-verification";
import {
  accountsOf,
  compareTotals,
  confirmAccounts,
  extendHistory,
  MAX_HISTORICAL_STAKES,
  MAX_OPEN_STAKES,
  verifyPart,
  type HistoryRead,
  type RawTotalRow,
  type TotalRows,
  type VerificationState,
} from "../ledger/verification";
import type {
  DiscrepancySummary,
  LedgerDataset,
  RawAccountRow,
  RawEntryRow,
  RawTransactionRow,
  ReconciliationStatus,
} from "../ledger/reconciliation";
import { grantKey, parseGrantKey } from "../ledger/keys";
import { accountKey } from "../ledger/types";
import { sqlState } from "./db";
import {
  CURRENCIES,
  incomplete,
  int64Key,
  LEASE,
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
/** A player account without a player_id counts too: the account pass orders by it. */
const UNKNOWN_ACCOUNTS = `SELECT count(*)::text AS accounts FROM ledger_accounts a
 WHERE a.owner_kind = 'player' AND NOT EXISTS (SELECT 1 FROM players p WHERE p.id = a.player_id)`;
const EARLIER_KEYS = `SELECT idempotency_key AS key, player_id::text AS player_id, currency
  FROM ledger_transactions
 WHERE ledger_transactions.idempotency_key = ANY($1::text[]) AND ledger_transactions.seq <= $2::bigint`;
const EARLIER_REPLENISHMENTS = `SELECT player_id::text AS player_id, currency,
       (extract(epoch FROM max(created_at)) * 1000000)::bigint::text AS created_us
  FROM ledger_transactions
 WHERE ledger_transactions.player_id = ANY($1::uuid[]) AND kind = 'grant'
   AND ledger_transactions.seq <= $2::bigint
   AND idempotency_key <> 'grant:' || player_id::text || ':initial'
 GROUP BY ledger_transactions.player_id, currency`;
/** Accounts' own entries up to a position: the opening balances of an incremental part. */
const OPENINGS = `SELECT ledger_entries.account_id::text AS id, sum(amount_minor)::text AS amount,
       max(tx_seq)::text AS last_seq
  FROM ledger_entries
 WHERE ledger_entries.account_id = ANY($1::bigint[]) AND ledger_entries.tx_seq <= $2::bigint
 GROUP BY ledger_entries.account_id`;
/** The same after a position: what a stored balance holds beyond it. */
const TAILS = `SELECT ledger_entries.account_id::text AS id, sum(amount_minor)::text AS amount,
       max(tx_seq)::text AS last_seq
  FROM ledger_entries
 WHERE ledger_entries.account_id = ANY($1::bigint[]) AND ledger_entries.tx_seq > $2::bigint
 GROUP BY ledger_entries.account_id`;
/** By currency: all player entries after a position. */
const TAIL_TOTALS = `SELECT a.currency, sum(e.amount_minor)::text AS total
  FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
 WHERE e.tx_seq > $1::bigint AND a.owner_kind = 'player'
 GROUP BY a.currency LIMIT $2::integer`;
// The account pass. By player, currency and id, so two accounts of one player and currency follow
// each other. COLLATE "C": the order in which this file compares the codes.
const ACCOUNT_PAGE = `SELECT ${ACCOUNT_COLUMNS}
  FROM ledger_accounts
 WHERE owner_kind = 'player'
   AND ($1::uuid IS NULL
        OR (ledger_accounts.player_id, ledger_accounts.currency COLLATE "C", ledger_accounts.id)
           > ($1::uuid, $2::text COLLATE "C", $3::bigint))
 ORDER BY ledger_accounts.player_id, ledger_accounts.currency COLLATE "C", ledger_accounts.id
 LIMIT $4::integer`;
/** The transactions of several accounts, each after its own position; `n` numbers the accounts. */
const TRANSACTIONS_BY_ACCOUNT = `SELECT a.n::text AS n, t.*
  FROM unnest($1::uuid[], $2::text[], $3::bigint[]) WITH ORDINALITY AS a (player, code, after, n)
 CROSS JOIN LATERAL (
       SELECT ledger_transactions.seq AS place, ${TRANSACTION_COLUMNS}
         FROM ledger_transactions
        WHERE ledger_transactions.player_id = a.player AND ledger_transactions.currency = a.code
          AND ledger_transactions.seq > a.after AND ledger_transactions.seq <= $4::bigint
        ORDER BY ledger_transactions.seq LIMIT $5::integer) AS t
 ORDER BY a.n, t.place LIMIT $5::integer`;
/** Their entries, each in its own range. */
const ENTRIES_BY_ACCOUNT = `SELECT a.n::text AS n, e.*
  FROM unnest($1::bigint[], $2::bigint[], $3::bigint[]) WITH ORDINALITY AS a (id, after, until, n)
 CROSS JOIN LATERAL (
       SELECT ledger_entries.tx_seq AS place, tx_seq::text AS tx_seq, leg::text AS leg,
              account_id::text AS account_id, currency, amount_minor::text AS amount_minor
         FROM ledger_entries
        WHERE ledger_entries.account_id = a.id AND ledger_entries.tx_seq > a.after
          AND ledger_entries.tx_seq <= a.until
        ORDER BY ledger_entries.tx_seq LIMIT $4::integer) AS e
 ORDER BY a.n, e.place LIMIT $4::integer`;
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
  openings: OPENINGS,
  tails: TAILS,
  tailTotals: TAIL_TOTALS,
  totals: TOTALS,
  accountPage: ACCOUNT_PAGE,
  transactionsByAccount: TRANSACTIONS_BY_ACCOUNT,
  entriesByAccount: ENTRIES_BY_ACCOUNT,
});

/** Beyond the reader's reasons: the two passes did not read the same rows; too many open stakes, at the
 * horizon or where an earlier part ends. */
export type VerifierReason =
  | IncompleteReason
  | UnavailableReason
  | "pass-disagreement"
  | "open-stake-limit"
  | "open-stake-memory-limit";

interface Failure {
  readonly status: "incomplete" | "unavailable";
  readonly reason: IncompleteReason | UnavailableReason;
  readonly sqlState: string | null;
}
export type HorizonResult = { readonly status: "ok"; readonly horizon: bigint } | Failure;

export interface PartVerification {
  readonly status: ReconciliationStatus;
  /** Why it is incomplete or unavailable; null otherwise. */
  readonly reason: VerifierReason | null;
  readonly sqlState: string | null;
  /** Empty unless status = discrepancies. */
  readonly discrepancies: readonly DiscrepancySummary[];
  /** Present exactly for consistent. */
  readonly state: VerificationState | null;
  /**
   * Present exactly if a limit of open stakes refused the state: only to be compared with what was
   * verified before. Nothing continues from it.
   */
  readonly limited: VerificationState | null;
  readonly evidence: ReconcilerEvidence;
}

/**
 * Of a part of the account pass. If consistent, exactly one of the two is set: `pass` while accounts
 * remain, `state` (verified completely) after the last one.
 */
export interface AccountsVerification extends PartVerification {
  readonly pass: AccountPass | null;
}

/**
 * What a part compares besides its own rows. "none", "totals": in the transaction pass of a full check;
 * "totals" also compares the sum of all stored balances once the part reaches `through`. "touched":
 * incremental; every part compares the accounts it concerns, and the last one the sum.
 */
export type Comparison = "none" | "totals" | "touched";

export type HistoryResult = { readonly status: "ok"; readonly history: HistoryRead } | Failure;

/** What reconciliation-monitor.ts needs of a verifier. */
export interface Verifier {
  horizon(): Promise<HorizonResult>;
  /**
   * Examines the transactions after `state` up to `through`, at most one part.
   * `economySinceUs`: when migration 0012 was applied (the auditor may not read that; the monitor's
   * recorder does). It separates historical initial grants from wrong ones.
   */
  part(
    state: VerificationState,
    through: bigint,
    compare: Comparison,
    economySinceUs: bigint,
  ): Promise<PartVerification>;
  /** The next part of the account pass of `state`; `pass` null: the first one. */
  accounts(state: VerificationState, pass: AccountPass | null): Promise<AccountsVerification>;
  /** Reads the history after `from` up to `through` again, at most one part, without judging it. */
  history(from: HistoryRead, through: bigint): Promise<HistoryResult>;
}

export interface VerifierOptions extends ReconcilerOptions {
  /** Most open stakes at the horizon (default, and at most, MAX_OPEN_STAKES). */
  readonly maxOpenStakes?: number;
  /** Most of them where any other part ends (default, and at most, MAX_HISTORICAL_STAKES). */
  readonly maxHistoricalStakes?: number;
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
const playerAccount = (r: Row): string =>
  accountKey({ owner: "player", playerId: `${r.player_id}`, currency: `${r.currency}` });

const NOTHING = {
  ...{ reason: null, sqlState: null, discrepancies: [], state: null, limited: null },
} as const;
const stopped = (stop: SnapshotStop | null) => {
  const { status, reason, sqlState } = stop ?? new SnapshotStop("unavailable", "query");
  return { status, reason, sqlState };
};

export class LedgerVerifier implements Verifier {
  readonly limits: ReconcilerLimits;
  private readonly options: VerifierOptions;
  private readonly maxOpenStakes: number;
  private readonly maxHistoricalStakes: number;

  /** `pool` must connect as aquadive_auditor. One connection is used at a time. */
  constructor(
    private readonly pool: ReconcilerPool,
    options: VerifierOptions = {},
  ) {
    this.limits = reconcilerLimits(options.limits);
    const limit = (name: "maxOpenStakes" | "maxHistoricalStakes", most: number) => {
      const value = options[name] ?? most;
      if (!Number.isSafeInteger(value) || value < 0 || value > most) throw new RangeError(name);
      return value;
    };
    this.maxOpenStakes = limit("maxOpenStakes", MAX_OPEN_STAKES);
    this.maxHistoricalStakes = limit("maxHistoricalStakes", MAX_HISTORICAL_STAKES);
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
    compare: Comparison,
    economySinceUs: bigint,
  ): Promise<PartVerification> {
    if ((state.pending === null) !== (compare === "touched")) throw new RangeError("compare");
    const read = await readVerifiedSnapshot(this.pool, this.limits, this.options, (reader) =>
      this.readPart(reader, state, through, compare),
    );
    const done = (r: Partial<PartVerification> & Pick<PartVerification, "status">) =>
      Object.freeze({ ...NOTHING, ...r, evidence: read.evidence() });
    if (read.value === null) return done(stopped(read.stop));
    // The connection is released: the rest is computation.
    const { part, totals } = read.value;
    const atHorizon = totals !== null; // the sums were read exactly then
    const most = atHorizon ? this.maxOpenStakes : this.maxHistoricalStakes;
    const verified = verifyPart(state, { ...part, economySinceUs }, most);
    if (verified.status === "discrepancies") return done(verified);
    const discrepancies = totals === null ? [] : compareTotals(verified.state, totals);
    if (discrepancies.length > 0) return done({ status: "discrepancies", discrepancies });
    // Last: a limit never hides what the part found.
    if (verified.status === "consistent") return done(verified);
    const reason = atHorizon ? "open-stake-limit" : "open-stake-memory-limit";
    return done({ status: "incomplete", reason, limited: verified.state });
  }

  async accounts(
    state: VerificationState,
    pass: AccountPass | null,
  ): Promise<AccountsVerification> {
    const from = pass ?? accountsOf(state);
    const read = await readVerifiedSnapshot(this.pool, this.limits, this.options, (reader) =>
      this.readAccounts(reader, from),
    );
    const done = (r: Partial<AccountsVerification> & Pick<PartVerification, "status">) =>
      Object.freeze({ ...NOTHING, pass: null, ...r, evidence: read.evidence() });
    if (read.value === null) return done(stopped(read.stop));
    const { slices, ended } = read.value;
    const examined = verifyAccounts(from, slices);
    if (examined.status === "consistent" && !ended) return done(examined);
    const verified =
      examined.status === "consistent" ? confirmAccounts(state, examined.pass) : examined;
    if (verified.status === "disagreement") {
      return done({ status: "incomplete", reason: "pass-disagreement" });
    }
    return done(verified);
  }

  async history(from: HistoryRead, through: bigint): Promise<HistoryResult> {
    const read = await readVerifiedSnapshot(this.pool, this.limits, this.options, (reader) =>
      this.readRows(reader, from.position, through),
    );
    if (read.value === null) return stopped(read.stop);
    const { transactions, entries, end } = read.value;
    const [txs, legs] = [transactions as unknown[], entries as unknown[]];
    return {
      status: "ok",
      history: extendHistory(from, txs as RawTransactionRow[], legs as RawEntryRow[], end),
    };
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

  /** The next accounts and their history, at most one part; `ended`: there are no more. */
  private async readAccounts(
    reader: SnapshotReader,
    pass: AccountPass,
  ): Promise<{ slices: AccountSlice[]; ended: boolean }> {
    const { pageSize, maxTransactions } = this.limits;
    const { current } = pass;
    const slices: AccountSlice[] = [];
    // An account that goes on is read again: it is the first one after itself with the id before.
    // (An account that appeared before it meanwhile has no entry up to `through`, and is left out.)
    let after = current === null ? pass.after : { ...current, id: `${BigInt(current.id) - 1n}` };
    let from = current?.position ?? 0n;
    let left = maxTransactions;
    while (left > 0 && slices.length < maxTransactions) {
      const room = maxTransactions - slices.length;
      const size = room < pageSize ? room : pageSize;
      const last = after === null ? [null, null, null] : [after.playerId, after.currency, after.id];
      const rows = await reader.query(ACCOUNT_PAGE, [...last, size]);
      if (rows.length > size) throw incomplete("page-bound");
      for (const row of rows) {
        const next = { playerId: `${row.player_id}`, currency: `${row.currency}`, id: `${row.id}` };
        const id = int64Key(row.id);
        const increasing =
          after === null ||
          next.playerId > after.playerId ||
          (next.playerId === after.playerId &&
            (next.currency > after.currency ||
              (next.currency === after.currency && id > BigInt(after.id))));
        if (!increasing) throw incomplete("page-order");
        after = next;
      }
      await reader.page("accounts");
      const read = await this.histories(reader, rows, from, pass.through, left);
      for (const slice of read.slices) slices.push(slice);
      if (slices.at(-1)?.until != null) return { slices, ended: false };
      left -= read.transactions;
      from = 0n;
      if (rows.length < size) return { slices, ended: true };
    }
    return { slices, ended: false };
  }

  /**
   * The transactions and entries of `accounts`, the first one's after `from`, up to `through`: at most
   * `most` transactions. If they do not fit, the last slice goes on and the accounts after it are left out.
   */
  private async histories(
    reader: SnapshotReader,
    accounts: readonly Row[],
    from: bigint,
    through: bigint,
    most: number,
  ): Promise<{ slices: AccountSlice[]; transactions: number }> {
    const { pageSize } = this.limits;
    const transactions: Row[][] = accounts.map(() => []);
    /** One page of rows, each added to its account; the place of the last one. */
    const add = (rows: readonly Row[], size: number, to: Row[][], first: number, after: bigint) => {
      if (rows.length > size) throw incomplete("page-bound");
      const index = new Map(accounts.slice(first).map((_, i) => [`${i + 1}`, first + i]));
      let [at, seq] = [first, after];
      for (const { n, place, ...row } of rows) {
        const i = index.get(`${n}`);
        const next = int64Key(place);
        if (i === undefined || i < at || (i === at && next <= seq)) throw incomplete("page-order");
        [at, seq] = [i, next];
        to[i]!.push(row);
      }
      return { at, seq };
    };

    let count = 0;
    let [at, seq] = [0, from];
    let complete = accounts.length === 0;
    while (!complete && count < most) {
      const size = most - count < pageSize ? most - count : pageSize;
      const rest = accounts.slice(at);
      const rows = await reader.query(TRANSACTIONS_BY_ACCOUNT, [
        rest.map((a) => a.player_id),
        rest.map((a) => a.currency),
        rest.map((_, i) => (i === 0 ? `${seq}` : "0")),
        `${through}`,
        size,
      ]);
      ({ at, seq } = add(rows, size, transactions, at, seq));
      count += rows.length;
      complete = rows.length < size;
      await reader.page("transactions");
    }

    const read = complete ? accounts : accounts.slice(0, at + 1);
    const until = (i: number) => (!complete && i === read.length - 1 ? seq : null);
    const entries: Row[][] = read.map(() => []);
    let [entryAt, entrySeq, entryCount] = [0, from, 0];
    // More entries than transactions: they are not the player's own, and the rules will say so.
    for (let more = read.length > 0; more && entryCount <= count;) {
      const rest = read.slice(entryAt);
      const rows = await reader.query(ENTRIES_BY_ACCOUNT, [
        rest.map((a) => a.id),
        rest.map((_, i) => (i === 0 ? `${entrySeq}` : "0")),
        rest.map((_, i) => `${until(entryAt + i) ?? through}`),
        pageSize,
      ]);
      ({ at: entryAt, seq: entrySeq } = add(rows, pageSize, entries, entryAt, entrySeq));
      entryCount += rows.length;
      more = rows.length === pageSize;
      await reader.page("entries");
    }

    const ids = read.filter((_, i) => until(i) === null).map((a) => `${a.id}`);
    const tails = await this.chunked(reader, "accounts", TAILS, ids, [`${through}`]);
    const tailOf = new Map(tails.map((t) => [t.id, t as unknown as RawSumRow]));
    const slices = read.map((account, i) => ({
      account: account as unknown as RawAccountRow,
      transactions: transactions[i] as unknown as RawTransactionRow[],
      entries: entries[i] as unknown as RawEntryRow[],
      until: until(i),
      tail: tailOf.get(account.id) ?? null,
    }));
    return { slices, transactions: count };
  }

  /** The transactions after `position`, up to `through` or the size of a part, and their entries. */
  private async readRows(reader: SnapshotReader, position: bigint, through: bigint) {
    const { pageSize, maxTransactions } = this.limits;
    const transactions: Row[] = [];
    let last = position;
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
    let key: readonly [string, string] = [`${position}`, "9223372036854775807"];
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
    return { transactions, entries, end, complete };
  }

  private async readPart(
    reader: SnapshotReader,
    state: VerificationState,
    through: bigint,
    compare: Comparison,
  ) {
    const after = state.position.toString();
    const currencies = await reader.query(CURRENCIES, [null, MAX_CURRENCIES + 1]);
    const systemMax = 3 * MAX_CURRENCIES;
    const system = await reader.query(SYSTEM_ACCOUNTS, [systemMax + 1]);
    if (currencies.length > MAX_CURRENCIES || system.length > systemMax) {
      throw incomplete("capacity");
    }
    const rows = await this.readRows(reader, state.position, through);
    const { transactions, entries, end, complete } = rows;

    const systemIds = new Set(system.map((a) => a.id));
    const ids = texts(entries.map((e) => e.account_id)).filter((id) => !systemIds.has(id));
    const accounts = await this.chunked(reader, "accounts", ACCOUNTS_BY_ID, ids);
    const roundIds = texts(transactions.map((t) => t.round_number));
    const rounds = await this.chunked(reader, "rounds", ROUNDS, roundIds);
    const leases = await reader.query(LEASE);

    // What the part needs to know of the history before it. The transaction pass judges no replenishment.
    const incremental = compare === "touched";
    const replenished = new Set<string>();
    for (const t of incremental ? transactions : []) {
      const grant = typeof t.key === "string" ? parseGrantKey(t.key) : null;
      if (grant !== null && grant.requestId !== null) replenished.add(grant.playerId);
    }
    const keys = new Set<string>();
    const initialGrants = new Set<string>();
    const replenishedAtUs = new Map<string, bigint>();
    if (state.position > 0n) {
      const wanted = texts([...transactions.map((t) => t.key), ...[...replenished].map(grantKey)]);
      for (const r of await this.chunked(reader, "earlier", EARLIER_KEYS, wanted, [after])) {
        keys.add(String(r.key));
        if (r.key === grantKey(`${r.player_id}`)) initialGrants.add(playerAccount(r));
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
        replenishedAtUs.set(playerAccount(r), count(r.created_us));
      }
    }

    const [unknown] = await reader.query(UNKNOWN_IN_PART, [after, `${end}`]);
    if (!Array.isArray(unknown?.samples)) throw new SnapshotStop("unavailable", "query");
    let unknownAccounts = 0n;
    if (compare === "totals" && complete) {
      unknownAccounts = count((await reader.query(UNKNOWN_ACCOUNTS))[0]?.accounts);
    }
    let concerned = null;
    if (incremental) {
      const players = texts(transactions.map((t) => t.player_id));
      const byPlayer = await this.chunked(
        reader,
        "accounts",
        ACCOUNTS_BY_PLAYER,
        players,
        [],
        MAX_CURRENCIES,
      );
      const known = new Set(byPlayer.map((a) => a.id));
      const own = [...byPlayer, ...accounts.filter((a) => !known.has(a.id))];
      const ownIds = texts(own.map((a) => a.id));
      const sums = async (sql: string, position: string) =>
        (await this.chunked(reader, "entries", sql, ownIds, [position])) as unknown as RawSumRow[];
      concerned = {
        accounts: own as unknown as RawAccountRow[],
        openings: await sums(OPENINGS, after),
        tails: await sums(TAILS, `${end}`),
      };
    }
    let totals: TotalRows | null = null;
    if (compare !== "none" && complete) {
      const stored = await reader.query(TOTALS, [MAX_CURRENCIES + 1]);
      const tails = await reader.query(TAIL_TOTALS, [`${end}`, MAX_CURRENCIES + 1]);
      if (stored.length > MAX_CURRENCIES || tails.length > MAX_CURRENCIES) {
        throw incomplete("capacity");
      }
      totals = {
        stored: stored as unknown as RawTotalRow[],
        tails: tails as unknown as RawTotalRow[],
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
    const earlier = { keys, initialGrants, replenishedAtUs };
    return { part: { dataset, through: end, earlier, concerned }, totals };
  }
}
