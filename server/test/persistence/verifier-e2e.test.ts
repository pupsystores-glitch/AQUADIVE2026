// P8-9 Correction B-1: the independent verifier (dev/ledger-verifier-dev.cjs) and the owner's recovery
// tool (dev/ledger-recovery-dev.cjs) as REAL processes of the compiled build. PLAY MONEY ONLY; loopback.
//
// First with a FAKE `pg` driver (runs without PostgreSQL: what is refused, in which order, and that
// nothing is written before the checks; NOT database evidence). Then on PostgreSQL (prepared in Stage A,
// NOT RUN there; skipped without AQUADIVE_PG_TEST_URL), also beside a real Authority harness that is
// started on its own: the two never launch, signal or configure each other.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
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
  ISOLATION_CHECK_SQL,
  ROLES,
} from "../../src/persistence/roles";
import { RECORDS_STATEMENTS as RECORDS } from "../../src/persistence/verification-records";
import { buildServer, SERVER } from "../helpers/engine-build";
import {
  describePg,
  describePgExclusive,
  freshDatabase,
  MIGRATIONS,
  sleep,
  type TestDatabase,
} from "../helpers/pg";
import { setLease } from "../helpers/pg-ledger";
import { waitFor } from "../helpers/server";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Line = any;
type Env = Record<string, string>;
const PROGRAMS = {
  verifier: "ledger-verifier-dev.cjs",
  recovery: "ledger-recovery-dev.cjs",
  authority: "authority-pg-dev.cjs",
} as const;

