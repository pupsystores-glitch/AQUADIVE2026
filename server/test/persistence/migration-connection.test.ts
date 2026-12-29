// P8-9 migration reliability: the migration runner when its connection is lost. PLAY MONEY ONLY.
//
// The first part needs no PostgreSQL and is NOT database evidence: the real `pg` driver and
// createPool() talk to a scripted loopback server that speaks just enough of the wire protocol, so
// each loss happens at an exact statement. Vitest fails the run on any uncaught error, which is
// what an unhandled `error` event of the driver would be. The second part loses the
// answer to a real COMMIT (test/helpers/pg.ts; skipped, not passed, without a PostgreSQL). A session
// terminated in the middle of migration 0011 is in migration-timeouts.test.ts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool } from "../../src/persistence/db";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { describePg, freshDatabase, MIGRATIONS } from "../helpers/pg";
import { commitProxy } from "../helpers/pg-ledger";

const PASSWORD = "s3cret-pa55word";
const ONE = "0001_one";
const TWO = "0002_two";

const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
const int16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const message = (type: string, ...body: Buffer[]) => {
  const all = Buffer.concat(body);
  return Buffer.concat([Buffer.from(type), int32(all.length + 4), all]);
};
const ready = (status: "I" | "T" | "E") => message("Z", Buffer.from(status));
const failure = (severity: string, code: string) =>
  message(
    "E",
    cstr(`S${severity}`),
    cstr(`V${severity}`),
    cstr(`C${code}`),
    cstr("Mscripted failure"),
    Buffer.from([0]),
  );
const recordRows = (versions: ReadonlyMap<string, string>) => {
  const column = (name: string) =>
    Buffer.concat([cstr(name), int32(0), int16(0), int32(25), int16(-1), int32(-1), int16(0)]);
  const cell = (s: string) => Buffer.concat([int32(Buffer.byteLength(s)), Buffer.from(s)]);
  return Buffer.concat([
    message("T", int16(2), column("version"), column("sha256")),
    ...[...versions].map(([v, sha]) => message("D", int16(2), cell(v), cell(sha))),
  ]);
};

/** What the server does instead of the normal answer, once. */
type Fault =
  | "cut" // closes the socket without an answer
  | "reset" // the same with a TCP reset
  | "apply-cut" // executes the statement, then closes without an answer
  | "fatal" // FATAL 57P01, then closes
  | "answer-fatal" // answers normally and, in the same packet, FATAL 57P01; then closes
  | "aborted" // answers COMMIT with ROLLBACK
  | { readonly error: string }; // ERROR with this SQLSTATE; the session stays open

