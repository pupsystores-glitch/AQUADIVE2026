// Least-privilege PostgreSQL roles (P8-7 hardening, OD-18.9). PLAY MONEY ONLY; LOCAL DEVELOPMENT.
//
// Administrator steps (a SUPERUSER, never the Authority):
//   bootstrapRoles   creates or updates the five login roles, cluster-wide, with passwords the
//                    operator supplies (never generated, printed or logged here);
//   prepareDatabase  per database: owner aquadive_migrator, CONNECT for the five roles only;
//   prepareSchema    per database, connected to it: the public schema, and the advisory-lock
//                    function privileges (O-9, Option B).
// Migrations 0003 (migrator, app, reader) and 0009 (identity, auditor) then grant the table
// privileges (as the schema owner).
//
// P8-9 Security & Roles (migration 0009, owner decisions D-1 … D-6): aquadive_identity (the
// identity runtime's role since the identity runtime adoption, O-1 … O-5: see
// `verifyIdentityRole` / `verifyIdentityPrivileges` below) and aquadive_auditor (the read-only
// ledger reconciliation role, R-A). D-6: the bootstrap must run as a superuser. Since PostgreSQL 16
// a non-superuser CREATEROLE role receives an automatic ADMIN membership in every role it creates;
// migration 0009's self-check refuses any membership of the new roles, so bootstrapRoles refuses a
// non-superuser administrator before it changes anything.
//
// The Authority checks its own connection with `assertLeastPrivilege` before it acquires the
// lease, and refuses to run (fail closed) as a superuser, as an owner of the schema's tables, or
// with any privilege to delete, truncate or change the schema. The identity runtime, the Authority
// harness and its migration step also check the advisory-lock hardening of their database before
// they use it (`verifyAdvisoryPrivileges`, D-O9-4, at the end of this file).
//
// Passwords travel in DDL (`CREATE ROLE … PASSWORD`; DDL takes no parameters): they are quoted
// with the driver's literal escaping, and PostgreSQL stores them as SCRAM verifiers. A server that
// logs DDL (`log_statement = ddl | all`) would log them: keep `log_statement = none` while
// bootstrapping. Production secret management is OD-4 and not decided.

import type { Client, Pool } from "pg";
import { PersistenceError } from "./db";

export const ROLES = Object.freeze({
  migrator: "aquadive_migrator",
  app: "aquadive_app",
  reader: "aquadive_reader",
  identity: "aquadive_identity",
  auditor: "aquadive_auditor",
} as const);

export type RoleKey = keyof typeof ROLES;

const DB_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const MIN_PASSWORD = 16;
/** Session limits stored on the roles themselves (defence in depth behind db.ts's pool limits). */
const ROLE_SETTINGS: Readonly<Record<RoleKey, readonly string[]>> = Object.freeze({
  migrator: ["statement_timeout = '60s'", "lock_timeout = '10s'"],
  app: [
    "statement_timeout = '5s'",
    "lock_timeout = '2s'",
    "idle_in_transaction_session_timeout = '2s'",
  ],
  reader: ["statement_timeout = '5s'", "default_transaction_read_only = on"],
  // As the runtime role (identity-store.ts was qualified under these limits).
  identity: [
    "statement_timeout = '5s'",
    "lock_timeout = '2s'",
    "idle_in_transaction_session_timeout = '2s'",
  ],
  // As LedgerReconciler's own LOCAL limits; read-only by default as well.
  auditor: [
    "statement_timeout = '5s'",
    "lock_timeout = '1s'",
    "idle_in_transaction_session_timeout = '5s'",
    "default_transaction_read_only = on",
  ],
});
/** Default per-role connection limits (one authority uses 6: lease pool 2 + data pool 4). */
export const CONNECTION_LIMIT: Readonly<Record<RoleKey, number>> = Object.freeze({
  migrator: 4,
  app: 32,
  reader: 16,
  identity: 16,
  auditor: 2,
});

type Admin = Pick<Client, "query" | "escapeLiteral">;

/**
 * Creates or updates the five login roles (idempotent; concurrent runs converge). Each role is
 * NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT with a connection limit.
 * The administrator must be a superuser (D-6, see the file comment): otherwise nothing is changed.
 */
