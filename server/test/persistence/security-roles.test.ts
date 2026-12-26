// P8-9 Security & Roles (migration 0009; owner decisions D-1 … D-6): the identity and auditor
// roles; and migration 0010, which revokes aquadive_app's 0005 identity privileges. The first part needs no database (the bootstrap's decisions on a scripted administrator
// connection: NOT database evidence). The second part runs against a REAL PostgreSQL
// (AQUADIVE_PG_TEST_URL; skipped, never passed, without it): the exact catalog, the migration's
// precondition and self-check refusing every widened variant, and both roles' live refusals.
//
// 0009's own self-check requires aquadive_app to KEEP its identity privileges (D-4), so it holds only
// at the 0009 boundary: those tests run on a database migrated through 0009 (databaseThrough). All
// others run on the final state.
//
// Cluster-wide changes (role attributes, memberships, ownership) are made only inside a
// transaction that is rolled back, so parallel suites sharing the cluster's roles never see them.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlState } from "../../src/persistence/db";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import {
  ADVISORY_ALLOWED,
  ADVISORY_CHECK_SQL,
  ADVISORY_FUNCTIONS,
  ADVISORY_HARDENING_SQL,
  type AdvisoryPrivilegeFailure,
  assertLeastPrivilege,
  bootstrapRoles,
  type CatalogQueryable,
  CONNECTION_LIMIT,
  IDENTITY_CONTRACT,
  IDENTITY_ROLE_SQL,
  prepareDatabase,
  prepareSchema,
  ROLES,
  type RoleKey,
  verifyAdvisoryPrivileges,
  verifyIdentityPrivileges,
  verifyIdentityRole,
} from "../../src/persistence/roles";
import { describePg, freshDatabase, MIGRATIONS, type TestDatabase } from "../helpers/pg";

const VERSION = "0009_p8_9_security_roles";
const REVOKE_VERSION = "0010_p8_9_identity_revoke";

