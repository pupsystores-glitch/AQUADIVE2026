// P8-8 runtime identity wiring (main.ts, config.ts parseIdentityConfig, identity-runtime.ts), with
// the P8-9 identity runtime adoption (owner decisions O-1 … O-5): the runtime accepts only
// aquadive_identity, checked R1 (role) → migrations → R2 (exact 0009 privileges) → R3 (the
// advisory-lock hardening, P8-9 O-9, D-O9-4) → R4 (database isolation, D-O9-3).
//
// Without PostgreSQL: the configuration rules, the migrations directory, the startup checks
// against a FAKE pool (the decision logic only: NOT database evidence), the real driver's
// refusals that need no database (URL rules, connection refused), the runtime's close order, and
// the executable itself (src/main.ts under tsx): the default stays unchanged and every identity
// failure exits 1 without listening and without printing a secret. The PostgreSQL block at the end
// is skipped without AQUADIVE_PG_TEST_URL (reported as skipped, never as passed).
//
// P8-9 O-6: the runtime then checks the whole privilege policy and keeps checking it. Its answers are
// scripted here (POLICY_ANSWERS); for the executable a stand-in for `pg` is preloaded.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IDENTITY_ENV, parseConfig, parseIdentityConfig } from "../../src/config";
import {
  buildAppWithIdentity,
  guardedStore,
  IDENTITY_POOL,
  IdentityStartupError,
  identityRuntime,
  migrationState,
  recordCredentials,
  serverMigrationsDir,
  startIdentityRuntime,
  verifyIdentityDatabase,
} from "../../src/identity-runtime";
import type { IdentityStore } from "../../src/identity/store";
import { readMigrations } from "../../src/persistence/migrate";
import type { PrivilegeEvent, PrivilegeMonitor } from "../../src/persistence/privilege-monitor";
import {
  CATALOG_STAMP_SQL,
  expectedEntries,
  POLICY_ISOLATION_SQL,
  POLICY_MIGRATIONS_SQL,
  POLICY_SQL,
  type PolicyQuery,
} from "../../src/persistence/privilege-policy";
import {
  ADVISORY_CHECK_SQL,
  ADVISORY_FUNCTIONS,
  type AdvisoryPrivilegeFailure,
  type DatabaseIsolationFailure,
  IDENTITY_CONTRACT,
  IDENTITY_ROLE_SQL,
  ISOLATION_CHECK_SQL,
  prepareSchema,
  ROLES,
  verifyIdentityPrivileges,
  type IdentityRoleFailure,
} from "../../src/persistence/roles";
import { handshake } from "../helpers/client";
import { decoded, ORIGIN, req, sendResume, tokenOf, withCookie } from "../helpers/identity-app";
import {
  describePg,
  describePgExclusive,
  freshDatabase,
  MIGRATIONS,
  rolePassword,
  sleep,
  type TestDatabase,
} from "../helpers/pg";
import { TEST_ORIGIN, testConfig, waitFor } from "../helpers/server";

// startIdentityRuntime creates its own pool: a test may hand it a FAKE pool for the next
// createPool call only. Every other call (and every other test) gets the real driver's pool.
const nextPool = vi.hoisted(() => ({ fake: undefined as unknown }));
vi.mock("../../src/persistence/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/persistence/db")>();
  return {
    ...real,
    createPool: (...args: Parameters<typeof real.createPool>) => {
      const fake = nextPool.fake;
      nextPool.fake = undefined;
      return fake === undefined
        ? real.createPool(...args)
        : (fake as ReturnType<typeof real.createPool>);
    },
  };
});

const SERVER_DIR = fileURLToPath(new URL("../..", import.meta.url));
const TSX_CLI = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url));
const LOOPBACK = { host: "127.0.0.1" };
const SECRET = `canary-${Math.random().toString(36).slice(2)}-pw`;
const ENABLED = { [IDENTITY_ENV.enabled]: "true" };

const errorsOf = (env: Record<string, string>, server = LOOPBACK) => {
  const r = parseIdentityConfig(env, server);
  if (r.ok) throw new Error("expected invalid identity configuration");
  return r.errors;
};

/** A loopback TCP port with nothing listening on it (bound once, then released). */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const EXPECTED = readMigrations(MIGRATIONS);
const appliedRows = (files = EXPECTED) =>
  files.map((m) => ({ version: m.version, sha256: m.sha256 }));

// ── A FAKE catalog: what a correct aquadive_identity login answers (NOT database evidence) ──────

const MIGRATIONS_SQL = "SELECT version, sha256 FROM schema_migrations ORDER BY version";
type Query = keyof typeof IDENTITY_ROLE_SQL | "migrations" | "advisory" | "isolation";
const QUERY_OF = new Map<string, Query>([
  ...(Object.entries(IDENTITY_ROLE_SQL) as [Query, string][]).map(
    ([name, sql]) => [sql, name] as [string, Query],
  ),
  [MIGRATIONS_SQL, "migrations"],
  [ADVISORY_CHECK_SQL, "advisory"],
  [ISOLATION_CHECK_SQL, "isolation"],
]);

const ROLE_ROW = Object.freeze({
  session_role: "aquadive_identity",
  current_role: "aquadive_identity",
  elevated: false,
  inherits: false,
  memberships: "0",
  owned: "0",
  database_create: false,
  database_temporary: false,
  schema_create: "0",
});
/** "SELECT public.players" / "INSERT public.players.id" → an ACL row of the grants query. */
const aclRow = (entry: string) => {
  const [privilege, on] = entry.split(" ") as [string, string];
  const [schema_name, relation, column_name = null] = on.split(".");
  return { is_public: false, schema_name, relation, column_name, privilege, grantable: false };
};
const GRANT_ROWS = [...IDENTITY_CONTRACT.tables, ...IDENTITY_CONTRACT.columns].map(aclRow);
const IDENTITY_TABLE = {
  table_select: true,
  column_select: true,
  table_write: false,
  column_write: true,
  sequence: false,
};
const NOTHING = {
  table_select: false,
  column_select: false,
  table_write: false,
  column_write: false,
  sequence: false,
};
const EFFECTIVE_ROWS = [
  { schema_name: "public", relation: "players", ...IDENTITY_TABLE },
  { schema_name: "public", relation: "sessions", ...IDENTITY_TABLE },
  { schema_name: "public", relation: "ws_tickets", ...IDENTITY_TABLE },
  { schema_name: "public", relation: "schema_migrations", ...NOTHING, column_select: true },
];
const guardRow = (name: string) => ({
  schema_name: "public",
  function_name: name,
  arguments: "",
  execute: true,
  direct_grants: "1",
  grant_options: "0",
  public_grants: "0",
});
const FUNCTION_ROWS = [
  "identity_players_guard",
  "identity_sessions_guard",
  "identity_tickets_guard",
].map(guardRow);

/** R3 on a hardened database: aquadive_identity and PUBLIC execute no advisory function. */
const ADVISORY_ROWS = ADVISORY_FUNCTIONS.map((signature) => ({
  session_role: "aquadive_identity",
  current_role: "aquadive_identity",
  elevated: false,
  inherits: false,
  memberships: "0",
  signature,
  built_in: true,
  public_execute: false,
  execute: false,
  grant_option: false,
}));

/** R4 on an isolated cluster: this database, a built-in one closed to the role, and template0. */
const HOME_ROW = Object.freeze({
  database_id: "16400",
  designated: true,
  connectable: true,
  template: false,
  migrator_owned: true,
  public_connect: false,
  reachable: true,
});
const FOREIGN_ROW = Object.freeze({
  ...HOME_ROW,
  database_id: "5",
  designated: false,
  migrator_owned: false,
  reachable: false,
});
const TEMPLATE0_ROW = Object.freeze({
  ...FOREIGN_ROW,
  database_id: "4",
  connectable: false,
  template: true,
  public_connect: true,
  reachable: true,
});
const ISOLATION_ROWS = [HOME_ROW, FOREIGN_ROW, TEMPLATE0_ROW];
const OPEN_ROW = { ...FOREIGN_ROW, public_connect: true, reachable: true };

