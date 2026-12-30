// The exact database privilege policy (P8-9 O-6; owner decisions O6-2, O6-3). PLAY MONEY ONLY;
// LOCAL DEVELOPMENT ONLY.
//
// What the eight roles, PUBLIC and every other role may hold in the application database, and the
// integrity of the objects the fence relies on. The expected side is written down HERE, from the
// migrations 0001 … 0014 and the role bootstrap (roles.ts); it is never read from a
// database. test/persistence/privilege-policy.test.ts derives it a second time from the migration
// files. Each Authority slot is compared with its own list, so a change made to BOTH slots differs
// from the policy just as a change to one of them does.
//
// Every query returns one text column, `entry`: one canonical line per fact. The lines must equal
// the expected ones exactly, each as often: a missing, additional or repeated line is a finding. A
// result that is malformed, or empty where facts are expected, is a finding too (`catalog`).
//
//   session      session_user = current_user = the runtime's role; session_replication_role
//   roles        attributes, membership in either direction and ownership (whole cluster)
//   access       owner and every grant of the database, its schemas, tables, sequences, columns and
//                functions, for every grantee; in the system schemas, the grants made to the eight roles
//   triggers     definition, function, arguments and enabled state of every application trigger
//   functions    body (SHA-256), language, result, security mode and settings of every function
//   constraints  every primary key, UNIQUE, foreign key and CHECK: definition, validation, state of
//                its index; no row security, no rewrite rule
//   indexes      every index: uniqueness, state, columns and order, condition
//   columns      every column: type, NOT NULL, identity, generation, default, collation
//   storage      every table and sequence: logged or not, access method, tablespace; how the
//                sequences count
//   settings     settings stored for the eight roles or this database; parameter grants to them
//   isolation    `verifyDatabaseIsolation`, for each of the eight roles
//   advisory     `verifyAdvisoryPrivileges`, for the connected role
//   migrations   schema_migrations equals the server's files
//
// Response (owner decision O6-5). `stop`: ownership, fencing, transactions or durability can no
// longer be trusted. `drain`: they still can. Anything not known to be harmless is `stop`.
//
// NOT visible to a runtime login, or not compared: passwords, pg_hba.conf, connection limits and
// password expiry; the server configuration, except the effective session_replication_role; grants
// to PUBLIC on system objects other than the advisory-lock functions; objects of other databases;
// default privileges, types, languages, foreign data and large objects; the current value of a sequence,
// the order of columns, statistics targets and storage parameters (fillfactor, autovacuum).
//
// One snapshot, but not one state for everything (A10, server/README.md §40.2, §41.3). All queries run in
// one REPEATABLE READ transaction, but some catalog FUNCTIONS look at the current catalog instead. The
// constraints, indexes, columns and storage are read from the catalog ROWS of the snapshot:
// pg_get_constraintdef reads its row there, pg_get_indexdef does not and is not used. Still current are
// pg_get_triggerdef, the names of columns inside a printed expression, and has_function_privilege in
// `verifyAdvisoryPrivileges` (pg_has_role in the isolation query too). Two wrong states could therefore
// combine into a pass if a change is committed during the check (reproduced on PostgreSQL 16).
// `checkPrivilegePolicy` alone does not notice that. Its caller must: CATALOG_STAMP_SQL is the first query
// of the snapshot and is read again, in a new transaction, after the last one; only equal stamps make the
// answers those of one state (privilege-monitor.ts).
//
// PostgreSQL 16. The printed definitions and catalog columns are those of version 16, proved only by the
// PostgreSQL tests. Another major version may print them differently or add rows (18 lists every NOT NULL
// in pg_constraint; before 15 there is no indnullsnotdistinct). It is then refused, never accepted:
// review this file before an upgrade. A new migration needs its change here too.

import type { MigrationFile } from "./migrate";
import {
  ADVISORY_ALLOWED,
  AdvisoryPrivilegeError,
  type AdvisoryPrivilegeFailure,
  DatabaseIsolationError,
  IDENTITY_CONTRACT,
  MIGRATOR_OWNS,
  PUBLIC_CONNECT,
  REACHES_DATABASE,
  ROLE_LIST,
  ROLE_SETTINGS,
  ROLES,
  verifyAdvisoryPrivileges,
  verifyDatabaseIsolation,
  type CatalogQueryable,
  type RoleKey,
} from "./roles";

export type DriftResponse = "stop" | "drain";

/** The fixed, value-free reasons, with the response each one requires. */
export const PRIVILEGE_REASONS = Object.freeze({
  /** The catalog's answer is malformed, incomplete or ambiguous. */
  catalog: "stop",
  session: "stop",
  "role-elevated": "stop",
  "role-membership": "stop",
  ownership: "stop",
  "privilege-excess": "stop",
  "trigger-integrity": "stop",
  "function-integrity": "stop",
  "constraint-integrity": "stop",
  "column-integrity": "stop",
  "storage-integrity": "stop",
  "replication-role": "stop",
  "parameter-grant": "stop",
  "unsafe-setting": "stop",
  "role-attributes": "drain",
  "privilege-missing": "drain",
  "read-excess": "drain",
  advisory: "drain",
  isolation: "drain",
  settings: "drain",
  migrations: "drain",
} as const satisfies Record<string, DriftResponse>);

export type PrivilegeReason = keyof typeof PRIVILEGE_REASONS;

/** One deviation: a fixed reason and the kind of role concerned. Never a name from the catalog. */
export interface PrivilegeFinding {
  readonly reason: PrivilegeReason;
  readonly role: RoleKey | "public" | "other" | null;
}

/** Whose connection is checked, and the migrations the database must have. */
export interface PolicyRuntime {
  readonly role: "app" | "appB" | "identity" | "verifier" | "recovery";
  readonly migrations: readonly Pick<MigrationFile, "version" | "sha256">[];
}

// ── The expected policy ───────────────────────────────────────────────────────────────────────────

const TABLES = [
  "authority_lease",
  "seed_chains",
  "rounds",
  "round_reveals",
  "audit_log",
  "schema_migrations",
  "players",
  "sessions",
  "ws_tickets",
  "ledger_currencies",
  "ledger_accounts",
  "ledger_transactions",
  "ledger_entries",
  "verification_runs",
  "verification_results",
  "verification_clearances",
];
/** Of the identity columns; only the owner holds a privilege on them. */
const SEQUENCES = [
  "rounds_round_number_seq",
  "audit_log_id_seq",
  "ledger_accounts_id_seq",
  "ledger_transactions_seq_seq",
  "verification_runs_id_seq",
  "verification_results_id_seq",
  "verification_clearances_id_seq",
];

