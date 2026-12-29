// P8-9 O-6: the exact privilege policy, without PostgreSQL (scripted catalog answers: the comparison
// only, NOT database evidence; privilege-drift.test.ts holds the PostgreSQL cases).
//
// The policy is written by hand in privilege-policy.ts. Here it is derived AGAIN, from the migration
// files alone, and both must agree.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
import {
  checkPrivilegePolicy,
  compareEntries,
  expectedEntries,
  POLICY_BEGIN,
  POLICY_ISOLATION_SQL,
  POLICY_MIGRATIONS_SQL,
  POLICY_SQL,
  PRIVILEGE_REASONS,
  type PolicyQuery,
  type PolicyRuntime,
  type PrivilegeFinding,
  type PrivilegeReason,
} from "../../src/persistence/privilege-policy";
import {
  ADVISORY_ALLOWED,
  ADVISORY_CHECK_SQL,
  ADVISORY_FUNCTIONS,
  ROLES,
} from "../../src/persistence/roles";
import { MIGRATIONS } from "../helpers/pg";

const LOGIN_ROLES: readonly string[] = Object.values(ROLES);
const FILES = readMigrations(MIGRATIONS);
const SQL = FILES.map((m) => m.sql.replaceAll("\r\n", "\n")).join("\n");
/** Without comments (function bodies are hashed from SQL, which keeps them). */
const CODE = SQL.replace(/--.*$/gm, "");
const RUNTIMES = (["app", "appB", "identity", "verifier", "recovery"] as const).map((role) => ({
  role,
  migrations: FILES,
}));
const APP = expectedEntries(RUNTIMES[0]!);
const sorted = (list: Iterable<string>) => [...list].sort();
/** "a, b(boolean, text), c" → its items; commas inside parentheses do not separate. */
const items = (list: string) =>
  list
    .split(/,(?![^(]*\))/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s !== "");

