// Least-privilege PostgreSQL roles (P8-7 hardening, OD-18.9). PLAY MONEY ONLY; LOCAL DEVELOPMENT.
//
// Administrator steps (a SUPERUSER, never the Authority):
//   bootstrapRoles   creates or updates the five login roles, cluster-wide, with passwords the
//                    operator supplies (never generated, printed or logged here);
//   prepareDatabase  per database: owner aquadive_migrator, CONNECT for the five roles only.
// Migrations 0003 (migrator, app, reader) and 0009 (identity, auditor) then grant the table
// privileges (as the schema owner).
//
// P8-9 Security & Roles (migration 0009, owner decisions D-1 … D-6): aquadive_identity (the
// identity service's future role; NOT used by the runtime yet) and aquadive_auditor (the read-only
// ledger reconciliation role, R-A). D-6: the bootstrap must run as a superuser. Since PostgreSQL 16
// a non-superuser CREATEROLE role receives an automatic ADMIN membership in every role it creates;
// migration 0009's self-check refuses any membership of the new roles, so bootstrapRoles refuses a
// non-superuser administrator before it changes anything.
//
// The Authority checks its own connection with `assertLeastPrivilege` before it acquires the
// lease, and refuses to run (fail closed) as a superuser, as an owner of the schema's tables, or
// with any privilege to delete, truncate or change the schema.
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

/**
 * Per database, connected TO that database as the administrator: the `public` schema belongs to
 * the migrator (on PostgreSQL 15+ it belongs to pg_database_owner, which prepareDatabase made the
 * migrator) and PUBLIC may not create in it.
 */
export async function prepareSchema(admin: Admin): Promise<void> {
  await admin.query(`ALTER SCHEMA public OWNER TO ${ROLES.migrator}`);
  await admin.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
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