const PINNED = "pg_catalog, pg_temp";
const PINNED_PUBLIC = "pg_catalog, public, pg_temp";
/** name(arguments) → [result, search_path, SHA-256 of the body], as the last migration defines it. */
const FUNCTIONS: Readonly<Record<string, readonly [string, string | null, string]>> = {
  "append_only()": [
    "trigger",
    null,
    "ef14c7df89ea6a8d8f57f9bd1607f7cbec58e67273a24ade2e1175cb38775e6d",
  ],
  "aquadive_assert(boolean, text, text)": [
    "boolean",
    null,
    "30ae60d21f2ad9150b670132451043a3f6a129e87dcac27ad65ff1b3780fc424",
  ],
  "audit_db_login()": [
    "trigger",
    PINNED,
    "df996cf13614ef02377c7581d32c3284c33b89da3b1e22dcf8bd5c7d2f00c4b1",
  ],
  "fence_epoch()": [
    "trigger",
    PINNED,
    "3497037c2a6504896615504cf1efbcba5a5cb9d45c274adfdc2a405c0d239bd6",
  ],
  "grant_holder_fence()": [
    "trigger",
    PINNED,
    "14f96265ca2dfb560826b003e0a0474e1d5427e5f2dcea7784fd9b1800ca6590",
  ],
  "identity_players_guard()": [
    "trigger",
    null,
    "36d5dcccb88b4a9c43bcab175c5607d3b4b35a868117f8def11975ffa45c30db",
  ],
  "identity_sessions_guard()": [
    "trigger",
    null,
    "ccbca162c143553370a75b423f899d5067c66edeb1cd263d848f55d9a871cd63",
  ],
  "identity_tickets_guard()": [
    "trigger",
    null,
    "63ae75899f476003ecdd8654d7d92472777939b775d1eeed55787f12a4c6536b",
  ],
  "lease_acquisition_audited()": [
    "trigger",
    PINNED,
    "a894d12f01627bbb381569b04404158fe9e2ec521ff0dbcb7f2e707a82d3e561",
  ],
  "lease_transition_guard()": [
    "trigger",
    PINNED,
    "2dda112fcc1d4a996e05d7bc019c192c5f1422b9f9e3c78724a5828e4e43564c",
  ],
  "ledger_accounts_commit_check()": [
    "trigger",
    PINNED_PUBLIC,
    "f8ad1de577336d93cf559d7e686fab63bb954f9c4b125ee3b5e80e2d77e227a0",
  ],
  "ledger_accounts_guard()": [
    "trigger",
    PINNED_PUBLIC,
    "464e033225d413aac72ae83c5483589acecd451e966bc7034e8e93f29ab40d8a",
  ],
  "ledger_check_transaction(bigint)": [
    "void",
    PINNED_PUBLIC,
    "f68b693976d1f3b52a3ba39488a292757674839bb7724d210ac44fc014f119be",
  ],
  "ledger_currency_accounts()": [
    "trigger",
    PINNED_PUBLIC,
    "9531875047125a0fca7c36f27b5adcd70e502c12084cf1abaf080325b40f36ff",
  ],
  "ledger_entries_commit_check()": [
    "trigger",
    PINNED_PUBLIC,
    "f8e21803b149de6652721c146ac83ba6cf945f69fcc08c826a229ed94d3b8c3c",
  ],
  "ledger_entries_guard()": [
    "trigger",
    PINNED_PUBLIC,
    "ed3cd90aeac36da8f6736f3a65b1bd1d44ff72f14c6e0b37f1cc2c51e021ab07",
  ],
  "ledger_grant_rules()": [
    "trigger",
    PINNED,
    "55fe0b6d6c89cc3021b3866dcdf99b74ca453aa3e180474285972e9973feef48",
  ],
  "ledger_transactions_commit_check()": [
    "trigger",
    PINNED_PUBLIC,
    "59f0d0a74c0b86e4fd25d776a8727dd275912dac666fe8583bb2c876a5cf199a",
  ],
  "ledger_transactions_guard()": [
    "trigger",
    PINNED_PUBLIC,
    "347c6b3ed6b1f8265f6c76ae172441ae7d3ea8b885cacf0c76af79dbb248a618",
  ],
  "reveal_guard()": [
    "trigger",
    null,
    "d5156994e992c0526c83bc40f15b7be3353642507fe7af288a5d2c1aed165a13",
  ],
  "round_admission_guard()": [
    "trigger",
    PINNED,
    "7bde00fcee1a7c00746bb87fbb9a064e9aecbb43fde19fb14df4458cd68bae4c",
  ],
  "rounds_transition()": [
    "trigger",
    null,
    "19a40e5daa272c4b9a25d4af7a900fd45be03ac614878966bf6fb416fa4705f3",
  ],
  "stake_round_guard()": [
    "trigger",
    PINNED,
    "3d976a031e863fa645700ba11c3da8d5981ed70780cd80f7b275864a796c5b49",
  ],
  "verification_clearance_guard()": [
    "trigger",
    PINNED,
    "69333b698a8a79d4d8d7c1dcf7b038beafcc9bb9546424f862167cebf7b4d7cb",
  ],
  "verification_record_guard()": [
    "trigger",
    PINNED,
    "ca3241c737f6cb43f4a889027ebb4bc768b889d739108d938e256fd0528b4095",
  ],
};

/** `<privilege> <table>(<column>, …)` → `<privilege> column public.<table>.<column>` each. */
const columns = (privilege: string, table: string, names: string) =>
  names.split(" ").map((c) => `${privilege} column public.${table}.${c}`);

/** Migration 0013: written by aquadive_verifier and aquadive_recovery, read by the slots too. */
const RECORDS = ["verification_runs", "verification_results", "verification_clearances"];

/** Migrations 0003, 0004, 0006, 0008 and 0011 to 0014 (0010 revoked 0005's): the same for each slot. */
const SLOT_GRANTS: readonly string[] = [
  "CONNECT database current",
  "USAGE schema public",
  ...[
    "authority_lease",
    "seed_chains",
    "rounds",
    "round_reveals",
    "audit_log",
    "schema_migrations",
    "ledger_currencies",
    "ledger_accounts",
    "ledger_transactions",
    "ledger_entries",
    ...RECORDS,
  ].map((t) => `SELECT table public.${t}`),
  ...["seed_chains", "rounds", "round_reveals", "audit_log"].map((t) => `INSERT table public.${t}`),
  ...columns(
    "UPDATE",
    "authority_lease",
    "holder epoch expires_at acquired_at renewals holder_login",
  ),
  ...columns("UPDATE", "seed_chains", "last_seq retired_at retired_reason write_epoch"),
  ...columns(
    "UPDATE",
    "rounds",
    "state write_epoch opened_tick betting_closes_tick crash_at jackpot chests outcome " +
      "reveal_status ended_tick interrupted_reason updated_at",
  ),
  ...columns("INSERT", "ledger_accounts", "player_id currency"),
  ...columns("UPDATE", "ledger_accounts", "balance_minor ledger_seq"),
  ...columns(
    "INSERT",
    "ledger_transactions",
    "idempotency_key digest kind player_id currency bet_id round_number authority_epoch " +
      "amount_minor stake_minor entry_count",
  ),
  ...columns("INSERT", "ledger_entries", "tx_seq leg account_id currency amount_minor"),
  ...Object.keys(FUNCTIONS)
    .filter((f) => !/^(identity_|verification_|ledger_currency_accounts\()/.test(f))
    .map((f) => `EXECUTE function public.${f}`),
];

/** roles.ts IDENTITY_CONTRACT entries ("SELECT public.players") with the object kind. */
const ofKind = (kind: string, entries: readonly string[]) =>
  entries.map((e) => e.replace(" ", ` ${kind} `));

/** Every direct grant, by grantee. Nothing is granted with grant option. */
const GRANTS: Readonly<Record<string, readonly string[]>> = {
  [ROLES.app]: SLOT_GRANTS,
  [ROLES.appB]: SLOT_GRANTS,
  [ROLES.reader]: [
    "CONNECT database current",
    "USAGE schema public",
    ...["rounds", "round_reveals", "seed_chains"].map((t) => `SELECT table public.${t}`),
  ],
  [ROLES.identity]: [
    "CONNECT database current",
    "USAGE schema public",
    ...ofKind("table", IDENTITY_CONTRACT.tables),
    ...ofKind("column", IDENTITY_CONTRACT.columns),
    ...IDENTITY_CONTRACT.functions.map((f) => `EXECUTE function ${f}`),
  ],
  [ROLES.auditor]: [
    "CONNECT database current",
    "USAGE schema public",
    ...["ledger_currencies", "ledger_accounts", "ledger_transactions", "ledger_entries"].map(
      (t) => `SELECT table public.${t}`,
    ),
    ...columns("SELECT", "rounds", "round_number authority_epoch"),
    ...columns("SELECT", "authority_lease", "game epoch"),
    ...columns("SELECT", "players", "id"),
    ...columns("SELECT", "schema_migrations", "version sha256"),
  ],
  [ROLES.verifier]: [
    "CONNECT database current",
    "USAGE schema public",
    ...RECORDS.map((t) => `SELECT table public.${t}`),
    ...columns("INSERT", "verification_runs", "instance kind authority_epoch"),
    ...columns(
      "INSERT",
      "verification_results",
      "run_id outcome ledger_position transactions chain fingerprint findings reason",
    ),
    ...columns("SELECT", "authority_lease", "game epoch"),
    ...columns("SELECT", "schema_migrations", "version sha256 applied_at"),
    "EXECUTE function public.verification_record_guard()",
  ],
  [ROLES.recovery]: [
    "CONNECT database current",
    "USAGE schema public",
    ...RECORDS.map((t) => `SELECT table public.${t}`),
    ...columns("INSERT", "verification_clearances", "result_id fingerprint clean_run_id approval"),
    ...columns("SELECT", "schema_migrations", "version sha256"),
    "EXECUTE function public.verification_clearance_guard()",
  ],
  // PostgreSQL 15+ gives PUBLIC USAGE on schema public (prepareSchema removes only CREATE).
  PUBLIC: ["USAGE schema public"],
  // The owner's own privileges, and the migration lock.
  [ROLES.migrator]: [
    ...["CREATE", "TEMPORARY", "CONNECT"].map((p) => `${p} database current`),
    ...["CREATE", "USAGE"].map((p) => `${p} schema public`),
    ...TABLES.flatMap((t) =>
      ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"].map(
        (p) => `${p} table public.${t}`,
      ),
    ),
    ...SEQUENCES.flatMap((s) =>
      ["USAGE", "SELECT", "UPDATE"].map((p) => `${p} sequence public.${s}`),
    ),
    ...Object.keys(FUNCTIONS).map((f) => `EXECUTE function public.${f}`),
    `EXECUTE function pg_catalog.${ADVISORY_ALLOWED.signature}`,
  ],
};