describe("the policy agrees with the migrations", () => {
  it("every GRANT and REVOKE, replayed in order, gives exactly the grants of the policy", () => {
    const held = new Set<string>();
    const closed = new Set<string>(); // REVOKE ALL … FROM PUBLIC
    let statements = 0;
    for (const m of CODE.matchAll(
      /^(GRANT|REVOKE) ([^;]*?)\s+ON\s+([^;]*?)\s+(?:TO|FROM)\s+([^;]*?);/gm,
    )) {
      statements += 1;
      const [, verb, privileges, target, who] = m as unknown as [
        string,
        string,
        string,
        string,
        string,
      ];
      const [, kind = "TABLE", names] = /^(FUNCTION|SCHEMA)?\s*([\s\S]*)$/.exec(target)!;
      const objects = items(names!).map((n) =>
        kind === "SCHEMA" ? `schema ${n}` : `${kind.toLowerCase()} public.${n}`,
      );
      for (const grantee of items(who)) {
        if (grantee === "PUBLIC") {
          expect([verb, privileges]).toEqual(["REVOKE", "ALL"]);
          objects.forEach((o) => closed.add(o));
          continue;
        }
        expect(LOGIN_ROLES).toContain(grantee);
        for (const p of items(privileges)) {
          const [, privilege, columns] = /^(\w+)(?: \(([^)]*)\))?$/.exec(p)!;
          const on = columns
            ? items(columns).map((c) => `${objects[0]!.replace("table", "column")}.${c}`)
            : objects;
          expect(columns === undefined || objects.length === 1).toBe(true);
          for (const o of on) {
            const entry = `grant ${grantee} ${privilege} ${o}`;
            if (verb === "GRANT") held.add(entry);
            else expect(held.delete(entry)).toBe(true);
          }
        }
      }
    }
    expect(statements).toBe((CODE.match(/^\s*(GRANT|REVOKE)\b/gm) ?? []).length); // none unread
    for (const role of LOGIN_ROLES) held.add(`grant ${role} CONNECT database current`);
    const direct = APP.access.filter(
      (e) => e.startsWith("grant ") && !/^grant (PUBLIC|aquadive_migrator) /.test(e),
    );
    held.delete(`grant ${ROLES.migrator} CONNECT database current`);
    expect(sorted(direct)).toEqual(sorted(held));
    // Everything PUBLIC could reach by default (functions) or by mistake (tables) is closed.
    const objects = APP.access
      .filter((e) => /^owner \S+ (table|function) /.test(e))
      .map((e) => e.split(" ").slice(2).join(" "));
    expect(objects.filter((o) => !closed.has(o))).toEqual([]);
    expect(APP.access.filter((e) => e.startsWith("grant PUBLIC"))).toEqual([
      "grant PUBLIC USAGE schema public",
    ]);
  });

  it("owns exactly the created tables, identity sequences and functions, all by the migrator", () => {
    const tables = [...CODE.matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1]!);
    const sequences = [...CODE.matchAll(/^CREATE TABLE (\w+) \(([\s\S]*?)\n\);/gm)].flatMap((t) =>
      [...t[2]!.matchAll(/^\s*(\w+)\s.*GENERATED ALWAYS AS IDENTITY/gm)].map(
        (c) => `${t[1]}_${c[1]}_seq`,
      ),
    );
    const functions = APP.functions.map((f) => /^function (.*?\)) /.exec(f)![1]!);
    expect(sorted(APP.access.filter((e) => e.startsWith("owner ")))).toEqual(
      sorted(
        [
          "database current",
          "schema public",
          ...[...tables, "schema_migrations"].map((t) => `table public.${t}`), // migrate.ts's own
          ...sequences.map((s) => `sequence public.${s}`),
          ...functions.map((f) => `function ${f}`),
        ].map((o) => `owner ${ROLES.migrator} ${o}`),
      ),
    );
    expect(CODE).not.toMatch(/\b(OWNER TO|SECURITY DEFINER|WITH GRANT OPTION)\b/);
  });

  it("pins the last definition of all 23 functions, by body, settings and security mode", () => {
    const last = new Map<string, string>();
    for (const m of SQL.matchAll(
      /^CREATE (?:OR REPLACE )?FUNCTION (\w+)\(([^)]*)\) RETURNS (\w+)\s+LANGUAGE (\w+)(?: SET search_path = ([\w, ]+?))? AS \$\$([\s\S]*?)\$\$;/gm,
    )) {
      const types = items(m[2]!).map((a) => a.split(" ").at(-1));
      const name = `${m[1]}(${types.join(", ")})`;
      const sha = createHash("sha256").update(m[6]!, "utf8").digest("hex");
      last.set(
        name,
        `function public.${name} ${m[4]} ${m[3]} definer=false strict=false volatile=v ` +
          `config=${m[5] === undefined ? "-" : `search_path=${m[5]}`} ${sha}`,
      );
    }
    expect(last.size).toBe(23);
    const created = new Set(
      [...CODE.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (\w+)/gm)].map((m) => m[1]),
    );
    expect(created.size).toBe(23); // the pattern above missed none
    expect(sorted(APP.functions)).toEqual(sorted(last.values()));
  });

  it("pins all 45 triggers with table, events, level, condition, function and argument", () => {
    const order = ["INSERT", "DELETE", "UPDATE", "TRUNCATE"]; // as pg_get_triggerdef prints them
    const triggers = [
      ...CODE.matchAll(
        /^CREATE (CONSTRAINT )?TRIGGER (\w+) (BEFORE|AFTER) ([A-Z ]+?) ON (\w+)\s+(DEFERRABLE INITIALLY DEFERRED\s+)?FOR EACH (ROW|STATEMENT)(?: WHEN \((.*)\))?\s+EXECUTE FUNCTION (\w+)\((?:'(\w+)')?\);/gm,
      ),
    ].map(([, constraint = "", name, when, events, table, deferred, level, condition, fn, arg]) => {
      const printed = condition
        ?.replaceAll("NEW.", "new.")
        .replaceAll("OLD.", "old.")
        .replace(/'grant'$/, "'grant'::text");
      return (
        `trigger O public.${fn} ${arg ? Buffer.from(`${arg}\0`).toString("hex") : "-"} ` +
        `CREATE ${constraint}TRIGGER ${name} ${when} ` +
        events!
          .split(" OR ")
          .sort((a, b) => order.indexOf(a) - order.indexOf(b))
          .join(" OR ") +
        ` ON public.${table}${deferred ? " DEFERRABLE INITIALLY DEFERRED" : ""} FOR EACH ${level}` +
        (printed ? ` WHEN ((${printed}))` : "")
      );
    });
    expect(triggers).toHaveLength(45);
    expect(CODE.match(/^CREATE (CONSTRAINT )?TRIGGER /gm)).toHaveLength(45);
    expect(CODE).not.toMatch(
      /\b(DROP|DISABLE|ENABLE) (TRIGGER|FUNCTION|ROW LEVEL)|\bCREATE (RULE|POLICY)\b/,
    );
    expect(sorted(APP.triggers)).toEqual(sorted(triggers));
  });

  it("names the three constraints the fence relies on, the ledger's key CHECK and the writers of the verification records, and only settings of the role bootstrap", () => {
    const names = APP.constraints.map((c) => /\.(\w+) /.exec(c)![1]!);
    expect(names).toHaveLength(7);
    for (const name of names) expect(CODE).toContain(`CONSTRAINT ${name}`);
    for (const role of LOGIN_ROLES) {
      expect(APP.settings.some((s) => s.startsWith(`setting ${role} cluster `))).toBe(true);
    }
    expect(APP.settings.every((s) => /^setting \w+ cluster \w+=\w+$/.test(s))).toBe(true);
  });

  it("pins the key CHECK as PostgreSQL prints migration 0012's (Stage B proves the printed form)", () => {
    const pinned = APP.constraints.find((c) => c.includes("ledger_transactions_key_by_kind"))!;
    const source = /CONSTRAINT ledger_transactions_key_by_kind\s+CHECK \(([\s\S]*?)\);/.exec(
      CODE,
    )![1]!;
    // The same expression: only parentheses, blanks and the printed ::text casts differ.
    const plain = (x: string) => x.replaceAll("::text", "").replace(/[()\s]/g, "");
    expect(plain(/index=none CHECK (.*)$/.exec(pinned)![1]!)).toBe(plain(source));
    expect(pinned.split("(").length).toBe(pinned.split(")").length);
  });

  it("only the verifier writes runs and results, only the recovery role clearances, both only by column; the slots only read (B-1)", () => {
    const writes = APP.access.filter(
      (e) =>
        /\.verification_/.test(e) &&
        !/^(owner |grant aquadive_migrator |grant \S+ (SELECT|EXECUTE) )/.test(e),
    );
    expect(sorted(writes)).toEqual(
      sorted([
        ...["instance", "kind", "authority_epoch"].map((c) => `verification_runs.${c}`),
        ...[
          "run_id",
          "outcome",
          "ledger_position",
          "transactions",
          "chain",
          "fingerprint",
          "findings",
          "reason",
        ].map((c) => `verification_results.${c}`),
      ])
        .map((c) => `grant ${ROLES.verifier} INSERT column public.${c}`)
        .concat(
          ["result_id", "fingerprint", "clean_run_id", "approval"].map(
            (c) => `grant ${ROLES.recovery} INSERT column public.verification_clearances.${c}`,
          ),
        )
        .sort(),
    );
    for (const role of [ROLES.verifier, ROLES.recovery]) {
      expect(APP.access.filter((e) => e.startsWith(`grant ${role} `)).join()).not.toMatch(
        /public\.ledger_|audit_log|players|sessions|ws_tickets|rounds|seed_chains|advisory/,
      );
    }
  });

  it("each slot has its own list; neither is derived from the other's rows", () => {
    const of = (role: string) =>
      APP.access
        .filter((e) => e.startsWith(`grant ${role} `))
        .map((e) => e.replace(`${role} `, ""));
    expect(of(ROLES.app)).toHaveLength(78); // CONNECT, USAGE, 17 table, 42 column, 17 function
    expect(of(ROLES.appB)).toEqual(of(ROLES.app));
    for (const r of RUNTIMES) {
      const { session, ...rest } = expectedEntries(r);
      const { session: _, ...appRest } = APP;
      expect(rest).toEqual(appRest);
      expect(session[0]).toBe(`session ${ROLES[r.role]} ${ROLES[r.role]}`);
    }
  });
});