/** P8-9 O-6: what a database that matches the policy answers to each of its queries. */
const POLICY_ENTRIES = expectedEntries({ role: "identity", migrations: EXPECTED });
const entryRows = (entries: readonly string[]) => entries.map((entry) => ({ entry }));
/** A10: one valid answer to the catalog stamp; another `digit` stands for a changed catalog. */
const stampRows = (digit = "0") =>
  [...CATALOG_STAMP_SQL.matchAll(/SELECT '(\w+) '/g)].map(([, catalog]) => ({
    entry: `${catalog} 1 ${digit.repeat(64)}`,
  }));
const POLICY_ANSWERS: Record<string, readonly object[]> = {
  [CATALOG_STAMP_SQL]: stampRows(),
  ...Object.fromEntries(
    (Object.keys(POLICY_SQL) as PolicyQuery[]).map((k) => [
      POLICY_SQL[k],
      entryRows(POLICY_ENTRIES[k]),
    ]),
  ),
  [POLICY_ISOLATION_SQL]: Object.values(ROLES).flatMap((name) =>
    [HOME_ROW, FOREIGN_ROW].map((r) => ({ role: name, ...r })),
  ),
  [ADVISORY_CHECK_SQL]: ADVISORY_ROWS,
  [POLICY_MIGRATIONS_SQL]: entryRows(EXPECTED.map((m) => `migration ${m.version} ${m.sha256}`)),
};
/** The same with one grant too many: PUBLIC may write sessions. */
const POLICY_DRIFT = {
  [POLICY_SQL.access]: entryRows([
    ...POLICY_ENTRIES.access,
    "grant PUBLIC UPDATE table public.sessions",
  ]),
};

type Answer = () => unknown; // the whole result (or a throw), so malformed results can be tested
/** A FAKE pool answering the startup queries (decision logic only; NOT database evidence). */
function fakePool(answers: Partial<Record<Query, Answer>> = {}) {
  const defaults: Record<Query, Answer> = {
    role: () => ({ rows: [ROLE_ROW] }),
    migrations: () => ({ rows: appliedRows() }),
    grants: () => ({ rows: GRANT_ROWS }),
    effective: () => ({ rows: EFFECTIVE_ROWS }),
    functions: () => ({ rows: FUNCTION_ROWS }),
    advisory: () => ({ rows: ADVISORY_ROWS }),
    isolation: () => ({ rows: ISOLATION_ROWS }),
  };
  const calls: Query[] = [];
  const policy = { runs: 0, released: [] as boolean[], patch: {} as Record<string, unknown> };
  return {
    calls,
    policy,
    connect: vi.fn(async () => ({
      on: () => undefined,
      off: () => undefined,
      release: (destroy: boolean) => void policy.released.push(destroy),
      query: async (sql: string) => {
        if (sql === POLICY_SQL.session) policy.runs += 1; // complete checks, repeats included
        const given = policy.patch[sql];
        const answer = (typeof given === "function" ? given() : given) ?? POLICY_ANSWERS[sql] ?? [];
        if (answer instanceof Error) throw answer;
        return { rows: answer };
      },
    })),
    query: vi.fn(async (sql: string, values?: unknown) => {
      const name = QUERY_OF.get(sql);
      if (name === undefined || values !== undefined) throw new Error("unexpected query");
      calls.push(name);
      return (answers[name] ?? defaults[name])();
    }),
    end: vi.fn(async () => undefined),
  };
}
const rows = (r: unknown[]) => () => ({ rows: r });
const role = (patch: Record<string, unknown>) => ({ role: rows([{ ...ROLE_ROW, ...patch }]) });

/** Every startup query, in the required order: R1, migrations, R2 (three queries), R3, then R4. */
const ALL: Query[] = [
  "role",
  "migrations",
  "grants",
  "effective",
  "functions",
  "advisory",
  "isolation",
];

const sqlError = (code: string) => Object.assign(new Error(`driver message ${SECRET}`), { code });

describe("parseIdentityConfig (AQUADIVE_IDENTITY_*)", () => {
  it("default: identity off, and the server configuration is unchanged", () => {
    expect(parseIdentityConfig({}, LOOPBACK)).toEqual({ ok: true, identity: null });
    expect(parseIdentityConfig({ [IDENTITY_ENV.enabled]: "false" }, LOOPBACK)).toEqual({
      ok: true,
      identity: null,
    });
    // The identity variables are known to parseConfig (not "unknown variable") and change nothing.
    const env = { ...ENABLED, [IDENTITY_ENV.databaseUrl]: "postgres://u:p@127.0.0.1:5432/d" };
    expect(parseConfig(env)).toEqual(parseConfig({}));
  });

  it("enabled with a database URL: the URL is kept, frozen and redacted when serialized", () => {
    const url = `postgres://aquadive_app:${SECRET}@127.0.0.1:5432/aquadive`;
    const r = parseIdentityConfig({ ...ENABLED, [IDENTITY_ENV.databaseUrl]: url }, LOOPBACK);
    if (!r.ok || r.identity === null) throw new Error("expected identity");
    expect(r.identity.databaseUrl).toBe(url);
    expect(Object.isFrozen(r.identity)).toBe(true);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r.identity)).toBe('{"databaseUrl":"[redacted]"}');
  });

  it.each(["yes", "1", "TRUE", "", SECRET])("refuses %j as the switch, never echoing it", (v) => {
    const errors = errorsOf({ [IDENTITY_ENV.enabled]: v });
    expect(errors).toEqual(["AQUADIVE_IDENTITY_ENABLED: expected one of true, false"]);
  });

  it("a database URL never enables identity by itself", () => {
    const url = `postgres://u:${SECRET}@127.0.0.1/d`;
    const cases: Record<string, string>[] = [
      { [IDENTITY_ENV.databaseUrl]: url },
      { [IDENTITY_ENV.enabled]: "false", [IDENTITY_ENV.databaseUrl]: url },
    ];
    for (const env of cases) {
      const errors = errorsOf(env);
      expect(errors).toEqual([
        "AQUADIVE_IDENTITY_DATABASE_URL: set but AQUADIVE_IDENTITY_ENABLED is not true",
      ]);
      expect(errors.join()).not.toContain(SECRET);
    }
  });

  it("enabled without a database URL is refused", () => {
    for (const env of [ENABLED, { ...ENABLED, [IDENTITY_ENV.databaseUrl]: "  " }]) {
      expect(errorsOf(env)).toEqual([
        "AQUADIVE_IDENTITY_DATABASE_URL: required when AQUADIVE_IDENTITY_ENABLED=true",
      ]);
    }
  });

  it("development only: refused with NODE_ENV=production and with a non-loopback bind", () => {
    const url = { [IDENTITY_ENV.databaseUrl]: `postgres://u:${SECRET}@127.0.0.1/d` };
    expect(errorsOf({ ...ENABLED, ...url, NODE_ENV: "production" })).toEqual([
      "AQUADIVE_IDENTITY_ENABLED: development only (refused with NODE_ENV=production)",
    ]);
    const open = parseConfig({
      AQUADIVE_SERVER_HOST: "0.0.0.0",
      AQUADIVE_SERVER_ALLOW_NON_LOOPBACK: "true",
    });
    if (!open.ok) throw new Error("expected a valid server configuration");
    expect(errorsOf({ ...ENABLED, ...url }, open.config)).toEqual([
      "AQUADIVE_IDENTITY_ENABLED: requires a loopback AQUADIVE_SERVER_HOST (local development only)",
    ]);
    // Identity off: neither rule applies (the P8-2 behaviour is unchanged).
    expect(parseIdentityConfig({ NODE_ENV: "production" }, open.config)).toEqual({
      ok: true,
      identity: null,
    });
  });
});