export async function bootstrapRoles(
  admin: Admin,
  passwords: Readonly<Record<RoleKey, string>>,
  connectionLimits: Readonly<Record<RoleKey, number>> = CONNECTION_LIMIT,
): Promise<void> {
  for (const key of Object.keys(ROLES) as RoleKey[]) {
    const n = connectionLimits[key];
    if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) throw new RangeError("connection limit");
  }
  for (const key of Object.keys(ROLES) as RoleKey[]) {
    const pw = passwords[key];
    if (typeof pw !== "string" || pw.length < MIN_PASSWORD || /[\0]/.test(pw)) {
      throw new PersistenceError("invalid-password", `password for ${ROLES[key]} too short`);
    }
  }
  // One transaction under an advisory lock: concurrent bootstraps serialize (PostgreSQL refuses
  // concurrent ALTER ROLE of one role), and a failure changes nothing.
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT pg_advisory_xact_lock(hashtext('aquadive|roles'))");
    const su = await admin.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
    if ((su.rows[0] as { rolsuper?: unknown } | undefined)?.rolsuper !== true) {
      throw new PersistenceError(
        "not-superuser",
        "the role bootstrap must run as a superuser (D-6: no automatic role membership)",
      );
    }
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      const role = ROLES[key];
      const attrs = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${connectionLimits[key]} PASSWORD ${admin.escapeLiteral(passwords[key])}`;
      const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      await admin.query(`${exists.rowCount === 1 ? "ALTER" : "CREATE"} ROLE ${role} ${attrs}`);
      for (const setting of ROLE_SETTINGS[key]) {
        await admin.query(`ALTER ROLE ${role} SET ${setting}`);
      }
    }
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * Per database (run by the administrator, connected to any database of the cluster): the migrator
 * owns it (and so its `public` schema); PUBLIC loses CONNECT and TEMPORARY; the five roles get
 * CONNECT (and nothing else: no CREATE, no TEMPORARY). `dbName` is checked against a strict pattern (it is an identifier in DDL).
 */
export async function prepareDatabase(admin: Admin, dbName: string): Promise<void> {
  if (!DB_NAME.test(dbName)) throw new PersistenceError("invalid-database-name");
  await admin.query(`ALTER DATABASE ${dbName} OWNER TO ${ROLES.migrator}`);
  await admin.query(`REVOKE ALL ON DATABASE ${dbName} FROM PUBLIC`);
  await admin.query(
    `GRANT CONNECT ON DATABASE ${dbName} TO ${ROLES.migrator}, ${ROLES.app}, ${ROLES.reader}, ${ROLES.identity}, ${ROLES.auditor}`,
  );
}

// ── Advisory-lock function privileges (P8-9 O-9, Option B: owner decisions D-O9-1 … D-O9-5) ──────
//
// PostgreSQL lets every role execute the built-in advisory-lock functions. prepareSchema removes
// that in the database it is connected to: PUBLIC and the five roles lose EXECUTE on all of them,
// and only the app (ledger subject lock) and the migrator (migration lock) get back
// pg_advisory_xact_lock(bigint). PARTIAL mitigation: those two can still block a computable key or
// fill the cluster-wide lock table, and other databases are not covered. O-9 stays open.

/** PostgreSQL 16's built-in advisory-lock functions, as "<name>(<argument types>)". */
export const ADVISORY_FUNCTIONS: readonly string[] = Object.freeze([
  ...[
    "pg_advisory_lock",
    "pg_advisory_lock_shared",
    "pg_advisory_unlock",
    "pg_advisory_unlock_shared",
    "pg_advisory_xact_lock",
    "pg_advisory_xact_lock_shared",
    "pg_try_advisory_lock",
    "pg_try_advisory_lock_shared",
    "pg_try_advisory_xact_lock",
    "pg_try_advisory_xact_lock_shared",
  ].flatMap((name) => [`${name}(bigint)`, `${name}(integer, integer)`]),
  "pg_advisory_unlock_all()",
]);

/** The one advisory function any of the five roles keeps, and the roles that keep it. */
export const ADVISORY_ALLOWED = Object.freeze({
  signature: "pg_advisory_xact_lock(bigint)",
  roles: Object.freeze([ROLES.app, ROLES.migrator]),
});

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
const FIVE_ROLES = Object.values(ROLES);
/** pg_proc rows of pg_catalog that carry an advisory-lock name, with their signature. */
const ADVISORY_PROCS = `SELECT p.oid, p.prolang,
         (p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')') COLLATE "C" AS signature
    FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
     AND p.proname ~ '^pg_(try_)?advisory_'`;

/**
 * ONE statement, so it runs on one physical connection and is atomic without BEGIN / COMMIT (a
 * caller's own transaction stays the caller's): any failure leaves every advisory privilege as it
 * was. Fails closed:
 *   AQ060  not a superuser (PostgreSQL would only WARN on a REVOKE it cannot perform);
 *   AQ061  the catalog's advisory functions are not exactly ADVISORY_FUNCTIONS, all built in
 *          (initdb OID, internal language);
 *   AQ062  after the change some role still holds, itself or through any role it is a member of
 *          (SET ROLE included), more or less than ADVISORY_ALLOWED, or a grant option. A grant
 *          made by another grantor survives the REVOKE and ends up here.
 * Grants to other roles, and all other privileges, are left alone.
 */
export const ADVISORY_HARDENING_SQL = `DO $o9$
DECLARE
  present text[];
  wanted text[];