const OWNED: readonly string[] = [
  "database current",
  "schema public",
  ...TABLES.map((t) => `table public.${t}`),
  ...SEQUENCES.map((s) => `sequence public.${s}`),
  ...Object.keys(FUNCTIONS).map((f) => `function public.${f}`),
];

const hexArgument = (text: string) => Buffer.from(`${text}\0`, "utf8").toString("hex");
/** One enabled trigger, in pg_get_triggerdef's form. `fn` may name one argument: "f(arg)". */
const trigger = (
  table: string,
  name: string,
  when: string,
  fn: string,
  level: "ROW" | "STATEMENT" = "ROW",
  condition = "",
) => {
  const [, fnName, argument] = /^(\w+)(?:\((\w+)\))?$/.exec(fn)!;
  return (
    `trigger O public.${fnName} ${argument === undefined ? "-" : hexArgument(argument)} ` +
    `CREATE TRIGGER ${name} ${when} ON public.${table} FOR EACH ${level}` +
    (condition === "" ? "" : ` WHEN (${condition})`)
  );
};
const commitTrigger = (
  table: string,
  name: string,
  event: string,
  fn: string,
  condition?: string,
) =>
  trigger(table, name, event, fn, "ROW", condition)
    .replace("CREATE TRIGGER", "CREATE CONSTRAINT TRIGGER")
    .replace(" FOR EACH ROW", " DEFERRABLE INITIALLY DEFERRED FOR EACH ROW");
/** The two triggers that make a table append-only. */
const appendOnly = (table: string) => [
  trigger(table, `${table}_append_only`, "BEFORE DELETE OR UPDATE", "append_only"),
  noTruncate(table),
];
const noTruncate = (table: string) =>
  trigger(table, `${table}_no_truncate`, "BEFORE TRUNCATE", "append_only", "STATEMENT");

const TRIGGERS: readonly string[] = [
  // The epoch fence (F-1, H-2).
  trigger(
    "seed_chains",
    "seed_chains_fence",
    "BEFORE INSERT OR UPDATE",
    "fence_epoch(write_epoch)",
  ),
  trigger("rounds", "rounds_fence", "BEFORE INSERT OR UPDATE", "fence_epoch(write_epoch)"),
  trigger("round_reveals", "round_reveals_fence", "BEFORE INSERT", "fence_epoch(write_epoch)"),
  trigger("audit_log", "audit_log_fence", "BEFORE INSERT", "fence_epoch(write_epoch)"),
  trigger(
    "ledger_transactions",
    "ledger_transactions_fence",
    "BEFORE INSERT",
    "fence_epoch(authority_epoch)",
    "ROW",
    "(new.authority_epoch IS NOT NULL)",
  ),
  trigger(
    "ledger_transactions",
    "ledger_transactions_grant_fence",
    "BEFORE INSERT",
    "grant_holder_fence",
    "ROW",
    "(new.kind = 'grant'::text)",
  ),
  // The amounts and the replenishment rules (0012).
  trigger(
    "ledger_transactions",
    "ledger_transactions_grant_rules",
    "BEFORE INSERT",
    "ledger_grant_rules",
    "ROW",
    "(new.kind = 'grant'::text)",
  ),
  // The lease (0008, 0011).
  trigger(
    "authority_lease",
    "authority_lease_transition",
    "AFTER UPDATE",
    "lease_transition_guard",
  ),
  trigger(
    "authority_lease",
    "authority_lease_no_insert_delete",
    "AFTER INSERT OR DELETE",
    "lease_transition_guard",
  ),
  noTruncate("authority_lease"),
  commitTrigger(
    "authority_lease",
    "authority_lease_acquisition_audit",
    "AFTER UPDATE",
    "lease_acquisition_audited",
    "(old.epoch IS DISTINCT FROM new.epoch)",
  ),
  trigger("audit_log", "audit_log_db_login", "BEFORE INSERT", "audit_db_login"),
  // Rounds, reveals and the audit log.
  trigger("rounds", "rounds_transition", "BEFORE UPDATE", "rounds_transition"),
  // The admission of rounds and stakes (0014).
  trigger("rounds", "rounds_insert_guard", "BEFORE INSERT", "round_admission_guard"),
  trigger(
    "rounds",
    "rounds_opening_guard",
    "BEFORE UPDATE",
    "round_admission_guard",
    "ROW",
    "((old.state = 'admitted'::text) AND (new.state = 'betting'::text))",
  ),
  ...[
    ["ledger_transactions_stake_admission", "round_admission_guard"] as const,
    ["ledger_transactions_stake_round", "stake_round_guard"] as const,
  ].map(([name, fn]) =>
    trigger("ledger_transactions", name, "BEFORE INSERT", fn, "ROW", "(new.kind = 'stake'::text)"),
  ),
  trigger("round_reveals", "round_reveals_guard", "BEFORE INSERT", "reveal_guard"),
  ...["round_reveals", "audit_log"].flatMap(appendOnly),
  // Identity.
  trigger("players", "players_guard", "BEFORE INSERT OR UPDATE", "identity_players_guard"),
  trigger("sessions", "sessions_guard", "BEFORE INSERT OR UPDATE", "identity_sessions_guard"),
  trigger("ws_tickets", "ws_tickets_guard", "BEFORE INSERT OR UPDATE", "identity_tickets_guard"),
  // The ledger.
  ...["ledger_currencies", "ledger_transactions", "ledger_entries"].flatMap(appendOnly),
  trigger("ledger_accounts", "ledger_accounts_no_delete", "BEFORE DELETE", "append_only"),
  noTruncate("ledger_accounts"),
  trigger(
    "ledger_currencies",
    "ledger_currencies_accounts",
    "AFTER INSERT",
    "ledger_currency_accounts",
  ),
  trigger(
    "ledger_accounts",
    "ledger_accounts_guard",
    "BEFORE INSERT OR UPDATE",
    "ledger_accounts_guard",
  ),
  trigger(
    "ledger_transactions",
    "ledger_transactions_guard",
    "BEFORE INSERT",
    "ledger_transactions_guard",
  ),
  trigger("ledger_entries", "ledger_entries_guard", "BEFORE INSERT", "ledger_entries_guard"),
  ...["ledger_transactions", "ledger_entries", "ledger_accounts"].map((t) =>
    commitTrigger(t, `${t}_commit_check`, "AFTER INSERT", `${t}_commit_check`),
  ),
  // The verification records (0013).
  ...["verification_runs", "verification_results"].map((t) =>
    trigger(t, `${t}_guard`, "BEFORE INSERT", "verification_record_guard"),
  ),
  trigger(
    "verification_clearances",
    "verification_clearances_guard",
    "BEFORE INSERT",
    "verification_clearance_guard",
  ),
  ...RECORDS.flatMap(appendOnly),
];

/** One item per line. */
const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
const perTable = <T>(
  map: Readonly<Record<string, string>>,
  each: (table: string, line: string) => T,
) => Object.entries(map).flatMap(([table, text]) => lines(text).map((line) => each(table, line)));