describe("migrations directory and state", () => {
  it("is found from the source tree and from the compiled build's depth", () => {
    const expected = join(SERVER_DIR, "migrations");
    expect(serverMigrationsDir()).toBe(expected);
    expect(serverMigrationsDir(join(SERVER_DIR, "src"))).toBe(expected);
    expect(serverMigrationsDir(join(SERVER_DIR, "dist", "server", "src"))).toBe(expected);
  });

  it("outside the server package: refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "aqd-runtime-"));
    try {
      expect(() => serverMigrationsDir(dir)).toThrow(IdentityStartupError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("current only when every file is applied with its checksum (the P8-7 readiness rule)", () => {
    expect(EXPECTED.map((m) => m.version).slice(-3)).toEqual([
      "0012_p8_9_economy",
      "0013_p8_9_verification_records",
      "0014_p8_9_round_admission",
    ]);
    expect(migrationState(EXPECTED, appliedRows())).toBe("current");
    // A database migrated only through 0012 (before the verification records), 0011 (before
    // P8-9 Economy) or 0010 is behind, never current.
    expect(migrationState(EXPECTED, appliedRows(EXPECTED.slice(0, -1)))).toBe("behind");
    expect(migrationState(EXPECTED, appliedRows(EXPECTED.slice(0, -2)))).toBe("behind");
    expect(migrationState(EXPECTED, appliedRows(EXPECTED.slice(0, -3)))).toBe("behind");
    expect(migrationState(EXPECTED, [])).toBe("behind");
    expect(
      migrationState(EXPECTED, [...appliedRows(), { version: "0010_x", sha256: "0".repeat(64) }]),
    ).toBe("ahead");
    const changed = appliedRows().map((r, i) => (i === 4 ? { ...r, sha256: "f".repeat(64) } : r));
    expect(migrationState(EXPECTED, changed)).toBe("changed");
  });
});

describe("startup checks (FAKE pool: decision logic only, not database evidence)", () => {
  const refusal = async (pool: ReturnType<typeof fakePool>) => {
    try {
      await verifyIdentityDatabase(pool as never, EXPECTED);
    } catch (error) {
      expect(error).toBeInstanceOf(IdentityStartupError);
      expect((error as Error).message).not.toContain(SECRET);
      const { stage, detail } = error as IdentityStartupError;
      return { stage, detail };
    }
    return null;
  };

  it("passes for aquadive_identity with current migrations and exactly 0009's privileges on a hardened database of an isolated cluster, in the order R1 → migrations → R2 → R3 → R4", async () => {
    const pool = fakePool();
    expect(await refusal(pool)).toBeNull();
    expect(pool.calls).toEqual(ALL);
  });

  // R1: refused before schema_migrations is read (the only query sent is the role query).
  it.each<[string, Partial<Record<Query, Answer>>, IdentityRoleFailure]>([
    [
      "aquadive_app (O-3: no fallback)",
      role({ session_role: "aquadive_app", current_role: "aquadive_app" }),
      "unexpected-role",
    ],
    [
      "aquadive_reader",
      role({ session_role: "aquadive_reader", current_role: "aquadive_reader" }),
      "unexpected-role",
    ],
    [
      "aquadive_auditor",
      role({ session_role: "aquadive_auditor", current_role: "aquadive_auditor" }),
      "unexpected-role",
    ],
    [
      "aquadive_migrator",
      role({ session_role: "aquadive_migrator", current_role: "aquadive_migrator" }),
      "unexpected-role",
    ],
    [
      "a superuser login",
      role({ session_role: "postgres", current_role: "postgres", elevated: true }),
      "unexpected-role",
    ],
    [
      "SET ROLE into identity (session_user differs)",
      role({ session_role: "aquadive_app" }),
      "unexpected-role",
    ],
    [
      "SET ROLE out of identity (current_user differs)",
      role({ current_role: "aquadive_app" }),
      "unexpected-role",
    ],
    [
      "a role name differing only in case",
      role({ session_role: "AQUADIVE_IDENTITY", current_role: "AQUADIVE_IDENTITY" }),
      "unexpected-role",
    ],
    ["elevated attributes", role({ elevated: true }), "elevated"],
    ["INHERIT", role({ inherits: true }), "inherits"],
    ["a role membership", role({ memberships: "1" }), "membership"],
    ["owned objects", role({ owned: "2" }), "owner"],
    ["CREATE on the database", role({ database_create: true }), "create"],
    ["TEMPORARY on the database", role({ database_temporary: true }), "create"],
    ["CREATE on a schema", role({ schema_create: "1" }), "create"],
    // Missing, malformed or ambiguous catalog results fail closed.
    ["no pg_roles row", { role: rows([]) }, "unexpected-role"],
    ["two rows", { role: rows([ROLE_ROW, ROLE_ROW]) }, "unexpected-role"],
    ["no rows array", { role: () => ({}) }, "unexpected-role"],
    ["a null result", { role: () => null }, "unexpected-role"],
    ["a null row", { role: rows([null]) }, "unexpected-role"],
    ["elevated unknown (NULL)", role({ elevated: null }), "elevated"],
    ["inherits as text", role({ inherits: "false" }), "inherits"],
    ["memberships as a number", role({ memberships: 0 }), "membership"],
    ["ownership missing", role({ owned: undefined }), "owner"],
    ["TEMPORARY unknown (NULL)", role({ database_temporary: null }), "create"],
  ])(
    "R1 refuses %s → role/%s, before reading schema_migrations",
    async (_name, answers, detail) => {
      const pool = fakePool(answers);
      expect(await refusal(pool)).toEqual({ stage: "role", detail });
      expect(pool.calls).toEqual(["role"]);
    },
  );

  // R2: refused after the migrations were found current.
  const grants = (r: unknown[]) => ({ grants: rows(r) });
  const effective = (r: unknown[]) => ({ effective: rows(r) });
  const functions = (r: unknown[]) => ({ functions: rows(r) });
  const withoutLast = <T>(r: readonly T[]) => r.slice(0, -1);
  it.each<[string, Partial<Record<Query, Answer>>, IdentityRoleFailure]>([
    [
      "SELECT on rounds (an Authority table)",
      grants([...GRANT_ROWS, aclRow("SELECT public.rounds")]),
      "grants",
    ],
    [
      "SELECT on a ledger table",
      grants([...GRANT_ROWS, aclRow("SELECT public.ledger_accounts")]),
      "grants",
    ],
    [
      "UPDATE (holder) on the lease",
      grants([...GRANT_ROWS, aclRow("UPDATE public.authority_lease.holder")]),
      "grants",
    ],
    ["DELETE on sessions", grants([...GRANT_ROWS, aclRow("DELETE public.sessions")]), "grants"],
    ["a missing column grant", grants(withoutLast(GRANT_ROWS)), "grants"],
    ["a duplicated grant (second grantor)", grants([...GRANT_ROWS, GRANT_ROWS[0]]), "grants"],
    [
      "a grant option",
      grants(GRANT_ROWS.map((g, i) => (i === 0 ? { ...g, grantable: true } : g))),
      "grants",
    ],
    [
      "a PUBLIC relation grant",
      grants([...GRANT_ROWS, { ...aclRow("SELECT public.players"), is_public: true }]),
      "grants",
    ],
    [
      "a direct grant replaced by the same grant to PUBLIC",
      grants(GRANT_ROWS.map((g, i) => (i === 0 ? { ...g, is_public: true } : g))),
      "grants",
    ],
    [
      "a PUBLIC grant on a relation outside the contract",
      grants([...GRANT_ROWS, { ...aclRow("SELECT public.audit_log"), is_public: true }]),
      "grants",
    ],
    [
      "a grant in another schema",
      grants(GRANT_ROWS.map((g, i) => (i === 0 ? { ...g, schema_name: "other" } : g))),
      "grants",
    ],
    [
      "a malformed ACL row",
      grants(GRANT_ROWS.map((g, i) => (i === 3 ? { ...g, privilege: null } : g))),
      "grants",
    ],
    ["no grants rows array", { grants: () => ({ rows: undefined }) }, "grants"],
    ["no grants at all", grants([]), "grants"],
    [
      "effective SELECT on rounds (via PUBLIC)",
      effective([
        ...EFFECTIVE_ROWS,
        {
          schema_name: "public",
          relation: "rounds",
          ...NOTHING,
          table_select: true,
          column_select: true,
        },
      ]),
      "grants",
    ],
    [
      "effective table-level write on players",
      effective(EFFECTIVE_ROWS.map((e, i) => (i === 0 ? { ...e, table_write: true } : e))),
      "grants",
    ],
    [
      "effective SELECT on all of schema_migrations",
      effective(
        EFFECTIVE_ROWS.map((e) =>
          e.relation === "schema_migrations" ? { ...e, table_select: true } : e,
        ),
      ),
      "grants",
    ],
    [
      "a sequence privilege",
      effective([
        ...EFFECTIVE_ROWS,
        {
          schema_name: "public",
          relation: "ledger_transactions_seq_seq",
          ...NOTHING,
          table_select: true,
          sequence: true,
        },
      ]),
      "grants",
    ],
    ["schema_migrations unreadable", effective(withoutLast(EFFECTIVE_ROWS)), "grants"],
    [
      "an identity table in another schema",
      effective(EFFECTIVE_ROWS.map((e, i) => (i === 0 ? { ...e, schema_name: "shadow" } : e))),
      "grants",
    ],
    ["a duplicated relation row", effective([...EFFECTIVE_ROWS, EFFECTIVE_ROWS[0]]), "grants"],
    [
      "an unknown (NULL) privilege",
      effective(EFFECTIVE_ROWS.map((e, i) => (i === 1 ? { ...e, column_write: null } : e))),
      "grants",
    ],
    [
      "EXECUTE on a lease function",
      functions([...FUNCTION_ROWS, { ...guardRow("lease_transition_guard") }]),
      "functions",
    ],
    [
      "EXECUTE on a ledger function via PUBLIC",
      functions([
        ...FUNCTION_ROWS,
        {
          ...guardRow("ledger_check_transaction"),
          arguments: "tx bigint",
          direct_grants: "0",
          public_grants: "1",
        },
      ]),
      "functions",
    ],
    ["a missing identity guard", functions(withoutLast(FUNCTION_ROWS)), "functions"],
    [
      "a guard executable by PUBLIC",
      functions(FUNCTION_ROWS.map((f, i) => (i === 0 ? { ...f, public_grants: "1" } : f))),
      "functions",
    ],
    [
      "a guard grant option",
      functions(FUNCTION_ROWS.map((f, i) => (i === 0 ? { ...f, grant_options: "1" } : f))),
      "functions",
    ],
    [
      "a guard granted twice",
      functions(FUNCTION_ROWS.map((f, i) => (i === 0 ? { ...f, direct_grants: "2" } : f))),
      "functions",
    ],
    [
      "a guard listed but not executable",
      functions(FUNCTION_ROWS.map((f, i) => (i === 2 ? { ...f, execute: false } : f))),
      "functions",
    ],
    [
      "an overload of a guard",
      functions([
        ...FUNCTION_ROWS,
        { ...guardRow("identity_players_guard"), arguments: "x integer" },
      ]),
      "functions",
    ],
    [
      "a malformed function row",
      functions(FUNCTION_ROWS.map((f, i) => (i === 0 ? { ...f, arguments: null } : f))),
      "functions",
    ],
    ["no functions rows array", { functions: () => ({}) }, "functions"],
  ])("R2 refuses %s → role/%s, after the migrations", async (_name, answers, detail) => {
    const pool = fakePool(answers);
    expect(await refusal(pool)).toEqual({ stage: "role", detail });
    expect(pool.calls.slice(0, 2)).toEqual(["role", "migrations"]);
    expect(pool.calls).not.toContain("advisory");
  });

  // R3: refused after R2 and before R4.
  const advisory = (patch: Record<string, unknown>) => ({
    advisory: rows(ADVISORY_ROWS.map((r, i) => (i === 0 ? { ...r, ...patch } : r))),
  });
  it.each<[string, Partial<Record<Query, Answer>>, AdvisoryPrivilegeFailure]>([
    [
      "a database that was never hardened (PUBLIC executes all 21)",
      { advisory: rows(ADVISORY_ROWS.map((r) => ({ ...r, public_execute: true, execute: true }))) },
      "advisory-excess",
    ],
    ["one PUBLIC grant", advisory({ public_execute: true, execute: true }), "advisory-excess"],
    ["one advisory function of its own", advisory({ execute: true }), "advisory-excess"],
    ["a missing function", { advisory: rows(ADVISORY_ROWS.slice(1)) }, "advisory-inventory"],
    ["no rows", { advisory: rows([]) }, "advisory-inventory"],
    ["a null result", { advisory: () => null }, "advisory-inventory"],
    ["an unknown (NULL) privilege", advisory({ execute: null }), "advisory-inventory"],
    ["a role that changed since R1", advisory({ current_role: "aquadive_app" }), "unexpected-role"],
    ["a membership added since R1", advisory({ memberships: "1" }), "membership"],
  ])("R3 refuses %s → role/%s, before R4", async (_name, answers, detail) => {
    const pool = fakePool(answers);
    expect(await refusal(pool)).toEqual({ stage: "role", detail });
    expect(pool.calls).toEqual(ALL.slice(0, -1));
  });

  // R4: refused last, after everything else has passed.
  it.each<[string, Answer, DatabaseIsolationFailure]>([
    ["an open database", rows([HOME_ROW, OPEN_ROW, TEMPLATE0_ROW]), "foreign-database"],
    [
      "this database open to PUBLIC",
      rows([{ ...HOME_ROW, public_connect: true }]),
      "designated-database",
    ],
    ["no rows", rows([]), "database-inventory"],
    ["a null result", () => null, "database-inventory"],
  ])("R4 refuses %s → role/%s, as the last check", async (_name, isolation, detail) => {
    const pool = fakePool({ isolation });
    expect(await refusal(pool)).toEqual({ stage: "role", detail });
    expect(pool.calls).toEqual(ALL);
  });

  it("aquadive_app with every one of app's privileges is refused by R1 AND by R2 alone", async () => {
    // R2 alone (as if R1 were bypassed): app's lease, round and ledger grants exceed the contract.
    const appGrants = grants([
      ...GRANT_ROWS,
      aclRow("SELECT public.authority_lease"),
      aclRow("UPDATE public.authority_lease.epoch"),
      aclRow("SELECT public.ledger_accounts"),
    ]);
    await expect(verifyIdentityPrivileges(fakePool(appGrants) as never)).rejects.toMatchObject({
      name: "IdentityRoleError",
      detail: "grants",
    });
    const pool = fakePool({
      ...role({ session_role: "aquadive_app", current_role: "aquadive_app" }),
      ...appGrants,
    });
    expect(await refusal(pool)).toEqual({ stage: "role", detail: "unexpected-role" });
    expect(pool.calls).toEqual(["role"]);
  });

  it.each([
    [
      {
        migrations: () => {
          throw sqlError("42P01");
        },
      },
      { stage: "migrations", detail: "missing" },
    ],
    [
      {
        migrations: () => {
          throw sqlError("ECONNREFUSED");
        },
      },
      { stage: "database", detail: "ECONNREFUSED" },
    ],
    [
      {
        migrations: () => {
          throw sqlError("28P01");
        },
      },
      { stage: "database", detail: "28P01" },
    ],
    [
      {
        migrations: () => {
          throw sqlError("42501");
        },
      },
      { stage: "database", detail: "42501" },
    ],
    [
      {
        migrations: () => {
          throw new TypeError(SECRET);
        },
      },
      { stage: "database", detail: "TypeError" },
    ],
    [
      { migrations: rows(appliedRows(EXPECTED.slice(0, 4))) },
      { stage: "migrations", detail: "behind" },
    ],
    [
      { migrations: rows(appliedRows(EXPECTED.slice(0, -1))) },
      { stage: "migrations", detail: "behind" },
    ],
    [
      { migrations: rows([...appliedRows(), { version: "0010_x", sha256: "0".repeat(64) }]) },
      { stage: "migrations", detail: "ahead" },
    ],
    [
      { migrations: rows(appliedRows().map((r) => ({ ...r, sha256: "e".repeat(64) }))) },
      { stage: "migrations", detail: "changed" },
    ],
  ] as [Partial<Record<Query, Answer>>, object][])(
    "migrations refused (%#) → %o, after R1 and before R2",
    async (answers, expected) => {
      const pool = fakePool(answers);
      expect(await refusal(pool)).toEqual(expected);
      expect(pool.calls).toEqual(["role", "migrations"]);
    },
  );

  it.each<[Query, unknown, { stage: string; detail: string }]>([
    ["role", sqlError("42501"), { stage: "database", detail: "42501" }],
    ["role", sqlError("ECONNREFUSED"), { stage: "database", detail: "ECONNREFUSED" }],
    ["role", sqlError("28P01"), { stage: "database", detail: "28P01" }],
    ["grants", sqlError("57014"), { stage: "database", detail: "57014" }],
    ["effective", sqlError("ECONNRESET"), { stage: "database", detail: "ECONNRESET" }],
    ["functions", new RangeError(SECRET), { stage: "database", detail: "RangeError" }],
    ["functions", SECRET, { stage: "database", detail: "string" }],
    ["advisory", sqlError("57014"), { stage: "database", detail: "57014" }],
    ["advisory", new RangeError(SECRET), { stage: "database", detail: "RangeError" }],
    ["isolation", sqlError("57014"), { stage: "database", detail: "57014" }],
    ["isolation", new RangeError(SECRET), { stage: "database", detail: "RangeError" }],
  ])(
    "a failing %s query is a database failure, never a role verdict (%#)",
    async (query, error, expected) => {
      const pool = fakePool({
        [query]: () => {
          throw error;
        },
      });
      expect(await refusal(pool)).toEqual(expected);
      expect(pool.calls.at(-1)).toBe(query);
    },
  );

  it("a refusal's message holds only the fixed stage and detail", async () => {
    const error = await verifyIdentityDatabase(
      fakePool({
        role: () => {
          throw sqlError("28P01");
        },
      }) as never,
      EXPECTED,
    ).catch((e: unknown) => e);
    expect((error as Error).message).toBe("identity startup failed: database (28P01)");
    const roleError = await verifyIdentityDatabase(
      fakePool(role({ session_role: SECRET, current_role: SECRET })) as never,
      EXPECTED,
    ).catch((e: unknown) => e);
    expect((roleError as Error).message).toBe("identity startup failed: role (unexpected-role)");
  });
});

describe("startIdentityRuntime on a FAKE pool (decision logic and pool ownership; NOT database evidence)", () => {
  const URL_OK = `postgres://aquadive_identity:${SECRET}@127.0.0.1:5432/aquadive`;

  it("a refused check ends the pool once, sends nothing after the refusal and returns no runtime", async () => {
    for (const [answers, detail] of [
      [role({ session_role: "aquadive_app", current_role: "aquadive_app" }), "unexpected-role"],
      [role({ inherits: true }), "inherits"],
      [{ grants: rows([...GRANT_ROWS, aclRow("SELECT public.rounds")]) }, "grants"],
      [{ functions: rows([]) }, "functions"],
      [{ advisory: rows([]) }, "advisory-inventory"],
      [
        { advisory: rows(ADVISORY_ROWS.map((r) => ({ ...r, public_execute: true }))) },
        "advisory-excess",
      ],
      [{ isolation: rows([]) }, "database-inventory"],
      [{ isolation: rows([HOME_ROW, OPEN_ROW]) }, "foreign-database"],
    ] as [Partial<Record<Query, Answer>>, string][]) {
      const pool = fakePool(answers);
      nextPool.fake = pool;
      const error = await startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ name: "IdentityStartupError", stage: "role", detail });
      expect(String((error as Error).message)).not.toContain(SECRET);
      expect(pool.end).toHaveBeenCalledTimes(1);
      const sent = pool.calls.length;
      await Promise.resolve();
      expect(pool.calls).toHaveLength(sent); // no sweep or other query was started
    }
  });

  it("a database failure during a role check also ends the pool", async () => {
    const pool = fakePool({
      effective: () => {
        throw sqlError("ECONNRESET");
      },
    });
    nextPool.fake = pool;
    await expect(startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS)).rejects.toMatchObject({
      stage: "database",
      detail: "ECONNRESET",
    });
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("all checks passed: the runtime owns the pool and ends it only on close()", async () => {
    const pool = fakePool();
    nextPool.fake = pool;
    const runtime = await startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS);
    expect(pool.calls).toEqual(ALL);
    expect(pool.policy).toMatchObject({ runs: 1, released: [false] }); // O-6: after all of them
    expect(runtime.privileges!.fresh()).toBe(true);
    expect(pool.end).not.toHaveBeenCalled();
    await runtime.close();
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(runtime.privileges!.stats().state).toBe("stopped");
  });

  it("O-6: a refused role check never reaches the policy; drift and a failing policy query end the pool", async () => {
    const refused = fakePool(role({ inherits: true }));
    nextPool.fake = refused;
    await expect(startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS)).rejects.toThrow();
    expect(refused.connect).not.toHaveBeenCalled();
    for (const [patch, expected, runs] of [
      [POLICY_DRIFT, { stage: "privileges", detail: "privilege-excess" }, 1],
      [{ [POLICY_SQL.triggers]: sqlError("57014") }, { stage: "database", detail: "57014" }, 1],
    ] as const) {
      const pool = fakePool();
      pool.policy.patch = patch;
      nextPool.fake = pool;
      const error = await startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ name: "IdentityStartupError", ...expected });
      expect(String((error as Error).message)).not.toContain(SECRET);
      expect(pool.policy.runs).toBe(runs); // a stop finding is not read again
      expect(pool.end).toHaveBeenCalledTimes(1);
    }
  });

  describe("a changing catalog (A10)", () => {
    /** The catalog changes with every observation up to the `changes`-th. */
    const changing = (changes: number) => {
      let n = 0;
      return { [CATALOG_STAMP_SQL]: () => stampRows(String(Math.min((n += 1), changes))) };
    };
    it("refuses to start if it changes during the check and during its one repeat", async () => {
      const pool = fakePool();
      pool.policy.patch = changing(9);
      nextPool.fake = pool;
      await expect(startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS)).rejects.toMatchObject(
        {
          name: "IdentityStartupError",
          stage: "database",
          detail: "inconsistent",
        },
      );
      expect(pool.policy).toMatchObject({ runs: 2, released: [true] });
      expect(pool.end).toHaveBeenCalledTimes(1);
    });
    it("starts if the repeat sees one consistent, correct state", async () => {
      const pool = fakePool();
      pool.policy.patch = changing(2);
      nextPool.fake = pool;
      const runtime = await startIdentityRuntime({ databaseUrl: URL_OK }, MIGRATIONS);
      expect(pool.policy).toMatchObject({ runs: 2, released: [false] });
      expect(runtime.privileges!.fresh()).toBe(true);
      await runtime.close();
    });
  });
});

