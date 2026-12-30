// P8-9 O-6: the exact privilege policy, without PostgreSQL (scripted catalog answers: the comparison
// only, NOT database evidence; privilege-drift.test.ts holds the PostgreSQL cases).
//
// The policy is written by hand in privilege-policy.ts. Here it is derived AGAIN, from the migration
// files alone, and both must agree.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
import {
  CATALOG_STAMP_SQL,
  catalogStamp,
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

// ── Tables, constraints and indexes, derived from the DDL ────────────────────────────────────────
//
// Reads the subset of SQL that the migrations use and prints each expression as PostgreSQL 16 does.
// Anything it does not know throws: a new form in a migration cannot pass unread.

/** AND and OR keep their parts: PostgreSQL merges a chain that continues on the left. */
interface Expression {
  readonly text: string;
  readonly chain?: { readonly word: "AND" | "OR"; readonly parts: readonly string[] };
}
const TOKEN =
  /'(?:[^']|'')*'|[A-Za-z_][A-Za-z_0-9]*|[0-9]+|::|<>|<=|>=|\|\||[-+=<>~(),[\]]|(\s+)|([\s\S])/g;

class Ddl {
  readonly #tokens: string[];
  #at = 0;
  /** The columns the expression read since the last reset. */
  columns = new Set<string>();
  constructor(text: string) {
    this.#tokens = [...text.matchAll(TOKEN)].flatMap((m) => {
      if (m[2] !== undefined) throw new Error("unknown character " + m[2]);
      return m[1] === undefined ? [m[0]] : [];
    });
  }
  get done() {
    return this.#at === this.#tokens.length;
  }
  is(...words: string[]) {
    return words.every((w, i) => this.#tokens[this.#at + i] === w);
  }
  take(...words: string[]) {
    if (!this.is(...words)) return false;
    this.#at += words.length;
    return true;
  }
  need(...words: string[]) {
    if (!this.take(...words)) {
      throw new Error("expected " + words.join(" ") + " at " + this.#tokens[this.#at]);
    }
  }
  next() {
    const token = this.#tokens[this.#at++];
    if (token === undefined) throw new Error("unexpected end");
    return token;
  }
  /** "(a, b)" → ["a", "b"] */
  names() {
    this.need("(");
    const list = [this.next()];
    while (this.take(",")) list.push(this.next());
    this.need(")");
    return list;
  }

  or(): Expression {
    return this.#chain("OR", () => this.#chain("AND", () => this.#test()));
  }
  #chain(word: "AND" | "OR", operand: () => Expression): Expression {
    let left = operand();
    while (this.take(word)) left = this.#joined(word, left, operand());
    return left;
  }
  #joined(word: "AND" | "OR", left: Expression, right: Expression): Expression {
    const parts = [...(left.chain?.word === word ? left.chain.parts : [left.text]), right.text];
    return { text: "(" + parts.join(" " + word + " ") + ")", chain: { word, parts } };
  }
  #test(): Expression {
    let left = this.#comparison();
    while (this.take("IS")) {
      const not = this.take("NOT") ? "NOT " : "";
      const what = this.next();
      if (!["NULL", "TRUE"].includes(what)) throw new Error("IS " + what);
      left = { text: "(" + left.text + " IS " + not + what + ")" };
    }
    return left;
  }
  #comparison(): Expression {
    const left = this.#range();
    for (const op of ["=", "<>", "<=", ">=", "<", ">"]) {
      if (this.take(op))
        return { text: "(" + left.text + " " + op + " " + this.#range().text + ")" };
    }
    return left;
  }
  #range(): Expression {
    const left = this.#binary();
    if (this.take("BETWEEN")) {
      const low = this.#binary().text;
      this.need("AND");
      const high = this.#binary().text;
      return {
        text: "((" + left.text + " >= " + low + ") AND (" + left.text + " <= " + high + "))",
      };
    }
    const not = this.take("NOT");
    if (!this.take("IN")) {
      if (not) throw new Error("NOT");
      return left;
    }
    this.need("(");
    const list = [this.#operand().text];
    while (this.take(",")) list.push(this.#operand().text);
    this.need(")");
    const any = not ? " <> ALL (ARRAY[" : " = ANY (ARRAY[";
    return { text: "(" + left.text + any + list.join(", ") + "]))" };
  }
  #binary(): Expression {
    let left = this.#operand();
    for (;;) {
      const op = ["~", "||", "+"].find((o) => this.take(o));
      if (op === undefined) return left;
      left = { text: "(" + left.text + " " + op + " " + this.#operand().text + ")" };
    }
  }
  /** One value with its casts. Every string without a cast is a text here. */
  #operand(): Expression {
    const token = this.next();
    if (token === "(") {
      const inner = this.or();
      this.need(")");
      return inner;
    }
    if (token === "CASE") {
      let text = "CASE";
      while (!this.take("END")) text += " " + this.next();
      return { text: text + " END" }; // 0006's key CHECK, which 0012 replaced
    }
    if (token === "interval") {
      const [, n, unit] = /^'(\d+) (hours|seconds)'$/.exec(this.next())!;
      const two = (x: string) => x.padStart(2, "0");
      return {
        text: "'" + (unit === "hours" ? two(n!) + ":00:00" : "00:00:" + two(n!)) + "'::interval",
      };
    }
    if (token === "-" || /^\d/.test(token)) {
      const digits = token === "-" ? "-" + this.next() : token;
      const small = Math.abs(Number(digits)) < 2 ** 31;
      return {
        text:
          small && token !== "-" ? digits : "'" + digits + "'::" + (small ? "integer" : "bigint"),
      };
    }
    if (token.startsWith("'")) {
      return { text: token + "::" + (this.take("::") ? this.next() : "text") };
    }
    if (!/^[a-z_]/.test(token)) throw new Error("value " + token);
    if (this.is("(")) {
      this.need("(");
      const argument = this.is(")") ? "" : this.or().text;
      this.need(")");
      return { text: token + "(" + argument + ")" };
    }
    this.columns.add(token);
    return { text: this.take("::") ? "(" + token + ")::" + this.next() : token };
  }
}

