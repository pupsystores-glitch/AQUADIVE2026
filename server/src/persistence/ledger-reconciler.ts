// Read-only, bounded ledger reconciliation reader (P8-9c-1; migration 0006). PLAY MONEY ONLY;
// LOCAL DEVELOPMENT ONLY.
//
// NOT WIRED. Nothing in the server constructs LedgerReconciler. ledger-verifier.ts, the scheduled
// check, uses this file's verified snapshot (readVerifiedSnapshot(): steps 1 to 3 and 7 below); it
// has no limit on the size of the ledger. This reader stays for one-off runs on small ledgers. It is
// strictly observational: no financial write, no repair, credit, refund, balance rewrite,
// settlement, void or insertion, ever.
//
// P8-9 Security & Roles (migration 0009, owner decision D-5; replaces P8-9c-1's option R-B): it runs
// ONLY as the least-privilege auditor role aquadive_auditor (option R-A), inside a verified
// REPEATABLE READ READ ONLY transaction. Both are enforced: the transaction is read-only, AND the
// role is verified before anything is read (step 2b). Any other role (the runtime role
// aquadive_app, aquadive_reader, a superuser, the migrator, a SET ROLE session, a role with a
// membership, an ownership or any non-SELECT privilege) stops the run as incomplete
// (role-unverified): no count, no row and no consistency is ever reported for it. There is no
// option, flag or mode that skips the check.
//
// One run = one database transaction on one connection, then a pure computation:
//
//   BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY        one snapshot for every table below
//   1  set_config: statement_timeout, lock_timeout, idle_in_transaction_session_timeout (LOCAL)
//   2  verify: transaction_isolation = repeatable read, transaction_read_only = on, the two
//      timeouts as set, no transaction id assigned                      otherwise → incomplete
//   2b role (D-5): session_user = current_user = aquadive_auditor; not superuser, CREATEROLE,
//      CREATEDB, REPLICATION or BYPASSRLS; NOINHERIT; no role membership in either direction
//      (so no SET ROLE path); owns nothing (cluster-wide); no CREATE or TEMPORARY on the database,
//      no CREATE on any schema; outside the system schemas no table or column grant other than
//      SELECT to the role or to PUBLIC (no write, TRUNCATE, REFERENCES, TRIGGER, lease or posting
//      capability), and EXECUTE on no function            otherwise → incomplete (role-unverified)
//   3  schema_migrations = exactly 0001–0012, in order, with their pinned checksums
//                                                                       otherwise → incomplete
//   4  row counts of every table read below, BEFORE any row is loaded; above a cap → incomplete
//   5  keyset pages (ORDER BY key LIMIT pageSize) of currencies, accounts, transactions, entries
//      and the referenced rounds, all inside the same snapshot: a page never crosses snapshots,
//      so paging by key is exact here (it would NOT be across snapshots: seq is not commit order)
//   6  the lease row, and counts of references to unknown players (bounded aggregates)
//   7  verify again: still read-only, still no transaction id (nothing was written)
//   ROLLBACK — always; never COMMIT
//   then the connection is released, and only then reconcileDataset() runs (the snapshot is not
//   held open during the in-memory work).
//
// Every statement is a SELECT (or BEGIN / ROLLBACK), bounded by LIMIT or an aggregate, takes no row
// lock, and is preceded by a deadline check. Loaded rows are compared with the counts of the same
// snapshot; any difference, a page above its LIMIT or a key that does not increase stops the run.
//
// Statuses. consistent / discrepancies: a complete, verified snapshot was examined (no finding /
// findings). incomplete: a known limit or validation stopped the run (capacity, deadline, schema,
// isolation, role, privilege, page bound or order, count mismatch, a write detected). unavailable: the
// connection, the transaction or a query failed. In both of the last two, whatever was read is
// discarded: no finding and no consistency is ever reported from a partial read.
//
// The limits are DEVELOPMENT defaults (owner, P8-9c-1), not production performance guarantees.
// A caller may lower them, never raise them. The deadline is checked before every statement, so a
// run can overrun it by at most one statement timeout.

import {
  reconcileDataset,
  type DatasetTotals,
  type DiscrepancySummary,
  type LedgerDataset,
  type RawAccountRow,
  type RawCurrencyRow,
  type RawEntryRow,
  type RawLeaseRow,
  type RawRoundRow,
  type RawTransactionRow,
  type ReconciliationStatus,
} from "../ledger/reconciliation";
import { sqlState } from "./db";