let tmp = "";
let dist = "";
const procs: ChildProcess[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aqd-b1-"));
  dist = buildServer(tmp);
}, 300_000);
afterAll(async () => {
  for (const p of procs) p.kill();
  await sleep(500);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

/** A program with exactly `env` (and what Windows needs to start one). */
function start(program: keyof typeof PROGRAMS, env: Env, args: string[] = []) {
  const file = join(SERVER, "dev", PROGRAMS[program]);
  const proc = spawn(process.execPath, [file, "--dist", dist, ...args], {
    cwd: SERVER,
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      NODE_ENV: "test",
      NODE_PATH: join(SERVER, "node_modules"),
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  procs.push(proc);
  const lines: Line[] = [];
  let [err, buf] = ["", ""];
  proc.stderr.on("data", (d) => (err += d));
  proc.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      lines.push(JSON.parse(buf.slice(0, i)));
    }
  });
  const exited = new Promise<number | null>((r) => proc.once("close", (c) => r(c)));
  return {
    proc,
    lines,
    exited,
    stderr: () => err,
    async next(pred: (l: Line) => boolean, ms = 30_000): Promise<Line> {
      await waitFor(() => lines.some(pred), ms).catch(() => {
        throw new Error(`${program}: no matching line; stderr: ${err}`);
      });
      return lines.find(pred);
    },
  };
}
type Program = ReturnType<typeof start>;
/** Exit 2, nothing on stdout, exactly one fixed line on stderr. */
async function refusalOf(p: Program): Promise<Line> {
  expect(await p.exited).toBe(2);
  expect(p.lines).toEqual([]);
  const { level, msg, ...rest } = JSON.parse(p.stderr());
  expect({ level, msg }).toEqual({ level: "fatal", msg: "startup refused" });
  return rest;
}

/** Stands in for `pg`: answers by login and exact text; records every query and pool end, in order. */
const FAKE_PG = `"use strict";
const { appendFileSync } = require("node:fs");
const plan = JSON.parse(process.env.AQD_FAKE_PG);
const log = (line) => appendFileSync(plan.log, line + "\\n");
class Pool {
  constructor(config) {
    this.app = config.application_name.replace("aquadive-", "");
  }
  on() {}
  async query(text) {
    const t = typeof text === "string" ? text : text.text;
    let policy = plan.policy[this.app]?.[t];
    if (policy && policy.changing) {
      const digit = String((this.changes = (this.changes ?? 0) + 1) % 10);
      policy = policy.changing.map((r) => ({ entry: r.entry.replace(/0{64}$/, digit.repeat(64)) }));
    }
    if (policy) return { rows: policy, rowCount: policy.length };
    const name = plan.names[t] ?? t.split(/\\s+/).slice(0, 3).join(" ");
    log(this.app + " " + name);
    const answer = plan.answers[this.app + " " + name] ?? plan.answers[name] ?? [];
    if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
    return { rows: answer, rowCount: answer.length };
  }
  async connect() {
    return { query: (t) => this.query(t), release() {}, on() {}, off() {}, removeListener() {} };
  }
  async end() {
    log(this.app + " end");
  }
}
module.exports = { Pool };
`;

describe("verifier and recovery tool (FAKE pg driver: NOT database evidence)", () => {
  const SECRET = `canary-${Math.random().toString(36).slice(2)}-pw`;
  const url = (role: string, name = "aquadive") =>
    `postgres://${role}:${SECRET}@127.0.0.1:1/${name}`;
  const OWN: Record<"verifier" | "recovery", Env> = {
    verifier: {
      AQUADIVE_AUDITOR_DATABASE_URL: url(ROLES.auditor),
      AQUADIVE_VERIFIER_DATABASE_URL: url(ROLES.verifier),
    },
    recovery: { AQUADIVE_RECOVERY_DATABASE_URL: url(ROLES.recovery) },
  };
  const files = readMigrations(MIGRATIONS).map(({ version, sha256 }) => ({ version, sha256 }));
  const catalog = (role: string) =>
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
  /** A10: one valid answer to the catalog stamp. */
  const stampRows = () =>
    [...CATALOG_STAMP_SQL.matchAll(/SELECT '(\w+) '/g)].map(([, catalog]) => ({
      entry: `${catalog} 1 ${"0".repeat(64)}`,
    }));
  const policyOf = (key: "verifier" | "recovery") => {
    const entries = expectedEntries({ role: key, migrations: files });
    const rows = (list: readonly string[]) => list.map((entry) => ({ entry }));
    return {
      ...Object.fromEntries(
        (Object.keys(POLICY_SQL) as PolicyQuery[]).map((k) => [POLICY_SQL[k], rows(entries[k])]),
      ),
      [CATALOG_STAMP_SQL]: stampRows(),
      [POLICY_ISOLATION_SQL]: Object.values(ROLES).flatMap((name) =>
        [HOME, CLOSED].map((d) => ({ ...d, role: name })),
      ),
      [POLICY_MIGRATIONS_SQL]: rows(files.map((m) => `migration ${m.version} ${m.sha256}`)),
    };
  };
  const NAMES = {
    [ADVISORY_CHECK_SQL]: "advisory",
    [ISOLATION_CHECK_SQL]: "isolation",
    "SELECT version, sha256 FROM schema_migrations": "migrations",
    ...Object.fromEntries(Object.entries(RECORDS).map(([k, text]) => [text, k])),
  };
  const GOOD = {
    "auditor advisory": catalog(ROLES.auditor),
    "verifier advisory": catalog(ROLES.verifier),
    "recovery advisory": catalog(ROLES.recovery),
    isolation: [HOME, CLOSED],
    migrations: files,
    epoch: [{ epoch: "0" }],
  };
  const failing = (code: string) => ({ error: { message: `driver ${SECRET}`, code } });
  let runs = 0;
  function run(
    program: "verifier" | "recovery",
    options: { args?: string[]; env?: Env; answers?: object; policy?: object } = {},
  ) {
    const modules = join(tmp, "fake-modules");
    mkdirSync(join(modules, "pg"), { recursive: true });
    writeFileSync(join(modules, "pg", "index.js"), FAKE_PG);
    const log = join(tmp, `fake-${(runs += 1)}.log`);
    const args = options.args ?? (program === "recovery" ? ["--list", "1"] : []);
    const p = start(
      program,
      {
        ...OWN[program],
        NODE_PATH: [modules, join(SERVER, "node_modules")].join(delimiter),
        ...options.env,
        AQD_FAKE_PG: JSON.stringify({
          log,
          names: NAMES,
          policy: { [program]: { ...policyOf(program), ...options.policy } },
          answers: { ...GOOD, ...options.answers },
        }),
      },
      args,
    );
    const events = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const clean = () => expect(p.stderr() + JSON.stringify(p.lines)).not.toContain(SECRET);
    return { ...p, events, clean };
  }

  it("each refuses every credential of another program, by name only, before it connects", async () => {
    const cases = (["verifier", "recovery"] as const).flatMap((program) =>
      [
        "AQUADIVE_DATABASE_URL",
        "AQUADIVE_IDENTITY_DATABASE_URL",
        "AQUADIVE_MIGRATION_DATABASE_URL",
        "AQUADIVE_AUDITOR_DATABASE_URL",
        "AQUADIVE_VERIFIER_DATABASE_URL",
        "AQUADIVE_RECOVERY_DATABASE_URL",
        "AQUADIVE_RECOVERY_DB_PASSWORD",
      ]
        .filter((name) => !(name in OWN[program]))
        .map((name) => [program, name] as const),
    );
    await Promise.all(
      cases.map(async ([program, name]) => {
        const p = run(program, { env: { [name]: url("x") } });
        expect(await refusalOf(p)).toEqual({ stage: "credentials", detail: name });
        expect(p.events()).toEqual([]);
        p.clean();
      }),
    );
  }, 60_000);

  it.each<["verifier" | "recovery", string, Env]>([
    ["verifier", "no auditor URL", { AQUADIVE_AUDITOR_DATABASE_URL: "" }],
    ["verifier", "no verifier URL", { AQUADIVE_VERIFIER_DATABASE_URL: "" }],
    [
      "verifier",
      "records of another database than the ledger's",
      { AQUADIVE_VERIFIER_DATABASE_URL: url(ROLES.verifier, "other") },
    ],
    [
      "verifier",
      "a database that is not on this machine",
      { AQUADIVE_AUDITOR_DATABASE_URL: "postgres://x:y@192.0.2.1/aquadive" },
    ],
    ["recovery", "no recovery URL", { AQUADIVE_RECOVERY_DATABASE_URL: "" }],
    [
      "recovery",
      "a database that is not on this machine",
      { AQUADIVE_RECOVERY_DATABASE_URL: "postgres://x:y@192.0.2.1/aquadive" },
    ],
  ])(
    "%s refuses %s before connecting",
    async (program, _name, env) => {
      const p = run(program, { env });
      expect(await refusalOf(p)).toMatchObject({ stage: "credentials" });
      expect(p.events()).toEqual([]);
      p.clean();
    },
    30_000,
  );

  it("arguments: the verifier takes no command; the recovery tool only a complete, exact name", async () => {
    const named = `7:${"a".repeat(64)}`;
    const cases: ["verifier" | "recovery", string[]][] = [
      ["verifier", ["--clear", named]],
      ["verifier", ["--epoch", "1"]],
      ["verifier", ["--stop-on-stdin-end", "0"]],
      ["recovery", []],
      ["recovery", ["--clear", named]],
      ["recovery", ["--clear", named, "--approval", "X-1"]],
      ["recovery", ["--clear", named, "--evidence-run", "9"]],
      ["recovery", ["--clear", "7", "--evidence-run", "9", "--approval", "X-1"]],
      ["recovery", ["--clear", "all", "--evidence-run", "9", "--approval", "X-1"]],
      ["recovery", ["--clear", named, "--evidence-run", "latest", "--approval", "X-1"]],
      ["recovery", ["--clear", named, "--evidence-run", "9", "--approval", "two words"]],
      [
        "recovery",
        ["--clear", named, "--clear", named, "--evidence-run", "9", "--approval", "X-1"],
      ],
      ["recovery", ["--list", "1", "--approval", "X-1"]],
    ];
    await Promise.all(
      cases.map(async ([program, args]) => {
        const p = run(program, { args });
        expect([args, await refusalOf(p)]).toEqual([
          args,
          expect.objectContaining({ stage: "arguments" }),
        ]);
        expect(p.events()).toEqual([]);
      }),
    );
  }, 60_000);

  const privilegeExcess = (key: "verifier" | "recovery") => {
    const { access } = expectedEntries({ role: key, migrations: files });
    const more = `grant ${ROLES.app} INSERT table public.verification_results`;
    return { [POLICY_SQL.access]: [...access, more].map((entry) => ({ entry })) };
  };
  it.each<["verifier" | "recovery", string, object, Line]>([
    [
      "verifier",
      "the ledger's login is not the auditor",
      { answers: { "auditor advisory": catalog(ROLES.app) } },
      { stage: "role", detail: "unexpected-role" },
    ],
    [
      "verifier",
      "the records' login is not the verifier",
      { answers: { "verifier advisory": catalog(ROLES.app) } },
      { stage: "role", detail: "unexpected-role" },
    ],
    [
      "verifier",
      "a cluster that is not isolated",
      { answers: { isolation: [HOME, { ...CLOSED, public_connect: true, reachable: true }] } },
      { stage: "role", detail: "foreign-database" },
    ],
    [
      "verifier",
      "a database that is behind",
      { answers: { migrations: files.slice(0, -1) } },
      { stage: "migrations", detail: "behind" },
    ],
    [
      "verifier",
      "a second verifier (connection limit)",
      { answers: { "verifier advisory": failing("53300") } },
      { stage: "database", detail: "53300" },
    ],
    [
      "verifier",
      "privileges that are not the policy's",
      { policy: privilegeExcess("verifier") },
      { stage: "privileges", detail: "privilege-excess" },
    ],
    [
      "verifier",
      "a catalog that keeps changing during the check (A10)",
      { policy: { [CATALOG_STAMP_SQL]: { changing: stampRows() } } },
      { stage: "database", detail: "inconsistent" },
    ],
    [
      "recovery",
      "a catalog that keeps changing during the check (A10)",
      { policy: { [CATALOG_STAMP_SQL]: { changing: stampRows() } } },
      { stage: "database", detail: "inconsistent" },
    ],
    [
      "recovery",
      "another login",
      { answers: { "recovery advisory": catalog(ROLES.verifier) } },
      { stage: "role", detail: "unexpected-role" },
    ],
    [
      "recovery",
      "a changed migration",
      { answers: { migrations: files.map((f) => ({ ...f, sha256: "0".repeat(64) })) } },
      { stage: "migrations", detail: "changed" },
    ],
    [
      "recovery",
      "privileges that are not the policy's",
      { policy: privilegeExcess("recovery") },
      { stage: "privileges", detail: "privilege-excess" },
    ],
  ])(
    "%s refuses to start: %s; nothing was read or written, every pool ended",
    async (program, _name, options, want) => {
      const p = run(program, options);
      expect(await refusalOf(p)).toEqual(want);
      const touched = p.events().filter((e) => !/ (advisory|isolation|migrations|end)$/.test(e));
      expect(touched.filter((e) => !/ (BEGIN|ROLLBACK)/.test(e))).toEqual([]);
      const pools = program === "verifier" ? 2 : 1;
      expect(p.events().filter((e) => e.endsWith(" end"))).toHaveLength(pools);
      p.clean();
    },
    30_000,
  );

  it("without an epoch it waits and records nothing; the end of stdin ends it (exit 0)", async () => {
    const p = run("verifier", { args: ["--stop-on-stdin-end", "1"] });
    const { instance } = await p.next((l) => l.verifier);
    expect(instance).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => p.events().filter((e) => e === "verifier epoch").length >= 2, 10_000);
    p.proc.stdin.end();
    expect(await p.exited).toBe(0);
    expect(p.events().join()).not.toMatch(/verifier (begin|finish)|auditor BEGIN/);
  }, 40_000);

  it("a run is recorded before the ledger is touched: if that is refused, the ledger is not read", async () => {
    const p = run("verifier", {
      args: ["--stop-on-stdin-end", "1"],
      answers: { epoch: [{ epoch: "4" }], begin: failing("AQ050") },
    });
    expect(await p.next((l) => l.verification === "unavailable")).toMatchObject({
      check: "record",
      detail: "AQ050",
    });
    p.proc.stdin.end();
    expect(await p.exited).toBe(0);
    expect(p.events()).toContain("verifier begin");
    const ledger = p.events().filter((e) => e.startsWith("auditor "));
    expect(ledger).toEqual(["auditor advisory", "auditor isolation", "auditor end"]);
    p.clean();
  }, 40_000);

  it("recovery: lists what is open; clears one named record (exit 0) or says no (exit 9)", async () => {
    const print = "a".repeat(64);
    const open = [
      { result: "7", fingerprint: print, imported: "3", recorded_at: "t", findings: [] },
    ];
    const newest = [{ run: "9", outcome: "consistent", began_at: "t" }];
    const list = run("recovery", { answers: { open, newestFull: newest } });
    expect(await list.exited).toBe(0);
    expect(list.lines[0]).toMatchObject({ open: `7:${print}`, importedFrom: "3" });
    expect(list.lines[1]).toMatchObject({ openDiscrepancies: 1, newestFull: { run: "9" } });
    expect(list.events().join()).not.toContain("clear");

    const args = ["--clear", `7:${print}`, "--evidence-run", "9", "--approval", "OWNER-1"];
    for (const [clear, code, line] of [
      [[{ id: "1" }], 0, { clearance: "cleared" }],
      [failing("AQ052"), 9, { clearance: "refused", reason: "rule" }],
      [failing("23505"), 9, { clearance: "refused", reason: "already-cleared" }],
    ] as const) {
      const p = run("recovery", { args, answers: { clear } });
      expect([await p.exited, p.lines]).toEqual([code, [line]]);
      expect(p.events().filter((e) => e === "recovery clear")).toHaveLength(1);
      p.clean();
    }
    const broken = run("recovery", { args, answers: { clear: failing("57P01") } });
    expect([await broken.exited, broken.lines]).toEqual([1, []]);
    broken.clean();
  }, 60_000);
});

