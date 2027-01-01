// TEST ONLY (P8-9, README §45): dump and restore of DISPOSABLE databases with PostgreSQL's own
// pg_dump and pg_restore, and what two databases are compared by. Not an operational backup tool.
//
// Needs, besides AQUADIVE_PG_TEST_URL (helpers/pg.ts):
//   AQUADIVE_PG_BIN_DIR           the directory of pg_dump and pg_restore, of the server's major version;
//   AQUADIVE_PG_EXPECT_SYSTEM_ID  the system identifier of the private test cluster.
// Without all three the suites are skipped (reported as skipped, never as passed).
//
// Before each dump and each restore the target is identified: a loopback address, a name only
// freshDatabase() or unpreparedDatabase() gives, the expected cluster, and the server's own word that
// the connection is to that database. A restore needs an EMPTY one. Neither tool is ever told to create,
// clean or drop anything, and no file is ever overwritten.
//
// The password reaches the tools in the environment of their own process, never in an argument or a
// file, and is removed from whatever they print. A dump holds rows and privileges, no role password.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "pg";
import { describe } from "vitest";
import { createPool, type PoolLimits } from "../../src/persistence/db";
import { LeaseKeeper } from "../../src/persistence/lease";
import { LedgerVerifier } from "../../src/persistence/ledger-verifier";
import { POLICY_BEGIN, POLICY_SQL } from "../../src/persistence/privilege-policy";
import { ReconciliationMonitor } from "../../src/persistence/reconciliation-monitor";
import { RoundStore } from "../../src/persistence/round-store";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { PgVerificationRecorder } from "../../src/persistence/verification-records";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { ensureRoles, PG_URL, roleUrl, withDatabase, type TestDatabase } from "./pg";

const BIN = process.env.AQUADIVE_PG_BIN_DIR ?? "";
const SYSTEM_ID = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
export const describeBackup = PG_URL && BIN && SYSTEM_ID ? describe : describe.skip;

type Tool = "pg_dump" | "pg_restore";
const TOOL_TIMEOUT_MS = 60_000;
const DISPOSABLE = /^aqd_t_[0-9a-f]{12}$/;

/** The connection of a disposable database; throws, without naming the URL, on any other. */
export function disposableTarget(url: string) {
  const refuse = (what: string): never => {
    throw new Error(`not a disposable test database: ${what}`);
  };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse("url");
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") refuse("protocol");
  if (u.hostname !== "127.0.0.1") refuse("host");
  if (u.search !== "" || u.hash !== "") refuse("options");
  const database = u.pathname.slice(1);
  if (!DISPOSABLE.test(database)) refuse("name");
  const password = decodeURIComponent(u.password);
  if (u.username === "" || password === "") refuse("login");
  return { host: u.hostname, port: u.port || "5432", user: u.username, password, database };
}

/** `text` without `password`, also as it stands in a URL, and without any login in a URL. */
export function redacted(text: string, password: string): string {
  let out = text;
  for (const secret of new Set([password, encodeURIComponent(password)])) {
    if (secret !== "") out = out.split(secret).join("<redacted>");
  }
  return out.replace(/(postgres(?:ql)?:\/\/)[^\s/@]+@/g, "$1<redacted>@");
}

/** Runs one of the tools. Its environment holds nothing of this process's but what Windows needs. */
function runTool(tool: Tool, args: readonly string[], password: string): Promise<string> {
  if (!isAbsolute(BIN)) throw new Error("AQUADIVE_PG_BIN_DIR must be an absolute path");
  const file = join(BIN, process.platform === "win32" ? `${tool}.exe` : tool);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        PGPASSWORD: password,
        PGCONNECT_TIMEOUT: "10",
        PGAPPNAME: "aqd-backup-test",
        PGCLIENTENCODING: "UTF8",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: TOOL_TIMEOUT_MS,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.once("error", (e) => reject(new Error(`${tool} did not start: ${e.name}`)));
    child.once("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out).toString("utf8"));
      const said = redacted(Buffer.concat(err).toString("utf8"), password).trim();
      reject(new Error(`${tool} failed (${code ?? "ended"}): ${said.slice(0, 2_000)}`));
    });
  });
}
const connection = (t: ReturnType<typeof disposableTarget>) => [
  ...["--no-password", "--host", t.host, "--port", t.port],
  ...["--username", t.user, "--dbname", t.database],
];