/** Every column: `<name> <type>[ null][ identity][ default <expression>]`. NOT NULL unless it says null. */
const COLUMNS: Readonly<Record<string, string>> = {
  authority_lease: `
    game text
    holder text null
    epoch bigint
    expires_at timestamptz
    acquired_at timestamptz null
    renewals bigint default 0
    holder_login text null`,
  seed_chains: `
    chain_id text
    fv smallint
    length bigint
    authority_epoch bigint
    last_seq bigint default 0
    committed_at timestamptz default now()
    retired_at timestamptz null
    retired_reason text null
    write_epoch bigint`,
  rounds: `
    round_number bigint identity
    round_id text
    chain_id text
    chain_round integer
    chain_index bigint
    authority_epoch bigint
    write_epoch bigint
    state text
    admitted_tick bigint
    opened_tick bigint null
    betting_closes_tick bigint null
    crash_at text null
    jackpot text null
    chests text[] null
    outcome text null
    reveal_status text null
    ended_tick bigint null
    interrupted_reason text null
    created_at timestamptz default now()
    updated_at timestamptz default now()`,
  round_reveals: `
    round_number bigint
    chain_id text
    chain_index bigint
    seed text
    previous_link text
    salt text
    record jsonb
    write_epoch bigint
    revealed_at timestamptz default now()`,
  audit_log: `
    id bigint identity
    at timestamptz default now()
    actor text
    write_epoch bigint
    action text
    subject text null
    detail jsonb default '{}'::jsonb
    db_login text null`,
  schema_migrations: `
    version text
    sha256 text
    applied_at timestamptz default now()`,
  players: `
    id uuid
    tenant_id text default 'default'::text
    kind text
    external_ref text null
    alias text null
    status text default 'active'::text
    created_at timestamptz default now()`,
  sessions: `
    id uuid
    player_id uuid
    token_hash bytea
    created_at timestamptz default now()
    last_seen_at timestamptz default now()
    expires_at timestamptz
    revoked_at timestamptz null
    revoked_reason text null`,
  ws_tickets: `
    ticket_hash bytea
    session_id uuid
    created_at timestamptz default now()
    expires_at timestamptz
    used_at timestamptz null`,
  ledger_currencies: `
    code text
    minor_exponent smallint
    is_play_money boolean
    created_at timestamptz default now()`,
  ledger_accounts: `
    id bigint identity
    owner_kind text default 'player'::text
    player_id uuid null
    currency text
    balance_minor bigint null default 0
    ledger_seq bigint null default 0
    created_at timestamptz default now()`,
  ledger_transactions: `
    seq bigint identity
    idempotency_key text
    digest text
    kind text
    player_id uuid
    currency text
    bet_id uuid null
    round_number bigint null
    authority_epoch bigint null
    amount_minor bigint
    stake_minor bigint null
    entry_count smallint
    created_at timestamptz default now()`,
  ledger_entries: `
    tx_seq bigint
    leg smallint
    account_id bigint
    currency text
    amount_minor bigint`,
  verification_runs: `
    id bigint identity
    instance uuid
    kind text
    authority_epoch bigint
    began_at timestamptz
    db_login text`,
  verification_results: `
    id bigint identity
    run_id bigint null
    legacy_record bigint null
    outcome text
    ledger_position bigint null
    transactions bigint null
    chain text null
    fingerprint text null
    findings jsonb null
    reason text null
    recorded_at timestamptz
    db_login text`,
  verification_clearances: `
    id bigint identity
    result_id bigint
    fingerprint text
    clean_run_id bigint
    approval text
    cleared_at timestamptz
    db_login text`,
};
const COLUMN_ENTRIES = perTable(COLUMNS, (table, line) => {
  const [, name, type, nullable, identity, value] =
    /^(\w+) (.+?)( null)?( identity)?(?: default (.+))?$/.exec(line)!;
  return (
    `column ${table}.${name} ${type === "timestamptz" ? "timestamp with time zone" : type} ` +
    `notnull=${nullable === undefined} identity=${identity === undefined ? "-" : "a"} ` +
    `generated=- default=${value ?? "-"}`
  );
});

/**
 * Every constraint, in pg_get_constraintdef's form. Generated names (`…_check4`) follow the order of
 * the migrations. The epoch key makes a takeover wait for every open fenced transaction (0007); the
 * key CHECK (0012) with the UNIQUE key makes a grant and a request credit once; the `…_writer`
 * CHECKs (0013) name who wrote a verification record, as stamped by its guard.
 */