describePg("the independent verifier on PostgreSQL (separate processes)", () => {
  let db: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });
  const verifier = () =>
    start(
      "verifier",
      {
        AQUADIVE_AUDITOR_DATABASE_URL: db.roleUrl("auditor"),
        AQUADIVE_VERIFIER_DATABASE_URL: db.roleUrl("verifier"),
      },
      ["--stop-on-stdin-end", "1"],
    );
  const authority = () =>
    start("authority", { AQUADIVE_DATABASE_URL: db.roleUrl("app") }, [
      ...["--port", "0", "--reconcile", "1", "--debug-commands", "1"],
      ...["--ttl-ms", "3000", "--renew-ms", "500", "--fence-ms", "2000", "--poll-ms", "200"],
    ]);
  const runs = async () =>
    (
      await admin.query(
        `SELECT v.instance::text AS instance, v.kind, v.authority_epoch::text AS epoch, r.outcome
           FROM verification_runs v LEFT JOIN verification_results r ON r.run_id = v.id ORDER BY v.id`,
      )
    ).rows as { instance: string; kind: string; epoch: string; outcome: string | null }[];

  it("an Authority waits for the verification of its OWN epoch; when the verifier dies in silence it opens no round 180 s after the last check began (D-5)", async () => {
    // No verifier: the Authority holds the lease and opens nothing.
    const a = authority();
    await a.next((l) => l.reconciliation === "stop" && l.reason === "not-verified", 60_000);
    await sleep(3_000);
    expect(a.lines.some((l) => l.ready)).toBe(false);
    expect((await admin.query("SELECT 1 FROM rounds")).rows).toEqual([]);

    const v = verifier();
    const { instance } = await v.next((l) => l.verifier);
    const ready = await a.next((l) => l.ready, 60_000);
    expect((await runs()).slice(0, 2)).toEqual([
      { instance, kind: "full", epoch: ready.epoch, outcome: "consistent" },
      { instance, kind: "incremental", epoch: ready.epoch, outcome: "consistent" },
    ]);
    v.proc.kill("SIGKILL");
    await v.exited;
    const last = async () =>
      Number(
        (
          await admin.query(
            "SELECT extract(epoch FROM clock_timestamp() - max(began_at)) AS s FROM verification_runs WHERE kind = 'incremental'",
          )
        ).rows[0].s,
      );
    expect(a.proc.exitCode).toBeNull(); // the evidence is still valid
    const stop = await a.next(
      (l) => l.reconciliation === "stop" && l.reason === "evidence-expired",
      200_000,
    );
    expect(stop).toBeDefined();
    const age = await last();
    expect(age).toBeGreaterThanOrEqual(179);
    expect(age).toBeLessThan(185);
    const { drained } = await a.next((l) => l.drained, 120_000);
    expect(drained).toMatchObject({ outcome: "completed", interrupted: [] }); // the open round finished
    expect(await a.exited).toBe(9);

    // Both again: another instance and another epoch, verified from the beginning.
    const w = verifier();
    const next = await w.next((l) => l.verifier);
    const b = authority();
    const again = await b.next((l) => l.ready, 90_000);
    expect(BigInt(again.epoch)).toBe(BigInt(ready.epoch) + 1n);
    const own = (await runs()).filter((r) => r.epoch === again.epoch);
    expect(own.slice(0, 2)).toEqual([
      { instance: next.instance, kind: "full", epoch: again.epoch, outcome: "consistent" },
      { instance: next.instance, kind: "incremental", epoch: again.epoch, outcome: "consistent" },
    ]);
    b.proc.stdin.write("drain\n");
    expect(await b.exited).toBe(0);
    w.proc.stdin.end();
    expect(await w.exited).toBe(0);
  }, 600_000);

  it("the wrong logins are refused; nothing is recorded", async () => {
    const before = (await runs()).length;
    for (const [auditor, own] of [
      ["app", "verifier"],
      ["auditor", "app"],
      ["verifier", "auditor"],
    ] as const) {
      const p = start("verifier", {
        AQUADIVE_AUDITOR_DATABASE_URL: db.roleUrl(auditor),
        AQUADIVE_VERIFIER_DATABASE_URL: db.roleUrl(own),
      });
      expect(await refusalOf(p)).toEqual({ stage: "role", detail: "unexpected-role" });
    }
    expect(await runs()).toHaveLength(before);
  }, 60_000);
});