/** The result fields this reader uses (pg's QueryResult satisfies it). */
export interface ReconcilerQueryResult {
  readonly rows: Record<string, unknown>[];
}

/** The connection operations this reader uses (pg's PoolClient satisfies it). */
export interface ReconcilerClient {
  query(text: string, values?: unknown[]): Promise<ReconcilerQueryResult>;
  release(destroy?: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

/** The pool operation this reader uses (pg's Pool satisfies it). */
export interface ReconcilerPool {
  connect(): Promise<ReconcilerClient>;
}

export interface ReconcilerLimits {
  /** Most ledger transactions one run examines (development default 20,000). */
  readonly maxTransactions: number;
  /** Rows per page (default 500). */
  readonly pageSize: number;
  /** Whole-run deadline in ms (default 30,000). */
  readonly deadlineMs: number;
  /** Server-side statement timeout in ms (default 5,000). */
  readonly statementTimeoutMs: number;
  /** Server-side lock wait timeout in ms (default 1,000). */
  readonly lockTimeoutMs: number;
}

/** The provisional DEVELOPMENT limits; also the maximum of each (a caller may only lower them). */
export const RECONCILER_LIMITS: Readonly<ReconcilerLimits> = Object.freeze({
  maxTransactions: 20_000,
  pageSize: 500,
  deadlineMs: 30_000,
  statementTimeoutMs: 5_000,
  lockTimeoutMs: 1_000,
});

/** Most currencies (each brings three system accounts). */
export const MAX_CURRENCIES = 16;
/** Most legs per transaction a run accepts on average (the posting rules use at most 3). */
export const MAX_LEGS_PER_TRANSACTION = 4;
/** Most authority lease rows (one per game). */
export const MAX_LEASES = 16;

/** The schema a run accepts: migrate()'s normalized SHA-256 of each applied migration. */
export const EXPECTED_MIGRATIONS: Readonly<Record<string, string>> = Object.freeze({
  "0001_p8_7_rounds_lease": "a5486aeb783bb34c9ac0c3a798ee70596f83404216462a3b8e5d76472a19bc5b",
  "0002_p8_7_lease_observation": "59ecefee724e6bec7789171de22bc829cbe089634b5bfdba0d9a868ad31a248d",
  "0003_p8_7_roles": "bdef51ae9f408149a1205661867e74ff170d5306041486af1ffe5294bd4c66d9",
  "0004_p8_7_single_trip": "1650581e1a5f8d00c6c43c7c29e86c584e4e1912871343db70b959682290eee9",
  "0005_p8_8_identity": "5dac575c360158ca34795bb77770b9ebeb269f27329d9fe0ec5ce88c17b2312c",
  "0006_p8_9b_ledger": "0626c1ef4cee78152a36ce9aa8e73424e0df54a7ae3253ae08484a747f9444ba",
  // P8-9d-3: UNIQUE (game, epoch) on authority_lease (epoch becomes a row-lock key column).
  "0007_p8_9d_fencing": "b7565e4669c06679440f122d829b270d72939ca4c867dacdec1d5221751321db",
  // P8-9d-4 (OD-H2): lease transition guard, deferred acquisition-audit check, partial audit index.
  "0008_p8_9d_lease_integrity": "9d93dc877ebc4bcc10b9b72154375e605b0cca5a04474f6ef99e11c98d036efc",
  // P8-9 Security & Roles: aquadive_identity and aquadive_auditor (grants only).
  "0009_p8_9_security_roles": "25c7455c6436d9b587107d1697d407c5d0fa1a3828f3eef243f9b41855111736",
  // P8-9 (revoke): the runtime role's 0005 identity privileges, now the identity role's.
  "0010_p8_9_identity_revoke": "985d5c49e4956db12a56de22b15b6093be08a4f1df314b84e9b2db4c513ce580",
  // P8-9 Holder-Binding: the lease bound to the holder's login, aquadive_app_b, audit db_login.
  "0011_p8_9_holder_binding": "1ee767f48932fac6aa908f099ac214f0e75b46f3310184b1f1720be859c503e0",
  // P8-9 Economy: the currency AQC, replenishment keys, the grant rules.
  "0012_p8_9_economy": "16a9dce1c62a74d79ae97f1dc46269c323e6b8d0ca5a77358f9db60d4d0dfaf0",
  // P8-9 Correction B-1: the verification records, aquadive_verifier and aquadive_recovery.
  "0013_p8_9_verification_records":
    "61dac371f134a62edd48cc7897c787b9d26d1f0aafde5f709ec960a5982cb82e",
  // P8-9 D-6: the guards of round openings and stakes.
  "0014_p8_9_round_admission": "4cc7d3829ccf171e8d2f98639e65ec99251a020796dde9e01e8cbdcb92789a85",
});

/** The only role a run accepts (migration 0009; roles.ts ROLES.auditor). */
export const AUDITOR_ROLE = "aquadive_auditor";

export type CountedTable =
  "currencies" | "accounts" | "transactions" | "entries" | "rounds" | "leases";

export type IncompleteReason =
  | "capacity"
  | "deadline"
  | "schema-mismatch"
  | "isolation-unverified"
  | "role-unverified"
  | "insufficient-privilege"
  | "page-bound"
  | "page-order"
  | "snapshot-count-mismatch"
  | "write-detected"
  // ledger-verifier.ts: a transaction that was writing to the ledger did not end in time.
  | "writers-unsettled";

export type UnavailableReason = "connect" | "begin" | "query" | "connection-lost" | "rollback";

/** What the run observed about its own transaction (no ledger content). */
export interface ReconcilerEvidence {
  /** transaction_isolation as the server reported it. */
  readonly isolation: string | null;
  /** transaction_read_only = on, at the start and again at the end. */
  readonly readOnly: boolean | null;
  /** The database role the run used (current_user; R-A: aquadive_auditor). */
  readonly role: string | null;
  /** True once the role check (step 2b) passed; false when it failed; null when not reached. */
  readonly roleVerified: boolean | null;
  /** The server process of the run (for tests and operators). */
  readonly backendPid: string | null;
  /** True when no transaction id was assigned by the end: nothing was written. */
  readonly noTransactionId: boolean | null;
  /** True when the run ended its transaction with ROLLBACK. */
  readonly rolledBack: boolean;
  readonly statements: number;
  readonly pages: number;
  readonly elapsedMs: number;
}

export interface LedgerReconciliationResult {
  readonly status: ReconciliationStatus;
  /** Why the run is incomplete or unavailable; null otherwise. */
  readonly reason: IncompleteReason | UnavailableReason | null;
  /** The SQLSTATE behind an incomplete or unavailable run, when there was one. */
  readonly sqlState: string | null;
  /** Empty unless status = discrepancies. */
  readonly discrepancies: readonly DiscrepancySummary[];
  /** The snapshot's row counts, once they were read. */
  readonly counted: Readonly<Record<CountedTable, bigint>> | null;
  /** Present for consistent and discrepancies only. */
  readonly totals: DatasetTotals | null;
  readonly evidence: ReconcilerEvidence;
}

/** A page just loaded (test hook: lets a test act between pages of one snapshot). */
export interface ReconcilerPageEvent {
  readonly table: string;
  readonly page: number;
  readonly backendPid: string | null;
}

export interface ReconcilerOptions {
  readonly limits?: Partial<ReconcilerLimits>;
  /** Clock in ms (tests). */
  readonly now?: () => number;
  /** TEST ONLY: awaited after every page. Never set by production code. */
  readonly onPage?: (event: ReconcilerPageEvent) => void | Promise<void>;
}

const BEGIN = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
const SETTINGS = `SELECT set_config('statement_timeout', $1, true) AS statement_timeout,
       set_config('lock_timeout', $2, true) AS lock_timeout,
       set_config('idle_in_transaction_session_timeout', $3, true) AS idle_timeout`;
const VERIFY = `SELECT current_setting('transaction_isolation') AS isolation,
       current_setting('transaction_read_only') AS read_only,
       (SELECT setting FROM pg_settings WHERE name = 'statement_timeout') AS statement_timeout,
       (SELECT setting FROM pg_settings WHERE name = 'lock_timeout') AS lock_timeout,
       current_user::text AS role, pg_backend_pid()::text AS pid,
       pg_current_xact_id_if_assigned() IS NULL AS no_xid`;
// Step 2b (D-5). One row (pg_roles of current_user). The privilege conditions are an allowlist:
// an ACL entry for the role or PUBLIC whose privilege is not SELECT counts, whatever it is. The
// system schemas are left out (PostgreSQL itself grants PUBLIC more than SELECT on a system view,
// pg_settings). Ownership: pg_shdepend records it for every object of every database.
const ROLE = `SELECT session_user::text AS session_role, current_user::text AS current_role,
       r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS elevated,
       r.rolinherit AS inherits,
       (SELECT count(*) FROM pg_auth_members m
         WHERE m.member = r.oid OR m.roleid = r.oid)::text AS memberships,
       (SELECT count(*) FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass
           AND d.refobjid = r.oid AND d.deptype = 'o')::text AS owned,
       (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid)::text AS owned_relations,
       has_database_privilege(current_database(), 'CREATE')
         OR has_database_privilege(current_database(), 'TEMPORARY') AS database_create,
       (SELECT count(*) FROM pg_namespace n WHERE has_schema_privilege(n.oid, 'CREATE'))::text
         AS schema_create,
       (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND a.grantee IN (r.oid, 0::oid) AND a.privilege_type <> 'SELECT')::text
         AS relation_grants,
       (SELECT count(*) FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(t.attacl) a
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND a.grantee IN (r.oid, 0::oid) AND a.privilege_type <> 'SELECT')::text
         AS column_grants,
       (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_function_privilege(p.oid, 'EXECUTE'))::text AS functions
  FROM pg_roles r WHERE r.rolname = current_user`;
const SCHEMA = "SELECT version, sha256 FROM schema_migrations ORDER BY version LIMIT 64";
const COUNTS = `SELECT (SELECT count(*) FROM ledger_currencies)::text AS currencies,
       (SELECT count(*) FROM ledger_accounts)::text AS accounts,
       (SELECT count(*) FROM ledger_transactions)::text AS transactions,
       (SELECT count(*) FROM ledger_entries)::text AS entries,
       (SELECT count(DISTINCT round_number) FROM ledger_transactions)::text AS rounds,
       (SELECT count(*) FROM authority_lease)::text AS leases`;
// Keyset pages: the WHERE predicate and the ORDER BY name the same SOURCE columns, qualified with
// the table name. An unqualified ORDER BY name that is also an output alias (`id::text AS id`)
// sorts the TEXT output column ("10" < "9"), while WHERE always compares the bigint source column:
// pages then come back out of numeric order (P8-9c-1 FIX1; PostgreSQL run c1-q1).
export const CURRENCIES = `SELECT code, minor_exponent::text AS minor_exponent, is_play_money
  FROM ledger_currencies
 WHERE $1::text IS NULL OR ledger_currencies.code COLLATE "C" > $1::text
 ORDER BY ledger_currencies.code COLLATE "C" LIMIT $2::integer`;
export const ACCOUNTS = `SELECT id::text AS id, owner_kind, player_id::text AS player_id, currency,
       balance_minor::text AS balance_minor, ledger_seq::text AS ledger_seq
  FROM ledger_accounts
 WHERE $1::bigint IS NULL OR ledger_accounts.id > $1::bigint
 ORDER BY ledger_accounts.id LIMIT $2::integer`;
export const TRANSACTION_COLUMNS = `seq::text AS seq, idempotency_key AS key, digest, kind,
       player_id::text AS player_id, currency, bet_id::text AS bet_id,
       round_number::text AS round_number, authority_epoch::text AS authority_epoch,
       amount_minor::text AS amount_minor, stake_minor::text AS stake_minor,
       entry_count::text AS entry_count,
       (extract(epoch FROM created_at) * 1000000)::bigint::text AS created_us`;
const TRANSACTIONS = `SELECT ${TRANSACTION_COLUMNS}
  FROM ledger_transactions
 WHERE $1::bigint IS NULL OR ledger_transactions.seq > $1::bigint
 ORDER BY ledger_transactions.seq LIMIT $2::integer`;
const ENTRIES = `SELECT tx_seq::text AS tx_seq, leg::text AS leg, account_id::text AS account_id,
       currency, amount_minor::text AS amount_minor
  FROM ledger_entries
 WHERE $1::bigint IS NULL
    OR (ledger_entries.tx_seq, ledger_entries.account_id) > ($1::bigint, $2::bigint)
 ORDER BY ledger_entries.tx_seq, ledger_entries.account_id LIMIT $3::integer`;
export const ROUNDS = `SELECT round_number::text AS round_number, authority_epoch::text AS authority_epoch
  FROM rounds WHERE rounds.round_number = ANY($1::bigint[]) ORDER BY rounds.round_number`;
export const LEASE = `SELECT epoch::text AS epoch FROM authority_lease WHERE game = 'aquadive' LIMIT 2`;
const UNKNOWN_PLAYERS = `SELECT
  (SELECT count(*) FROM ledger_accounts a WHERE a.player_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM players p WHERE p.id = a.player_id))::text AS accounts,
  (SELECT count(*) FROM ledger_transactions t
    WHERE NOT EXISTS (SELECT 1 FROM players p WHERE p.id = t.player_id))::text AS transactions,
  ARRAY(SELECT t.seq::text FROM ledger_transactions t
         WHERE NOT EXISTS (SELECT 1 FROM players p WHERE p.id = t.player_id)
         ORDER BY t.seq LIMIT 20) AS samples`;

/** Every statement text the reader can send (tests check them all). */
export const RECONCILER_STATEMENTS: readonly string[] = Object.freeze([
  BEGIN,
  SETTINGS,
  VERIFY,
  ROLE,
  SCHEMA,
  COUNTS,
  CURRENCIES,
  ACCOUNTS,
  TRANSACTIONS,
  ENTRIES,
  ROUNDS,
  LEASE,
  UNKNOWN_PLAYERS,
  "ROLLBACK",
]);

const COUNT_TEXT = /^[0-9]{1,19}$/;
const INT64_TEXT = /^-?[0-9]{1,19}$/;

/**
 * The role check's verdict (step 2b, D-5): true only for exactly aquadive_auditor, as a session and
 * current role, with every condition met. Anything missing, malformed or different is false.
 */
export function roleVerified(row: Record<string, unknown> | undefined): boolean {
  if (row === undefined) return false;
  return (
    row.session_role === AUDITOR_ROLE &&
    row.current_role === AUDITOR_ROLE &&
    row.elevated === false &&
    row.inherits === false &&
    row.database_create === false &&
    ["memberships", "owned", "owned_relations", "schema_create", "relation_grants"].every(
      (k) => row[k] === "0",
    ) &&
    row.column_grants === "0" &&
    row.functions === "0"
  );
}

/** Validates and completes caller limits (RangeError: above the default, or not a positive int). */
export function reconcilerLimits(limits: Partial<ReconcilerLimits> = {}): ReconcilerLimits {
  const out = { ...RECONCILER_LIMITS };
  for (const name of Object.keys(RECONCILER_LIMITS) as (keyof ReconcilerLimits)[]) {
    const v = limits[name];
    if (v === undefined) continue;
    if (!Number.isSafeInteger(v) || v < 1 || v > RECONCILER_LIMITS[name]) {
      throw new RangeError(`${name} must be an integer in [1, ${RECONCILER_LIMITS[name]}]`);
    }
    out[name] = v;
  }
  return Object.freeze(out);
}

/** The cap of each counted table for given limits. */
export function capsOf(limits: ReconcilerLimits): Readonly<Record<CountedTable, bigint>> {
  const tx = BigInt(limits.maxTransactions);
  return Object.freeze({
    currencies: BigInt(MAX_CURRENCIES),
    accounts: tx + 3n * BigInt(MAX_CURRENCIES),
    transactions: tx,
    entries: tx * BigInt(MAX_LEGS_PER_TRANSACTION),
    rounds: tx,
    leases: BigInt(MAX_LEASES),
  });
}

/** How a failed statement stops a run. */
export function classifyReadError(error: unknown): {
  status: "incomplete" | "unavailable";
  reason: IncompleteReason | UnavailableReason;
} {
  const code = sqlState(error);
  if (code === "42501") return { status: "incomplete", reason: "insufficient-privilege" };
  if (code === "42P01" || code === "42703" || code === "42883") {
    return { status: "incomplete", reason: "schema-mismatch" };
  }
  return { status: "unavailable", reason: "query" };
}

/** Thrown inside a snapshot read to end it: nothing that was read counts. */
export class SnapshotStop {
  constructor(
    readonly status: "incomplete" | "unavailable",
    readonly reason: IncompleteReason | UnavailableReason,
    readonly sqlState: string | null = null,
  ) {}
}

export const incomplete = (reason: IncompleteReason) => new SnapshotStop("incomplete", reason);

function cmpKey(a: readonly bigint[], b: readonly bigint[]): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

export function int64Key(v: unknown): bigint {
  if (typeof v !== "string" || !INT64_TEXT.test(v)) throw incomplete("page-order");
  return BigInt(v);
}

/** The statements of one verified snapshot. */
export interface SnapshotReader {
  query(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
  /** Reports a loaded page (evidence and the test hook). */
  page(table: string): Promise<void>;
}

export interface SnapshotRead<T> {
  /** null exactly when `stop` is not. */
  readonly value: T | null;
  readonly stop: SnapshotStop | null;
  readonly evidence: () => ReconcilerEvidence;
}

/**
 * Runs `read` in one verified transaction (steps 1 to 3 before it, step 7 after it, then ROLLBACK)
 * and releases the connection. Never throws: every failure is a `stop`.
 */
export async function readVerifiedSnapshot<T>(
  pool: ReconcilerPool,
  limits: ReconcilerLimits,
  options: Pick<ReconcilerOptions, "now" | "onPage">,
  read: (reader: SnapshotReader) => Promise<T>,
): Promise<SnapshotRead<T>> {
  const now = options.now ?? Date.now;
  const started = now();
  const deadline = started + limits.deadlineMs;
  const ev = {
    isolation: null as string | null,
    readOnly: null as boolean | null,
    role: null as string | null,
    roleVerified: null as boolean | null,
    backendPid: null as string | null,
    noTransactionId: null as boolean | null,
    rolledBack: false,
    statements: 0,
    pages: 0,
  };
  const evidence = (): ReconcilerEvidence => Object.freeze({ ...ev, elapsedMs: now() - started });

  let client: ReconcilerClient;
  try {
    client = await pool.connect();
  } catch (error) {
    const stop = new SnapshotStop("unavailable", "connect", sqlState(error));
    return { value: null, stop, evidence };
  }
  let lost = false;
  const onError = () => {
    lost = true;
  };
  client.on("error", onError);

  let began = false;
  let stop: SnapshotStop | null = null;
  let value: T | null = null;
  try {
    const q = async (sql: string, values: unknown[] = []) => {
      if (lost) throw new SnapshotStop("unavailable", "connection-lost");
      if (now() > deadline) throw incomplete("deadline");
      ev.statements += 1;
      let rows: Record<string, unknown>[];
      try {
        rows = (await client.query(sql, values)).rows;
      } catch (error) {
        const c = classifyReadError(error);
        throw new SnapshotStop(c.status, c.reason, sqlState(error));
      }
      if (lost) throw new SnapshotStop("unavailable", "connection-lost");
      if (!Array.isArray(rows)) throw new SnapshotStop("unavailable", "query");
      return rows;
    };
    const page = async (table: string) => {
      ev.pages += 1;
      if (options.onPage !== undefined) {
        await options.onPage({ table, page: ev.pages, backendPid: ev.backendPid });
      }
    };

    ev.statements += 1;
    try {
      await client.query(BEGIN);
    } catch (error) {
      throw new SnapshotStop("unavailable", "begin", sqlState(error));
    }
    began = true;

    // 1–2: limits, then verify the transaction itself.
    await q(SETTINGS, [
      `${limits.statementTimeoutMs}`,
      `${limits.lockTimeoutMs}`,
      `${limits.statementTimeoutMs}`,
    ]);
    const [v] = await q(VERIFY);
    ev.isolation = typeof v?.isolation === "string" ? v.isolation : null;
    ev.readOnly = v?.read_only === "on";
    ev.role = typeof v?.role === "string" ? v.role : null;
    ev.backendPid = typeof v?.pid === "string" ? v.pid : null;
    ev.noTransactionId = v?.no_xid === true;
    if (
      ev.isolation !== "repeatable read" ||
      !ev.readOnly ||
      v?.statement_timeout !== `${limits.statementTimeoutMs}` ||
      v?.lock_timeout !== `${limits.lockTimeoutMs}` ||
      !ev.noTransactionId
    ) {
      throw incomplete("isolation-unverified");
    }

    // 2b (D-5): the role, before anything is read. A failed check statement is unverified too
    // (only a lost connection or an unavailable server stays unavailable).
    let roleRows: Record<string, unknown>[];
    try {
      roleRows = await q(ROLE);
    } catch (error) {
      if (
        error instanceof SnapshotStop &&
        error.status === "incomplete" &&
        error.reason !== "deadline"
      ) {
        ev.roleVerified = false;
        throw new SnapshotStop("incomplete", "role-unverified", error.sqlState);
      }
      throw error;
    }
    ev.roleVerified = roleRows.length === 1 && roleVerified(roleRows[0]);
    if (!ev.roleVerified) throw incomplete("role-unverified");

    // 3: the exact schema, position by position (SCHEMA orders by version).
    const schema = await q(SCHEMA);
    const expected = Object.entries(EXPECTED_MIGRATIONS);
    if (
      schema.length !== expected.length ||
      !expected.every(
        ([version, sha], i) => schema[i]?.version === version && schema[i]?.sha256 === sha,
      )
    ) {
      throw incomplete("schema-mismatch");
    }

    const result = await read({ query: q, page });

    // 7: nothing was written, and the transaction is still read-only.
    const [end] = await q(VERIFY);
    ev.noTransactionId = end?.no_xid === true;
    ev.readOnly = ev.readOnly && end?.read_only === "on";
    if (!ev.noTransactionId) throw incomplete("write-detected");
    if (!ev.readOnly) throw incomplete("isolation-unverified");

    value = result;
  } catch (error) {
    stop =
      error instanceof SnapshotStop
        ? error
        : new SnapshotStop("unavailable", "query", sqlState(error));
  }

  // End the transaction (ROLLBACK, never COMMIT) and release before any computation.
  let destroy = lost || (stop !== null && stop.status === "unavailable");
  if (began) {
    ev.statements += 1;
    try {
      await client.query("ROLLBACK");
      ev.rolledBack = true;
    } catch (error) {
      destroy = true;
      stop ??= new SnapshotStop("unavailable", "rollback", sqlState(error));
    }
  }
  if (lost) {
    destroy = true;
    stop ??= new SnapshotStop("unavailable", "connection-lost");
  }
  client.off("error", onError);
  client.release(destroy);

  if (stop !== null) return { value: null, stop, evidence };
  return { value, stop: null, evidence };
}

/** Loads every row of one keyset query, in pages; a page above its bound or out of order stops. */
export async function loadPages(
  { query, page }: SnapshotReader,
  table: string,
  size: number,
  sql: string,
  args: (last: Record<string, unknown> | null) => unknown[],
  key: (row: Record<string, unknown>) => readonly bigint[] | string,
  /** The number of rows there are, if it was counted in the same snapshot. */
  counted: bigint | null = null,
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let last: Record<string, unknown> | null = null;
  let lastKey: readonly bigint[] | string | null = null;
  for (;;) {
    const rows = await query(sql, [...args(last), size]);
    if (rows.length > size) throw incomplete("page-bound");
    for (const row of rows) {
      const k = key(row);
      if (lastKey !== null) {
        const increasing =
          typeof k === "string"
            ? typeof lastKey === "string" && k > lastKey
            : typeof lastKey !== "string" && cmpKey(k, lastKey) > 0;
        if (!increasing) throw incomplete("page-order");
      }
      lastKey = k;
      all.push(row);
    }
    if (counted !== null && BigInt(all.length) > counted) {
      throw incomplete("snapshot-count-mismatch");
    }
    await page(table);
    if (rows.length < size) break;
    last = rows[rows.length - 1]!;
  }
  if (counted !== null && BigInt(all.length) !== counted) {
    throw incomplete("snapshot-count-mismatch");
  }
  return all;
}

/** The bounded, read-only reconciliation reader (see the file comment). Constructed nowhere yet. */
export class LedgerReconciler {
  readonly limits: ReconcilerLimits;
  private readonly now: () => number;
  private readonly onPage: ReconcilerOptions["onPage"];

  constructor(
    private readonly pool: ReconcilerPool,
    options: ReconcilerOptions = {},
  ) {
    this.limits = reconcilerLimits(options.limits);
    this.now = options.now ?? Date.now;
    this.onPage = options.onPage;
  }

  /** One complete run. Never throws: every failure is an incomplete or unavailable result. */
  async run(): Promise<LedgerReconciliationResult> {
    const limits = this.limits;
    const caps = capsOf(limits);
    let counted: Record<CountedTable, bigint> | null = null;
    const options = {
      now: this.now,
      ...(this.onPage === undefined ? {} : { onPage: this.onPage }),
    };
    const read = await readVerifiedSnapshot(
      this.pool,
      limits,
      options,
      async (reader): Promise<LedgerDataset> => {
        // 4: counts before any row is loaded.
        const [c] = await reader.query(COUNTS);
        const tables: CountedTable[] = [
          "currencies",
          "accounts",
          "transactions",
          "entries",
          "rounds",
          "leases",
        ];
        const parsed = {} as Record<CountedTable, bigint>;
        for (const t of tables) {
          const value = c?.[t];
          if (typeof value !== "string" || !COUNT_TEXT.test(value)) {
            throw new SnapshotStop("unavailable", "query");
          }
          parsed[t] = BigInt(value);
        }
        counted = parsed;
        if (tables.some((t) => parsed[t] > caps[t])) throw incomplete("capacity");

        // 5: keyset pages inside the one snapshot.
        const size = limits.pageSize;
        const load = (
          table: CountedTable,
          sql: string,
          args: (last: Record<string, unknown> | null) => unknown[],
          key: (row: Record<string, unknown>) => readonly bigint[] | string,
        ) => loadPages(reader, table, size, sql, args, key, parsed[table]);
        const codeKey = (r: Record<string, unknown>) => {
          if (typeof r.code !== "string") throw incomplete("page-order");
          return r.code;
        };
        const currencies = await load(
          "currencies",
          CURRENCIES,
          (last) => [last === null ? null : codeKey(last)],
          codeKey,
        );
        const accounts = await load(
          "accounts",
          ACCOUNTS,
          (last) => [last === null ? null : last.id],
          (r) => [int64Key(r.id)],
        );
        const transactions = await load(
          "transactions",
          TRANSACTIONS,
          (last) => [last === null ? null : last.seq],
          (r) => [int64Key(r.seq)],
        );
        const entries = await load(
          "entries",
          ENTRIES,
          (last) => (last === null ? [null, null] : [last.tx_seq, last.account_id]),
          (r) => [int64Key(r.tx_seq), int64Key(r.account_id)],
        );

        // The referenced rounds, by id, in pages of at most pageSize ids.
        const referenced = new Set<string>();
        for (const t of transactions) {
          if (typeof t.round_number === "string" && INT64_TEXT.test(t.round_number)) {
            referenced.add(t.round_number);
          }
        }
        if (BigInt(referenced.size) !== parsed.rounds) throw incomplete("snapshot-count-mismatch");
        const ids = [...referenced];
        const rounds: Record<string, unknown>[] = [];
        for (let i = 0; i < ids.length; i += size) {
          const chunk = ids.slice(i, i + size);
          const rows = await reader.query(ROUNDS, [chunk]);
          if (rows.length > chunk.length) throw incomplete("page-bound");
          rounds.push(...rows);
          await reader.page("rounds");
        }

        // 6: the lease and the unknown-player references.
        // Not exactly one row is a discrepancy (reconcileDataset: authority-lease-invalid).
        const leases = await reader.query(LEASE);
        const [u] = await reader.query(UNKNOWN_PLAYERS);
        const unknownAccounts = u?.accounts;
        const unknownTransactions = u?.transactions;
        if (
          typeof unknownAccounts !== "string" ||
          !COUNT_TEXT.test(unknownAccounts) ||
          typeof unknownTransactions !== "string" ||
          !COUNT_TEXT.test(unknownTransactions) ||
          !Array.isArray(u?.samples) ||
          (u.samples as unknown[]).length > 20
        ) {
          throw new SnapshotStop("unavailable", "query");
        }

        return {
          currencies: currencies as unknown as RawCurrencyRow[],
          accounts: accounts as unknown as RawAccountRow[],
          transactions: transactions as unknown as RawTransactionRow[],
          entries: entries as unknown as RawEntryRow[],
          rounds: rounds as unknown as RawRoundRow[],
          leases: leases as unknown as RawLeaseRow[],
          unknownPlayers: {
            accounts: BigInt(unknownAccounts),
            transactions: BigInt(unknownTransactions),
            transactionSamples: u!.samples as unknown[],
          },
        };
      },
    );
    const { stop, value: dataset } = read;
    if (stop !== null || dataset === null) {
      return Object.freeze({
        status: stop?.status ?? "unavailable",
        reason: stop?.reason ?? "query",
        sqlState: stop?.sqlState ?? null,
        discrepancies: Object.freeze([]),
        counted:
          counted === null ? null : Object.freeze({ ...(counted as Record<CountedTable, bigint>) }),
        totals: null,
        evidence: read.evidence(),
      });
    }
    const result = reconcileDataset(dataset);
    return Object.freeze({
      status: result.status,
      reason: null,
      sqlState: null,
      discrepancies: result.discrepancies,
      counted: Object.freeze({ ...counted! }),
      totals: result.totals,
      evidence: read.evidence(),
    });
  }
}