const CONSTRAINTS: Readonly<Record<string, string>> = {
  authority_lease: `
    authority_lease_pkey PRIMARY KEY (game)
    authority_lease_epoch_key UNIQUE (game, epoch)
    authority_lease_epoch_check CHECK ((epoch >= 0))
    authority_lease_game_check CHECK ((game ~ '^[a-z][a-z0-9-]{0,31}$'::text))
    authority_lease_holder_check CHECK (((holder IS NULL) OR (holder ~ '^[A-Za-z0-9._:-]{1,128}$'::text)))
    authority_lease_holder_login_slot CHECK (((holder_login IS NULL) OR (holder_login = ANY (ARRAY['${ROLES.app}'::text, '${ROLES.appB}'::text]))))
    authority_lease_renewals_check CHECK ((renewals >= 0))`,
  seed_chains: `
    seed_chains_pkey PRIMARY KEY (chain_id)
    seed_chains_authority_epoch_check CHECK ((authority_epoch > 0))
    seed_chains_chain_id_check CHECK ((chain_id ~ '^[0-9a-f]{64}$'::text))
    seed_chains_fv_check CHECK ((fv > 0))
    seed_chains_last_seq_check CHECK ((last_seq >= 0))
    seed_chains_length_check CHECK ((length > 0))
    seed_chains_retired_reason_check CHECK (((retired_reason IS NULL) OR (retired_reason ~ '^[a-z][a-z0-9-]{0,63}$'::text)))
    seed_chains_write_epoch_check CHECK ((write_epoch > 0))`,
  rounds: `
    rounds_pkey PRIMARY KEY (round_number)
    rounds_chain_id_chain_index_key UNIQUE (chain_id, chain_index)
    rounds_chain_id_chain_round_key UNIQUE (chain_id, chain_round)
    rounds_round_id_key UNIQUE (round_id)
    rounds_chain_id_fkey FOREIGN KEY (chain_id) REFERENCES public.seed_chains(chain_id)
    rounds_admitted_tick_check CHECK ((admitted_tick >= 0))
    rounds_authority_epoch_check CHECK ((authority_epoch > 0))
    rounds_chain_index_check CHECK ((chain_index > 0))
    rounds_chain_round_check CHECK ((chain_round > 0))
    rounds_check CHECK (((state <> 'ended'::text) OR ((outcome IS NOT NULL) AND (ended_tick IS NOT NULL) AND (reveal_status IS NOT NULL))))
    rounds_check1 CHECK (((state <> 'interrupted'::text) OR (interrupted_reason IS NOT NULL)))
    rounds_check2 CHECK (((state = ANY (ARRAY['ended'::text, 'interrupted'::text])) OR ((outcome IS NULL) AND (reveal_status IS NULL))))
    rounds_interrupted_reason_check CHECK (((interrupted_reason IS NULL) OR (interrupted_reason ~ '^[a-z][a-z0-9-]{0,63}$'::text)))
    rounds_outcome_check CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['crash'::text, 'floor'::text]))))
    rounds_reveal_status_check CHECK (((reveal_status IS NULL) OR (reveal_status = ANY (ARRAY['deferred'::text, 'unavailable'::text, 'revealed'::text, 'lost'::text]))))
    rounds_round_id_check CHECK ((round_id ~ '^[0-9a-f]{64}$'::text))
    rounds_state_check CHECK ((state = ANY (ARRAY['admitted'::text, 'betting'::text, 'diving'::text, 'crashed'::text, 'impact'::text, 'bonus'::text, 'chests'::text, 'ended'::text, 'interrupted'::text])))
    rounds_write_epoch_check CHECK ((write_epoch > 0))`,
  round_reveals: `
    round_reveals_pkey PRIMARY KEY (round_number)
    round_reveals_round_number_fkey FOREIGN KEY (round_number) REFERENCES public.rounds(round_number)
    round_reveals_chain_id_check CHECK ((chain_id ~ '^[0-9a-f]{64}$'::text))
    round_reveals_chain_index_check CHECK ((chain_index > 0))
    round_reveals_previous_link_check CHECK ((previous_link ~ '^[0-9a-f]{64}$'::text))
    round_reveals_salt_check CHECK ((salt ~ '^[0-9a-f]{64}$'::text))
    round_reveals_seed_check CHECK ((seed ~ '^[0-9a-f]{64}$'::text))
    round_reveals_write_epoch_check CHECK ((write_epoch > 0))`,
  audit_log: `
    audit_log_pkey PRIMARY KEY (id)
    audit_log_action_check CHECK ((action ~ '^[a-z][a-z0-9.-]{0,63}$'::text))
    audit_log_actor_check CHECK ((actor ~ '^[A-Za-z0-9._:-]{1,128}$'::text))
    audit_log_write_epoch_check CHECK ((write_epoch > 0))`,
  schema_migrations: `
    schema_migrations_pkey PRIMARY KEY (version)
    schema_migrations_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text))`,
  players: `
    players_pkey PRIMARY KEY (id)
    players_alias_check CHECK (((alias IS NULL) OR ((length(alias) >= 1) AND (length(alias) <= 24))))
    players_check CHECK (((kind = 'guest'::text) = (external_ref IS NULL)))
    players_external_ref_check CHECK (((external_ref IS NULL) OR ((length(external_ref) >= 1) AND (length(external_ref) <= 256))))
    players_kind_check CHECK ((kind = ANY (ARRAY['guest'::text, 'oauth'::text, 'password'::text, 'operator'::text])))
    players_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text])))
    players_tenant_id_check CHECK ((tenant_id ~ '^[a-z][a-z0-9_-]{0,31}$'::text))`,
  sessions: `
    sessions_pkey PRIMARY KEY (id)
    sessions_token_hash_key UNIQUE (token_hash)
    sessions_player_id_fkey FOREIGN KEY (player_id) REFERENCES public.players(id)
    sessions_check CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '168:00:00'::interval))))
    sessions_check1 CHECK (((revoked_at IS NULL) = (revoked_reason IS NULL)))
    sessions_revoked_reason_check CHECK ((revoked_reason = ANY (ARRAY['logout'::text, 'admin'::text, 'security'::text])))
    sessions_token_hash_check CHECK ((octet_length(token_hash) = 32))`,
  ws_tickets: `
    ws_tickets_pkey PRIMARY KEY (ticket_hash)
    ws_tickets_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id)
    ws_tickets_check CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:00:30'::interval))))
    ws_tickets_ticket_hash_check CHECK ((octet_length(ticket_hash) = 32))`,
  ledger_currencies: `
    ledger_currencies_pkey PRIMARY KEY (code)
    ledger_currencies_code_check CHECK ((code ~ '^[A-Z][A-Z0-9]{2,7}$'::text))
    ledger_currencies_is_play_money_check CHECK (is_play_money)
    ledger_currencies_minor_exponent_check CHECK (((minor_exponent >= 0) AND (minor_exponent <= 18)))`,
  ledger_accounts: `
    ledger_accounts_pkey PRIMARY KEY (id)
    ledger_accounts_id_currency_key UNIQUE (id, currency)
    ledger_accounts_currency_fkey FOREIGN KEY (currency) REFERENCES public.ledger_currencies(code)
    ledger_accounts_player_id_fkey FOREIGN KEY (player_id) REFERENCES public.players(id)
    ledger_accounts_balance_minor_check CHECK (((balance_minor >= 0) AND (balance_minor <= '999999999999999999'::bigint)))
    ledger_accounts_check CHECK (((owner_kind = 'player'::text) = (player_id IS NOT NULL)))
    ledger_accounts_check1 CHECK (((owner_kind = 'player'::text) = ((balance_minor IS NOT NULL) AND (ledger_seq IS NOT NULL))))
    ledger_accounts_ledger_seq_check CHECK ((ledger_seq >= 0))
    ledger_accounts_owner_kind_check CHECK ((owner_kind = ANY (ARRAY['player'::text, 'house'::text, 'escrow'::text, 'issuance'::text])))`,
  ledger_transactions: `
    ledger_transactions_pkey PRIMARY KEY (seq)
    ledger_transactions_idempotency_key_key UNIQUE (idempotency_key)
    ledger_transactions_seq_currency_key UNIQUE (seq, currency)
    ledger_transactions_currency_fkey FOREIGN KEY (currency) REFERENCES public.ledger_currencies(code)
    ledger_transactions_player_id_fkey FOREIGN KEY (player_id) REFERENCES public.players(id)
    ledger_transactions_round_number_fkey FOREIGN KEY (round_number) REFERENCES public.rounds(round_number)
    ledger_transactions_amount_minor_check CHECK (((amount_minor >= 1) AND (amount_minor <= '999999999999999999'::bigint)))
    ledger_transactions_authority_epoch_check CHECK ((authority_epoch > 0))
    ledger_transactions_check CHECK (((kind = 'grant'::text) = (bet_id IS NULL)))
    ledger_transactions_check1 CHECK (((kind = 'grant'::text) = (round_number IS NULL)))
    ledger_transactions_check3 CHECK (((kind = 'grant'::text) = (stake_minor IS NULL)))
    ledger_transactions_check4 CHECK (((kind <> ALL (ARRAY['stake'::text, 'loss'::text, 'void'::text])) OR (amount_minor = stake_minor)))
    ledger_transactions_check5 CHECK (((kind <> ALL (ARRAY['cashout'::text, 'jackpot'::text])) OR (amount_minor >= stake_minor)))
    ledger_transactions_digest_check CHECK ((digest ~ '^[0-9a-f]{64}$'::text))
    ledger_transactions_entry_count_check CHECK ((entry_count >= 2))
    ledger_transactions_epoch_by_kind CHECK (((kind = 'grant'::text) OR (authority_epoch IS NOT NULL)))
    ledger_transactions_key_by_kind CHECK ((((kind <> 'grant'::text) AND (idempotency_key = ((kind || ':'::text) || (bet_id)::text))) OR ((kind = 'grant'::text) AND ((idempotency_key = (('grant:'::text || (player_id)::text) || ':initial'::text)) OR (idempotency_key ~ (('^grant:'::text || (player_id)::text) || ':replenish:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text))))))
    ledger_transactions_kind_check CHECK ((kind = ANY (ARRAY['grant'::text, 'stake'::text, 'cashout'::text, 'loss'::text, 'jackpot'::text, 'void'::text])))
    ledger_transactions_stake_minor_check CHECK (((stake_minor >= 1) AND (stake_minor <= '999999999999999999'::bigint)))`,
  ledger_entries: `
    ledger_entries_pkey PRIMARY KEY (tx_seq, account_id)
    ledger_entries_tx_seq_leg_key UNIQUE (tx_seq, leg)
    ledger_entries_account_id_currency_fkey FOREIGN KEY (account_id, currency) REFERENCES public.ledger_accounts(id, currency)
    ledger_entries_tx_seq_currency_fkey FOREIGN KEY (tx_seq, currency) REFERENCES public.ledger_transactions(seq, currency)
    ledger_entries_amount_minor_check CHECK (((amount_minor <> 0) AND ((amount_minor >= '-999999999999999999'::bigint) AND (amount_minor <= '999999999999999999'::bigint))))
    ledger_entries_leg_check CHECK ((leg >= 1))`,
  verification_runs: `
    verification_runs_pkey PRIMARY KEY (id)
    verification_runs_authority_epoch_check CHECK ((authority_epoch > 0))
    verification_runs_kind_check CHECK ((kind = ANY (ARRAY['full'::text, 'incremental'::text])))
    verification_runs_writer CHECK ((db_login = '${ROLES.verifier}'::text))`,
  verification_results: `
    verification_results_pkey PRIMARY KEY (id)
    verification_results_legacy_record_key UNIQUE (legacy_record)
    verification_results_run_id_key UNIQUE (run_id)
    verification_results_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.verification_runs(id)
    verification_results_origin CHECK (((run_id IS NULL) <> (legacy_record IS NULL)))
    verification_results_shape CHECK (((((outcome = 'consistent'::text) AND (run_id IS NOT NULL) AND (ledger_position >= 0) AND (transactions >= 0) AND (chain ~ '^[0-9a-f]{64}$'::text) AND (fingerprint IS NULL) AND (findings IS NULL) AND (reason IS NULL)) OR ((outcome = 'discrepancy'::text) AND (fingerprint ~ '^[0-9a-f]{64}$'::text) AND (findings IS NOT NULL) AND (ledger_position IS NULL) AND (transactions IS NULL) AND (chain IS NULL) AND (reason IS NULL)) OR ((outcome = 'incomplete'::text) AND (run_id IS NOT NULL) AND (reason ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,63}$'::text) AND (ledger_position IS NULL) AND (transactions IS NULL) AND (chain IS NULL) AND (fingerprint IS NULL) AND (findings IS NULL))) IS TRUE))
    verification_results_writer CHECK (((legacy_record IS NOT NULL) OR (db_login = '${ROLES.verifier}'::text)))`,
  verification_clearances: `
    verification_clearances_pkey PRIMARY KEY (id)
    verification_clearances_result_id_key UNIQUE (result_id)
    verification_clearances_clean_run_id_fkey FOREIGN KEY (clean_run_id) REFERENCES public.verification_runs(id)
    verification_clearances_result_id_fkey FOREIGN KEY (result_id) REFERENCES public.verification_results(id)
    verification_clearances_approval_check CHECK ((approval ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$'::text))
    verification_clearances_writer CHECK ((db_login = '${ROLES.recovery}'::text))`,
};
const CONSTRAINT_ENTRIES = perTable(CONSTRAINTS, (table, line) => {
  const [, name, definition] = /^(\w+) (.+)$/.exec(line)!;
  const index = definition!.startsWith("CHECK ") ? "none" : "true";
  return `constraint ${table}.${name} validated=true index=${index} ${definition}`;
});