describePgExclusive(
  "one verifier at a time (private cluster, run alone: a role's limit is changed)",
  () => {
    it("a second verifier cannot even connect while the first one runs", async () => {
      const db = await freshDatabase();
      const admin = db.pool({ max: 1 });
      const limit = async () =>
        (
          await admin.query("SELECT rolconnlimit AS n FROM pg_roles WHERE rolname = $1", [
            ROLES.verifier,
          ])
        ).rows[0].n as number;
      const before = await limit();
      try {
        await setLease(admin, 1n);
        await admin.query(`ALTER ROLE ${ROLES.verifier} CONNECTION LIMIT 1`); // as in operation
        const env = {
          AQUADIVE_AUDITOR_DATABASE_URL: db.roleUrl("auditor"),
          AQUADIVE_VERIFIER_DATABASE_URL: db.roleUrl("verifier"),
        };
        const first = start("verifier", env, ["--stop-on-stdin-end", "1"]);
        await first.next((l) => l.check === "incremental");
        const second = start("verifier", env);
        expect(await refusalOf(second)).toEqual({ stage: "database", detail: "53300" });
        first.proc.stdin.end();
        expect(await first.exited).toBe(0);
      } finally {
        await admin.query(`ALTER ROLE ${ROLES.verifier} CONNECTION LIMIT ${before}`);
        await db.drop();
      }
    }, 120_000);
  },
);