/** A scripted administrator connection: records every statement. */
function fakeAdmin(superuser: boolean) {
  const log: string[] = [];
  return {
    log,
    escapeLiteral: (s: string) => `'${s.replace(/'/g, "''")}'`,
    async query(text: string) {
      log.push(text);
      if (/FROM pg_roles WHERE rolname = current_user/.test(text)) {
        return { rows: [{ rolsuper: superuser }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}
const PASSWORDS = Object.fromEntries(
  (Object.keys(ROLES) as RoleKey[]).map((k) => [k, `pw-${k}-0123456789abcdef`]),
) as Record<RoleKey, string>;

describe("P8-9 roles: bootstrap decisions (scripted administrator, NOT database evidence)", () => {
  it("five login roles; the two new ones are 0009's; the auditor is small and read-only by default", () => {
    expect(ROLES).toEqual({
      migrator: "aquadive_migrator",
      app: "aquadive_app",
      reader: "aquadive_reader",
      identity: "aquadive_identity",
      auditor: "aquadive_auditor",
    });
    expect(CONNECTION_LIMIT).toEqual({
      migrator: 4,
      app: 32,
      reader: 16,
      identity: 16,
      auditor: 2,
    });
  });

  it("D-6: a non-superuser administrator is refused before any role is created or altered", async () => {
    const admin = fakeAdmin(false);
    await expect(bootstrapRoles(admin as never, PASSWORDS)).rejects.toMatchObject({
      code: "not-superuser",
    });
    expect(admin.log.some((q) => /\b(CREATE|ALTER) ROLE\b/.test(q))).toBe(false);
    expect(admin.log[0]).toBe("BEGIN");
    expect(admin.log.at(-1)).toBe("ROLLBACK");
  });

  it("a superuser creates all five NOINHERIT, unelevated, with their session limits; then COMMIT", async () => {
    const admin = fakeAdmin(true);
    await bootstrapRoles(admin as never, PASSWORDS);
    expect(admin.log.at(-1)).toBe("COMMIT");
    for (const role of Object.values(ROLES)) {
      const create = admin.log.filter((q) => q.startsWith(`CREATE ROLE ${role} `));
      expect(create, role).toHaveLength(1);
      expect(create[0]).toMatch(
        /^CREATE ROLE \w+ LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT \d+ PASSWORD '/,
      );
      // No membership is ever granted (D-6).
      expect(admin.log.some((q) => /\bGRANT\b|\bIN ROLE\b|\bROLE\s+\w+\s+ADMIN\b/.test(q))).toBe(
        false,
      );
    }
    expect(admin.log).toContain(
      "ALTER ROLE aquadive_auditor SET default_transaction_read_only = on",
    );
    expect(admin.log).toContain("ALTER ROLE aquadive_auditor SET lock_timeout = '1s'");
    expect(admin.log).toContain("ALTER ROLE aquadive_identity SET statement_timeout = '5s'");
  });

  it("prepareDatabase gives CONNECT, and nothing else, to the five roles", async () => {
    const admin = fakeAdmin(true);
    await prepareDatabase(admin as never, "aqd_t_000000000000");
    expect(admin.log).toEqual([
      "ALTER DATABASE aqd_t_000000000000 OWNER TO aquadive_migrator",
      "REVOKE ALL ON DATABASE aqd_t_000000000000 FROM PUBLIC",
      "GRANT CONNECT ON DATABASE aqd_t_000000000000 TO aquadive_migrator, aquadive_app, aquadive_reader, aquadive_identity, aquadive_auditor",
    ]);
  });
});

describe("O-9 advisory-lock hardening (static and scripted administrator, NOT database evidence)", () => {
  const PAIRED = [
    "lock",
    "lock_shared",
    "unlock",
    "unlock_shared",
    "xact_lock",
    "xact_lock_shared",
  ].map((n) => `pg_advisory_${n}`);
  const TRY = ["lock", "lock_shared", "xact_lock", "xact_lock_shared"].map(
    (n) => `pg_try_advisory_${n}`,
  );

  it("the inventory is PostgreSQL 16's 21 signatures; app and migrator keep only xact_lock(bigint)", () => {
    const expected = [...PAIRED, ...TRY].flatMap((n) => [`${n}(bigint)`, `${n}(integer, integer)`]);
    expected.push("pg_advisory_unlock_all()");
    expect(expected).toHaveLength(21);
    expect([...ADVISORY_FUNCTIONS].sort()).toEqual(expected.sort());
    expect(Object.isFrozen(ADVISORY_FUNCTIONS)).toBe(true);
    expect(ADVISORY_ALLOWED).toEqual({
      signature: "pg_advisory_xact_lock(bigint)",
      roles: ["aquadive_app", "aquadive_migrator"],
    });
  });

  it("prepareSchema keeps its two statements and adds one atomic DO statement, with no transaction control", async () => {
    const admin = fakeAdmin(true);
    await prepareSchema(admin as never);
    expect(admin.log).toEqual([
      "ALTER SCHEMA public OWNER TO aquadive_migrator",
      "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
      ADVISORY_HARDENING_SQL,
    ]);
    expect(ADVISORY_HARDENING_SQL).toMatch(/^DO \$o9\$\n[\s\S]*\nEND\n\$o9\$$/);
    expect(ADVISORY_HARDENING_SQL).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|EXCEPTION WHEN)\b/);
  });

  it("the statement refuses before it changes anything, revokes all 21, grants only xact_lock(bigint), then verifies", () => {
    const sql = ADVISORY_HARDENING_SQL;
    const at = (needle: string) => {
      const i = sql.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const order = ["'AQ060'", "'AQ061'", "REVOKE ALL ON FUNCTION", "GRANT EXECUTE", "'AQ062'"];
    expect(order.map(at)).toEqual(order.map(at).sort((a, b) => a - b));
    const revoke = /REVOKE ALL ON FUNCTION\s+([\s\S]*?)\s+FROM ([^;]+);/.exec(sql)!;
    expect(revoke[1]!.split(",\n").map((f) => f.trim())).toEqual(
      ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`),
    );
    expect(revoke[2]!.split(", ")).toEqual(["PUBLIC", ...Object.values(ROLES)]);
    expect(sql.match(/\bGRANT EXECUTE ON\b[^;]+;/g)).toEqual([
      "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_xact_lock(bigint)\n    TO aquadive_app, aquadive_migrator;",
    ]);
    expect(sql).not.toMatch(/\bCASCADE\b|\bON DATABASE\b|\bALL FUNCTIONS\b/);
  });
});

describe("verifyAdvisoryPrivileges (D-O9-4; scripted catalog rows, NOT database evidence)", () => {
  type CheckRow = Record<string, unknown>;
  /** What the check reads as `key`'s own login on a hardened database. */
  const hardened = (key: RoleKey): CheckRow[] =>
    ADVISORY_FUNCTIONS.map((signature) => ({
      session_role: ROLES[key],
      current_role: ROLES[key],
      elevated: false,
      inherits: false,
      memberships: "0",
      signature,
      built_in: true,
      public_execute: false,
      execute: (key === "app" || key === "migrator") && signature === ADVISORY_ALLOWED.signature,
      grant_option: false,
    }));
  const verdict = async (result: unknown, key: RoleKey = "app") => {
    const sent: unknown[][] = [];
    const db = {
      query: async (...args: unknown[]) => {
        sent.push(args);
        return result as { rows: unknown[] };
      },
    };
    const outcome = await verifyAdvisoryPrivileges(db, key).then(
      () => "ok",
      (e: unknown) => {
        const { name, detail, message } = e as { name: string; detail: string; message: string };
        expect(name).toBe("AdvisoryPrivilegeError");
        expect(message).toBe(`database role or advisory privileges refused: ${detail}`);
        return detail;
      },
    );
    expect(sent).toEqual([[ADVISORY_CHECK_SQL]]); // one fixed query, no parameters
    return outcome;
  };
  const all = (patch: CheckRow, key: RoleKey = "app") => ({
    rows: hardened(key).map((r) => ({ ...r, ...patch })),
  });
  /** Changes only the row of `signature`. */
  const at = (signature: string, patch: CheckRow, key: RoleKey = "app") => ({
    rows: hardened(key).map((r) => (r.signature === signature ? { ...r, ...patch } : r)),
  });
  const ALLOWED = ADVISORY_ALLOWED.signature;
  const OTHER = "pg_advisory_lock(bigint)";

  it("each of the five roles passes with exactly its own policy, in any row order", async () => {
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      expect([key, await verdict({ rows: hardened(key) }, key)]).toEqual([key, "ok"]);
      expect(await verdict({ rows: hardened(key).reverse() }, key)).toBe("ok");
    }
  });

  it("no role passes as another, whatever its privileges", async () => {
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      for (const other of (Object.keys(ROLES) as RoleKey[]).filter((k) => k !== key)) {
        expect(await verdict({ rows: hardened(other) }, key)).toBe("unexpected-role");
      }
    }
  });

  it.each<[string, unknown, AdvisoryPrivilegeFailure]>([
    ["another session_user", all({ session_role: "postgres" }), "unexpected-role"],
    ["another current_user", all({ current_role: "postgres" }), "unexpected-role"],
    ["an unknown role (NULL)", all({ session_role: null }), "unexpected-role"],
    ["one row of another role", at(OTHER, { current_role: "aquadive_reader" }), "unexpected-role"],
    ["elevated attributes", all({ elevated: true }), "elevated"],
    ["elevated unknown (NULL)", all({ elevated: null }), "elevated"],
    ["INHERIT", all({ inherits: true }), "inherits"],
    ["inherits as text", all({ inherits: "false" }), "inherits"],
    ["a membership", all({ memberships: "1" }), "membership"],
    ["memberships as a number", all({ memberships: 0 }), "membership"],
    ["memberships missing", all({ memberships: undefined }), "membership"],
    ["no rows", { rows: [] }, "advisory-inventory"],
    ["a null result", null, "advisory-inventory"],
    ["no rows array", {}, "advisory-inventory"],
    ["a null row", { rows: [null] }, "advisory-inventory"],
    [
      "no advisory function at all (NULL signature)",
      { rows: [{ ...hardened("app")[0], signature: null, built_in: null }] },
      "advisory-inventory",
    ],
    ["a missing function", { rows: hardened("app").slice(1) }, "advisory-inventory"],
    [
      "the allowed function missing from the inventory",
      { rows: hardened("app").filter((r) => r.signature !== ALLOWED) },
      "advisory-inventory",
    ],
    [
      "a duplicated function",
      { rows: [...hardened("app"), hardened("app")[0]] },
      "advisory-inventory",
    ],
    [
      "a duplicate in place of another function",
      { rows: [...hardened("app").slice(1), hardened("app")[1]] },
      "advisory-inventory",
    ],
    [
      "an additional function",
      { rows: [...hardened("app"), { ...hardened("app")[0], signature: "pg_advisory_x()" }] },
      "advisory-inventory",
    ],
    ["a function that is not built in", at(OTHER, { built_in: false }), "advisory-inventory"],
    ["built_in unknown (NULL)", at(OTHER, { built_in: null }), "advisory-inventory"],
    ["PUBLIC access unknown (NULL)", at(OTHER, { public_execute: null }), "advisory-inventory"],
    ["EXECUTE as text", at(OTHER, { execute: "f" }), "advisory-inventory"],
    ["EXECUTE unknown on the allowed one", at(ALLOWED, { execute: null }), "advisory-inventory"],
    ["grant option missing", at(OTHER, { grant_option: undefined }), "advisory-inventory"],
    ["never hardened", all({ public_execute: true, execute: true }), "advisory-excess"],
    ["PUBLIC on the allowed function", at(ALLOWED, { public_execute: true }), "advisory-excess"],
    ["another function", at(OTHER, { execute: true }), "advisory-excess"],
    ["a grant option on the allowed one", at(ALLOWED, { grant_option: true }), "advisory-excess"],
    ["the allowed function not granted", at(ALLOWED, { execute: false }), "advisory-missing"],
  ])("app: refuses %s", async (_name, result, detail) => {
    expect(await verdict(result)).toBe(detail);
  });

  it("migrator must keep xact_lock(bigint); identity, reader and auditor must not have it", async () => {
    expect(await verdict(at(ALLOWED, { execute: false }, "migrator"), "migrator")).toBe(
      "advisory-missing",
    );
    for (const key of ["identity", "reader", "auditor"] as const) {
      expect(await verdict(at(ALLOWED, { execute: true }, key), key)).toBe("advisory-excess");
    }
  });

  it("a failing query is rethrown unchanged (the caller classifies it); an unknown role key is refused unasked", async () => {
    const failure = new Error("driver failure");
    const db = { query: () => Promise.reject(failure) };
    await expect(verifyAdvisoryPrivileges(db, "app")).rejects.toBe(failure);
    const never = { query: () => Promise.reject(new Error("must not be asked")) };
    for (const key of ["postgres", "toString", undefined]) {
      await expect(verifyAdvisoryPrivileges(never, key as never)).rejects.toThrow("role key");
    }
  });

  it("the check SQL is one fixed, read-only catalog query: no parameter, no write, no lock call, no role name", () => {
    expect(ADVISORY_CHECK_SQL.startsWith("SELECT ")).toBe(true);
    expect(ADVISORY_CHECK_SQL).not.toMatch(/;|\$\d|aquadive_/);
    expect(ADVISORY_CHECK_SQL).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|SET|CREATE|ALTER|DROP)\s+(INTO|ROLE|TABLE|ON|FROM)\b/,
    );
    expect(ADVISORY_CHECK_SQL).not.toMatch(/advisory\w*\(/);
  });
});

describe("P8-9 identity runtime role contract (static: the committed migration 0009, NOT database evidence)", () => {
  const sql = readFileSync(join(MIGRATIONS, `${VERSION}.sql`), "utf8").replace(/\r\n/g, "\n");

  it("IDENTITY_CONTRACT is exactly 0009's self-check lists for aquadive_identity and its GRANT EXECUTE", () => {
    const entries = [...sql.matchAll(/'aquadive_identity (\w+) (public\.[\w.]+)'/g)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    const tables = entries.filter((e) => e.split(".").length === 2);
    const columns = entries.filter((e) => e.split(".").length === 3);
    expect(tables.length + columns.length).toBe(entries.length);
    expect([...IDENTITY_CONTRACT.tables].sort()).toEqual([...tables].sort());
    expect([...IDENTITY_CONTRACT.columns].sort()).toEqual([...columns].sort());
    expect(IDENTITY_CONTRACT.tables).toHaveLength(3);
    expect(IDENTITY_CONTRACT.columns).toHaveLength(15);
    const execute = /GRANT EXECUTE ON FUNCTION ([^;]+?)\s+TO aquadive_identity;/.exec(sql);
    const functions = (execute?.[1] ?? "").split(",").map((f) => `public.${f.trim()}`);
    expect([...IDENTITY_CONTRACT.functions].sort()).toEqual(functions.sort());
    expect(Object.isFrozen(IDENTITY_CONTRACT.columns)).toBe(true);
  });

  it("the check SQL is fixed, catalog-only text: no parameter, no write, no role switch", () => {
    for (const [name, text] of Object.entries(IDENTITY_ROLE_SQL)) {
      expect(text.trimStart().startsWith("SELECT"), name).toBe(true);
      expect(text, name).not.toMatch(/\$\d/);
      expect(text, name).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|SET|CREATE|ALTER|DROP)\s+(INTO|ROLE|TABLE|ON|FROM)\b/,
      );
      expect(text, name).not.toMatch(/aquadive_/); // the role is current_user; the name is compared in code
    }
    // has_*_privilege without a role argument: always the connected role.
    expect(IDENTITY_ROLE_SQL.effective).not.toMatch(/has_\w+_privilege\(\s*r\./);
  });
});

/** 0010's text (LF) and its one DO block, the self-check. */
function revokeMigration(): { sql: string; check: string } {
  const sql = readFileSync(join(MIGRATIONS, `${REVOKE_VERSION}.sql`), "utf8").replace(
    /\r\n/g,
    "\n",
  );
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  if (blocks.length !== 1) throw new Error(`${REVOKE_VERSION}: expected exactly one self-check`);
  return { sql, check: blocks[0]! };
}

/** The statements of `sql` outside comments and DO blocks, one line each. */
const statementsOf = (sql: string) =>
  sql
    .replace(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm, "")
    .replace(/--.*$/gm, "")
    .split(";")
    .map((x) => x.replace(/\s+/g, " ").trim())
    .filter((x) => x !== "");

describe("P8-9 migration 0010 (static: the migration's text, NOT database evidence)", () => {
  const { sql, check } = revokeMigration();

  it("revokes exactly 0005's identity grants to aquadive_app, statement for statement, and does nothing else", () => {
    const granted = statementsOf(
      readFileSync(join(MIGRATIONS, "0005_p8_8_identity.sql"), "utf8").replace(/\r\n/g, "\n"),
    ).filter((x) => /^GRANT .* TO aquadive_app$/.test(x));
    expect(granted).toHaveLength(7);
    expect(statementsOf(sql).sort()).toEqual(
      granted
        .map((x) =>
          x.replace(/^GRANT /, "REVOKE ").replace(/ TO aquadive_app$/, " FROM aquadive_app"),
        )
        .sort(),
    );
  });

  it("the self-check asks each privilege function only for privileges it accepts", () => {
    // PostgreSQL 16 raises 22023 on any other name, which would fail the migration.
    const TABLE = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
    const COLUMN = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];
    const calls = [
      ...check.matchAll(/(has_\w+_privilege)\(((?:'[^']*'|[^()']|\([^()]*\))*)\)/g),
    ].map((c) => ({ fn: c[1]!, privileges: /'([^']*)'\s*$/.exec(c[2]!)![1]!.split(", ") }));
    expect(calls).toHaveLength([...check.matchAll(/has_\w+_privilege\(/g)].length);
    const accepted: Readonly<Record<string, readonly string[]>> = {
      has_table_privilege: TABLE,
      has_any_column_privilege: COLUMN,
      has_column_privilege: COLUMN,
      has_function_privilege: ["EXECUTE"],
    };
    for (const { fn, privileges } of calls) {
      for (const p of privileges) expect([fn, accepted[fn]?.includes(p)]).toEqual([fn, true]);
    }
    // Every table and every column privilege is forbidden to app on each identity table.
    const flat = check.replace(/\s+/g, " ");
    for (const t of ["players", "sessions", "ws_tickets"]) {
      expect(flat).toContain(
        `has_table_privilege('aquadive_app', 'public.${t}', '${TABLE.join(", ")}')`,
      );
      expect(flat).toContain(
        `has_any_column_privilege('aquadive_app', 'public.${t}', '${COLUMN.join(", ")}')`,
      );
    }
  });

  it("every retained table-level privilege it requires was granted at table level (0006 grants the ledger's INSERT per column)", () => {
    const grants = readMigrations(MIGRATIONS)
      .filter((m) => m.version < VERSION)
      .flatMap((m) => statementsOf(m.sql));
    const required = [
      ...check.matchAll(/NOT has_table_privilege\('aquadive_app', 'public\.(\w+)', '(\w+)'\)/g),
    ];
    expect(required.length).toBeGreaterThan(5);
    for (const [, table, privilege] of required) {
      const found = grants.some((g) => {
        const m = /^GRANT ([A-Z, ]+) ON ([\w, ]+) TO aquadive_app$/.exec(g);
        return (
          m !== null && m[1]!.split(", ").includes(privilege!) && m[2]!.split(", ").includes(table!)
        );
      });
      expect([table, privilege, found]).toEqual([table, privilege, true]);
    }
  });
});

/** 0009's two DO blocks: [precondition, self-check]. */
function blocksOf0009(): [string, string] {
  const sql = readFileSync(join(MIGRATIONS, `${VERSION}.sql`), "utf8").replace(/\r\n/g, "\n");
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  if (blocks.length !== 2) throw new Error(`${VERSION}: expected a precondition and a self-check`);
  return [blocks[0]!, blocks[1]!];
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => sqlState(e) ?? "no-sqlstate",
  );

/** Runs `sql` in its own transaction on `pool` (READ WRITE: the privilege, not the mode, refuses). */
async function txCode(pool: Pool, sql: string, values: unknown[] = []): Promise<string> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN READ WRITE");
    return await code(c.query(sql, values));
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    c.release();
  }
}

/** A fresh database migrated, as aquadive_migrator, through `last` only. */
async function databaseThrough(last: string): Promise<TestDatabase> {
  const db = await freshDatabase({ migrate: false });
  const dir = mkdtempSync(join(tmpdir(), "aqd-roles-"));
  try {
    const versions = readMigrations(MIGRATIONS)
      .map((m) => m.version)
      .filter((v) => v <= last);
    for (const v of versions) copyFileSync(join(MIGRATIONS, `${v}.sql`), join(dir, `${v}.sql`));
    const { applied } = await migrate(db.rolePool("migrator", { max: 1 }), dir);
    expect(applied).toEqual(versions);
    expect(applied.at(-1)).toBe(last);
    return db;
  } catch (error) {
    await db.drop();
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describePg("P8-9 migration 0009 on PostgreSQL: catalog, self-check, live refusals", () => {
  let db: TestDatabase;
  let admin: Pool;
  /** Migrated through 0009 only: where 0009's own precondition and self-check hold. */
  let db0009: TestDatabase;
  let admin0009: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
    db0009 = await databaseThrough(VERSION);
    admin0009 = db0009.pool({ max: 1 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
    await db0009?.drop();
  }, 60_000);

  it("is applied with its LF checksum; both roles login, NOINHERIT, unelevated, with no membership or ownership", async () => {
    const f = readMigrations(MIGRATIONS).find((m) => m.version === VERSION)!;
    const rec = await admin.query("SELECT sha256 FROM schema_migrations WHERE version = $1", [
      VERSION,
    ]);
    expect(rec.rows).toEqual([{ sha256: f.sha256 }]);
    const roles = await admin.query(
      `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb,
              rolreplication, rolbypassrls,
              (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) AS memberships,
              (SELECT count(*)::int FROM pg_shdepend d WHERE d.refobjid = r.oid AND d.deptype = 'o') AS owned
         FROM pg_roles r WHERE rolname IN ('aquadive_identity', 'aquadive_auditor') ORDER BY rolname`,
    );
    const plain = {
      rolcanlogin: true,
      rolinherit: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolbypassrls: false,
      memberships: 0,
      owned: 0,
    };
    expect(roles.rows).toEqual([
      { rolname: "aquadive_auditor", ...plain },
      { rolname: "aquadive_identity", ...plain },
    ]);
  });

  it("exact grants: the auditor reads only; the identity role has 0005's identity grants and nothing else", async () => {
    const grants = async (role: string) => {
      const t = await admin.query(
        `SELECT a.privilege_type || ' ' || c.relname || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END AS g
           FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE a.grantee = $1::regrole`,
        [role],
      );
      const col = await admin.query(
        `SELECT a.privilege_type || ' ' || c.relname || '.' || t.attname
                || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END AS g
           FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
           CROSS JOIN LATERAL aclexplode(t.attacl) a WHERE a.grantee = $1::regrole`,
        [role],
      );
      const fn = await admin.query(
        `SELECT p.proname AS g FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [role],
      );
      const sort = (r: { rows: { g: string }[] }) => r.rows.map((x) => x.g).sort();
      return { table: sort(t), column: sort(col), execute: sort(fn) };
    };
    expect(await grants("aquadive_auditor")).toEqual({
      table: [
        "SELECT ledger_accounts",
        "SELECT ledger_currencies",
        "SELECT ledger_entries",
        "SELECT ledger_transactions",
      ],
      column: [
        "SELECT authority_lease.epoch",
        "SELECT authority_lease.game",
        "SELECT players.id",
        "SELECT rounds.authority_epoch",
        "SELECT rounds.round_number",
        "SELECT schema_migrations.sha256",
        "SELECT schema_migrations.version",
      ],
      execute: [],
    });
    expect(await grants("aquadive_identity")).toEqual({
      table: ["SELECT players", "SELECT sessions", "SELECT ws_tickets"],
      column: [
        "INSERT players.id",
        "INSERT players.kind",
        "INSERT sessions.expires_at",
        "INSERT sessions.id",
        "INSERT sessions.player_id",
        "INSERT sessions.token_hash",
        "INSERT ws_tickets.expires_at",
        "INSERT ws_tickets.session_id",
        "INSERT ws_tickets.ticket_hash",
        "SELECT schema_migrations.sha256",
        "SELECT schema_migrations.version",
        "UPDATE sessions.last_seen_at",
        "UPDATE sessions.revoked_at",
        "UPDATE sessions.revoked_reason",
        "UPDATE ws_tickets.used_at",
      ],
      execute: ["identity_players_guard", "identity_sessions_guard", "identity_tickets_guard"],
    });
    const db0 = await admin.query(
      `SELECT r AS role, has_database_privilege(r, current_database(), 'CONNECT') AS c,
              has_database_privilege(r, current_database(), 'CREATE') AS cr,
              has_database_privilege(r, current_database(), 'TEMPORARY') AS t,
              has_schema_privilege(r, 'public', 'CREATE') AS sc
         FROM unnest(ARRAY['aquadive_auditor', 'aquadive_identity']) AS r ORDER BY 1`,
    );
    expect(db0.rows).toEqual([
      { role: "aquadive_auditor", c: true, cr: false, t: false, sc: false },
      { role: "aquadive_identity", c: true, cr: false, t: false, sc: false },
    ]);
  });

  it("at the 0009 boundary: the precondition refuses missing roles or a missing CONNECT (AQ010); the real catalog passes", async () => {
    const [pre] = blocksOf0009();
    const c = await admin0009.connect();
    try {
      await c.query(pre);
      for (const [what, ddl] of [
        ["auditor missing", "ALTER ROLE aquadive_auditor RENAME TO aqd_t_renamed_auditor"],
        ["identity missing", "ALTER ROLE aquadive_identity RENAME TO aqd_t_renamed_identity"],
        ["no CONNECT", `REVOKE CONNECT ON DATABASE ${db0009.name} FROM aquadive_auditor`],
      ] as const) {
        await c.query("BEGIN");
        try {
          await c.query(ddl);
          expect(await code(c.query(pre)), what).toBe("AQ010");
        } finally {
          await c.query("ROLLBACK");
        }
      }
      await c.query(pre);
    } finally {
      c.release();
    }
  });

  it("at the 0009 boundary: the self-check refuses every widened, narrowed or linked variant (AQ011); each is rolled back", async () => {
    const [, check] = blocksOf0009();
    const c: PoolClient = await admin0009.connect();
    try {
      await c.query(check); // the real catalog passes
      for (const [what, ddl] of [
        ["auditor INHERIT", "ALTER ROLE aquadive_auditor INHERIT"],
        ["identity CREATEDB", "ALTER ROLE aquadive_identity CREATEDB"],
        ["auditor NOLOGIN", "ALTER ROLE aquadive_auditor NOLOGIN"],
        ["auditor member of app", "GRANT aquadive_app TO aquadive_auditor"],
        ["app member of auditor (SET ROLE path in)", "GRANT aquadive_auditor TO aquadive_app"],
        ["identity member of reader", "GRANT aquadive_reader TO aquadive_identity"],
        ["auditor owns a table", "ALTER TABLE ledger_currencies OWNER TO aquadive_auditor"],
        [
          "identity owns a function",
          "ALTER FUNCTION aquadive_assert(boolean, text, text) OWNER TO aquadive_identity",
        ],
        ["auditor TEMPORARY", `GRANT TEMPORARY ON DATABASE ${db0009.name} TO aquadive_auditor`],
        [
          "identity CREATE on the database",
          `GRANT CREATE ON DATABASE ${db0009.name} TO aquadive_identity`,
        ],
        ["auditor CREATE on public", "GRANT CREATE ON SCHEMA public TO aquadive_auditor"],
        ["auditor INSERT on the ledger", "GRANT INSERT ON ledger_entries TO aquadive_auditor"],
        [
          "auditor UPDATE (epoch) on the lease",
          "GRANT UPDATE (epoch) ON authority_lease TO aquadive_auditor",
        ],
        [
          "auditor SELECT holder (wider read)",
          "GRANT SELECT (holder) ON authority_lease TO aquadive_auditor",
        ],
        ["auditor SELECT on sessions", "GRANT SELECT ON sessions TO aquadive_auditor"],
        [
          "auditor a grant option",
          "GRANT SELECT ON ledger_entries TO aquadive_auditor WITH GRANT OPTION",
        ],
        ["auditor read missing", "REVOKE SELECT ON ledger_entries FROM aquadive_auditor"],
        [
          "auditor EXECUTE on a lease function",
          "GRANT EXECUTE ON FUNCTION lease_transition_guard() TO aquadive_auditor",
        ],
        [
          "PUBLIC EXECUTE on a ledger function",
          "GRANT EXECUTE ON FUNCTION ledger_check_transaction(bigint) TO PUBLIC",
        ],
        ["PUBLIC write on the lease", "GRANT UPDATE (holder) ON authority_lease TO PUBLIC"],
        ["identity DELETE on sessions", "GRANT DELETE ON sessions TO aquadive_identity"],
        [
          "identity UPDATE on the lease",
          "GRANT UPDATE (expires_at) ON authority_lease TO aquadive_identity",
        ],
        ["identity INSERT on audit_log", "GRANT INSERT ON audit_log TO aquadive_identity"],
        [
          "identity a narrowed grant",
          "REVOKE UPDATE (used_at) ON ws_tickets FROM aquadive_identity",
        ],
        [
          "identity EXECUTE missing",
          "REVOKE EXECUTE ON FUNCTION identity_tickets_guard() FROM aquadive_identity",
        ],
        [
          "app lost a lease grant (D-4)",
          "REVOKE UPDATE (epoch) ON authority_lease FROM aquadive_app",
        ],
        [
          "app lost an identity grant (D-4)",
          "REVOKE UPDATE (revoked_at) ON sessions FROM aquadive_app",
        ],
        ["the 0008 guard missing", "DROP TRIGGER authority_lease_transition ON authority_lease"],
        [
          "the 0007 key missing",
          "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key",
        ],
      ] as const) {
        await c.query("BEGIN");
        try {
          await c.query(ddl);
          expect(await code(c.query(check)), what).toBe("AQ011");
        } finally {
          await c.query("ROLLBACK");
        }
      }
      await c.query(check); // every variant was rolled back
    } finally {
      c.release();
    }
  }, 60_000);

  it("G3: the auditor reads its columns, but every write, lock, DDL, TEMP, wider read and role switch fails (42501)", async () => {
    const auditor = db.rolePool("auditor", { max: 1 });
    expect((await auditor.query("SELECT count(*)::int AS n FROM authority_lease")).rows).toEqual([
      { n: 1 },
    ]);
    expect(await code(auditor.query("SELECT game, epoch FROM authority_lease"))).toBe("ok");
    expect(await code(auditor.query("SELECT count(*) FROM ledger_entries"))).toBe("ok");
    // Read-only by default (role setting): a write outside a READ WRITE transaction is 25006.
    expect(await code(auditor.query("DELETE FROM ledger_entries"))).toBe("25006");
    for (const sql of [
      "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('AQZ', 2, true)",
      "UPDATE ledger_accounts SET balance_minor = balance_minor",
      "DELETE FROM ledger_entries",
      "TRUNCATE audit_log",
      "UPDATE authority_lease SET expires_at = expires_at WHERE game = 'aquadive'",
      "UPDATE authority_lease SET expires_at = '-infinity' WHERE game = 'aquadive'",
      "SELECT epoch FROM authority_lease WHERE game = 'aquadive' FOR KEY SHARE",
      "SELECT id FROM ledger_accounts FOR UPDATE",
      "INSERT INTO audit_log (actor, write_epoch, action, subject) VALUES ('x', 1, 'authority.acquired', 'aquadive')",
      "SELECT holder FROM authority_lease",
      "SELECT * FROM sessions",
      "SELECT * FROM audit_log",
      "CREATE TABLE aqd_t_auditor (x int)",
      "CREATE TEMP TABLE aqd_t_auditor (x int)",
      "SET ROLE aquadive_app",
      "SELECT aquadive_assert(true, 'AQ001', 'x')", // a regular public function: no EXECUTE
    ]) {
      expect(await txCode(auditor, sql), sql).toBe("42501");
    }
    expect((await assertLeastPrivilege(auditor)).role).toBe("aquadive_auditor");
  });

  it("G4: the identity role runs the identity store, and cannot touch the ledger, lease, audit or another role's backend (42501)", async () => {
    const identity = db.rolePool("identity", { max: 2 });
    const store = new PgIdentityStore(identity);
    const token = randomBytes(32);
    const tokenHash = createHash("sha256").update(token).digest();
    await store.createGuest({
      playerId: randomUUID(),
      sessionId: randomUUID(),
      tokenHash,
      absoluteSeconds: 3600,
    });
    expect(await store.authenticate(tokenHash, 3600)).not.toBeNull();
    for (const sql of [
      "SELECT * FROM ledger_accounts",
      "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('AQZ', 2, true)",
      "UPDATE authority_lease SET expires_at = expires_at WHERE game = 'aquadive'",
      "SELECT epoch FROM authority_lease",
      "INSERT INTO audit_log (actor, write_epoch, action, subject) VALUES ('x', 1, 'scheduler.halted', 'aquadive')",
      "SELECT * FROM rounds",
      "DELETE FROM sessions",
      "SET ROLE aquadive_app",
    ]) {
      expect(await txCode(identity, sql), sql).toBe("42501");
    }
    const app = db.rolePool("app", { max: 1 });
    const appClient = await app.connect();
    try {
      const pid = (await appClient.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      expect(await txCode(identity, "SELECT pg_terminate_backend($1::integer)", [pid])).toBe(
        "42501",
      );
    } finally {
      appClient.release();
    }
    expect((await assertLeastPrivilege(identity)).role).toBe("aquadive_identity");
  });

  it("identity runtime R1 + R2 pass for the real aquadive_identity login and refuse every other login", async () => {
    const identity = db.rolePool("identity", { max: 1 });
    await verifyIdentityRole(identity);
    await verifyIdentityPrivileges(identity);
    for (const key of ["app", "reader", "auditor", "migrator"] as const) {
      await expect(verifyIdentityRole(db.rolePool(key, { max: 1 })), key).rejects.toMatchObject({
        name: "IdentityRoleError",
        detail: "unexpected-role",
      });
    }
    await expect(verifyIdentityRole(admin)).rejects.toMatchObject({ detail: "unexpected-role" });
    // R2 alone also refuses aquadive_app: its Authority, lease and ledger grants exceed 0009's.
    await expect(verifyIdentityPrivileges(db.rolePool("app", { max: 1 }))).rejects.toMatchObject({
      detail: "grants",
    });
  });

  /**
   * Runs `ddl` as the administrator, then the check as aquadive_identity (SET LOCAL ROLE) in the
   * same transaction, which is rolled back: cluster-wide changes are never visible to other suites.
   */
  async function asIdentityAfter(
    ddl: string,
    check: (c: CatalogQueryable) => Promise<void>,
  ): Promise<string> {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      if (ddl !== "") await c.query(ddl);
      await c.query("SET LOCAL ROLE aquadive_identity");
      return await check(c).then(
        () => "ok",
        (e: unknown) => (e as { detail?: string }).detail ?? `error:${sqlState(e) ?? "none"}`,
      );
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  }
  /**
   * Under SET ROLE session_user is the administrator, which R1 refuses first (unexpected-role).
   * To reach R1's later checks on the REAL catalog row, this adapter replaces only session_role,
   * and only after checking that current_role is aquadive_identity.
   */
  const asLogin = (c: CatalogQueryable): CatalogQueryable => ({
    async query(text) {
      const r = await c.query(text);
      if (text !== IDENTITY_ROLE_SQL.role) return r;
      const [row] = r.rows as Record<string, unknown>[];
      expect(row?.current_role).toBe("aquadive_identity");
      return { rows: [{ ...row, session_role: row?.current_role }] };
    },
  });

  it("R1 on the real catalog: SET ROLE is refused; each widened role attribute, membership, ownership or CREATE is detected (rolled back)", async () => {
    expect(await asIdentityAfter("", verifyIdentityRole)).toBe("unexpected-role");
    expect(await asIdentityAfter("", (c) => verifyIdentityRole(asLogin(c)))).toBe("ok");
    for (const [ddl, detail] of [
      ["ALTER ROLE aquadive_identity CREATEDB", "elevated"],
      ["ALTER ROLE aquadive_identity BYPASSRLS", "elevated"],
      ["ALTER ROLE aquadive_identity INHERIT", "inherits"],
      ["GRANT aquadive_reader TO aquadive_identity", "membership"],
      ["GRANT aquadive_identity TO aquadive_app", "membership"],
      ["ALTER FUNCTION aquadive_assert(boolean, text, text) OWNER TO aquadive_identity", "owner"],
      ["ALTER TABLE ledger_currencies OWNER TO aquadive_identity", "owner"],
      [`GRANT CREATE ON DATABASE ${db.name} TO aquadive_identity`, "create"],
      [`GRANT TEMPORARY ON DATABASE ${db.name} TO aquadive_identity`, "create"],
      ["GRANT CREATE ON SCHEMA public TO aquadive_identity", "create"],
    ] as const) {
      expect(await asIdentityAfter(ddl, (c) => verifyIdentityRole(asLogin(c))), ddl).toBe(detail);
    }
  });

  it("R2 on the real catalog: exact 0009 privileges pass; every widened, narrowed or PUBLIC variant is refused (rolled back)", async () => {
    expect(await asIdentityAfter("", verifyIdentityPrivileges)).toBe("ok");
    for (const [ddl, detail] of [
      ["GRANT SELECT ON rounds TO aquadive_identity", "grants"],
      ["GRANT SELECT (holder) ON authority_lease TO aquadive_identity", "grants"],
      ["GRANT UPDATE (expires_at) ON authority_lease TO aquadive_identity", "grants"],
      ["GRANT SELECT ON ledger_accounts TO aquadive_identity", "grants"],
      ["GRANT INSERT ON audit_log TO aquadive_identity", "grants"],
      ["GRANT DELETE ON sessions TO aquadive_identity", "grants"],
      ["GRANT TRUNCATE ON ws_tickets TO aquadive_identity", "grants"],
      ["GRANT SELECT ON schema_migrations TO aquadive_identity", "grants"],
      ["GRANT SELECT ON sessions TO aquadive_identity WITH GRANT OPTION", "grants"],
      ["REVOKE UPDATE (used_at) ON ws_tickets FROM aquadive_identity", "grants"],
      ["REVOKE SELECT (sha256) ON schema_migrations FROM aquadive_identity", "grants"],
      ["GRANT SELECT ON players TO PUBLIC", "grants"],
      ["GRANT SELECT ON ledger_entries TO PUBLIC", "grants"],
      ["GRANT UPDATE (holder) ON authority_lease TO PUBLIC", "grants"],
      [
        "CREATE SEQUENCE aqd_t_identity_seq; GRANT USAGE ON SEQUENCE aqd_t_identity_seq TO aquadive_identity",
        "grants",
      ],
      ["GRANT EXECUTE ON FUNCTION lease_transition_guard() TO aquadive_identity", "functions"],
      ["GRANT EXECUTE ON FUNCTION ledger_check_transaction(bigint) TO PUBLIC", "functions"],
      ["GRANT EXECUTE ON FUNCTION identity_players_guard() TO PUBLIC", "functions"],
      [
        "GRANT EXECUTE ON FUNCTION identity_players_guard() TO aquadive_identity WITH GRANT OPTION",
        "functions",
      ],
      ["REVOKE EXECUTE ON FUNCTION identity_tickets_guard() FROM aquadive_identity", "functions"],
      // A new function keeps PostgreSQL's default PUBLIC EXECUTE.
      ["CREATE FUNCTION aqd_t_identity_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'", "functions"],
    ] as const) {
      expect(await asIdentityAfter(ddl, verifyIdentityPrivileges), ddl).toBe(detail);
    }
    expect(await asIdentityAfter("", verifyIdentityPrivileges)).toBe("ok"); // all rolled back
  }, 60_000);
});

describePg(
  "P8-9 migration 0010 on PostgreSQL: aquadive_app's identity privileges are revoked",
  () => {
    let db: TestDatabase;
    let admin: Pool;
    beforeAll(async () => {
      db = await freshDatabase();
      admin = db.pool({ max: 1 });
    }, 60_000);
    afterAll(async () => {
      await db?.drop();
    }, 60_000);

    /** Every ACL entry on public's relations, columns and functions, for every grantee. */
    const aclOf = async (pool: Pool): Promise<string[]> =>
      (
        await pool.query(
          `WITH acl AS (
           SELECT c.relname::text AS obj, a.* FROM pg_class c
             CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.relnamespace = 'public'::regnamespace
           UNION ALL
           SELECT c.relname || '.' || t.attname, a.* FROM pg_attribute t
             JOIN pg_class c ON c.oid = t.attrelid
             CROSS JOIN LATERAL aclexplode(t.attacl) a WHERE c.relnamespace = 'public'::regnamespace
           UNION ALL
           SELECT p.oid::regprocedure::text, a.* FROM pg_proc p
             CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE p.pronamespace = 'public'::regnamespace)
         SELECT CASE grantee WHEN 0 THEN 'PUBLIC' ELSE grantee::regrole::text END || ' ' || privilege_type
                || ' ' || obj || CASE WHEN is_grantable THEN ' +grant' ELSE '' END AS g
           FROM acl ORDER BY 1`,
        )
      ).rows.map((r) => r.g as string);

    it("0009 → 0010: app runs the identity store before and is refused after (42501); exactly 0005's 19 grants disappear, for app only; data is unchanged", async () => {
      const staged = await databaseThrough(VERSION);
      try {
        const owner = staged.pool({ max: 1 });
        const app = new PgIdentityStore(staged.rolePool("app", { max: 1 }));
        const identity = new PgIdentityStore(staged.rolePool("identity", { max: 1 }));
        const digest = () => createHash("sha256").update(randomBytes(32)).digest();
        const guest = (tokenHash: Buffer) => ({
          playerId: randomUUID(),
          sessionId: randomUUID(),
          tokenHash,
          absoluteSeconds: 3600,
        });
        // At the 0009 boundary (D-4) the runtime role still runs every identity operation.
        const [tokenHash, ticketHash, spare] = [digest(), digest(), digest()];
        const g = guest(tokenHash);
        await app.createGuest(g);
        expect(await app.authenticate(tokenHash, 3600)).toMatchObject({ playerId: g.playerId });
        expect(await app.issueTicket(g.sessionId, ticketHash, 30, 3600)).not.toBeNull();
        expect(await app.redeemTicket(ticketHash, 3600)).toMatchObject({ playerId: g.playerId });
        expect(await app.liveSessions([g.sessionId], 3600)).toEqual(new Set([g.sessionId]));
        const ended = digest();
        await app.createGuest(guest(ended));
        expect(await app.revokeByToken(ended, "logout")).toMatchObject({ revokedNow: true });
        expect(await app.issueTicket(g.sessionId, spare, 30, 3600)).not.toBeNull();

        const rows = async () =>
          (
            await owner.query(
              `SELECT (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM players p) AS players,
                    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sessions s) AS sessions,
                    (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.ticket_hash) FROM ws_tickets k) AS tickets`,
            )
          ).rows[0];
        const [aclBefore, rowsBefore] = [await aclOf(owner), await rows()];
        const { applied } = await migrate(staged.rolePool("migrator", { max: 1 }), MIGRATIONS);
        expect(applied).toEqual([REVOKE_VERSION]);
        const aclAfter = await aclOf(owner);
        expect(await rows()).toEqual(rowsBefore);

        expect(aclAfter.filter((g) => !aclBefore.includes(g))).toEqual([]);
        expect(aclBefore.filter((g) => !aclAfter.includes(g)).sort()).toEqual(
          [
            "EXECUTE identity_players_guard()",
            "EXECUTE identity_sessions_guard()",
            "EXECUTE identity_tickets_guard()",
            "INSERT players.id",
            "INSERT players.kind",
            "INSERT sessions.expires_at",
            "INSERT sessions.id",
            "INSERT sessions.player_id",
            "INSERT sessions.token_hash",
            "INSERT ws_tickets.expires_at",
            "INSERT ws_tickets.session_id",
            "INSERT ws_tickets.ticket_hash",
            "SELECT players",
            "SELECT sessions",
            "SELECT ws_tickets",
            "UPDATE sessions.last_seen_at",
            "UPDATE sessions.revoked_at",
            "UPDATE sessions.revoked_reason",
            "UPDATE ws_tickets.used_at",
          ]
            .map((g) => `aquadive_app ${g}`)
            .sort(),
        );

        // Refused on the SAME connections that worked before.
        for (const [what, run] of [
          ["createGuest", () => app.createGuest(guest(digest()))],
          ["authenticate", () => app.authenticate(tokenHash, 3600)],
          ["issueTicket", () => app.issueTicket(g.sessionId, digest(), 30, 3600)],
          ["redeemTicket", () => app.redeemTicket(spare, 3600)],
          ["revoke", () => app.revoke(g.sessionId, "admin")],
          ["revokeByToken", () => app.revokeByToken(tokenHash, "logout")],
          ["liveSessions", () => app.liveSessions([g.sessionId], 3600)],
        ] as [string, () => Promise<unknown>][]) {
          expect([what, await code(run())]).toEqual([what, "42501"]);
        }
        expect(await rows()).toEqual(rowsBefore);
        // The identity role takes over the sessions and tickets app created.
        expect(await identity.redeemTicket(spare, 3600)).toMatchObject({ playerId: g.playerId });
        expect(await identity.revoke(g.sessionId, "admin")).toBe(true);
      } finally {
        await staged.drop();
      }
    }, 60_000);

    it("is applied with its LF checksum; its self-check passes and refuses every regranted, lost or changed privilege (AQ011; rolled back)", async () => {
      const f = readMigrations(MIGRATIONS).find((m) => m.version === REVOKE_VERSION)!;
      const rec = await admin.query("SELECT sha256 FROM schema_migrations WHERE version = $1", [
        REVOKE_VERSION,
      ]);
      expect(rec.rows).toEqual([{ sha256: f.sha256 }]);
      const { check } = revokeMigration();
      const c = await admin.connect();
      try {
        await c.query(check); // the real catalog passes
        for (const ddl of [
          // 1. app regains an identity privilege: table level…
          ...["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"].flatMap(
            (p) =>
              ["players", "sessions", "ws_tickets"].map(
                (t) => `GRANT ${p} ON ${t} TO aquadive_app`,
              ),
          ),
          // …or on one column only…
          "GRANT SELECT (id) ON players TO aquadive_app",
          "GRANT SELECT (token_hash) ON sessions TO aquadive_app",
          "GRANT SELECT (ticket_hash) ON ws_tickets TO aquadive_app",
          "GRANT INSERT (id) ON players TO aquadive_app",
          "GRANT UPDATE (revoked_at) ON sessions TO aquadive_app",
          "GRANT UPDATE (used_at) ON ws_tickets TO aquadive_app",
          "GRANT REFERENCES (id) ON players TO aquadive_app",
          // …or through PUBLIC, or a guard function.
          "GRANT SELECT (id) ON players TO PUBLIC",
          "GRANT DELETE ON sessions TO PUBLIC",
          "GRANT EXECUTE ON FUNCTION identity_players_guard() TO aquadive_app",
          "GRANT EXECUTE ON FUNCTION identity_sessions_guard() TO aquadive_app",
          "GRANT EXECUTE ON FUNCTION identity_tickets_guard() TO PUBLIC",
          // 2. app loses a privilege it must keep.
          "REVOKE UPDATE (epoch) ON authority_lease FROM aquadive_app",
          "REVOKE INSERT ON audit_log FROM aquadive_app",
          "REVOKE INSERT (idempotency_key) ON ledger_transactions FROM aquadive_app",
          "REVOKE INSERT (amount_minor) ON ledger_entries FROM aquadive_app",
          "REVOKE UPDATE (balance_minor) ON ledger_accounts FROM aquadive_app",
          "REVOKE EXECUTE ON FUNCTION lease_transition_guard() FROM aquadive_app",
          // 3. a 0009 role loses one of its privileges.
          "REVOKE SELECT ON sessions FROM aquadive_identity",
          "REVOKE UPDATE (used_at) ON ws_tickets FROM aquadive_identity",
          "REVOKE EXECUTE ON FUNCTION identity_players_guard() FROM aquadive_identity",
          "REVOKE SELECT (id) ON players FROM aquadive_auditor",
        ]) {
          await c.query("BEGIN");
          try {
            await c.query(ddl);
            expect([ddl, await code(c.query(check))]).toEqual([ddl, "AQ011"]);
          } finally {
            await c.query("ROLLBACK");
          }
        }
        await c.query(check); // every variant was rolled back
      } finally {
        c.release();
      }
    }, 60_000);

    it("0009's self-check refuses the 0010 state (AQ011): it holds only at its own boundary", async () => {
      const [pre, check] = blocksOf0009();
      expect(await code(admin.query(pre))).toBe("ok");
      expect(await code(admin.query(check))).toBe("AQ011");
    });
  },
);

/** SQL argument list for one signature of ADVISORY_FUNCTIONS (arbitrary keys, never contended). */
const advisoryCall = (signature: string) =>
  `SELECT ${signature.replace(/\(.*\)$/, "")}(${
    signature.endsWith("()") ? "" : signature.endsWith("(bigint)") ? "919191::bigint" : "9191, 9191"
  })`;

describePg("O-9 advisory-lock hardening on PostgreSQL (prepareSchema, per database)", () => {
  let db: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase(); // prepareDatabase + prepareSchema + every migration
    admin = db.pool({ max: 2 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  /** The stored ACL of every advisory function of this database. */
  const advisoryAcl = async (pool: Pool) =>
    (
      await pool.query(
        `SELECT p.oid::regprocedure::text AS f, p.proacl::text AS acl FROM pg_proc p
          WHERE p.pronamespace = 'pg_catalog'::regnamespace
            AND p.proname ~ '^pg_(try_)?advisory_' ORDER BY 1`,
      )
    ).rows as { f: string; acl: string | null }[];
  const publicCanRun = async (pool: Pool) =>
    (
      await pool.query(
        `SELECT count(*)::int AS n FROM pg_proc p
          WHERE p.pronamespace = 'pg_catalog'::regnamespace
            AND p.proname ~ '^pg_(try_)?advisory_'
            AND has_function_privilege('public', p.oid, 'EXECUTE')`,
      )
    ).rows[0].n as number;

  /** prepareSchema after `ddl`, on the administrator in one transaction that is rolled back. */
  async function prepareAfter(ddl: string): Promise<string> {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(ddl);
      return await code(prepareSchema(c));
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  }

  it("the server's inventory is exactly the 21 expected signatures; PUBLIC executes none", async () => {
    const r = await admin.query(
      `SELECT proname || '(' || oidvectortypes(proargtypes) || ')' AS s FROM pg_proc
        WHERE pronamespace = 'pg_catalog'::regnamespace AND proname ~ '^pg_(try_)?advisory_'`,
    );
    expect(r.rows.map((x) => x.s as string).sort()).toEqual([...ADVISORY_FUNCTIONS].sort());
    expect(await publicCanRun(admin)).toBe(0);
  });

  it("effective matrix over every reachable role: app and migrator xact_lock(bigint) only; identity, reader, auditor nothing", async () => {
    const r = await admin.query(
      `SELECT login.rolname AS role,
              p.proname || '(' || oidvectortypes(p.proargtypes) || ')' AS s
         FROM pg_roles login
         JOIN pg_roles held ON pg_has_role(login.oid, held.oid, 'MEMBER')
        CROSS JOIN pg_proc p
        WHERE login.rolname = ANY ($1) AND p.pronamespace = 'pg_catalog'::regnamespace
          AND p.proname ~ '^pg_(try_)?advisory_'
          AND has_function_privilege(held.oid, p.oid, 'EXECUTE')
        ORDER BY 1, 2`,
      [Object.values(ROLES)],
    );
    expect(r.rows).toEqual(
      ADVISORY_ALLOWED.roles.map((role) => ({ role, s: ADVISORY_ALLOWED.signature })),
    );
  });

  it("live: only app and migrator run xact_lock(bigint); every other call by any of the five roles is 42501", async () => {
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      const pool = db.rolePool(key, { max: 1 });
      const keeps = key === "app" || key === "migrator";
      for (const f of ADVISORY_FUNCTIONS) {
        const want = keeps && f === ADVISORY_ALLOWED.signature ? "ok" : "42501";
        expect([key, f, await txCode(pool, advisoryCall(f))]).toEqual([key, f, want]);
      }
    }
  }, 60_000);

  it("repeat and concurrent runs leave the same ACLs; grants to other roles and unrelated functions are preserved", async () => {
    const own = await freshDatabase({ migrate: false });
    try {
      const pool = own.pool({ max: 2 });
      await pool.query(
        "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO pg_monitor",
      );
      const unrelated = async () =>
        (
          await pool.query(
            `SELECT proname, proacl::text AS acl FROM pg_proc
              WHERE proname IN ('hashtext', 'pg_sleep', 'pg_backend_pid') ORDER BY 1, 2`,
          )
        ).rows;
      const [acl, other] = [await advisoryAcl(pool), await unrelated()];
      const run = async () => {
        const c = await pool.connect();
        try {
          await prepareSchema(c);
        } finally {
          c.release();
        }
      };
      await run();
      // Only the hardening statement serializes itself; the two schema statements do not.
      await Promise.all([pool.query(ADVISORY_HARDENING_SQL), pool.query(ADVISORY_HARDENING_SQL)]);
      expect(await advisoryAcl(pool)).toEqual(acl);
      expect(await unrelated()).toEqual(other);
      expect(
        (
          await pool.query(
            "SELECT has_function_privilege('pg_monitor', 'pg_advisory_lock(bigint)', 'EXECUTE') AS x",
          )
        ).rows,
      ).toEqual([{ x: true }]);
    } finally {
      await own.drop();
    }
  }, 60_000);

  it("direct grants to the five roles are removed; inherited or SET ROLE access, a non-superuser and an unknown function are refused (rolled back)", async () => {
    const direct = ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(", ");
    expect(
      await prepareAfter(
        `GRANT EXECUTE ON FUNCTION ${direct} TO PUBLIC;
         GRANT EXECUTE ON FUNCTION ${direct} TO ${Object.values(ROLES).join(", ")}`,
      ),
    ).toBe("ok");
    for (const [ddl, sqlstate] of [
      ["GRANT aquadive_app TO aquadive_identity", "AQ062"],
      ["GRANT aquadive_migrator TO aquadive_reader", "AQ062"],
      [
        "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO pg_monitor; GRANT pg_monitor TO aquadive_auditor",
        "AQ062",
      ],
      [
        "CREATE FUNCTION pg_catalog.pg_advisory_aqd_t() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        "AQ061",
      ],
      ["SET LOCAL ROLE aquadive_migrator", "AQ060"], // owns public: only the DO statement refuses
    ] as const) {
      expect([ddl, await prepareAfter(ddl)]).toEqual([ddl, sqlstate]);
    }
    expect(await publicCanRun(admin)).toBe(0);
  }, 60_000);

  it("a failure after the REVOKE leaves no partial hardening (committed state, autocommit)", async () => {
    const own = await freshDatabase({ migrate: false });
    try {
      const pool = own.pool({ max: 2 });
      const all = ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(", ");
      const c = await pool.connect();
      try {
        // Back to PostgreSQL's open default, plus a grant by another grantor, which a
        // superuser's REVOKE does not remove: the final verification must then refuse.
        await c.query(`GRANT EXECUTE ON FUNCTION ${all} TO PUBLIC`);
        await c.query(
          "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO pg_monitor WITH GRANT OPTION",
        );
        await c.query("SET ROLE pg_monitor");
        await c.query(
          "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO aquadive_reader",
        );
        await c.query("RESET ROLE");
        const before = await advisoryAcl(pool);
        expect(await code(prepareSchema(c))).toBe("AQ062");
        expect(await advisoryAcl(pool)).toEqual(before);
        expect(await publicCanRun(pool)).toBe(ADVISORY_FUNCTIONS.length);
      } finally {
        c.release();
      }
    } finally {
      await own.drop();
    }
  }, 60_000);

  // ── verifyAdvisoryPrivileges (D-O9-4) on the real catalog ─────────────────────────────────────
  const CHECKED = ["identity", "app", "migrator"] as const;
  const detailOf = (p: Promise<unknown>) =>
    p.then(
      () => "ok",
      (e: unknown) => (e as { detail?: string }).detail ?? `error:${sqlState(e) ?? "none"}`,
    );
  /**
   * The check as `key` (SET LOCAL ROLE) after the administrator's `ddl`, rolled back. Only
   * session_role is replaced (it is the administrator), after current_role was checked.
   */
  async function verdictAfter(ddl: string, key: RoleKey, asLogin = true): Promise<string> {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      if (ddl !== "") await c.query(ddl);
      await c.query(`SET LOCAL ROLE ${ROLES[key]}`);
      const login: CatalogQueryable = {
        async query(text) {
          const r = await c.query(text);
          return {
            rows: (r.rows as Record<string, unknown>[]).map((row) => {
              expect(row.current_role).toBe(ROLES[key]);
              return { ...row, session_role: row.current_role };
            }),
          };
        },
      };
      return await detailOf(verifyAdvisoryPrivileges(asLogin ? login : c, key));
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  }

  it("startup check: the five real logins pass as themselves; every other login and SET ROLE are refused", async () => {
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      const pool = db.rolePool(key, { max: 1 });
      for (const as of Object.keys(ROLES) as RoleKey[]) {
        const want = as === key ? "ok" : "unexpected-role";
        expect([key, as, await detailOf(verifyAdvisoryPrivileges(pool, as))]).toEqual([
          key,
          as,
          want,
        ]);
      }
    }
    for (const key of CHECKED) {
      expect(await detailOf(verifyAdvisoryPrivileges(admin, key))).toBe("unexpected-role");
      expect(await verdictAfter("", key, false)).toBe("unexpected-role");
      expect(await verdictAfter("", key)).toBe("ok");
    }
  }, 60_000);

  it("startup check: refused on a database that is not hardened, passes after prepareSchema", async () => {
    const own = await freshDatabase({ migrate: false });
    try {
      const owner = own.pool({ max: 1 });
      const every = ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(", ");
      const verdicts = () =>
        Promise.all(
          CHECKED.map((k) => detailOf(verifyAdvisoryPrivileges(own.rolePool(k, { max: 1 }), k))),
        );
      await owner.query(`GRANT EXECUTE ON FUNCTION ${every} TO PUBLIC`); // PostgreSQL's default
      expect(await verdicts()).toEqual(["advisory-excess", "advisory-excess", "advisory-excess"]);
      const c = await owner.connect();
      try {
        await prepareSchema(c);
      } finally {
        c.release();
      }
      expect(await verdicts()).toEqual(["ok", "ok", "ok"]);
    } finally {
      await own.drop();
    }
  }, 60_000);

  it("startup check: every widened, narrowed or linked variant is refused (rolled back)", async () => {
    const grant = (f: string, to: string) => `GRANT EXECUTE ON FUNCTION pg_catalog.${f} TO ${to}`;
    const kept = ADVISORY_ALLOWED.signature;
    for (const key of CHECKED) {
      const role = ROLES[key];
      const cases: [string, string][] = [
        [grant("pg_advisory_lock(bigint)", "PUBLIC"), "advisory-excess"],
        [grant(kept, "PUBLIC"), "advisory-excess"],
        [grant("pg_try_advisory_lock(integer, integer)", role), "advisory-excess"],
        [grant("pg_advisory_unlock_all()", role), "advisory-excess"],
        [grant(kept, `${role} WITH GRANT OPTION`), "advisory-excess"],
        [
          "CREATE FUNCTION pg_catalog.pg_advisory_aqd_t() RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "advisory-inventory",
        ],
        [`GRANT pg_monitor TO ${role}`, "membership"],
        [`GRANT ${role} TO aquadive_reader`, "membership"],
        [`ALTER ROLE ${role} INHERIT`, "inherits"],
        [`ALTER ROLE ${role} CREATEDB`, "elevated"],
      ];
      if (key !== "identity") {
        cases.push([
          `REVOKE EXECUTE ON FUNCTION pg_catalog.${kept} FROM ${role}`,
          "advisory-missing",
        ]);
      }
      // The migrator owns the database, so it is implicitly a member of pg_database_owner.
      cases.push([
        grant("pg_advisory_lock(bigint)", "pg_database_owner"),
        key === "migrator" ? "advisory-excess" : "ok",
      ]);
      for (const [ddl, want] of cases) {
        expect([key, ddl, await verdictAfter(ddl, key)]).toEqual([key, ddl, want]);
      }
      expect(await verdictAfter("", key)).toBe("ok"); // all rolled back
    }
  }, 60_000);
});