// ── The comparison, on scripted answers ──────────────────────────────────────────────────────────

const HOME = {
  database_id: "16400",
  designated: true,
  connectable: true,
  template: false,
  migrator_owned: true,
  public_connect: false,
  reachable: true,
};
const CLOSED = {
  ...HOME,
  database_id: "5",
  designated: false,
  migrator_owned: false,
  reachable: false,
};
const isolationRows = (): Record<string, unknown>[] =>
  LOGIN_ROLES.flatMap((role) => [HOME, CLOSED].map((d) => ({ role, ...d })));
const advisoryRows = (role: string): Record<string, unknown>[] =>
  ADVISORY_FUNCTIONS.map((signature) => ({
    session_role: role,
    current_role: role,
    elevated: false,
    inherits: false,
    memberships: "0",
    signature,
    built_in: true,
    public_execute: false,
    execute: false,
    grant_option: false,
  }));

type Key = PolicyQuery | "isolation" | "advisory" | "migrations";
type Patch = Partial<Record<Key, unknown>>;
/** A database that matches the policy, except for `patch` (whole results; an Error is thrown). */
function database(runtime: PolicyRuntime, patch: Patch = {}) {
  const good = expectedEntries(runtime);
  const rows = (list: readonly string[]) => ({ rows: list.map((entry) => ({ entry })) });
  const answers = new Map<string, [Key, unknown]>([
    ...(Object.keys(POLICY_SQL) as PolicyQuery[]).map(
      (k) => [POLICY_SQL[k], [k, rows(good[k])]] as [string, [Key, unknown]],
    ),
    [POLICY_ISOLATION_SQL, ["isolation", { rows: isolationRows() }]],
    [ADVISORY_CHECK_SQL, ["advisory", { rows: advisoryRows(ROLES[runtime.role]) }]],
    [
      POLICY_MIGRATIONS_SQL,
      ["migrations", rows(FILES.map((m) => `migration ${m.version} ${m.sha256}`))],
    ],
  ]);
  const calls: Key[] = [];
  return {
    calls,
    query: async (text: string) => {
      const [key, answer] = answers.get(text)!;
      calls.push(key);
      const given = key in patch ? patch[key] : answer;
      if (given instanceof Error) throw given;
      return given as { rows: Record<string, unknown>[] };
    },
  };
}
async function findings(patch: Patch, runtime: PolicyRuntime = RUNTIMES[0]!) {
  const found: PrivilegeFinding[] = [];
  await checkPrivilegePolicy(database(runtime, patch), runtime, found);
  return found;
}
/** The query's expected result with entries added and removed (each must have been there). */
function changed(key: PolicyQuery, add: string[], remove: string[] = []) {
  const list = [...APP[key]];
  for (const r of remove) {
    expect(list).toContain(r);
    list.splice(list.indexOf(r), 1);
  }
  return { [key]: { rows: [...list, ...add].map((entry) => ({ entry })) } };
}
const only = (reason: PrivilegeReason, role: PrivilegeFinding["role"] = null) => [{ reason, role }];