BEGIN
  IF (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'advisory privileges: a superuser is required' USING ERRCODE = 'AQ060';
  END IF;
  -- Concurrent runs of this statement on one database serialize (same catalog rows).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('aquadive|advisory-privileges'));

  SELECT pg_catalog.array_agg(a.signature ORDER BY a.signature) INTO present
    FROM (${ADVISORY_PROCS}) a;
  SELECT pg_catalog.array_agg(w COLLATE "C" ORDER BY w COLLATE "C") INTO wanted
    FROM pg_catalog.unnest(ARRAY[${sqlList(ADVISORY_FUNCTIONS)}]) w;
  IF present IS DISTINCT FROM wanted OR EXISTS (
    SELECT 1 FROM (${ADVISORY_PROCS}) a JOIN pg_catalog.pg_language l ON l.oid = a.prolang
     WHERE a.oid >= 16384::oid OR l.lanname <> 'internal'
  ) THEN
    RAISE EXCEPTION 'advisory privileges: unexpected function inventory' USING ERRCODE = 'AQ061';
  END IF;

  REVOKE ALL ON FUNCTION
    ${ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(",\n    ")}
    FROM PUBLIC, ${FIVE_ROLES.join(", ")};
  GRANT EXECUTE ON FUNCTION pg_catalog.${ADVISORY_ALLOWED.signature}
    TO ${ADVISORY_ALLOWED.roles.join(", ")};

  IF EXISTS (
    SELECT 1 FROM (${ADVISORY_PROCS}) a
     WHERE pg_catalog.has_function_privilege('public', a.oid, 'EXECUTE')
  ) OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_roles login
      JOIN pg_catalog.pg_roles held ON pg_catalog.pg_has_role(login.oid, held.oid, 'MEMBER')
     CROSS JOIN (${ADVISORY_PROCS}) a
     WHERE login.rolname IN (${sqlList(FIVE_ROLES)})
       AND (pg_catalog.has_function_privilege(held.oid, a.oid, 'EXECUTE WITH GRANT OPTION')
            OR (pg_catalog.has_function_privilege(held.oid, a.oid, 'EXECUTE')
                AND NOT (login.rolname IN (${sqlList(ADVISORY_ALLOWED.roles)})
                         AND a.signature = '${ADVISORY_ALLOWED.signature}')))
  ) OR EXISTS (
    SELECT 1 FROM (${ADVISORY_PROCS}) a
     CROSS JOIN pg_catalog.unnest(ARRAY[${sqlList(ADVISORY_ALLOWED.roles)}]) keeper
     WHERE a.signature = '${ADVISORY_ALLOWED.signature}'
       AND NOT pg_catalog.has_function_privilege(keeper, a.oid, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION 'advisory privileges: effective privileges differ from the policy'
      USING ERRCODE = 'AQ062';
  END IF;
END
$o9$`;

/**
 * Per database, connected TO that database as the administrator (a superuser): the `public` schema
 * belongs to the migrator (on PostgreSQL 15+ it belongs to pg_database_owner, which
 * prepareDatabase made the migrator), PUBLIC may not create in it, and the advisory-lock
 * privileges are hardened (above). Idempotent. A database that is new or restored is not hardened
 * until this has run on it.
 */
export async function prepareSchema(admin: Admin): Promise<void> {
  await admin.query(`ALTER SCHEMA public OWNER TO ${ROLES.migrator}`);
  await admin.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  await admin.query(ADVISORY_HARDENING_SQL);
}

export interface PrivilegeReport {
  readonly role: string;
  readonly superuser: boolean;
  readonly ownsObjects: number;
  readonly forbidden: readonly string[];
}

/** What the connected role may do that the Authority must not (see the file comment). */
export async function privilegeReport(pool: Pool): Promise<PrivilegeReport> {
  const r = await pool.query(
    `SELECT current_user AS role,
            (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) AS elevated,
            (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND pg_has_role(current_user, c.relowner, 'USAGE')) AS owns,
            has_schema_privilege('public', 'CREATE') AS schema_create,
            has_database_privilege(current_database(), 'CREATE') AS db_create
       FROM pg_roles WHERE rolname = current_user`,
  );
  const row = r.rows[0] as {
    role: string;
    elevated: boolean;
    owns: number;
    schema_create: boolean;
    db_create: boolean;
  };
  const forbidden: string[] = [];
  if (row.schema_create) forbidden.push("schema:create");
  if (row.db_create) forbidden.push("database:create");
  const t = await pool.query(
    `SELECT c.relname AS t, p.priv
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(priv)
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege(c.oid, p.priv)
      ORDER BY 1, 2`,
  );
  for (const x of t.rows as { t: string; priv: string }[]) {
    forbidden.push(`${x.t}:${x.priv.toLowerCase()}`);
  }
  return Object.freeze({
    role: row.role,
    superuser: row.elevated,
    ownsObjects: row.owns,
    forbidden: Object.freeze(forbidden),
  });
}

/** Fails closed unless the pool's role is an ordinary, non-owning role without forbidden rights. */
export async function assertLeastPrivilege(pool: Pool): Promise<PrivilegeReport> {
  const report = await privilegeReport(pool);
  if (report.superuser || report.ownsObjects > 0 || report.forbidden.length > 0) {
    throw new PersistenceError(
      "privileged-role",
      "database role is privileged (superuser, owner, or delete / truncate / DDL rights): use aquadive_app",
    );
  }
  return report;
}

// ── The identity runtime's role (P8-9 identity runtime adoption, owner decisions O-1 … O-5) ───────
//
// identity-runtime.ts accepts ONLY aquadive_identity, exactly as migration 0009 left it; there is
// no fallback to any other role. Unlike `assertLeastPrivilege` (the Authority's own check, above,
// unchanged), this is an allowlist: anything beyond 0009's identity grants refuses the start.
//
//   R1 `verifyIdentityRole` — run before anything else is read, schema_migrations included:
//        session_user = current_user = aquadive_identity                   → unexpected-role
//        not SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS     → elevated
//        NOINHERIT                                                         → inherits
//        no role membership in either direction (no inherited privilege and no SET ROLE path,
//        into or out of the role)                                          → membership
//        owns nothing: pg_shdepend (every database of the cluster), and pg_class, pg_namespace and
//        pg_proc of this database; no database of the cluster             → owner
//        no CREATE or TEMPORARY on this database, no CREATE on any schema  → create
//   R2 `verifyIdentityPrivileges` — run once the migrations are known to be current:
//        the role's direct relation and column ACL entries are exactly 0009's 3 table and
//        15 column grants (`IDENTITY_CONTRACT`), each exactly once, none with a grant option; no
//        relation or column ACL entry for PUBLIC outside pg_catalog / information_schema; and the
//        EFFECTIVE privileges (direct or PUBLIC) on every relation outside the system schemas are
//        exactly: SELECT on players, sessions and ws_tickets, column INSERT / UPDATE on those
//        three only, column SELECT on schema_migrations; no table-level write, DELETE, TRUNCATE,
//        REFERENCES or TRIGGER and no sequence privilege anywhere       → grants
//        EXECUTE outside the system schemas: exactly the three identity guards, each with exactly
//        one direct grant, no grant option and no PUBLIC entry; and no direct grant on any other
//        function, system schemas included                                → functions
//
// Every failure is an IdentityRoleError carrying one of these fixed, value-free details. Rows that
// are missing, duplicated, of the wrong shape or with any unexpected value fail the check they
// belong to (fail closed). A query that fails is rethrown unchanged: the caller classifies it as a
// database failure. Catalog formats are PostgreSQL 16 behaviour and qualified only by the
// PostgreSQL tests. NOT checked here (separately gated): a re-check per connection or while the
// runtime runs (O-6); advisory-function privileges through PUBLIC (O-9: `verifyAdvisoryPrivileges`
// below, the runtime's R3); large objects, types, languages, foreign data, and grants in other
// databases of the cluster.

/** The fixed, value-free reasons `verifyIdentityRole` / `verifyIdentityPrivileges` refuse a role. */
export type IdentityRoleFailure =
  | "unexpected-role"
  | "elevated"
  | "inherits"
  | "membership"
  | "owner"
  | "create"
  | "grants"
  | "functions";

export class IdentityRoleError extends Error {
  constructor(readonly detail: IdentityRoleFailure) {
    super(`identity database role refused: ${detail}`);
    this.name = "IdentityRoleError";
  }
}

/** A pool or a client: the checks send only fixed SQL text, without parameters. */
export interface CatalogQueryable {
  query(text: string): Promise<{ readonly rows: readonly unknown[] }>;
}

/** Migration 0009's direct grants to aquadive_identity: the exact contract R2 compares with. */
export const IDENTITY_CONTRACT = Object.freeze({
  /** Table-level ACL entries: "<privilege> <schema>.<table>". */
  tables: Object.freeze([
    "SELECT public.players",
    "SELECT public.sessions",
    "SELECT public.ws_tickets",
  ]),
  /** Column ACL entries: "<privilege> <schema>.<table>.<column>". */
  columns: Object.freeze([
    "INSERT public.players.id",
    "INSERT public.players.kind",
    "INSERT public.sessions.id",
    "INSERT public.sessions.player_id",
    "INSERT public.sessions.token_hash",
    "INSERT public.sessions.expires_at",
    "INSERT public.ws_tickets.ticket_hash",
    "INSERT public.ws_tickets.session_id",
    "INSERT public.ws_tickets.expires_at",
    "UPDATE public.sessions.last_seen_at",
    "UPDATE public.sessions.revoked_at",
    "UPDATE public.sessions.revoked_reason",
    "UPDATE public.ws_tickets.used_at",
    "SELECT public.schema_migrations.version",
    "SELECT public.schema_migrations.sha256",
  ]),
  /** EXECUTE: "<schema>.<function>(<identity arguments>)". */
  functions: Object.freeze([
    "public.identity_players_guard()",
    "public.identity_sessions_guard()",
    "public.identity_tickets_guard()",
  ]),
});

const EFFECTIVE_FIELDS = [
  "table_select",
  "column_select",
  "table_write",
  "column_write",
  "sequence",
] as const;
type Effective = Readonly<Record<(typeof EFFECTIVE_FIELDS)[number], boolean>>;
const IDENTITY_TABLE: Effective = Object.freeze({
  table_select: true,
  column_select: true,
  table_write: false,
  column_write: true,
  sequence: false,
});
/** The effective privileges R2 expects, by relation of schema `public`; every other relation: none. */
const EFFECTIVE: ReadonlyMap<string, Effective> = new Map([
  ["players", IDENTITY_TABLE],
  ["sessions", IDENTITY_TABLE],
  ["ws_tickets", IDENTITY_TABLE],
  [
    "schema_migrations",
    Object.freeze({
      table_select: false,
      column_select: true,
      table_write: false,
      column_write: false,
      sequence: false,
    }),
  ],
]);

const OUTSIDE_SYSTEM = "n.nspname NOT IN ('pg_catalog', 'information_schema')";
const ROLE_OID = "(SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user)";
const ANY_SEQUENCE =
  "CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE') ELSE false END";

/**
 * The checks' SQL (fixed text, no parameters, catalog only, every privilege function for the
 * current role). Counts are returned as text, so no driver type parsing is involved.
 */
export const IDENTITY_ROLE_SQL = Object.freeze({
  /** R1: one row, from pg_roles of current_user. */
  role: `SELECT session_user::text AS session_role, current_user::text AS current_role,
       r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS elevated,
       r.rolinherit AS inherits,
       (SELECT count(*) FROM pg_auth_members m
         WHERE m.member = r.oid OR m.roleid = r.oid)::text AS memberships,
       ((SELECT count(*) FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass
            AND d.refobjid = r.oid AND d.deptype = 'o')
        + (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid)
        + (SELECT count(*) FROM pg_namespace n WHERE n.nspowner = r.oid)
        + (SELECT count(*) FROM pg_proc p WHERE p.proowner = r.oid)
        + (SELECT count(*) FROM pg_database b WHERE b.datdba = r.oid))::text AS owned,
       has_database_privilege(current_database(), 'CREATE') AS database_create,
       has_database_privilege(current_database(), 'TEMPORARY') AS database_temporary,
       (SELECT count(*) FROM pg_namespace n WHERE has_schema_privilege(n.oid, 'CREATE'))::text
         AS schema_create
  FROM pg_roles r WHERE r.rolname = current_user`,
  /** R2: the role's direct ACL entries anywhere, and PUBLIC's outside the system schemas. */
  grants: `SELECT a.grantee = 0::oid AS is_public, n.nspname::text AS schema_name,
       c.relname::text AS relation, NULL::text AS column_name,
       a.privilege_type::text AS privilege, a.is_grantable AS grantable
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) a
 WHERE a.grantee = ${ROLE_OID} OR (a.grantee = 0::oid AND ${OUTSIDE_SYSTEM})
UNION ALL
SELECT a.grantee = 0::oid, n.nspname::text, c.relname::text, t.attname::text,
       a.privilege_type::text, a.is_grantable
  FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(t.attacl) a
 WHERE a.grantee = ${ROLE_OID} OR (a.grantee = 0::oid AND ${OUTSIDE_SYSTEM})`,
  /** R2: every relation outside the system schemas on which the role holds any privilege. */
  effective: `SELECT n.nspname::text AS schema_name, c.relname::text AS relation,
       has_table_privilege(c.oid, 'SELECT') AS table_select,
       has_any_column_privilege(c.oid, 'SELECT') AS column_select,
       has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         AS table_write,
       has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES') AS column_write,
       ${ANY_SEQUENCE} AS sequence
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE ${OUTSIDE_SYSTEM} AND n.nspname NOT LIKE 'pg\\_toast%'
   AND (has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
        OR has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR ${ANY_SEQUENCE})`,
  /** R2: functions the role may execute outside the system schemas, or holds a direct grant on. */
  functions: `SELECT n.nspname::text AS schema_name, p.proname::text AS function_name,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       has_function_privilege(p.oid, 'EXECUTE') AS execute,
       (SELECT count(*) FROM aclexplode(p.proacl) a WHERE a.grantee = r.oid)::text AS direct_grants,
       (SELECT count(*) FROM aclexplode(p.proacl) a
         WHERE a.grantee = r.oid AND a.is_grantable)::text AS grant_options,
       (SELECT count(*) FROM aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
         WHERE a.grantee = 0::oid)::text AS public_grants
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN (SELECT oid FROM pg_roles WHERE rolname = current_user) r
 WHERE (${OUTSIDE_SYSTEM} AND has_function_privilege(p.oid, 'EXECUTE'))
    OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = r.oid)`,
});

type Row = Readonly<Record<string, unknown>>;

/** The rows of a result, or null when the result does not have the expected shape. */
function rowsOf(result: unknown): readonly Row[] | null {
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  if (!Array.isArray(rows)) return null;
  return rows.every((r) => typeof r === "object" && r !== null) ? (rows as Row[]) : null;
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Same entries, each as often (a duplicate or a missing entry is a difference). */
function sameEntries(got: readonly string[], want: readonly string[]): boolean {
  const a = [...got].sort();
  const b = [...want].sort();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** R1 (see above): the connection is aquadive_identity itself, plain, alone and owning nothing. */
export async function verifyIdentityRole(db: CatalogQueryable): Promise<void> {
  const rows = rowsOf(await db.query(IDENTITY_ROLE_SQL.role));
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (
    row === undefined ||
    row.session_role !== ROLES.identity ||
    row.current_role !== ROLES.identity
  ) {
    throw new IdentityRoleError("unexpected-role");
  }
  if (row.elevated !== false) throw new IdentityRoleError("elevated");
  if (row.inherits !== false) throw new IdentityRoleError("inherits");
  if (row.memberships !== "0") throw new IdentityRoleError("membership");
  if (row.owned !== "0") throw new IdentityRoleError("owner");
  if (
    row.database_create !== false ||
    row.database_temporary !== false ||
    row.schema_create !== "0"
  ) {
    throw new IdentityRoleError("create");
  }
}

/** R2 (see above): exactly migration 0009's identity privileges, nothing more and nothing less. */
export async function verifyIdentityPrivileges(db: CatalogQueryable): Promise<void> {
  const grants = rowsOf(await db.query(IDENTITY_ROLE_SQL.grants));
  if (grants === null) throw new IdentityRoleError("grants");
  const tables: string[] = [];
  const columns: string[] = [];
  for (const g of grants) {
    if (
      g.is_public !== false ||
      g.grantable !== false ||
      !isText(g.schema_name) ||
      !isText(g.relation) ||
      !isText(g.privilege) ||
      (g.column_name !== null && !isText(g.column_name))
    ) {
      throw new IdentityRoleError("grants");
    }
    const on = `${g.privilege} ${g.schema_name}.${g.relation}`;
    if (g.column_name === null) tables.push(on);
    else columns.push(`${on}.${g.column_name}`);
  }
  if (
    !sameEntries(tables, IDENTITY_CONTRACT.tables) ||
    !sameEntries(columns, IDENTITY_CONTRACT.columns)
  ) {
    throw new IdentityRoleError("grants");
  }

  const effective = rowsOf(await db.query(IDENTITY_ROLE_SQL.effective));
  if (effective === null) throw new IdentityRoleError("grants");
  const seen = new Set<string>();
  for (const e of effective) {
    const want =
      e.schema_name === "public" && isText(e.relation) ? EFFECTIVE.get(e.relation) : undefined;
    if (
      want === undefined ||
      seen.has(e.relation as string) ||
      EFFECTIVE_FIELDS.some((f) => e[f] !== want[f])
    ) {
      throw new IdentityRoleError("grants");
    }
    seen.add(e.relation as string);
  }
  if (seen.size !== EFFECTIVE.size) throw new IdentityRoleError("grants");

  const functions = rowsOf(await db.query(IDENTITY_ROLE_SQL.functions));
  if (functions === null) throw new IdentityRoleError("functions");
  const executable: string[] = [];
  for (const f of functions) {
    if (
      !isText(f.schema_name) ||
      !isText(f.function_name) ||
      typeof f.arguments !== "string" ||
      f.execute !== true ||
      f.direct_grants !== "1" ||
      f.grant_options !== "0" ||
      f.public_grants !== "0"
    ) {
      throw new IdentityRoleError("functions");
    }
    executable.push(`${f.schema_name}.${f.function_name}(${f.arguments})`);
  }
  if (!sameEntries(executable, IDENTITY_CONTRACT.functions)) {
    throw new IdentityRoleError("functions");
  }
}

// ── Startup check of the advisory-lock hardening (P8-9 O-9, D-O9-4) ───────────────────────────────
//
// `verifyAdvisoryPrivileges` checks, read-only, that the connection is the expected one of the five
// roles and that the database it is connected to is hardened exactly as ADVISORY_HARDENING_SQL
// leaves it. Exact in both directions: a missing grant refuses as well. In this order:
//   session_user = current_user = the role                                  → unexpected-role
//   not SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS           → elevated
//   NOINHERIT                                                               → inherits
//   no role membership in either direction                                  → membership
//   the advisory functions are exactly ADVISORY_FUNCTIONS, each once, all built in, and every
//   privilege value is known                                                → advisory-inventory
//   PUBLIC executes none; the role, itself or through any role it can reach (a database owner is
//   implicitly a member of pg_database_owner), executes nothing beyond ADVISORY_ALLOWED and holds
//   no grant option                                                         → advisory-excess
//   a role of ADVISORY_ALLOWED executes its function                        → advisory-missing
// A query that fails is rethrown unchanged: the caller reports it as a database failure, never as a
// verdict about the role. One check at startup, of this database only: no re-check while running
// (O-6) and nothing about other databases (D-O9-3).

/** The fixed, value-free reasons `verifyAdvisoryPrivileges` refuses a connection. */
export type AdvisoryPrivilegeFailure =
  | "unexpected-role"
  | "elevated"
  | "inherits"
  | "membership"
  | "advisory-inventory"
  | "advisory-excess"
  | "advisory-missing";

export class AdvisoryPrivilegeError extends Error {
  constructor(readonly detail: AdvisoryPrivilegeFailure) {
    super(`database role or advisory privileges refused: ${detail}`);
    this.name = "AdvisoryPrivilegeError";
  }
}

const reaches = (privilege: string) => `EXISTS (SELECT 1 FROM pg_catalog.pg_roles held
         WHERE pg_catalog.pg_has_role(r.oid, held.oid, 'MEMBER')
           AND pg_catalog.has_function_privilege(held.oid, a.oid, '${privilege}'))`;

/** One row per advisory function (one row with a NULL signature if there is none). */
export const ADVISORY_CHECK_SQL = `SELECT session_user::text AS session_role, current_user::text AS current_role,
       r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS elevated,
       r.rolinherit AS inherits,
       (SELECT count(*) FROM pg_catalog.pg_auth_members m
         WHERE m.member = r.oid OR m.roleid = r.oid)::text AS memberships,
       a.signature::text AS signature,
       a.oid < 16384::oid AND l.lanname = 'internal' AS built_in,
       pg_catalog.has_function_privilege('public', a.oid, 'EXECUTE') AS public_execute,
       ${reaches("EXECUTE")} AS execute,
       ${reaches("EXECUTE WITH GRANT OPTION")} AS grant_option
  FROM pg_catalog.pg_roles r
  LEFT JOIN (${ADVISORY_PROCS}) a ON true
  LEFT JOIN pg_catalog.pg_language l ON l.oid = a.prolang
 WHERE r.rolname = current_user`;

/** Refuses (AdvisoryPrivilegeError) unless `db` is `key`'s own login on a hardened database. */
export async function verifyAdvisoryPrivileges(db: CatalogQueryable, key: RoleKey): Promise<void> {
  if (!Object.hasOwn(ROLES, key)) throw new RangeError("role key");
  const role = ROLES[key];
  const rows = rowsOf(await db.query(ADVISORY_CHECK_SQL));
  if (rows === null || rows.length === 0) throw new AdvisoryPrivilegeError("advisory-inventory");
  const refuseIf = (detail: AdvisoryPrivilegeFailure, bad: (row: Row) => boolean) => {
    if (rows.some(bad)) throw new AdvisoryPrivilegeError(detail);
  };
  refuseIf("unexpected-role", (r) => r.session_role !== role || r.current_role !== role);
  refuseIf("elevated", (r) => r.elevated !== false);
  refuseIf("inherits", (r) => r.inherits !== false);
  refuseIf("membership", (r) => r.memberships !== "0");
  refuseIf(
    "advisory-inventory",
    (r) =>
      !isText(r.signature) ||
      r.built_in !== true ||
      [r.public_execute, r.execute, r.grant_option].some((v) => typeof v !== "boolean"),
  );
  const signatures = rows.map((r) => r.signature as string);
  if (!sameEntries(signatures, ADVISORY_FUNCTIONS)) {
    throw new AdvisoryPrivilegeError("advisory-inventory");
  }
  const keeps = (ADVISORY_ALLOWED.roles as readonly string[]).includes(role);
  const allowed = (r: Row) => keeps && r.signature === ADVISORY_ALLOWED.signature;
  refuseIf(
    "advisory-excess",
    (r) =>
      r.public_execute === true || r.grant_option === true || (r.execute === true && !allowed(r)),
  );
  refuseIf("advisory-missing", (r) => allowed(r) && r.execute !== true);
}