/** The scripted server: one table (schema_migrations), one transaction per session. */
class ScriptedServer {
  readonly committed = new Map<string, string>();
  readonly statements: string[] = [];
  readonly startups: Record<string, string>[] = [];
  readonly faults: { readonly match: string; readonly fault: Fault }[] = [];
  readonly #sockets = new Set<Socket>();
  readonly #server: Server = createServer((s) => this.#session(s));

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.#server.listen(0, "127.0.0.1", r));
    const { port } = this.#server.address() as { port: number };
    return `postgres://aquadive_migrator:${PASSWORD}@127.0.0.1:${port}/scripted`;
  }
  async close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }
  sent(sql: string): number {
    return this.statements.filter((s) => s === sql).length;
  }

  #session(socket: Socket): void {
    this.#sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => this.#sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let started = false;
    let pending = new Map<string, string>(); // this session's uncommitted records
    let sql = "";
    let values: string[] = [];

    const execute = (extended: boolean): void => {
      this.statements.push(sql);
      const next = this.faults[0];
      const fault = next !== undefined && sql.includes(next.match) ? next.fault : null;
      if (fault !== null) this.faults.shift();
      const status = sql === "COMMIT" || sql === "ROLLBACK" ? "I" : "T";
      if (fault === "cut") return void socket.destroy();
      if (fault === "reset") return void socket.resetAndDestroy();
      if (fault === "fatal") return void socket.end(failure("FATAL", "57P01"));
      if (typeof fault === "object" && fault !== null) {
        pending = new Map();
        return void socket.write(
          Buffer.concat([failure("ERROR", fault.error), ready(status === "I" ? "I" : "E")]),
        );
      }
      if (sql.startsWith("INSERT")) pending.set(values[0]!, values[1]!);
      if (sql === "COMMIT" && fault !== "aborted") {
        for (const [v, sha] of pending) this.committed.set(v, sha);
      }
      if (status === "I") pending = new Map();
      if (fault === "apply-cut") return void socket.destroy();
      const rows = sql.startsWith("SELECT version") ? recordRows(this.committed) : Buffer.alloc(0);
      const tag = fault === "aborted" ? "ROLLBACK" : sql.split(/\s/)[0]!;
      const answer = Buffer.concat([
        ...(extended ? [message("1"), message("2")] : []),
        ...(extended && rows.length === 0 ? [message("n")] : []),
        rows,
        message("C", cstr(tag)),
        ready(status),
      ]);
      if (fault === "answer-fatal") {
        return void socket.end(Buffer.concat([answer, failure("FATAL", "57P01")]));
      }
      socket.write(answer);
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (buffer.length < head + 4) return;
        const length = head + buffer.readInt32BE(head);
        if (buffer.length < length) return;
        const type = started ? String.fromCharCode(buffer[0]!) : "startup";
        const body = Buffer.from(buffer.subarray(head + 4, length));
        buffer = buffer.subarray(length);
        if (type === "startup") {
          started = true;
          const parts = body.subarray(4).toString("utf8").split("\0");
          const params: Record<string, string> = {};
          for (let i = 0; i + 1 < parts.length; i += 2) params[parts[i]!] = parts[i + 1]!;
          this.startups.push(params);
          socket.write(
            Buffer.concat([message("R", int32(0)), message("K", int32(1), int32(1)), ready("I")]),
          );
        } else if (type === "Q") {
          sql = body.toString("utf8", 0, body.length - 1);
          execute(false);
        } else if (type === "P") {
          sql = body.toString("utf8", 1, body.indexOf(0, 1));
        } else if (type === "B") {
          // Unnamed portal and statement; text parameters.
          let at = 2;
          at += 2 + 2 * body.readInt16BE(at);
          const count = body.readInt16BE(at);
          at += 2;
          values = [];
          for (let i = 0; i < count; i++) {
            const n = body.readInt32BE(at);
            values.push(body.toString("utf8", at + 4, at + 4 + n));
            at += 4 + n;
          }
        } else if (type === "S") {
          execute(true);
        } else if (type === "X") {
          socket.end();
        }
      }
    });
  }
}

/** The rejection of `run`, checked to carry no connection data in any printed form. */
async function rejection(run: Promise<unknown>, secrets: readonly string[]): Promise<unknown> {
  const error = await run.then(
    () => {
      throw new Error("resolved");
    },
    (e: unknown) => e,
  );
  const printed = `${inspect(error, { depth: 10, showHidden: true })} ${JSON.stringify(error)}`;
  for (const s of [...secrets, "postgres://"]) expect(printed).not.toContain(s);
  return error;
}