/** Runs `work` as the superuser in ONE read-only snapshot of a disposable database. */
async function inspect<T>(url: string, work: (c: Client) => Promise<T>): Promise<T> {
  const target = disposableTarget(url);
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(POLICY_BEGIN(30_000));
    const { rows } = await client.query(
      `SELECT current_database()::text AS name, host(inet_server_addr()) AS address,
              (SELECT system_identifier::text FROM pg_control_system()) AS cluster,
              current_setting('server_version_num')::int / 10000 AS major`,
    );
    const own = rows[0] as { name: string; address: string; cluster: string; major: number };
    if (own.name !== target.database || own.address !== "127.0.0.1" || own.cluster !== SYSTEM_ID) {
      throw new Error("not a disposable test database: the server is another one");
    }
    for (const tool of ["pg_dump", "pg_restore"] as const) {
      const version = /\(PostgreSQL\) (\d+)\./.exec(await runTool(tool, ["--version"], ""));
      if (Number(version?.[1]) !== own.major)
        throw new Error(`${tool} is of another major version`);
    }
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

/** A private directory for dumps. `dispose` removes it with everything in it. */
export function backupDirectory() {
  const dir = mkdtempSync(join(tmpdir(), "aqd-backup-"));
  return {
    dir,
    file: (name: string) => join(dir, `${name}.dump`),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** `pg_dump --format=custom` of the whole database into a NEW file; none stays after a failure. */
export async function dump(db: Pick<TestDatabase, "url">, file: string): Promise<void> {
  if (existsSync(file)) throw new Error("the dump file exists already");
  await inspect(db.url, async () => undefined);
  const target = disposableTarget(db.url);
  try {
    const args = ["--format=custom", "--file", file, ...connection(target)];
    await runTool("pg_dump", args, target.password);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  }
}

/** Objects anyone added to the database; 0: as CREATE DATABASE left it. */
const OBJECTS = `SELECT ((SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_')
     + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_')
     + (SELECT count(*) FROM pg_namespace n
         WHERE n.nspname NOT IN ('information_schema', 'public') AND n.nspname !~ '^pg_'))::int AS n`;

/** `pg_restore` in one transaction into an EMPTY database: everything of the dump, or nothing. */
export async function restore(file: string, db: Pick<TestDatabase, "url">): Promise<void> {
  if (!existsSync(file)) throw new Error("no such dump file");
  const objects = await inspect(db.url, async (c) => (await c.query(OBJECTS)).rows[0]!.n as number);
  if (objects !== 0) throw new Error("the target of a restore must be empty");
  const target = disposableTarget(db.url);
  const args = ["--single-transaction", "--exit-on-error", ...connection(target), file];
  await runTool("pg_restore", args, target.password);
}

/** How many objects anyone added (see OBJECTS). */
export const objectsIn = (db: Pick<TestDatabase, "url">): Promise<number> =>
  inspect(db.url, async (c) => (await c.query(OBJECTS)).rows[0]!.n as number);

/**
 * A database as a plain CREATE DATABASE makes it: owned by the administrator and open to PUBLIC. While
 * it exists NO AQUADIVE program passes its isolation check on this cluster: run alone, drop at once.
 */
export async function unpreparedDatabase(): Promise<TestDatabase> {
  await ensureRoles();
  const name = `aqd_t_${randomBytes(6).toString("hex")}`;
  const administrator = async (sql: string) => {
    const admin = new Client({ connectionString: PG_URL });
    await admin.connect();
    try {
      await admin.query(sql);
    } finally {
      await admin.end();
    }
  };
  await administrator(`CREATE DATABASE ${name}`);
  const url = withDatabase(PG_URL, name);
  const pools: ReturnType<typeof createPool>[] = [];
  const pool = (to: string, limits?: PoolLimits) => {
    const p = createPool(to, limits);
    pools.push(p);
    return p;
  };
  return {
    url,
    name,
    pool: (limits) => pool(url, limits),
    rolePool: (role, limits) => pool(roleUrl(url, role), limits),
    roleUrl: (role) => roleUrl(url, role),
    async drop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await administrator(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A database as far as a restore has to reproduce it. Two equal ones have equal contents. */
export interface Contents {
  /** Per table of the application: its rows as text, in the order of that text. */
  readonly rows: Readonly<Record<string, readonly string[]>>;
  /** Per sequence: the last value and whether it was used. */
  readonly sequences: Readonly<Record<string, string>>;
  /**
   * What O-6 compares (privilege-policy.ts): owners, privileges on database, schemas, tables, columns,
   * sequences and functions, triggers, functions, constraints, indexes, columns, persistence, settings.
   */
  readonly catalog: Readonly<Record<string, readonly string[]>>;
  /** Encoding, locale, connection limit and comment of the database, which pg_dump leaves out. */
  readonly database: string;
}

/** All of it in one snapshot, read as the superuser. */
export function contentsOf(db: Pick<TestDatabase, "url">): Promise<Contents> {
  return inspect(db.url, async (c) => {
    const names = async (kind: string) =>
      (
        await c.query(
          `SELECT format('%I.%I', n.nspname, c.relname) AS name
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND c.relkind = $1
            ORDER BY 1`,
          [kind],
        )
      ).rows.map((r) => r.name as string);
    const rows: Record<string, string[]> = {};
    for (const table of await names("r")) {
      const r = await c.query(`SELECT t::text AS row FROM ${table} t ORDER BY t::text COLLATE "C"`);
      rows[table] = r.rows.map((x) => x.row as string);
    }
    const sequences: Record<string, string> = {};
    for (const sequence of await names("S")) {
      const r = await c.query(`SELECT last_value::text || ' ' || is_called AS at FROM ${sequence}`);
      sequences[sequence] = r.rows[0]!.at as string;
    }
    const catalog: Record<string, string[]> = {};
    for (const [name, sql] of Object.entries(POLICY_SQL)) {
      if (name === "session") continue;
      catalog[name] = (await c.query(sql)).rows.map((x) => String(x.entry)).sort();
    }
    const d = await c.query(
      `SELECT to_jsonb(x)::text AS d FROM (
         SELECT pg_encoding_to_char(encoding), datcollate, datctype, datlocprovider, datconnlimit,
                shobj_description(oid, 'pg_database')
           FROM pg_database WHERE datname = current_database()) x`,
    );
    return { rows, sequences, catalog, database: d.rows[0]!.d as string };
  });
}

/** One line for a record: tables, rows, sequences, catalog entries, and a digest over all of it. */
export function summaryOf(c: Contents): string {
  const total = (o: Readonly<Record<string, readonly string[]>>) =>
    Object.values(o).reduce((n, list) => n + list.length, 0);
  return (
    `${Object.keys(c.rows).length} tables, ${total(c.rows)} rows, ` +
    `${Object.keys(c.sequences).length} sequences, ${total(c.catalog)} catalog entries, ` +
    `sha256 ${sha256(JSON.stringify(c))}`
  );
}

/**
 * The definitions as pg_dump writes them: a second comparison, by another program than ours. pg_dump
 * puts a random key around each dump (\restrict); those two lines are left out.
 */
export async function definitionsOf(db: Pick<TestDatabase, "url">): Promise<string> {
  await inspect(db.url, async () => undefined);
  const target = disposableTarget(db.url);
  const text = await runTool("pg_dump", ["--schema-only", ...connection(target)], target.password);
  return text.replace(/^\\(un)?restrict .*\r?\n/gm, "").replace(/\r\n/g, "\n");
}

/** The first bytes of a custom-format dump; tests that damage one keep them. */
export const isCustomDump = (file: string) =>
  readFileSync(file).subarray(0, 5).toString("latin1") === "PGDMP";

// ── What the tests of both files do in a database ─────────────────────────────────────────────────

/** One Authority as the database sees it: the lease, the rounds and the wallet of one login slot. */
export async function authorityOn(db: TestDatabase, slot: "app" | "appB", holder: string) {
  const data = db.rolePool(slot, { max: 2 });
  const lease = new LeaseKeeper(db.rolePool(slot, { max: 1 }), data, {
    ...{ holder, ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 },
  });
  const epoch = await lease.acquire({ pollMs: 100, signal: AbortSignal.timeout(20_000) });
  return { data, lease, epoch, rounds: new RoundStore(lease), wallet: walletOn(data) };
}
const walletOn = (pool: ReturnType<typeof createPool>) =>
  new AquaCoinWallet(new PgLedgerStore(pool));

/**
 * One start of the independent verifier in `epoch`, with its own two logins: the first full and
 * incremental check. The kinds of its events, in order.
 */
export async function verifyLedger(db: TestDatabase, epoch: bigint): Promise<string[]> {
  const [auditor, verifier] = [
    db.rolePool("auditor", { max: 1 }),
    db.rolePool("verifier", { max: 1 }),
  ];
  const monitor = new ReconciliationMonitor(
    new LedgerVerifier(auditor),
    new PgVerificationRecorder(verifier),
    epoch,
  );
  const events: string[] = [];
  monitor.subscribe((e) => events.push("check" in e ? `${e.type} ${e.check}` : e.type));
  try {
    await monitor.start();
    return events;
  } finally {
    await monitor.close();
    await Promise.all([auditor.end(), verifier.end()]);
  }
}