describe("comparison (scripted catalog: NOT database evidence)", () => {
  it.each(RUNTIMES)("a matching database passes for $role, in any row order", async (runtime) => {
    const db = database(runtime, {
      access: { rows: [...APP.access].reverse().map((entry) => ({ entry })) },
    });
    const found: PrivilegeFinding[] = [];
    await checkPrivilegePolicy(db, runtime, found);
    expect(found).toEqual([]);
    expect(db.calls).toEqual([...Object.keys(POLICY_SQL), "isolation", "advisory", "migrations"]);
  });

  const G = "grant";
  it.each<[string, () => Patch, PrivilegeReason, PrivilegeFinding["role"]]>([
    [
      "another session user",
      () =>
        changed(
          "session",
          ["session postgres aquadive_app"],
          [`session ${ROLES.app} ${ROLES.app}`],
        ),
      "session",
      null,
    ],
    [
      "session_replication_role",
      () => changed("session", ["replication replica"], ["replication origin"]),
      "replication-role",
      null,
    ],
    [
      "an elevated reader",
      () => changed("roles", [`elevated ${ROLES.reader} true`], [`elevated ${ROLES.reader} false`]),
      "role-elevated",
      "reader",
    ],
    [
      "a reader membership",
      () => changed("roles", [`memberships ${ROLES.reader} 1`], [`memberships ${ROLES.reader} 0`]),
      "role-membership",
      "reader",
    ],
    [
      "an auditor membership",
      () =>
        changed("roles", [`memberships ${ROLES.auditor} 1`], [`memberships ${ROLES.auditor} 0`]),
      "role-membership",
      "auditor",
    ],
    [
      "an identity-owned object",
      () => changed("roles", [`owned ${ROLES.identity} 1`], [`owned ${ROLES.identity} 0`]),
      "ownership",
      "identity",
    ],
    [
      "an inheriting slot",
      () =>
        changed(
          "roles",
          [`attributes ${ROLES.appB} login=true inherit=true`],
          [`attributes ${ROLES.appB} login=true inherit=false`],
        ),
      "role-attributes",
      "appB",
    ],
    [
      "an unknown owned object",
      () => changed("access", [`owner ${ROLES.app} table public.x`]),
      "ownership",
      "app",
    ],
    [
      "DELETE for slot a",
      () => changed("access", [`${G} ${ROLES.app} DELETE table public.rounds`]),
      "privilege-excess",
      "app",
    ],
    [
      "a sequence privilege",
      () => changed("access", [`${G} ${ROLES.app} USAGE sequence public.audit_log_id_seq`]),
      "privilege-excess",
      "app",
    ],
    [
      "an executable function",
      () => changed("access", [`${G} PUBLIC EXECUTE function public.fence_epoch()`]),
      "privilege-excess",
      "public",
    ],
    [
      "TEMPORARY on the database",
      () => changed("access", [`${G} PUBLIC TEMPORARY database current`]),
      "privilege-excess",
      "public",
    ],
    [
      "a grant option",
      () => changed("access", [`${G} ${ROLES.reader} SELECT table public.players +grant`]),
      "privilege-excess",
      "reader",
    ],
    [
      "PUBLIC reading sessions",
      () => changed("access", [`${G} PUBLIC SELECT table public.sessions`]),
      "read-excess",
      "public",
    ],
    [
      "the reader reading players",
      () => changed("access", [`${G} ${ROLES.reader} SELECT table public.players`]),
      "read-excess",
      "reader",
    ],
    [
      "an unknown role reading rounds",
      () => changed("access", [`${G} intruder SELECT table public.rounds`]),
      "read-excess",
      "other",
    ],
    [
      "a revoked SELECT",
      () => changed("access", [], [`${G} ${ROLES.identity} SELECT table public.sessions`]),
      "privilege-missing",
      "identity",
    ],
    [
      "a revoked CONNECT",
      () => changed("access", [], [`${G} ${ROLES.auditor} CONNECT database current`]),
      "privilege-missing",
      "auditor",
    ],
    [
      "an advisory grant to the reader",
      () =>
        changed("access", [
          `${G} ${ROLES.reader} EXECUTE function pg_catalog.pg_advisory_lock(bigint)`,
        ]),
      "advisory",
      "reader",
    ],
    [
      "the migration lock revoked",
      () =>
        changed(
          "access",
          [],
          [`${G} ${ROLES.migrator} EXECUTE function pg_catalog.${ADVISORY_ALLOWED.signature}`],
        ),
      "advisory",
      "migrator",
    ],
    [
      "an additional trigger",
      () =>
        changed("triggers", [
          "trigger O public.f - CREATE TRIGGER x BEFORE INSERT ON public.rounds FOR EACH ROW",
        ]),
      "trigger-integrity",
      null,
    ],
    [
      "a dropped trigger",
      () => changed("triggers", [], [APP.triggers[0]!]),
      "trigger-integrity",
      null,
    ],
    [
      "an additional function",
      () => changed("functions", [APP.functions[0]!.replace("public.", "other.")]),
      "function-integrity",
      null,
    ],
    [
      "a dropped constraint",
      () => changed("constraints", [], [APP.constraints[0]!]),
      "constraint-integrity",
      null,
    ],
    [
      "row security",
      () => changed("constraints", ["row-security rounds"]),
      "constraint-integrity",
      null,
    ],
    [
      "a rewrite rule",
      () => changed("constraints", ["rewrite-rule rounds"]),
      "constraint-integrity",
      null,
    ],
    [
      "a weaker durability setting",
      () => changed("settings", [`setting ${ROLES.app} database synchronous_commit=off`]),
      "unsafe-setting",
      "app",
    ],
    [
      "a stored replication role",
      () => changed("settings", ["setting ALL database session_replication_role=replica"]),
      "replication-role",
      "other",
    ],
    [
      "a missing timeout",
      () => changed("settings", [], [`setting ${ROLES.app} cluster statement_timeout=5s`]),
      "settings",
      "app",
    ],
    [
      "a parameter grant",
      () => changed("settings", [`parameter ${ROLES.app} SET session_replication_role`]),
      "parameter-grant",
      "app",
    ],
    [
      "migrations behind",
      () => ({
        migrations: {
          rows: FILES.slice(1).map((m) => ({ entry: `migration ${m.version} ${m.sha256}` })),
        },
      }),
      "migrations",
      null,
    ],
    ["an unknown kind of entry", () => changed("settings", ["surprise 1"]), "catalog", null],
  ])("%s → %s", async (_name, patch, reason, role) => {
    const found = await findings(patch());
    expect(new Set(found.map((f) => JSON.stringify(f)))).toEqual(
      new Set([JSON.stringify({ reason, role })]),
    );
  });

  it.each([
    ["a disabled trigger", "triggers", "trigger O ", "trigger D ", "trigger-integrity"],
    ["a trigger in replica mode", "triggers", "trigger O ", "trigger R ", "trigger-integrity"],
    [
      "a trigger on another function",
      "triggers",
      "public.fence_epoch",
      "public.append_only",
      "trigger-integrity",
    ],
    ["a trigger with another argument", "triggers", "7772", "7872", "trigger-integrity"],
    ["a replaced body", "functions", /[0-9a-f]{64}$/, "0".repeat(64), "function-integrity"],
    ["SECURITY DEFINER", "functions", "definer=false", "definer=true", "function-integrity"],
    [
      "another search_path",
      "functions",
      "config=-",
      "config=search_path=public",
      "function-integrity",
    ],
    [
      "a constraint not validated",
      "constraints",
      "validated=true",
      "validated=false",
      "constraint-integrity",
    ],
    ["an index not valid", "constraints", "index=true", "index=false", "constraint-integrity"],
  ] as const)("%s is found (once missing, once additional)", async (_n, key, from, to, reason) => {
    const old = APP[key].find((e) => e.search(from) >= 0)!;
    const found = await findings(changed(key, [old.replace(from, to)], [old]));
    expect(found).toEqual([...only(reason), ...only(reason)]);
  });

  it("the same unauthorized change to BOTH slots is found for each of them", async () => {
    const both = [ROLES.app, ROLES.appB];
    expect(
      await findings(
        changed(
          "access",
          both.map((r) => `grant ${r} DELETE table public.rounds`),
        ),
      ),
    ).toEqual([...only("privilege-excess", "app"), ...only("privilege-excess", "appB")]);
    expect(
      await findings(
        changed(
          "access",
          [],
          both.map((r) => `grant ${r} UPDATE column public.authority_lease.epoch`),
        ),
      ),
    ).toEqual([...only("privilege-missing", "app"), ...only("privilege-missing", "appB")]);
  });

  it("every one of the eight roles is covered for membership, elevation, attributes and isolation", async () => {
    for (const [key, name] of Object.entries(ROLES)) {
      const role = key as keyof typeof ROLES;
      for (const [kind, good, bad, reason] of [
        ["memberships", "0", "2", "role-membership"],
        ["elevated", "false", "true", "role-elevated"],
        ["attributes", "login=true inherit=false", "login=false inherit=false", "role-attributes"],
      ] as const) {
        const found = await findings(
          changed("roles", [`${kind} ${name} ${bad}`], [`${kind} ${name} ${good}`]),
        );
        expect(found).toEqual([...only(reason, role), ...only(reason, role)]);
      }
      const open = isolationRows().map((r) =>
        r.role === name && r.designated === false ? { ...r, reachable: true } : r,
      );
      expect(await findings({ isolation: { rows: open } })).toEqual(only("isolation", role));
      const absent = isolationRows().filter((r) => r.role !== name);
      expect(await findings({ isolation: { rows: absent } })).toEqual(only("catalog", role));
    }
  });

  it.each([
    ["no result", undefined],
    ["no rows", {}],
    ["rows that are not a list", { rows: "x" }],
    ["an empty list", { rows: [] }],
    ["a null row", { rows: [null] }],
    ["another column", { rows: [{ other: "x" }] }],
    ["a NULL entry", { rows: [{ entry: null }] }],
    ["an empty entry", { rows: [{ entry: "" }] }],
    ["a number", { rows: [{ entry: 1 }] }],
  ])("malformed: %s is a catalog finding for every query that expects entries", async (_n, bad) => {
    for (const key of [...Object.keys(POLICY_SQL), "migrations"] as Key[]) {
      expect(await findings({ [key]: bad })).toEqual(only("catalog"));
    }
    expect((await findings({ isolation: bad })).every((f) => f.reason === "catalog")).toBe(true);
    expect(await findings({ isolation: bad })).not.toEqual([]);
  });

  it("a repeated expected entry is ambiguous, for every query", () => {
    for (const list of Object.values(APP)) {
      const rows = [...list, list[0]!].map((entry) => ({ entry }));
      expect(compareEntries({ rows }, list)).toEqual(only("catalog"));
    }
  });

  it("a malformed advisory answer and an open advisory function are findings", async () => {
    expect(await findings({ advisory: { rows: [] } })).toEqual(only("catalog", "app"));
    const open = advisoryRows(ROLES.app).map((r) => ({ ...r, public_execute: true }));
    expect(await findings({ advisory: { rows: open } })).toEqual(only("advisory", "app"));
  });

  it("isolation rows of an unknown role are a finding", async () => {
    const rows = [...isolationRows(), { role: "intruder", ...HOME }];
    expect(await findings({ isolation: { rows } })).toEqual(only("catalog"));
  });

  it("a query that fails rejects, and keeps what was found before it", async () => {
    const found: PrivilegeFinding[] = [];
    const failure = new Error("driver text");
    const db = database(RUNTIMES[0]!, {
      ...changed("roles", [`memberships ${ROLES.reader} 1`], [`memberships ${ROLES.reader} 0`]),
      triggers: failure,
    });
    await expect(checkPrivilegePolicy(db, RUNTIMES[0]!, found)).rejects.toBe(failure);
    expect(found).toEqual([
      ...only("role-membership", "reader"),
      ...only("role-membership", "reader"),
    ]);
  });

  it("findings hold a fixed reason and a role category only", async () => {
    const canary = "canary_name";
    const found = await findings({
      ...changed("access", [`grant ${canary} DELETE table public.${canary}`]),
      ...changed("settings", [`setting ${ROLES.app} cluster ${canary}=${canary}`]),
      ...changed("triggers", [`trigger O public.${canary} - x`]),
    });
    expect(found).toHaveLength(3);
    expect(JSON.stringify(found)).not.toContain(canary);
    for (const f of found) expect(Object.keys(PRIVILEGE_REASONS)).toContain(f.reason);
  });
});

describe("the queries", () => {
  it("only read: no row lock, no advisory lock call, no parameter, one statement each", () => {
    for (const sql of [...Object.values(POLICY_SQL), POLICY_ISOLATION_SQL, POLICY_MIGRATIONS_SQL]) {
      expect(sql).toMatch(/^(SELECT|WITH) /);
      expect(sql).not.toMatch(
        /;(?!')|\$\d|FOR (UPDATE|SHARE|KEY|NO KEY)|pg_(try_)?advisory|\b(INSERT|UPDATE|DELETE) /,
      );
    }
  });
  it("run in one read-only snapshot with a bounded statement time and a pinned search path", () => {
    expect(POLICY_BEGIN(2000)).toBe(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = 2000; " +
        "SET LOCAL search_path = pg_catalog, pg_temp",
    );
  });
});