/** The indexes that belong to no constraint: `<name> [unique ](<columns>)[ WHERE <condition>]`. */
const INDEXES: Readonly<Record<string, string>> = {
  ledger_accounts: `
    ledger_accounts_player_uq unique (player_id, currency) WHERE (owner_kind = 'player'::text)
    ledger_accounts_system_uq unique (owner_kind, currency) WHERE (owner_kind <> 'player'::text)`,
  ledger_transactions: `
    ledger_transactions_terminal_uq unique (bet_id) WHERE (kind = ANY (ARRAY['cashout'::text, 'loss'::text, 'jackpot'::text, 'void'::text]))
    ledger_transactions_account_idx (player_id, currency, seq)
    ledger_transactions_grant_idx (player_id, created_at) WHERE (kind = 'grant'::text)`,
  ledger_entries: `
    ledger_entries_account_idx (account_id, tx_seq)`,
  rounds: `
    rounds_open_idx (state) WHERE (state <> ALL (ARRAY['ended'::text, 'interrupted'::text]))`,
  audit_log: `
    audit_log_acquired_epoch_idx (write_epoch) WHERE (action = 'authority.acquired'::text)
    audit_log_action_idx (action, id)`,
  sessions: `
    sessions_player_idx (player_id)`,
  ws_tickets: `
    ws_tickets_session_idx (session_id)`,
  verification_runs: `
    verification_runs_epoch_idx (authority_epoch, kind, id)`,
  verification_results: `
    verification_results_trusted_idx (ledger_position, id) WHERE (outcome = 'consistent'::text)
    verification_results_discrepancy_idx (id) WHERE (outcome = 'discrepancy'::text)`,
};
const index = (table: string, name: string, unique: boolean, rest: string) =>
  `index ${table}.${name} unique=${unique} usable=true plain=true ${rest}`;