describe("startIdentityRuntime without a database", () => {
  it.each([
    [`postgres://aquadive_app:${SECRET}@db.example.test:5432/aquadive`, "non-loopback"],
    [`postgres://aquadive_app:${SECRET}@10.0.0.5:5432/aquadive`, "non-loopback"],
    [`postgres://aquadive_app:${SECRET}@127.0.0.1/aquadive?host=10.0.0.5`, "non-loopback"],
    [`mysql://aquadive_app:${SECRET}@127.0.0.1/aquadive`, "invalid-url"],
    [`not a url ${SECRET}`, "invalid-url"],
  ])("refuses the database URL before connecting (%#: %s)", async (url, detail) => {
    const error = await startIdentityRuntime({ databaseUrl: url }).catch((e: unknown) => e);
    expect(error).toMatchObject({ stage: "database-url", detail });
    expect(String((error as Error).message)).not.toContain(SECRET);
  });

  it("B-1: refuses the verifier's and the recovery tool's credentials, by name only, before the URL is read", async () => {
    for (const name of [
      "AQUADIVE_VERIFIER_DATABASE_URL",
      "AQUADIVE_VERIFIER_DB_PASSWORD",
      "AQUADIVE_RECOVERY_DATABASE_URL",
      "AQUADIVE_RECOVERY_DB_PASSWORD",
    ]) {
      process.env[name] = SECRET;
      try {
        const error = await startIdentityRuntime({ databaseUrl: "x" }).catch((e: unknown) => e);
        expect(error).toMatchObject({ stage: "credentials", detail: name });
        expect(String((error as Error).message)).not.toContain(SECRET);
      } finally {
        delete process.env[name];
      }
      expect(recordCredentials({ [name.toLowerCase()]: SECRET })).toEqual([name]);
      expect(recordCredentials({ [name]: "" })).toEqual([]); // empty: none held
    }
    const own = { [IDENTITY_ENV.databaseUrl]: SECRET, [IDENTITY_ENV.enabled]: "true" };
    expect(recordCredentials(own)).toEqual([]);
  });

  it("refuses NODE_ENV=production even if the configuration was bypassed", async () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      await expect(
        startIdentityRuntime({ databaseUrl: "postgres://u:p@127.0.0.1/d" }),
      ).rejects.toMatchObject({ stage: "database-url", detail: "development-only" });
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it("an unreachable loopback database fails closed (real driver: connection refused)", async () => {
    const port = await closedPort();
    const url = `postgres://aquadive_app:${SECRET}@127.0.0.1:${port}/aquadive`;
    const error = await startIdentityRuntime({ databaseUrl: url }).catch((e: unknown) => e);
    expect(error).toMatchObject({ stage: "database", detail: "ECONNREFUSED" });
    expect(String((error as Error).message)).not.toContain(SECRET);
  });

  it("a missing or empty migrations directory fails closed before any connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aqd-migrations-"));
    try {
      const url = "postgres://u:p@127.0.0.1:1/d";
      await expect(startIdentityRuntime({ databaseUrl: url }, dir)).rejects.toMatchObject({
        stage: "migrations-directory",
        detail: "empty",
      });
      await expect(
        startIdentityRuntime({ databaseUrl: url }, join(dir, "absent")),
      ).rejects.toMatchObject({ stage: "migrations-directory", detail: "unreadable" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a bounded pool named aquadive-identity", () => {
    expect(IDENTITY_POOL).toEqual({ max: 4, applicationName: "aquadive-identity" });
  });
});

describe("O-6: identity behind the privilege evidence (scripted monitor and store)", () => {
  function scripted() {
    const state = { fresh: true, response: null as "stop" | "drain" | null };
    const listeners: ((e: PrivilegeEvent) => void)[] = [];
    const monitor = {
      fresh: () => state.fresh,
      stats: () => ({ response: state.response }),
      subscribe: (l: (e: PrivilegeEvent) => void) => void listeners.push(l),
      stop: vi.fn(),
    };
    return { state, monitor, emit: (e: PrivilegeEvent) => listeners.forEach((l) => l(e)) };
  }
  const digest = Buffer.alloc(32);
  const ISSUING: [keyof IdentityStore, unknown[]][] = [
    ["createGuest", [{}]],
    ["authenticate", [digest, 60]],
    ["issueTicket", ["s", digest, 30, 60]],
    ["redeemTicket", [digest, 60]],
  ];
  const REVOKING: [keyof IdentityStore, unknown[]][] = [
    ["revoke", ["s", "logout"]],
    ["revokeByToken", [digest, "logout"]],
  ];
  const SWEEP: [keyof IdentityStore, unknown[]][] = [["liveSessions", [["s"], 60]]];

  it.each([
    ["current evidence", true, null, [true, true]],
    ["expired evidence", false, null, [false, true]],
    ["drain drift", false, "drain", [false, true]],
    ["stop drift", false, "stop", [false, false]],
  ] as const)(
    "%s: the store is reached only where it may be",
    async (_n, fresh, response, [issue, revoke]) => {
      const { state, monitor } = scripted();
      Object.assign(state, { fresh, response });
      const all = [...ISSUING, ...REVOKING, ...SWEEP];
      const store = Object.fromEntries(all.map(([name]) => [name, vi.fn(async () => name)]));
      const guarded = guardedStore(store as never, monitor as never) as unknown as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;
      for (const [names, allowed] of [
        [ISSUING, issue],
        [REVOKING, revoke],
        [SWEEP, true],
      ] as const) {
        for (const [name, args] of names) {
          const result = guarded[name]!(...args);
          if (allowed) {
            expect(await result).toBe(name);
            expect(store[name]).toHaveBeenCalledWith(...args);
          } else {
            await expect(result).rejects.toMatchObject({
              name: "IdentityUnavailableError",
              statusCode: 503,
            });
            expect(store[name]).not.toHaveBeenCalled();
          }
        }
      }
    },
  );

  it("over HTTP: 503 and not-ready without evidence, logout still works, recovery restores both; logs are value-free", async () => {
    const { state, monitor, emit } = scripted();
    const pool = {
      query: vi.fn(async (_sql: string) => ({ rows: [] as object[], rowCount: 0 })),
      end: vi.fn(async () => undefined),
    };
    const runtime = identityRuntime(pool as never, monitor as unknown as PrivilegeMonitor);
    const config = testConfig();
    const logs: string[] = [];
    const { app } = await buildAppWithIdentity(config, runtime, {
      logStream: { write: (l: string) => logs.push(l) },
    });
    await app.listen({ host: config.host, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const token = "A".repeat(43);
    try {
      const get = async (path: string) => (await req(port, "GET", path)).status;
      const session = async () =>
        (await req(port, "GET", "/auth/session", withCookie(token))).status;
      expect([await get("/health/ready"), await session()]).toEqual([200, 401]);
      const asked = pool.query.mock.calls.length;
      expect(asked).toBeGreaterThan(0); // the token reached the store

      state.fresh = false;
      expect([await get("/health/ready"), await get("/health/live")]).toEqual([503, 200]);
      expect(await session()).toBe(503);
      const guest = await req(port, "POST", "/auth/guest", ORIGIN);
      expect([guest.status, guest.json()]).toEqual([503, { error: "unavailable" }]);
      expect((await req(port, "POST", "/ws-ticket", withCookie(token))).status).toBe(503);
      expect(pool.query.mock.calls.length).toBe(asked); // no statement was sent
      const logout = await req(port, "POST", "/auth/logout", withCookie(token));
      expect(logout.status).toBeLessThan(300);
      expect(pool.query.mock.calls.length).toBe(asked + 1);
      state.response = "stop";
      expect((await req(port, "POST", "/auth/logout", withCookie(token))).status).toBe(503);
      expect(pool.query.mock.calls.length).toBe(asked + 1);

      Object.assign(state, { fresh: true, response: null });
      expect([await get("/health/ready"), await session()]).toEqual([200, 401]);

      const findings = [{ reason: "privilege-excess", role: "app" }] as const;
      logs.length = 0;
      emit({ type: "unavailable", detail: "57014" });
      emit({ type: "suspect", findings });
      emit({ type: "cleared" });
      emit({ type: "stale" });
      emit({ type: "recovered" });
      emit({ type: "drift", drift: { response: "stop", findings, confirmation: "refused" } });
      const lines = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.map((l) => [l.level, l.msg])).toEqual([
        [40, "privilege check unavailable"],
        [40, "privilege drift suspected"],
        [30, "privilege check cleared"],
        [50, "privilege evidence expired: identity refused"],
        [30, "privilege check recovered"],
        [50, "privilege drift confirmed"],
      ]);
      expect(lines[5]).toMatchObject({ response: "stop", findings });
    } finally {
      await app.close();
    }
    expect(monitor.stop).toHaveBeenCalled();
    expect(monitor.stop.mock.invocationCallOrder[0]!).toBeLessThan(
      pool.end.mock.invocationCallOrder[0]!,
    );
  });
});

describe("runtime lifecycle (FAKE pool: not database evidence)", () => {
  function owned() {
    const events: string[] = [];
    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
      end: vi.fn(async () => void events.push("end")),
    };
    const runtime = identityRuntime(pool as never);
    const stop = runtime.service.stop.bind(runtime.service);
    vi.spyOn(runtime.service, "stop").mockImplementation(() => {
      events.push("stop");
      stop(); // the real sweep stop still runs
    });
    return { pool, runtime, events };
  }

  it("close() stops the sweep, then ends the pool, once", async () => {
    const { pool, runtime, events } = owned();
    const first = runtime.close();
    expect(runtime.close()).toBe(first);
    await first;
    await runtime.close();
    expect(events).toEqual(["stop", "end"]);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("buildAppWithIdentity (main.ts): routes served, the sweep runs, app.close() ends the pool", async () => {
    const { pool, runtime, events } = owned();
    const config = testConfig();
    const logs: string[] = [];
    const { app, gateway } = await buildAppWithIdentity(config, runtime, {
      logStream: { write: (l: string) => logs.push(l) },
    });
    await app.listen({ host: config.host, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    expect((await req(port, "GET", "/auth/session")).status).toBe(401); // route present, no cookie
    expect(gateway.authenticatedCount()).toBe(0);
    expect(logs.some((l) => l.includes("identity enabled (development only)"))).toBe(true);
    expect(pool.end).not.toHaveBeenCalled();
    await app.close();
    expect(pool.end).toHaveBeenCalledTimes(1);
    // The sweep is stopped before the pool ends (app.ts's own onClose stop() is a no-op repeat).
    expect(events.indexOf("stop")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("stop")).toBeLessThan(events.indexOf("end"));
  });

  it("buildAppWithIdentity without a runtime is the plain app: no identity route, no hook", async () => {
    const config = testConfig();
    const logs: string[] = [];
    const { app } = await buildAppWithIdentity(config, undefined, {
      logStream: { write: (l: string) => logs.push(l) },
    });
    await app.listen({ host: config.host, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    expect((await req(port, "GET", "/auth/session")).status).toBe(404);
    expect(logs.some((l) => l.includes("identity enabled"))).toBe(false);
    await app.close();
  });
});

// ── The executable (src/main.ts under tsx) ────────────────────────────────────────────────────────

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runMain(env: Record<string, string>, guardMs = 15_000) {
  const child = spawn(process.execPath, [TSX_CLI, "src/main.ts"], {
    cwd: SERVER_DIR,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => (out.stdout += d));
  child.stderr.on("data", (d) => (out.stderr += d));
  // A start that should have been refused but keeps running is killed (no orphaned server).
  const guard = setTimeout(() => child.kill(), guardMs);
  const exited = new Promise<Run>((resolve) =>
    child.on("exit", (code) => {
      clearTimeout(guard);
      resolve({ code, stdout: out.stdout, stderr: out.stderr });
    }),
  );
  return { child, out, exited };
}

const randomPort = () => 20_000 + Math.floor(Math.random() * 20_000);

/** The one fatal JSON line of a refused start. */
function fatal(run: Run) {
  expect(run.code).toBe(1);
  expect(run.stdout).not.toContain("Server listening");
  const lines = run.stderr.trim().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

/** Preloaded into main.ts (NODE_OPTIONS): stands in for `pg`. From policy run `driftFrom` on: drift. */
const FAKE_PG = `"use strict";
const Module = require("node:module");
const plan = JSON.parse(require("node:fs").readFileSync(process.env.AQD_FAKE_PG, "utf8"));
let runs = 0;
const answer = async (sql) => {
  if (sql.startsWith("BEGIN ISOLATION")) runs += 1;
  const rows = (runs >= plan.driftFrom && plan.drift[sql]) || plan.good[sql] || [];
  return { rows, rowCount: rows.length };
};
class Pool {
  on() {}
  query(sql) {
    return answer(sql);
  }
  async connect() {
    return { query: answer, on() {}, off() {}, release() {} };
  }
  async end() {}
}
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "pg" ? { Pool } : load.call(this, request, ...rest);
};
`;

describe("O-6: entrypoint (src/main.ts) on a FAKE pg driver (NOT database evidence)", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "aqd-o6-"));
    writeFileSync(join(dir, "fake-pg.cjs"), FAKE_PG);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function runFake(name: string, driftFrom: number) {
    const plan = join(dir, `${name}.json`);
    const good = {
      ...POLICY_ANSWERS,
      [IDENTITY_ROLE_SQL.role]: [ROLE_ROW],
      [IDENTITY_ROLE_SQL.grants]: GRANT_ROWS,
      [IDENTITY_ROLE_SQL.effective]: EFFECTIVE_ROWS,
      [IDENTITY_ROLE_SQL.functions]: FUNCTION_ROWS,
      [MIGRATIONS_SQL]: appliedRows(),
      [ISOLATION_CHECK_SQL]: ISOLATION_ROWS,
    };
    writeFileSync(plan, JSON.stringify({ good, drift: POLICY_DRIFT, driftFrom }));
    const port = randomPort();
    const run = runMain(
      {
        ...ENABLED,
        NODE_OPTIONS: `--require "${join(dir, "fake-pg.cjs").replaceAll("\\", "/")}"`,
        AQD_FAKE_PG: plan,
        AQUADIVE_SERVER_PORT: String(port),
        [IDENTITY_ENV.databaseUrl]: `postgres://aquadive_identity:${SECRET}@127.0.0.1:1/aquadive`,
      },
      35_000,
    );
    return { ...run, port };
  }

  it("refuses to start on drift (exit 1, fixed reason); drift while running ends it with exit 8", async () => {
    const refused = runFake("refused", 1);
    const running = runFake("running", 2); // the first periodic check, 10 s after the start
    expect(fatal(await refused.exited)).toMatchObject({
      msg: "identity startup failed",
      stage: "privileges",
      detail: "privilege-excess",
    });
    await waitFor(() => running.out.stdout.includes("Server listening"), 15_000);
    expect((await fetch(`http://127.0.0.1:${running.port}/health/ready`)).status).toBe(200);
    const { code, stdout, stderr } = await running.exited;
    expect(code).toBe(8);
    const messages = stdout
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { msg: string }).msg);
    const from = messages.indexOf("privilege drift confirmed"); // at once, without a suspicion
    expect(from).toBeGreaterThan(0);
    expect(messages).not.toContain("privilege drift suspected");
    expect(messages.slice(from)).toEqual([
      "privilege drift confirmed",
      "shutdown started",
      "shutdown complete",
    ]);
    expect(stdout + stderr).not.toMatch(/public\.sessions|SELECT |postgres:/);
    expect(stdout + stderr).not.toContain(SECRET);
  }, 40_000);
});

describe("entrypoint (src/main.ts) with runtime identity", () => {
  it("default (no identity variable): listens as before and serves no identity route", async () => {
    const port = randomPort();
    const { child, out, exited } = runMain({ AQUADIVE_SERVER_PORT: String(port) });
    try {
      await waitFor(() => out.stdout.includes("Server listening"), 15_000);
      expect(out.stdout).not.toContain("identity enabled");
      expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(200);
      expect((await req(port, "GET", "/auth/session")).status).toBe(404);
      expect((await req(port, "POST", "/auth/guest", ORIGIN)).status).toBe(404);
      expect((await req(port, "POST", "/ws-ticket", ORIGIN)).status).toBe(404);
    } finally {
      child.kill();
      await exited;
    }
  });

  it("B-1: a verifier or recovery credential, however its name is spelled: exit 1, never listens, no value", async () => {
    const names = [
      "AQUADIVE_VERIFIER_DATABASE_URL",
      "AQUADIVE_RECOVERY_DB_PASSWORD",
      "aquadive_recovery_database_url",
      "Aquadive_Verifier_Db_Password",
    ];
    const identity = {
      ...ENABLED,
      [IDENTITY_ENV.databaseUrl]: `postgres://aquadive_identity:${SECRET}@127.0.0.1:1/d`,
    };
    await Promise.all(
      names.flatMap((name) =>
        [{}, identity].map(async (own) => {
          const env = { AQUADIVE_SERVER_PORT: String(randomPort()), ...own, [name]: SECRET };
          const run = await runMain(env).exited;
          const { msg, errors } = fatal(run) as { msg: string; errors: string[] };
          expect([msg, errors.length]).toEqual(["invalid configuration", 1]);
          expect(errors[0]).toContain(`${name.toUpperCase()}: `);
          expect(run.stderr + run.stdout).not.toContain(SECRET);
        }),
      ),
    );
  }, 40_000);

  it.each([
    [
      { ...ENABLED },
      "AQUADIVE_IDENTITY_DATABASE_URL: required when AQUADIVE_IDENTITY_ENABLED=true",
    ],
    [
      { [IDENTITY_ENV.databaseUrl]: `postgres://u:${SECRET}@127.0.0.1/d` },
      "AQUADIVE_IDENTITY_DATABASE_URL: set but AQUADIVE_IDENTITY_ENABLED is not true",
    ],
    [
      {
        ...ENABLED,
        [IDENTITY_ENV.databaseUrl]: `postgres://u:${SECRET}@127.0.0.1/d`,
        NODE_ENV: "production",
      },
      "AQUADIVE_IDENTITY_ENABLED: development only (refused with NODE_ENV=production)",
    ],
    [
      {
        ...ENABLED,
        [IDENTITY_ENV.databaseUrl]: `postgres://u:${SECRET}@127.0.0.1/d`,
        AQUADIVE_SERVER_HOST: "0.0.0.0",
        AQUADIVE_SERVER_ALLOW_NON_LOOPBACK: "true",
      },
      "AQUADIVE_IDENTITY_ENABLED: requires a loopback AQUADIVE_SERVER_HOST (local development only)",
    ],
  ])("invalid identity configuration %#: exit 1 before any connection", async (env, message) => {
    const run = await runMain({ AQUADIVE_SERVER_PORT: String(randomPort()), ...env }).exited;
    expect(fatal(run)).toMatchObject({
      level: "fatal",
      msg: "invalid configuration",
      errors: [message],
    });
    expect(run.stderr + run.stdout).not.toContain(SECRET);
  });

  it.each([
    [
      "a non-loopback database",
      async () => `postgres://aquadive_app:${SECRET}@10.0.0.5:5432/aquadive`,
      "database-url",
      "non-loopback",
    ],
    [
      "an unreachable database",
      async () => `postgres://aquadive_app:${SECRET}@127.0.0.1:${await closedPort()}/aquadive`,
      "database",
      "ECONNREFUSED",
    ],
  ])(
    "identity startup fails closed on %s: exit 1, never listens, no secret",
    async (_name, url, stage, detail) => {
      const port = randomPort();
      const databaseUrl = await url();
      const run = await runMain({
        AQUADIVE_SERVER_PORT: String(port),
        ...ENABLED,
        [IDENTITY_ENV.databaseUrl]: databaseUrl,
      }).exited;
      expect(fatal(run)).toMatchObject({
        level: "fatal",
        msg: "identity startup failed",
        stage,
        detail,
      });
      expect(run.stderr + run.stdout).not.toContain(SECRET);
      expect(run.stderr + run.stdout).not.toContain(databaseUrl);
      await expect(fetch(`http://127.0.0.1:${port}/health/live`)).rejects.toThrow();
    },
  );
});

// ── PostgreSQL (skipped without AQUADIVE_PG_TEST_URL; NOT RUN on this host) ───────────────────────

describePg("P8-8 runtime identity startup (PostgreSQL)", () => {
  let db: TestDatabase;
  let admin: ReturnType<TestDatabase["pool"]>;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 1 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  const identityConnections = async (name: string) => {
    const r = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = $2",
      [name, IDENTITY_POOL.applicationName],
    );
    return r.rows[0].n as number;
  };

  it("starts as aquadive_identity: guest → /ws-ticket → auth.resume, then releases its pool on close", async () => {
    const runtime = await startIdentityRuntime({ databaseUrl: db.roleUrl("identity") });
    const config = testConfig();
    const logs: string[] = [];
    const { app } = await buildAppWithIdentity(config, runtime, {
      logStream: { write: (l: string) => logs.push(l) },
    });
    await app.listen({ host: config.host, port: 0 });
    const { port } = app.server.address() as AddressInfo;
    try {
      const guest = await req(port, "POST", "/auth/guest", ORIGIN);
      expect(guest.status).toBe(201);
      const issued = await req(port, "POST", "/ws-ticket", withCookie(tokenOf(guest)));
      expect(issued.status).toBe(200);
      const { client } = await handshake(`ws://127.0.0.1:${port}/ws`, { origin: TEST_ORIGIN });
      sendResume(client, (issued.json() as { ticket: string }).ticket);
      expect(decoded(await client.next())).toMatchObject({ t: "auth.ok" });
      client.close(1000);
    } finally {
      await app.close();
    }
    for (let i = 0; i < 30 && (await identityConnections(db.name)) > 0; i += 1) await sleep(100);
    expect(await identityConnections(db.name)).toBe(0);
    expect(logs.join("\n")).not.toContain(rolePassword("identity"));
  });

  it("O-3: refuses every other login (app, app_b, reader, auditor, migrator, verifier, recovery, superuser) with unexpected-role and leaves no connection open", async () => {
    for (const url of [
      db.roleUrl("app"),
      db.roleUrl("appB"),
      db.roleUrl("reader"),
      db.roleUrl("auditor"),
      db.roleUrl("migrator"),
      db.roleUrl("verifier"),
      db.roleUrl("recovery"),
      db.url,
    ]) {
      const error = await startIdentityRuntime({ databaseUrl: url }).catch((e: unknown) => e);
      expect(error).toMatchObject({ stage: "role", detail: "unexpected-role" });
      expect(String((error as Error).message)).not.toContain(url);
    }
    for (let i = 0; i < 30 && (await identityConnections(db.name)) > 0; i += 1) await sleep(100);
    expect(await identityConnections(db.name)).toBe(0);
  });

  it("refuses a database that was never migrated, and one with a changed migration", async () => {
    const bare = await freshDatabase({ migrate: false });
    const changed = await freshDatabase();
    try {
      // R1 passes on the bare database (the role exists and has CONNECT); the migrations do not.
      await expect(
        startIdentityRuntime({ databaseUrl: bare.roleUrl("identity") }),
      ).rejects.toMatchObject({
        stage: "migrations",
        detail: "missing",
      });
      await changed
        .pool({ max: 1 })
        .query("UPDATE schema_migrations SET sha256 = $1 WHERE version = '0005_p8_8_identity'", [
          "0".repeat(64),
        ]);
      await expect(
        startIdentityRuntime({ databaseUrl: changed.roleUrl("identity") }),
      ).rejects.toMatchObject({ stage: "migrations", detail: "changed" });
    } finally {
      await bare.drop();
      await changed.drop();
    }
  }, 60_000);

  it("R3 refuses a database that is not hardened, and starts again after prepareSchema", async () => {
    // pg_proc privileges are per database: committing them in a throwaway database is contained.
    const open = await freshDatabase();
    const owner = open.pool({ max: 1 });
    try {
      const all = ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(", ");
      await owner.query(`GRANT EXECUTE ON FUNCTION ${all} TO PUBLIC`); // PostgreSQL's default
      const url = open.roleUrl("identity");
      const error = await startIdentityRuntime({ databaseUrl: url }).catch((e: unknown) => e);
      expect(error).toMatchObject({ stage: "role", detail: "advisory-excess" });
      for (let i = 0; i < 30 && (await identityConnections(open.name)) > 0; i += 1)
        await sleep(100);
      expect(await identityConnections(open.name)).toBe(0);
      const c = await owner.connect();
      try {
        await prepareSchema(c);
      } finally {
        c.release();
      }
      await (await startIdentityRuntime({ databaseUrl: url })).close();
    } finally {
      await open.drop();
    }
  }, 60_000);

  it("R2 refuses a widened or narrowed identity privilege (committed in a throwaway database only)", async () => {
    // Database-local grants: committing them in a separate fresh database changes no other suite.
    const widened = await freshDatabase();
    const owner = widened.pool({ max: 1 });
    try {
      for (const [grant, undo, detail] of [
        [
          "GRANT SELECT ON rounds TO aquadive_identity",
          "REVOKE SELECT ON rounds FROM aquadive_identity",
          "grants",
        ],
        [
          "GRANT SELECT ON ledger_accounts TO PUBLIC",
          "REVOKE SELECT ON ledger_accounts FROM PUBLIC",
          "grants",
        ],
        [
          "REVOKE UPDATE (used_at) ON ws_tickets FROM aquadive_identity",
          "GRANT UPDATE (used_at) ON ws_tickets TO aquadive_identity",
          "grants",
        ],
        [
          "GRANT EXECUTE ON FUNCTION lease_transition_guard() TO aquadive_identity",
          "REVOKE EXECUTE ON FUNCTION lease_transition_guard() FROM aquadive_identity",
          "functions",
        ],
      ] as const) {
        await owner.query(grant);
        try {
          await expect(
            startIdentityRuntime({ databaseUrl: widened.roleUrl("identity") }),
          ).rejects.toMatchObject({ stage: "role", detail });
        } finally {
          await owner.query(undo);
        }
      }
      const runtime = await startIdentityRuntime({ databaseUrl: widened.roleUrl("identity") });
      await runtime.close(); // every change was undone: the exact contract passes again
      for (let i = 0; i < 30 && (await identityConnections(widened.name)) > 0; i += 1)
        await sleep(100);
      expect(await identityConnections(widened.name)).toBe(0);
    } finally {
      await widened.drop();
    }
  }, 60_000);
});

describePgExclusive(
  "R4 on PostgreSQL (D-O9-3; private cluster, already isolated, run alone)",
  () => {
    it("refuses to start while any unprepared database is open, and starts again once it is gone", async () => {
      const db = await freshDatabase();
      const admin = db.pool({ max: 1 });
      const foreign = `aqd_t_open_${Date.now().toString(36)}`;
      try {
        const url = db.roleUrl("identity");
        await (await startIdentityRuntime({ databaseUrl: url })).close();
        await admin.query(`CREATE DATABASE ${foreign}`); // PostgreSQL's default: PUBLIC may connect
        const error = await startIdentityRuntime({ databaseUrl: url }).catch((e: unknown) => e);
        expect(error).toMatchObject({ stage: "role", detail: "foreign-database" });
        expect((error as Error).message).not.toContain(foreign);
        await admin.query(`DROP DATABASE ${foreign}`);
        await (await startIdentityRuntime({ databaseUrl: url })).close();
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS ${foreign}`);
        await db.drop();
      }
    }, 60_000);
  },
);