describe("migration runner, connection loss (scripted server, NOT database evidence)", () => {
  let server: ScriptedServer;
  let pool: Pool;
  let url: string;
  let dir: string;
  const attempt = () => rejection(migrate(pool, dir), [PASSWORD, new URL(url).host]);
  const rerun = async () => (await migrate(pool, dir)).applied;

  beforeEach(async () => {
    server = new ScriptedServer();
    url = await server.listen();
    pool = createPool(url, { max: 1 });
    dir = mkdtempSync(join(tmpdir(), "aqd-migration-loss-"));
    writeFileSync(join(dir, `${ONE}.sql`), "CREATE TABLE one ();\n");
    writeFileSync(join(dir, `${TWO}.sql`), "CREATE TABLE two ();\n");
  });
  afterEach(async () => {
    await pool.end();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("control: applies both files in one transaction, keeps the connection, and a rerun applies nothing", async () => {
    expect(await rerun()).toEqual([ONE, TWO]);
    expect(server.statements.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(s))).toEqual([
      "BEGIN",
      "COMMIT",
    ]);
    expect(await rerun()).toEqual([]);
    expect(server.startups).toHaveLength(1);
  });

  it("the runtime limits are the approved ones: statement 5 s, lock 2 s", async () => {
    await rerun();
    expect(server.startups[0]).toMatchObject({ statement_timeout: "5000", lock_timeout: "2000" });
  });

  const STEPS: readonly [string, string][] = [
    ["BEGIN", "BEGIN"],
    ["the lock", "pg_advisory_xact_lock"],
    ["creating the records table", "CREATE TABLE IF NOT EXISTS schema_migrations"],
    ["reading the records", "SELECT version"],
    ["the first file", "CREATE TABLE one"],
    ["a record", "INSERT INTO schema_migrations"],
    ["the second file", "CREATE TABLE two"],
  ];
  const LOSSES = ["cut", "reset", "fatal", "answer-fatal"] as const;
  it.each(STEPS.flatMap(([step, match]) => LOSSES.map((f) => [f, step, match] as const)))(
    "%s at %s: migration-connection-lost, no COMMIT, no retry, connection discarded, rerun applies all",
    async (fault, _step, match) => {
      server.faults.push({ match, fault });
      expect(await attempt()).toMatchObject({
        name: "PersistenceError",
        code: "migration-connection-lost",
        message: expect.stringMatching(/nothing was applied$/),
      });
      expect(server.sent("BEGIN")).toBe(1);
      expect(server.sent("COMMIT")).toBe(0);
      expect(server.committed.size).toBe(0);
      expect(pool.totalCount).toBe(0);
      expect(await rerun()).toEqual([ONE, TWO]);
      expect(server.startups).toHaveLength(2);
    },
  );

  it("lost after the last record was answered, before COMMIT: known as lost, COMMIT is never sent", async () => {
    expect(await rerun()).toEqual([ONE, TWO]);
    server.committed.delete(TWO); // so the next record is the last statement before COMMIT
    server.faults.push({ match: "INSERT INTO schema_migrations", fault: "answer-fatal" });
    expect(await attempt()).toMatchObject({ code: "migration-connection-lost" });
    expect(server.sent("COMMIT")).toBe(1); // the first run's
    expect(await rerun()).toEqual([TWO]);
  });

  it.each([
    ["the server never applied it", "cut", [ONE, TWO]],
    ["the server applied it", "apply-cut", []],
    ["the session was terminated (57P01)", "fatal", [ONE, TWO]],
    ["an error that proves no rollback (XX000)", { error: "XX000" }, [ONE, TWO]],
  ] as const)(
    "no usable answer to COMMIT, %s: migration-commit-unknown, not retried; an explicit rerun finds the truth",
    async (_what, fault, left) => {
      server.faults.push({ match: "COMMIT", fault });
      const error = (await attempt()) as Error;
      expect(error).toMatchObject({ name: "PersistenceError", code: "migration-commit-unknown" });
      expect(error.message).toMatch(/UNKNOWN/);
      expect(error.message).not.toMatch(/nothing was applied/);
      expect([server.sent("BEGIN"), server.sent("COMMIT"), server.sent("ROLLBACK")]).toEqual([
        1, 1, 0,
      ]);
      expect(pool.totalCount).toBe(0);
      expect(await rerun()).toEqual(left);
      expect([...server.committed.keys()]).toEqual([ONE, TWO]);
    },
  );

  it("lost right after COMMIT was answered: success is reported and the connection discarded", async () => {
    server.faults.push({ match: "COMMIT", fault: "answer-fatal" });
    expect(await rerun()).toEqual([ONE, TWO]);
    expect(await rerun()).toEqual([]);
    expect(server.startups).toHaveLength(2);
  });

  it("COMMIT refused by a deferred check (23503): the server's own error, nothing applied", async () => {
    server.faults.push({ match: "COMMIT", fault: { error: "23503" } });
    expect(await attempt()).toMatchObject({ code: "23503" });
    expect(server.committed.size).toBe(0);
    expect(await rerun()).toEqual([ONE, TWO]);
  });

  it("COMMIT answered with ROLLBACK is a failure, not a success", async () => {
    server.faults.push({ match: "COMMIT", fault: "aborted" });
    expect(await attempt()).toMatchObject({ code: "migration-rolled-back" });
    expect(await rerun()).toEqual([ONE, TWO]);
  });

  it.each(["55P03", "57014", "AQ010"])(
    "a refused statement (%s) keeps its SQLSTATE, is rolled back, and the connection is reused",
    async (code) => {
      server.faults.push({ match: "CREATE TABLE two", fault: { error: code } });
      expect(await attempt()).toMatchObject({ code });
      expect([server.sent("ROLLBACK"), server.sent("COMMIT")]).toEqual([1, 0]);
      expect(await rerun()).toEqual([ONE, TWO]);
      expect(server.startups).toHaveLength(1);
    },
  );

  it("the connection lost during ROLLBACK: the first error is kept, the connection discarded", async () => {
    server.faults.push(
      { match: "CREATE TABLE two", fault: { error: "55P03" } },
      { match: "ROLLBACK", fault: "cut" },
    );
    expect(await attempt()).toMatchObject({ code: "55P03" });
    expect(pool.totalCount).toBe(0);
    expect(await rerun()).toEqual([ONE, TWO]);
  });

  it("a changed or missing applied file is still refused, and rolled back", async () => {
    await rerun();
    server.committed.set(ONE, "0".repeat(64));
    expect(await attempt()).toMatchObject({ code: "migration-changed" });
    server.committed.delete(ONE);
    server.committed.set("0000_gone", "0".repeat(64));
    expect(await attempt()).toMatchObject({ code: "migration-missing" });
    expect([server.sent("ROLLBACK"), server.startups.length]).toEqual([2, 1]);
  });

  it("no server: migration-unavailable, without the address", async () => {
    await server.close();
    expect(await attempt()).toMatchObject({
      name: "PersistenceError",
      code: "migration-unavailable",
    });
  });
});

describePg("migration runner, connection loss on PostgreSQL", () => {
  let versions: string[];
  let secret: (url: string) => string[];
  beforeAll(() => {
    versions = readMigrations(MIGRATIONS).map((m) => m.version);
    secret = (u) => [new URL(u).password, new URL(u).host];
  });
  const open: { drop(): Promise<void> }[] = [];
  afterAll(async () => {
    for (const db of open) await db.drop();
  });

  it.each([
    ["drop-before", "never reached the server"],
    ["drop-after", "was applied, its answer lost"],
  ] as const)(
    "%s: a COMMIT that %s is reported UNKNOWN; an explicit rerun verifies the state",
    async (mode, _what) => {
      const db = await freshDatabase({ migrate: false });
      open.push(db);
      const admin = db.pool({ max: 1 });
      const proxy = await commitProxy(db.roleUrl("migrator"));
      const through = createPool(proxy.via(db.roleUrl("migrator")), { max: 1 });
      try {
        const cut = proxy.arm(mode);
        const error = await rejection(
          migrate(through, MIGRATIONS),
          secret(proxy.via(db.roleUrl("migrator"))),
        );
        expect(error).toMatchObject({ code: "migration-commit-unknown" });
        await cut;
        const direct = db.rolePool("migrator", { max: 1 });
        const { applied, current } = await migrate(direct, MIGRATIONS);
        expect(applied).toEqual(mode === "drop-before" ? versions : []);
        expect(current).toEqual(versions);
        const recorded = await admin.query("SELECT version FROM schema_migrations ORDER BY 1");
        expect(recorded.rows.map((r) => r.version as string)).toEqual(versions);
      } finally {
        await through.end();
        await proxy.close();
      }
    },
    60_000,
  );
});