const INDEX_ENTRIES: readonly string[] = [
  ...perTable(INDEXES, (table, line) => {
    const [, name, unique, rest] = /^(\w+) (unique )?(\(.+)$/.exec(line)!;
    return index(table, name!, unique !== undefined, rest!);
  }),
  // Each primary key and UNIQUE constraint has the index of its name.
  ...perTable(CONSTRAINTS, (table, line) => {
    const key = /^(\w+) (?:PRIMARY KEY|UNIQUE) (\(.+\))$/.exec(line);
    return key === null ? [] : [index(table, key[1]!, true, key[2]!)];
  }).flat(),
];

/** Written to the WAL (`p`), so kept after a crash; the numbering of the identity columns. */
const STORAGE_ENTRIES: readonly string[] = [
  ...TABLES.map((t) => `table ${t} persistence=p access=heap tablespace=default`),
  ...SEQUENCES.map(
    (s) =>
      `sequence ${s} persistence=p bigint start=1 increment=1 min=1 max=9223372036854775807 ` +
      "cache=1 cycle=false",
  ),
];

/** `statement_timeout = '5s'` as pg_db_role_setting stores it: `statement_timeout=5s`. */
const stored = (setting: string) => setting.replace(" = ", "=").replaceAll("'", "");
const KEYS = Object.keys(ROLES) as RoleKey[];
/** The settings the bootstrap stores. Any other one may weaken a guarantee (e.g. durability). */
const KNOWN_SETTINGS = new Set(
  KEYS.flatMap((k) => ROLE_SETTINGS[k].map((s) => stored(s).split("=")[0]!)),
);

// ── The queries ───────────────────────────────────────────────────────────────────────────────────

/** Schema `n` is the application's, not PostgreSQL's. */
const APPLICATION = "(n.nspname <> 'information_schema' AND n.nspname !~ '^pg_')";
const HERE = "(SELECT h.oid FROM pg_database h WHERE h.datname = current_database())";
const OURS = `r.rolname IN (${ROLE_LIST})`;
const SIGNATURE = "n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')'";

export type PolicyQuery =
  | "session"
  | "roles"
  | "access"
  | "triggers"
  | "functions"
  | "constraints"
  | "indexes"
  | "columns"
  | "storage"
  | "settings";

/**
 * Fixed, read-only catalog queries without parameters. Run them with `search_path = pg_catalog,
 * pg_temp` (POLICY_BEGIN): the printed definitions depend on it. Concatenation with an unknown
 * (NULL) value gives a NULL entry, which is refused.
 */
export const POLICY_SQL: Readonly<Record<PolicyQuery, string>> = Object.freeze({
  session: `SELECT 'session ' || session_user::text || ' ' || current_user::text AS entry
UNION ALL SELECT 'replication ' || current_setting('session_replication_role')`,

  roles: `SELECT x.entry FROM pg_roles r CROSS JOIN LATERAL (VALUES
    ('attributes ' || r.rolname || ' login=' || r.rolcanlogin::text || ' inherit=' || r.rolinherit::text),
    ('elevated ' || r.rolname || ' ' || (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb
       OR r.rolreplication OR r.rolbypassrls)::text),
    ('memberships ' || r.rolname || ' ' || (SELECT count(*) FROM pg_auth_members m
       WHERE m.member = r.oid OR m.roleid = r.oid)::text)
  ) AS x(entry) WHERE ${OURS}
UNION ALL SELECT 'owned ' || r.rolname || ' ' || (SELECT count(*) FROM pg_shdepend d
    WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid AND d.deptype = 'o')::text
  FROM pg_roles r WHERE ${OURS} AND r.rolname <> '${ROLES.migrator}'`,

  access: `WITH objects AS (
  SELECT 'database current' AS object, d.datdba AS owner,
         coalesce(d.datacl, acldefault('d'::"char", d.datdba)) AS acl
    FROM pg_database d WHERE d.oid = ${HERE}
  UNION ALL SELECT 'schema ' || n.nspname, n.nspowner,
         coalesce(n.nspacl, acldefault('n'::"char", n.nspowner))
    FROM pg_namespace n WHERE ${APPLICATION}
  UNION ALL SELECT CASE c.relkind WHEN 'r' THEN 'table ' WHEN 'S' THEN 'sequence '
                     ELSE 'relation-' || c.relkind::text || ' ' END || n.nspname || '.' || c.relname,
         c.relowner,
         coalesce(c.relacl, CASE c.relkind WHEN 'S' THEN acldefault('s'::"char", c.relowner)
                                           ELSE acldefault('r'::"char", c.relowner) END)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE ${APPLICATION} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  UNION ALL SELECT 'function ' || ${SIGNATURE}, p.proowner,
         coalesce(p.proacl, acldefault('f'::"char", p.proowner))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${APPLICATION}
), grants AS (
  SELECT o.object, a.grantee, a.privilege_type, a.is_grantable, true AS application
    FROM objects o CROSS JOIN LATERAL aclexplode(o.acl) a
  UNION ALL SELECT 'column ' || n.nspname || '.' || c.relname || '.' || t.attname,
         a.grantee, a.privilege_type, a.is_grantable, ${APPLICATION}
    FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(t.attacl) a
  UNION ALL SELECT 'schema ' || n.nspname, a.grantee, a.privilege_type, a.is_grantable, false
    FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a WHERE NOT ${APPLICATION}
  UNION ALL SELECT 'relation ' || n.nspname || '.' || c.relname,
         a.grantee, a.privilege_type, a.is_grantable, false
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE NOT ${APPLICATION}
  UNION ALL SELECT 'function ' || ${SIGNATURE}, a.grantee, a.privilege_type, a.is_grantable, false
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE NOT ${APPLICATION}
)
SELECT 'owner ' || coalesce(r.rolname::text, '?') || ' ' || o.object AS entry
  FROM objects o LEFT JOIN pg_roles r ON r.oid = o.owner
UNION ALL
SELECT 'grant ' || CASE WHEN g.grantee = 0::oid THEN 'PUBLIC' ELSE coalesce(r.rolname::text, '?') END
       || ' ' || g.privilege_type || ' ' || g.object
       || CASE WHEN g.is_grantable AND r.rolname IS DISTINCT FROM '${ROLES.migrator}'
               THEN ' +grant' ELSE '' END
  FROM grants g LEFT JOIN pg_roles r ON r.oid = g.grantee
 WHERE g.application OR ${OURS}`,

  triggers: `SELECT 'trigger ' || t.tgenabled::text || ' ' || pn.nspname || '.' || p.proname || ' '
       || coalesce(nullif(encode(t.tgargs, 'hex'), ''), '-') || ' '
       || CASE WHEN t.tgisinternal THEN 'internal'
               ELSE split_part(pg_get_triggerdef(t.oid), ' EXECUTE FUNCTION ', 1) END AS entry
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
 WHERE ${APPLICATION} AND (NOT t.tgisinternal OR t.tgenabled <> 'O')`,

  functions: `SELECT 'function ' || ${SIGNATURE} || ' ' || l.lanname || ' '
       || format_type(p.prorettype, NULL) || ' definer=' || p.prosecdef::text
       || ' strict=' || p.proisstrict::text || ' volatile=' || p.provolatile::text
       || ' config=' || coalesce(array_to_string(p.proconfig, ';'), '-')
       || ' ' || encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS entry
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_language l ON l.oid = p.prolang WHERE ${APPLICATION}`,

  constraints: `SELECT 'constraint ' || c.relname || '.' || k.conname
       || ' validated=' || k.convalidated::text || ' index='
       || coalesce((SELECT (i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready)::text
                      FROM pg_index i WHERE i.indexrelid = k.conindid), 'none')
       || ' ' || pg_get_constraintdef(k.oid) AS entry
  FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE ${APPLICATION} AND k.contype <> 't'
UNION ALL SELECT 'row-security ' || c.relname
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE ${APPLICATION} AND (c.relrowsecurity OR c.relforcerowsecurity)
UNION ALL SELECT 'rewrite-rule ' || c.relname
  FROM pg_rewrite w JOIN pg_class c ON c.oid = w.ev_class
  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${APPLICATION}`,

  // usable: valid, ready and live. plain: a btree, checked at once, NULLs distinct, no exclusion, no
  // included column; every key a column in its own collation, ascending, with its default operators.
  indexes: `SELECT 'index ' || c.relname || '.' || x.relname || ' unique=' || i.indisunique::text
       || ' usable=' || (i.indisvalid AND i.indisready AND i.indislive)::text
       || ' plain=' || (m.amname = 'btree' AND i.indimmediate AND NOT i.indnullsnotdistinct
            AND NOT i.indisexclusion AND i.indnatts = i.indnkeyatts AND k.plain)::text
       || ' (' || k.names || ')'
       || CASE WHEN i.indpred IS NULL THEN ''
               ELSE ' WHERE ' || pg_get_expr(i.indpred, i.indrelid) END AS entry
  FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_am m ON m.oid = x.relam
  JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL (
    SELECT string_agg(coalesce(a.attname::text, '?'), ', ' ORDER BY s.k) AS names,
           bool_and(coalesce(o.opcdefault AND o.opcintype = a.atttypid AND i.indoption[s.k] = 0
             AND i.indcollation[s.k] = a.attcollation, false)) AS plain
      FROM generate_series(0, i.indnatts - 1) AS s(k)
      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[s.k]
      LEFT JOIN pg_opclass o ON o.oid = i.indclass[s.k]) k
 WHERE ${APPLICATION}`,

  columns: `SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
       || ' notnull=' || a.attnotnull::text
       || ' identity=' || coalesce(nullif(a.attidentity::text, ''), '-')
       || ' generated=' || coalesce(nullif(a.attgenerated::text, ''), '-')
       || CASE WHEN a.attcollation = y.typcollation THEN '' ELSE ' collation=other' END
       || ' default=' || CASE WHEN d.oid IS NULL THEN '-'
                              ELSE pg_get_expr(d.adbin, d.adrelid) END AS entry
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type y ON y.oid = a.atttypid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE ${APPLICATION} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,

  storage: `SELECT 'table ' || c.relname || ' persistence=' || c.relpersistence::text
       || ' access=' || coalesce(m.amname::text, '-')
       || ' tablespace=' || CASE WHEN c.reltablespace = 0::oid THEN 'default' ELSE 'other' END AS entry
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_am m ON m.oid = c.relam
 WHERE ${APPLICATION} AND c.relkind IN ('r', 'p')
UNION ALL SELECT 'sequence ' || c.relname || ' persistence=' || c.relpersistence::text || ' '
       || format_type(q.seqtypid, NULL) || ' start=' || q.seqstart::text
       || ' increment=' || q.seqincrement::text || ' min=' || q.seqmin::text
       || ' max=' || q.seqmax::text || ' cache=' || q.seqcache::text || ' cycle=' || q.seqcycle::text
  FROM pg_sequence q JOIN pg_class c ON c.oid = q.seqrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${APPLICATION}`,

  settings: `SELECT 'setting ' || CASE WHEN s.setrole = 0::oid THEN 'ALL' ELSE r.rolname::text END || ' '
       || CASE WHEN s.setdatabase = 0::oid THEN 'cluster' ELSE 'database' END || ' ' || v.value AS entry
  FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
  CROSS JOIN LATERAL unnest(s.setconfig) AS v(value)
 WHERE s.setdatabase IN (0::oid, ${HERE}) AND (s.setrole = 0::oid OR ${OURS})
UNION ALL
SELECT 'parameter ' || CASE WHEN a.grantee = 0::oid THEN 'PUBLIC' ELSE r.rolname::text END || ' '
       || a.privilege_type || ' ' || q.parname
  FROM pg_parameter_acl q CROSS JOIN LATERAL aclexplode(q.paracl) a
  LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE a.grantee = 0::oid OR ${OURS}`,
});

/** roles.ts ISOLATION_CHECK_SQL for each of the eight roles (`role`), not only the connected one. */
export const POLICY_ISOLATION_SQL = `SELECT r.rolname::text AS role, d.oid::text AS database_id,
       d.datname = pg_catalog.current_database() AS designated,
       d.datallowconn AS connectable, d.datistemplate AS template,
       ${MIGRATOR_OWNS} AS migrator_owned,
       ${PUBLIC_CONNECT} AS public_connect,
       ${REACHES_DATABASE} AS reachable
  FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_database d WHERE ${OURS}`;

/** Last: the one query that needs a privilege, which may be what is missing. */
export const POLICY_MIGRATIONS_SQL =
  "SELECT 'migration ' || version || ' ' || sha256 AS entry FROM public.schema_migrations";

/**
 * Opens the transaction of one run (one round trip). It is always rolled back. The last two settings
 * change how definitions are printed: they are fixed, so that a server's own choice is not drift.
 */
export const POLICY_BEGIN = (statementTimeoutMs: number) =>
  `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; ` +
  `SET LOCAL statement_timeout = ${statementTimeoutMs}; SET LOCAL search_path = pg_catalog, pg_temp; ` +
  `SET LOCAL IntervalStyle = postgres; SET LOCAL quote_all_identifiers = off`;

const APPLICATION_SCHEMAS = `(SELECT n.oid FROM pg_namespace n WHERE ${APPLICATION})`;
const APPLICATION_RELATIONS = `(SELECT c.oid FROM pg_class c WHERE c.relnamespace IN ${APPLICATION_SCHEMAS})`;
/**
 * The rows of each catalog as (key, version). `xmin` is the transaction that wrote the row: every
 * committed change leaves a new one, also a change that was undone. Rows are read by plain scans, so
 * from the snapshot. Not touched by ledger work, nextval, ANALYZE, VACUUM or temporary tables.
 */
const STAMPED: Readonly<Record<string, string>> = {
  pg_namespace:
    "SELECT oid::text, xmin::text FROM pg_namespace WHERE nspname !~ '^pg_(toast_)?temp_'",
  pg_class: `SELECT oid::text, xmin::text FROM pg_class WHERE relnamespace IN ${APPLICATION_SCHEMAS}`,
  pg_attribute: `SELECT attrelid::text || '.' || attnum::text, xmin::text FROM pg_attribute WHERE attrelid IN ${APPLICATION_RELATIONS}`,
  pg_attrdef: `SELECT oid::text, xmin::text FROM pg_attrdef WHERE adrelid IN ${APPLICATION_RELATIONS}`,
  pg_constraint: `SELECT oid::text, xmin::text FROM pg_constraint WHERE connamespace IN ${APPLICATION_SCHEMAS}`,
  pg_index: `SELECT indexrelid::text, xmin::text FROM pg_index WHERE indrelid IN ${APPLICATION_RELATIONS}`,
  pg_trigger: `SELECT oid::text, xmin::text FROM pg_trigger WHERE tgrelid IN ${APPLICATION_RELATIONS}`,
  pg_rewrite: `SELECT oid::text, xmin::text FROM pg_rewrite WHERE ev_class IN ${APPLICATION_RELATIONS}`,
  pg_sequence: `SELECT seqrelid::text, xmin::text FROM pg_sequence WHERE seqrelid IN ${APPLICATION_RELATIONS}`,
  // All functions: the privileges on the system's advisory-lock functions are compared too.
  pg_proc: "SELECT oid::text, xmin::text FROM pg_proc",
  pg_database: "SELECT oid::text, xmin::text FROM pg_database",
  pg_auth_members: "SELECT oid::text, xmin::text FROM pg_auth_members",
  pg_db_role_setting:
    "SELECT setdatabase::text || '.' || setrole::text, xmin::text FROM pg_db_role_setting",
  pg_parameter_acl: "SELECT oid::text, xmin::text FROM pg_parameter_acl",
  // pg_authid is not readable for a runtime: the visible content, without row versions.
  pg_roles: "SELECT r.oid::text, r::text FROM pg_roles r",
};

/**
 * One line for each catalog: `<catalog> <rows> <SHA-256 of all keys and versions>`. It says WHETHER
 * something changed between two observations, not whether it is right: that is the policy's part. No
 * migration needs a change here.
 */
export const CATALOG_STAMP_SQL = Object.entries(STAMPED)
  .map(
    ([catalog, rows]) =>
      `SELECT '${catalog} ' || count(*)::text || ' ' || encode(sha256(convert_to(` +
      `coalesce(string_agg(s.k || ':' || s.v, ',' ORDER BY s.k COLLATE "C"), ''), 'UTF8')), 'hex') ` +
      `AS entry FROM (${rows}) AS s(k, v)`,
  )
  .join("\nUNION ALL ");

/** The stamp as one comparable text; null if the answer is not exactly one line for each catalog. */
export function catalogStamp(result: unknown): string | null {
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  if (!Array.isArray(rows)) return null;
  const lines = rows.map((r) => (r as { entry?: unknown } | null | undefined)?.entry);
  const of = (line: unknown) =>
    typeof line === "string" ? /^(\w+) \d+ [0-9a-f]{64}$/.exec(line)?.[1] : undefined;
  const catalogs = lines.map(of).sort().join();
  return catalogs === Object.keys(STAMPED).sort().join() ? lines.sort().join("\n") : null;
}

/** The entries each query must return, in any order. */
export function expectedEntries(runtime: PolicyRuntime): Readonly<Record<PolicyQuery, string[]>> {
  const login = ROLES[runtime.role];
  return {
    session: [`session ${login} ${login}`, "replication origin"],
    roles: KEYS.flatMap((k) => [
      `attributes ${ROLES[k]} login=true inherit=false`,
      `elevated ${ROLES[k]} false`,
      `memberships ${ROLES[k]} 0`,
      ...(k === "migrator" ? [] : [`owned ${ROLES[k]} 0`]),
    ]),
    access: [
      ...OWNED.map((object) => `owner ${ROLES.migrator} ${object}`),
      ...Object.entries(GRANTS).flatMap(([who, list]) => list.map((g) => `grant ${who} ${g}`)),
    ],
    triggers: [...TRIGGERS],
    functions: Object.entries(FUNCTIONS).map(
      ([signature, [result, path, sha]]) =>
        `function public.${signature} plpgsql ${result} definer=false strict=false volatile=v ` +
        `config=${path === null ? "-" : `search_path=${path}`} ${sha}`,
    ),
    constraints: [...CONSTRAINT_ENTRIES],
    indexes: [...INDEX_ENTRIES],
    columns: [...COLUMN_ENTRIES],
    storage: [...STORAGE_ENTRIES],
    settings: KEYS.flatMap((k) =>
      ROLE_SETTINGS[k].map((s) => `setting ${ROLES[k]} cluster ${stored(s)}`),
    ),
  };
}

// ── The comparison ────────────────────────────────────────────────────────────────────────────────

const roleKind = (name: string | undefined): PrivilegeFinding["role"] =>
  name === "PUBLIC" ? "public" : (KEYS.find((k) => ROLES[k] === name) ?? "other");

/** What one missing or additional entry means. */
function classify(entry: string, change: "missing" | "additional"): PrivilegeFinding {
  const [kind, who, privilege, objectKind, object = ""] = entry.split(" ");
  const of = (reason: PrivilegeReason): PrivilegeFinding => ({ reason, role: roleKind(who) });
  switch (kind) {
    case "attributes":
      return of("role-attributes");
    case "elevated":
      return of("role-elevated");
    case "memberships":
      return of("role-membership");
    case "owned":
    case "owner":
      return of("ownership");
    case "grant": {
      if (/^pg_catalog\.pg_(try_)?advisory_/.test(object)) return of("advisory");
      if (change === "missing") return of("privilege-missing");
      const readOnly =
        privilege === "SELECT" ||
        privilege === "CONNECT" ||
        (privilege === "USAGE" && objectKind === "schema");
      return of(readOnly && !entry.endsWith(" +grant") ? "read-excess" : "privilege-excess");
    }
    case "setting": {
      const name = entry.split(" ")[3]!.split("=")[0]!;
      if (name === "session_replication_role") return of("replication-role");
      return of(KNOWN_SETTINGS.has(name) ? "settings" : "unsafe-setting");
    }
    case "parameter":
      return of("parameter-grant");
    case "session":
      return { reason: "session", role: null };
    case "replication":
      return { reason: "replication-role", role: null };
    case "trigger":
      return { reason: "trigger-integrity", role: null };
    case "function":
      return { reason: "function-integrity", role: null };
    case "constraint":
    case "row-security":
    case "rewrite-rule":
    case "index":
      return { reason: "constraint-integrity", role: null };
    case "column":
      return { reason: "column-integrity", role: null };
    case "table":
    case "sequence":
      return { reason: "storage-integrity", role: null };
    case "migration":
      return { reason: "migrations", role: null };
    default:
      return { reason: "catalog", role: null };
  }
}

/** The finding for an answer that is malformed, incomplete or ambiguous. */
export const CATALOG: PrivilegeFinding = Object.freeze({ reason: "catalog", role: null });

/** Exact comparison of one query's result with the expected entries (see the file comment). */
export function compareEntries(result: unknown, expected: readonly string[]): PrivilegeFinding[] {
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  if (!Array.isArray(rows)) return [CATALOG];
  const got = rows.map((r) => (r as { entry?: unknown } | null | undefined)?.entry);
  if (!got.every((e): e is string => typeof e === "string" && e.length > 0)) return [CATALOG];
  if (got.length === 0 && expected.length > 0) return [CATALOG];
  const open = new Map<string, number>();
  for (const e of expected) open.set(e, (open.get(e) ?? 0) + 1);
  const findings: PrivilegeFinding[] = [];
  for (const e of got) {
    const left = open.get(e) ?? 0;
    if (left > 0) open.set(e, left - 1);
    // A repeated expected entry is ambiguous (e.g. a second grantor), not simply too much.
    else findings.push(open.has(e) ? CATALOG : classify(e, "additional"));
  }
  for (const [e, left] of open) if (left > 0) findings.push(classify(e, "missing"));
  return findings;
}

const ADVISORY_REASON: Readonly<Record<AdvisoryPrivilegeFailure, PrivilegeReason>> = {
  "unexpected-role": "session",
  elevated: "role-elevated",
  inherits: "role-attributes",
  membership: "role-membership",
  "advisory-inventory": "catalog",
  "advisory-excess": "advisory",
  "advisory-missing": "advisory",
};

/** Runs an existing verifier: its refusal is a finding; a failing query is rethrown. */
async function refusal(check: Promise<void>, role: RoleKey, found: PrivilegeFinding[]) {
  try {
    await check;
  } catch (error) {
    if (error instanceof AdvisoryPrivilegeError) {
      found.push({ reason: ADVISORY_REASON[error.detail], role });
    } else if (error instanceof DatabaseIsolationError) {
      const reason = error.detail === "database-inventory" ? "catalog" : "isolation";
      found.push({ reason, role });
    } else throw error;
  }
}

/**
 * Compares the database with the policy and appends every deviation to `found`, query by query: if a
 * later query fails, this rejects and what was found before it is kept. Passed only if it resolves
 * and `found` is empty. Sends only the fixed queries above; the caller owns the transaction, and the
 * comparison of the catalog stamps around it (see the file comment).
 */
export async function checkPrivilegePolicy(
  db: CatalogQueryable,
  runtime: PolicyRuntime,
  found: PrivilegeFinding[],
): Promise<void> {
  const expected = expectedEntries(runtime);
  for (const name of Object.keys(POLICY_SQL) as PolicyQuery[]) {
    found.push(...compareEntries(await db.query(POLICY_SQL[name]), expected[name]));
  }
  const isolation = (await db.query(POLICY_ISOLATION_SQL))?.rows;
  const rows = Array.isArray(isolation) ? (isolation as ({ role?: unknown } | null)[]) : [];
  if (rows.some((r) => !KEYS.some((k) => ROLES[k] === r?.role))) found.push(CATALOG);
  for (const k of KEYS) {
    const own = { rows: rows.filter((r) => r?.role === ROLES[k]) };
    await refusal(verifyDatabaseIsolation({ query: async () => own }), k, found);
  }
  await refusal(verifyAdvisoryPrivileges(db, runtime.role), runtime.role, found);
  found.push(
    ...compareEntries(
      await db.query(POLICY_MIGRATIONS_SQL),
      runtime.migrations.map((m) => `migration ${m.version} ${m.sha256}`),
    ),
  );
}