interface Derived {
  columns: string[];
  constraints: { table: string; name: string; definition: string; columns: string }[];
  indexes: string[];
  identities: string[];
}
const TYPES = ["text", "bigint", "integer", "smallint", "boolean", "uuid", "bytea", "jsonb"];

function deriveTables(): Derived {
  const out: Derived = { columns: [], constraints: [], indexes: [], identities: [] };
  const index = (table: string, name: string, unique: boolean, on: string[], where = "") =>
    out.indexes.push(
      "index " +
        table +
        "." +
        name +
        " unique=" +
        unique +
        " usable=true plain=true (" +
        on.join(", ") +
        ")" +
        where,
    );
  const add = (
    table: string,
    given: string | undefined,
    label: string,
    definition: string,
    columns: string[],
  ) => {
    const taken = (n: string) => out.constraints.some((c) => c.table === table && c.name === n);
    let name = given ?? [table, ...columns, label].join("_");
    for (let i = 1; given === undefined && taken(name); i += 1) {
      name = [table, ...columns, label].join("_") + i;
    }
    if (taken(name)) throw new Error("twice: " + name);
    out.constraints.push({ table, name, definition, columns: columns.join(" ") });
    return name;
  };
  /** One constraint. "column": the column it is written beside. */
  const constraint = (d: Ddl, table: string, column?: string) => {
    const given = d.take("CONSTRAINT") ? d.next() : undefined;
    if (d.take("CHECK")) {
      d.need("(");
      d.columns = new Set();
      const { text } = d.or();
      d.need(")");
      // PostgreSQL names it after its column only if it reads exactly one.
      const read = [...d.columns].sort();
      add(table, given, "check", "CHECK (" + text + ")", read.length === 1 ? read : []);
      out.constraints.at(-1)!.columns = read.join(" ");
    } else if (d.take("PRIMARY", "KEY")) {
      const on = column === undefined ? d.names() : [column];
      const name = add(
        table,
        given ?? table + "_pkey",
        "",
        "PRIMARY KEY (" + on.join(", ") + ")",
        on,
      );
      index(table, name, true, on);
    } else if (d.take("UNIQUE")) {
      const on = column === undefined ? d.names() : [column];
      const name = add(table, given, "key", "UNIQUE (" + on.join(", ") + ")", on);
      d.take("NOT", "DEFERRABLE", "INITIALLY", "IMMEDIATE");
      index(table, name, true, on);
    } else {
      let on = column === undefined ? [] : [column];
      if (column === undefined) {
        d.need("FOREIGN", "KEY");
        on = d.names();
      }
      d.need("REFERENCES");
      const target = d.next() + "(" + d.names().join(", ") + ")";
      add(
        table,
        given,
        "fkey",
        "FOREIGN KEY (" + on.join(", ") + ") REFERENCES public." + target,
        on,
      );
    }
  };
  const column = (d: Ddl, table: string) => {
    const name = d.next();
    let type = d.next();
    if (type === "timestamptz") type = "timestamp with time zone";
    else if (!TYPES.includes(type)) throw new Error("type " + type);
    if (d.take("[", "]")) type += "[]";
    let [required, identity, value] = [false, "-", "-"];
    while (!d.done && !d.is(",") && !d.is(")")) {
      if (d.take("NOT", "NULL")) required = true;
      else if (d.take("NULL")) required = false;
      else if (d.take("GENERATED", "ALWAYS", "AS", "IDENTITY")) {
        [required, identity] = [true, "a"];
        out.identities.push(table + "_" + name + "_seq");
      } else if (d.take("DEFAULT")) value = d.or().text;
      else constraint(d, table, name);
    }
    out.columns.push(
      "column " +
        table +
        "." +
        name +
        " " +
        type +
        " notnull=" +
        required +
        " identity=" +
        identity +
        " generated=- default=" +
        value,
    );
  };

  const runner = readFileSync(new URL("../../src/persistence/migrate.ts", import.meta.url), "utf8");
  const own = /CREATE TABLE IF NOT EXISTS (schema_migrations) \(([\s\S]*?)\)`,/.exec(runner)!;
  const tables = [own, ...CODE.matchAll(/^CREATE TABLE (\w+) \(([\s\S]*?)\n\);/gm)];
  if (tables.length !== 16) throw new Error("tables");
  for (const [, table, body] of tables) {
    const d = new Ddl(body!);
    do {
      if (["CONSTRAINT", "CHECK", "PRIMARY", "UNIQUE", "FOREIGN"].some((w) => d.is(w))) {
        constraint(d, table!);
      } else column(d, table!);
    } while (d.take(","));
    if (!d.done) throw new Error("left over in " + table);
  }
  const changes = [...CODE.matchAll(/^ALTER TABLE (\w+)\s+ADD (COLUMN|CONSTRAINT)\s+([^;]*);/gm)];
  if (changes.length !== CODE.match(/^\s*ALTER TABLE/gm)!.length) throw new Error("ALTER TABLE");
  for (const [, table, kind, rest] of changes) {
    const d = new Ddl(kind === "COLUMN" ? rest! : "CONSTRAINT " + rest!);
    if (kind === "COLUMN") column(d, table!);
    else constraint(d, table!);
    if (!d.done) throw new Error("left over in ALTER TABLE " + table);
  }
  const created = [
    ...CODE.matchAll(/^CREATE (UNIQUE )?INDEX (\w+) ON (\w+) \(([^)]*)\)(?:\s+WHERE ([^;]*))?;/gm),
  ];
  if (created.length !== CODE.match(/\bCREATE (UNIQUE )?INDEX\b/g)!.length)
    throw new Error("INDEX");
  for (const [, unique, name, table, on, where] of created) {
    const text = where === undefined ? "" : " WHERE " + new Ddl(where).or().text;
    index(table!, name!, unique !== undefined, items(on!), text);
  }

  // 0011 and 0012 each drop one CHECK of 0006, which they find by its definition or its columns.
  if (CODE.match(/DROP CONSTRAINT/g)!.length !== 2) throw new Error("DROP CONSTRAINT");
  for (const old of [
    (c: Derived["constraints"][number]) =>
      c.definition === "CHECK (((kind = 'grant'::text) = (authority_epoch IS NULL)))",
    (c: Derived["constraints"][number]) =>
      c.definition.startsWith("CHECK ((idempotency_key = CASE "),
  ]) {
    const at = out.constraints.findIndex((c) => c.table === "ledger_transactions" && old(c));
    if (at < 0) throw new Error("nothing to drop");
    out.constraints.splice(at, 1);
  }
  // A primary key makes its columns NOT NULL.
  for (const c of out.constraints.filter((x) => x.definition.startsWith("PRIMARY KEY"))) {
    for (const name of c.columns.split(" ")) {
      const at = out.columns.findIndex((x) => x.startsWith("column " + c.table + "." + name + " "));
      out.columns[at] = out.columns[at]!.replace("notnull=false", "notnull=true");
    }
  }
  return out;
}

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

  it("pins the last definition of all 25 functions, by body, settings and security mode", () => {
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
    expect(last.size).toBe(25);
    const created = new Set(
      [...CODE.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (\w+)/gm)].map((m) => m[1]),
    );
    expect(created.size).toBe(25); // the pattern above missed none
    expect(sorted(APP.functions)).toEqual(sorted(last.values()));
  });

  it("pins all 49 triggers with table, events, level, condition, function and argument", () => {
    const order = ["INSERT", "DELETE", "UPDATE", "TRUNCATE"]; // as pg_get_triggerdef prints them
    const triggers = [
      ...CODE.matchAll(
        /^CREATE (CONSTRAINT )?TRIGGER (\w+) (BEFORE|AFTER) ([A-Z ]+?) ON (\w+)\s+(DEFERRABLE INITIALLY DEFERRED\s+)?FOR EACH (ROW|STATEMENT)(?: WHEN \((.*)\))?\s+EXECUTE FUNCTION (\w+)\((?:'(\w+)')?\);/gm,
      ),
    ].map(([, constraint = "", name, when, events, table, deferred, level, condition, fn, arg]) => {
      const parts = condition
        ?.replaceAll("NEW.", "new.")
        .replaceAll("OLD.", "old.")
        .replace(/'\w+'/g, "$&::text")
        .split(" AND ");
      const printed = parts?.length === 1 ? parts[0] : parts?.map((p) => `(${p})`).join(" AND ");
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
    expect(triggers).toHaveLength(49);
    expect(CODE.match(/^CREATE (CONSTRAINT )?TRIGGER /gm)).toHaveLength(49);
    expect(CODE).not.toMatch(
      /\b(DROP|DISABLE|ENABLE) (TRIGGER|FUNCTION|ROW LEVEL)|\bCREATE (RULE|POLICY)\b/,
    );
    expect(sorted(APP.triggers)).toEqual(sorted(triggers));
  });

  it("pins every column, constraint and index the migrations create, and nothing else", () => {
    const derived = deriveTables();
    expect(derived.columns).toHaveLength(130);
    expect(sorted(APP.columns)).toEqual(sorted(derived.columns));
    expect(derived.constraints).toHaveLength(120);
    expect(sorted(APP.constraints)).toEqual(
      sorted(
        derived.constraints.map(
          ({ table, name, definition }) =>
            `constraint ${table}.${name} validated=true index=${!definition.startsWith("CHECK")} `.replace(
              "index=false",
              "index=none",
            ) + definition,
        ),
      ),
    );
    expect(derived.indexes).toHaveLength(42);
    expect(sorted(APP.indexes)).toEqual(sorted(derived.indexes));
    // Nothing else changes a table, and nothing creates another kind of object.
    expect(CODE).not.toMatch(
      /\b(ALTER COLUMN|DROP (COLUMN|INDEX|TABLE|NOT NULL|DEFAULT)|RENAME (TO|COLUMN|CONSTRAINT)|SET (UN)?LOGGED|UNLOGGED|INHERITS?|TABLESPACE|USING (hash|gist|gin|brin)|INCLUDE|COLLATE "(?!C")|CREATE (SEQUENCE|VIEW|MATERIALIZED|TYPE|DOMAIN|TEMP)|NOT VALID|NULLS NOT DISTINCT|(ON (DELETE|UPDATE) (CASCADE|SET|RESTRICT)))\b/,
    );
  });

  it("pins the persistence of all 16 tables and the 7 identity sequences", () => {
    const derived = deriveTables();
    const tables = [...new Set(derived.columns.map((c) => /^column (\w+)\./.exec(c)![1]!))];
    expect([tables.length, derived.identities.length]).toEqual([16, 7]);
    expect(sorted(APP.storage)).toEqual(
      sorted([
        ...tables.map((x) => `table ${x} persistence=p access=heap tablespace=default`),
        ...derived.identities.map(
          (x) =>
            `sequence ${x} persistence=p bigint start=1 increment=1 min=1 ` +
            `max=${2n ** 63n - 1n} cache=1 cycle=false`,
        ),
      ]),
    );
  });

  it("includes the protections the ledger's rules rest on", () => {
    const has = (key: PolicyQuery, start: string) =>
      expect(APP[key].filter((e) => e.startsWith(start))).toHaveLength(1);
    has(
      "constraints",
      "constraint ledger_transactions.ledger_transactions_idempotency_key_key validated=true index=true UNIQUE (idempotency_key)",
    );
    has("indexes", "index ledger_transactions.ledger_transactions_terminal_uq unique=true ");
    has(
      "constraints",
      "constraint ledger_accounts.ledger_accounts_balance_minor_check validated=true ",
    );
    // The seven O-6 named before its extension.
    for (const name of [
      "authority_lease.authority_lease_epoch_key",
      "authority_lease.authority_lease_holder_login_slot",
      "ledger_transactions.ledger_transactions_epoch_by_kind",
      "ledger_transactions.ledger_transactions_key_by_kind",
      "verification_runs.verification_runs_writer",
      "verification_results.verification_results_writer",
      "verification_clearances.verification_clearances_writer",
    ]) {
      has("constraints", `constraint ${name} validated=true `);
    }
  });

  it("holds only settings of the role bootstrap, for every role", () => {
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
    expect(of(ROLES.app)).toHaveLength(80); // CONNECT, USAGE, 17 table, 42 column, 19 function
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
      "an additional index",
      () => changed("indexes", ["index rounds.x unique=false usable=true plain=true (state)"]),
      "constraint-integrity",
      null,
    ],
    [
      "an additional column",
      () =>
        changed("columns", ["column rounds.x text notnull=false identity=- generated=- default=-"]),
      "column-integrity",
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
    [
      "a CHECK weakened under its own name",
      "constraints",
      "(balance_minor >= 0)",
      "(balance_minor >= '-1000000'::integer)",
      "constraint-integrity",
    ],
    [
      "a foreign key that cascades",
      "constraints",
      /REFERENCES public\.players\(id\)$/,
      "REFERENCES public.players(id) ON DELETE CASCADE",
      "constraint-integrity",
    ],
    [
      "a plain index in the place of a unique one",
      "indexes",
      /terminal_uq unique=true/,
      "terminal_uq unique=false",
      "constraint-integrity",
    ],
    ["a unique index not valid", "indexes", "usable=true", "usable=false", "constraint-integrity"],
    [
      "an index with other operators",
      "indexes",
      "plain=true",
      "plain=false",
      "constraint-integrity",
    ],
    [
      "a partial index that covers less",
      "indexes",
      "'loss'::text, 'jackpot'::text",
      "'loss'::text",
      "constraint-integrity",
    ],
    ["a column that may be NULL", "columns", "notnull=true", "notnull=false", "column-integrity"],
    [
      "another column type",
      "columns",
      /amount_minor bigint/,
      "amount_minor numeric",
      "column-integrity",
    ],
    ["an identity that may be chosen", "columns", "identity=a", "identity=d", "column-integrity"],
    [
      "another default",
      "columns",
      "default=now()",
      "default=clock_timestamp()",
      "column-integrity",
    ],
    [
      "another collation",
      "columns",
      " default=-",
      " collation=other default=-",
      "column-integrity",
    ],
    ["an UNLOGGED table", "storage", "persistence=p", "persistence=u", "storage-integrity"],
    ["another access method", "storage", "access=heap", "access=other", "storage-integrity"],
    ["a sequence that starts again", "storage", "cycle=false", "cycle=true", "storage-integrity"],
  ] as const)("%s is found (once missing, once additional)", async (_n, key, from, to, reason) => {
    const old = APP[key].find((e) => (typeof from === "string" ? e.includes(from) : from.test(e)))!;
    const found = await findings(changed(key, [old.replace(from, to)], [old]));
    expect(found).toEqual([...only(reason), ...only(reason)]);
  });

  it("the loss of ANY constraint, index, column, table or sequence stops, whatever its name", async () => {
    let checked = 0;
    for (const [key, reason] of [
      ["constraints", "constraint-integrity"],
      ["indexes", "constraint-integrity"],
      ["columns", "column-integrity"],
      ["storage", "storage-integrity"],
    ] as const) {
      expect(PRIVILEGE_REASONS[reason]).toBe("stop");
      for (const entry of APP[key]) {
        const rows = APP[key].filter((e) => e !== entry).map((e) => ({ entry: e }));
        expect(compareEntries({ rows }, APP[key])).toEqual(only(reason));
        checked += 1;
      }
    }
    expect(checked).toBe(120 + 42 + 130 + 16 + 7);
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
    for (const sql of [
      ...Object.values(POLICY_SQL),
      POLICY_ISOLATION_SQL,
      POLICY_MIGRATIONS_SQL,
      CATALOG_STAMP_SQL,
    ]) {
      expect(sql).toMatch(/^(SELECT|WITH) /);
      expect(sql).not.toMatch(
        /;(?!')|\$\d|FOR (UPDATE|SHARE|KEY|NO KEY)|pg_(try_)?advisory|\b(INSERT|UPDATE|DELETE) /,
      );
    }
  });
  it("read constraints, indexes, columns and storage from the snapshot's rows (A10)", () => {
    for (const key of ["constraints", "indexes", "columns", "storage"] as const) {
      const functions = POLICY_SQL[key].match(/\bpg_get_\w+/g) ?? [];
      // Both are given an expression or a row of the snapshot; the others read the current catalog.
      expect(functions.filter((f) => !/^pg_get_(expr|constraintdef)$/.test(f))).toEqual([]);
      expect(POLICY_SQL[key]).not.toMatch(/::reg(class|type|proc|namespace)/);
    }
  });
  it("the catalog stamp covers every catalog the policy reads, by row versions and plain scans (A10)", () => {
    const parts = CATALOG_STAMP_SQL.split("\nUNION ALL ");
    const stamped = parts.map((p) => /^SELECT '(\w+) '/.exec(p)![1]!);
    expect(new Set(stamped).size).toBe(stamped.length);
    const read = [...Object.values(POLICY_SQL), POLICY_ISOLATION_SQL, ADVISORY_CHECK_SQL]
      .join("\n")
      .matchAll(/\b(?:FROM|JOIN) (?:pg_catalog\.)?(pg_(?!catalog\b)\w+)/g);
    const unstamped = new Set([...read].map((m) => m[1]!).filter((c) => !stamped.includes(c)));
    // The documented exceptions (README §42.4): fixed system rows, and ownership in the whole cluster.
    expect([...unstamped].sort()).toEqual([
      "pg_am",
      "pg_language",
      "pg_opclass",
      "pg_shdepend",
      "pg_type",
    ]);
    for (const [i, part] of parts.entries()) {
      expect(part).toMatch(new RegExp(`FROM ${stamped[i]}\\b`));
      if (stamped[i] !== "pg_roles") expect(part).toContain("xmin::text");
      expect(part).not.toMatch(/pg_get_|has_\w+_privilege|pg_has_role|::reg/); // the current catalog
      expect(part).not.toMatch(/reltuples|relpages|last_value|schema_migrations/);
    }
  });
  it("a stamp is compared whole, in any order; anything else is no stamp", () => {
    const names = [...CATALOG_STAMP_SQL.matchAll(/SELECT '(\w+) '/g)].map((m) => m[1]!);
    const rows = names.map((n) => ({ entry: `${n} 3 ${"a".repeat(64)}` }));
    const stamp = catalogStamp({ rows });
    expect(stamp).not.toBeNull();
    expect(catalogStamp({ rows: [...rows].reverse() })).toBe(stamp);
    for (const entry of [`${names[0]} 4 ${"a".repeat(64)}`, `${names[0]} 3 ${"a".repeat(63)}b`]) {
      const other = catalogStamp({ rows: [{ entry }, ...rows.slice(1)] });
      expect(other).not.toBeNull();
      expect(other).not.toBe(stamp);
    }
    const bad: unknown[] = [
      undefined,
      null,
      {},
      { rows: "x" },
      { rows: [] },
      { rows: [null, ...rows.slice(1)] },
      { rows: rows.slice(1) },
      { rows: [...rows, rows[0]] },
      { rows: [{ entry: names[0] }, ...rows.slice(1)] },
      { rows: [{ entry: null }, ...rows.slice(1)] },
    ];
    for (const result of bad) expect(catalogStamp(result)).toBeNull();
  });
  it("run in one read-only snapshot with a bounded statement time and a pinned search path", () => {
    expect(POLICY_BEGIN(2000)).toBe(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = 2000; " +
        "SET LOCAL search_path = pg_catalog, pg_temp; SET LOCAL IntervalStyle = postgres; " +
        "SET LOCAL quote_all_identifiers = off",
    );
  });
});
