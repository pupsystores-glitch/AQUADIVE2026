// P8-9 migration reliability: the migration runner when its connection is lost. PLAY MONEY ONLY.
//
// The first part needs no PostgreSQL and is NOT database evidence: the real `pg` driver and
// createPool() talk to a scripted loopback server that speaks just enough of the wire protocol, so
// each loss happens at an exact statement. Vitest fails the run on any uncaught error, which is
// what an unhandled `error` event of the driver would be. The second part loses the
// answer to a real COMMIT, and silences real connections without closing them (test/helpers/pg.ts;
// skipped, not passed, without a PostgreSQL). A session terminated in the middle of migration 0011
// is in migration-timeouts.test.ts.
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool } from "../../src/persistence/db";
import { migrate, MIGRATION_QUERY_TIMEOUT_MS, readMigrations } from "../../src/persistence/migrate";
import { describePg, freshDatabase, MIGRATIONS, sleep } from "../helpers/pg";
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
  | "silent" // never answers anything again, not even a close; the socket stays open
  | "apply-silent" // executes the statement, then the same
  | { readonly error: string; readonly silent?: true }; // ERROR with this SQLSTATE; the session
// stays open ("silent": but never gets ready for the next statement)

/** The scripted server: one table (schema_migrations), one transaction per session. */
class ScriptedServer {
  readonly committed = new Map<string, string>();
  readonly statements: string[] = [];
  readonly startups: Record<string, string>[] = [];
  readonly faults: { readonly match: string; readonly fault: Fault }[] = [];
  readonly #sockets = new Set<Socket>();
  readonly #server: Server = createServer({ allowHalfOpen: true }, (s) => this.#session(s));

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
    let silent = false; // reads on, so that every later statement is counted, but never answers
    socket.on("end", () => {
      if (!silent) socket.end();
    });

    const execute = (extended: boolean): void => {
      this.statements.push(sql);
      if (silent) return;
      const next = this.faults[0];
      const fault = next !== undefined && sql.includes(next.match) ? next.fault : null;
      if (fault !== null) this.faults.shift();
      const status = sql === "COMMIT" || sql === "ROLLBACK" ? "I" : "T";
      if (fault === "cut") return void socket.destroy();
      if (fault === "reset") return void socket.resetAndDestroy();
      if (fault === "silent") return void (silent = true);
      if (fault === "fatal") return void socket.end(failure("FATAL", "57P01"));
      if (typeof fault === "object" && fault !== null) {
        pending = new Map();
        silent = fault.silent === true;
        if (silent) return void socket.write(failure("ERROR", fault.error));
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
      if (fault === "apply-silent") return void (silent = true);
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
        } else if (type === "X" && !silent) {
          socket.end();
        }
      }
    });
  }
}

/** The client-side sockets of every connection `pool` makes. */
function socketsOf(pool: Pool): { readonly destroyed: boolean }[] {
  const sockets: { readonly destroyed: boolean }[] = [];
  pool.on("connect", (client) => void sockets.push((client as PoolClient).connection.stream));
  return sockets;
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

  /** A run with a 150 ms wait: its rejection, and that it took one wait (or `waits`), not more. */
  const silenced = async (waits = 1) => {
    const sockets = socketsOf(pool);
    const t0 = performance.now();
    const error = await rejection(migrate(pool, dir, { queryTimeoutMs: 150 }), [
      PASSWORD,
      new URL(url).host,
    ]);
    const ms = performance.now() - t0;
    expect(ms).toBeGreaterThanOrEqual(150 * waits - 10);
    expect(ms).toBeLessThan(150 * waits + 2_000);
    // Gone at once, without waiting for the server to close its side; the pool can end.
    expect(sockets.map((s) => s.destroyed)).toEqual([true]);
    expect([pool.totalCount, pool.waitingCount]).toEqual([0, 0]);
    return error as Error;
  };

  it.each(STEPS)(
    "silence at %s: migration-connection-lost after the wait, no COMMIT or ROLLBACK, connection destroyed, rerun applies all",
    async (_step, match) => {
      server.faults.push({ match, fault: "silent" });
      const error = await silenced();
      expect(error).toMatchObject({ name: "PersistenceError", code: "migration-connection-lost" });
      expect(error.message).toMatch(/no answer within 150 ms; the server may still be busy/);
      expect(error.message).toMatch(/nothing was applied$/);
      expect(["BEGIN", "COMMIT", "ROLLBACK"].map((s) => server.sent(s))).toEqual([1, 0, 0]);
      expect(server.committed.size).toBe(0);
      expect(await rerun()).toEqual([ONE, TWO]);
    },
  );

  it.each([
    ["never applied", "silent", [ONE, TWO]],
    ["applied", "apply-silent", []],
  ] as const)(
    "silence after COMMIT, %s by the server: migration-commit-unknown, not retried; an explicit rerun finds the truth",
    async (_what, fault, left) => {
      server.faults.push({ match: "COMMIT", fault });
      const error = await silenced();
      expect(error).toMatchObject({ name: "PersistenceError", code: "migration-commit-unknown" });
      expect(error.message).toMatch(/UNKNOWN \(no answer within 150 ms/);
      expect(error.message).not.toMatch(/nothing was applied/);
      await sleep(300); // longer than another wait: nothing is sent later either
      expect(["BEGIN", "COMMIT", "ROLLBACK"].map((s) => server.sent(s))).toEqual([1, 1, 0]);
      expect(server.startups).toHaveLength(1);
      expect(await rerun()).toEqual(left);
      expect([...server.committed.keys()]).toEqual([ONE, TWO]);
    },
  );

  it("silence at ROLLBACK: the first error is kept, the connection destroyed", async () => {
    server.faults.push(
      { match: "CREATE TABLE two", fault: { error: "55P03" } },
      { match: "ROLLBACK", fault: "silent" },
    );
    expect(await silenced()).toMatchObject({ code: "55P03" });
    expect([server.sent("ROLLBACK"), server.sent("COMMIT")]).toEqual([1, 0]);
    expect(await rerun()).toEqual([ONE, TWO]);
  });

  it.each([
    ["a statement", "CREATE TABLE two", "55P03"],
    ["COMMIT", "COMMIT", "23503"],
  ])(
    "silence right after %s was refused: the refusal is kept, the unsendable ROLLBACK bounded, the connection destroyed",
    async (_what, match, error) => {
      server.faults.push({ match, fault: { error, silent: true } });
      expect(await silenced()).toMatchObject({ code: error });
      expect(server.sent("ROLLBACK")).toBe(0);
      expect(server.committed.size).toBe(0);
      expect(await rerun()).toEqual([ONE, TWO]);
    },
  );

  it("the default wait is 120 s for every statement, and no timer is left behind", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      await rerun();
      const waits = set.mock.results.filter((_, i) => set.mock.calls[i]![1] === 120_000);
      expect(MIGRATION_QUERY_TIMEOUT_MS).toBe(120_000);
      expect(waits).toHaveLength(server.statements.length);
      const cleared = new Set<unknown>(clear.mock.calls.map(([timer]) => timer));
      expect(waits.every((w) => cleared.has(w.value))).toBe(true);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001])(
    "a wait of %s ms is refused before any connection is made",
    async (queryTimeoutMs) => {
      await expect(migrate(pool, dir, { queryTimeoutMs })).rejects.toThrow(RangeError);
      expect(server.startups).toHaveLength(0);
    },
  );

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

/**
 * A loopback proxy that goes silent, both ways and without closing anything, at the first simple or
 * extended query that starts with `match`: "before" the server gets it, or "after" (the server
 * executes it, its answer is withheld). The server never learns that the client has gone.
 */
async function silentProxy(url: string, match: string, mode: "before" | "after") {
  const { port } = new URL(url);
  const sockets = new Set<Socket>();
  const statements: string[] = [];
  let armed = true;
  const server = createServer((down) => {
    const up = connect({ host: "127.0.0.1", port: Number(port) });
    let silent = false;
    let started = false;
    let buffer = Buffer.alloc(0);
    for (const s of [down, up]) sockets.add(s.on("error", () => undefined));
    down.on("close", () => silent || up.destroy());
    up.on("close", () => silent || down.destroy());
    up.on("data", (chunk: Buffer) => silent || down.write(chunk));
    down.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const head = started ? 1 : 0;
        if (buffer.length < head + 4) return;
        const length = head + buffer.readInt32BE(head);
        if (buffer.length < length) return;
        const whole = buffer.subarray(0, length);
        buffer = buffer.subarray(length);
        const type = started ? String.fromCharCode(whole[0]!) : "startup";
        started = true;
        const at = type === "Q" ? 5 : type === "P" ? 6 : null; // "P": the unnamed statement
        const sql = at === null ? null : whole.toString("utf8", at, whole.indexOf(0, at));
        if (sql !== null) statements.push(sql);
        if (armed && sql?.startsWith(match) === true) {
          armed = false;
          silent = true;
          if (mode === "after") {
            up.write(whole);
            // The rest of an extended query (bind, execute, sync) is needed to execute it.
            if (type === "P") up.write(buffer);
          }
        } else if (!silent) up.write(whole);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const via = new URL(url);
  via.port = String((server.address() as { port: number }).port);
  return {
    url: via.toString(),
    sent: (sql: string) => statements.filter((s) => s === sql).length,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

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

  // The wait is longer than any real statement here takes and than the 2 s after which the server
  // ends an idle transaction.
  const WAIT = 3_500;
  const SILENT = "aqd-migration-silent";
  const sessions = `SELECT count(*)::int AS n FROM pg_stat_activity
                     WHERE datname = current_database() AND application_name = '${SILENT}'`;
  const TEXT_0011 = readMigrations(MIGRATIONS).find((m) => m.version.startsWith("0011"))!.sql;
  const LOCK = "SELECT pg_advisory_xact_lock";
  it.concurrent.each([
    ["the migration lock", "before", LOCK, "migration-connection-lost"],
    ["the migration lock", "after", LOCK, "migration-connection-lost"],
    ["migration 0011", "before", TEXT_0011, "migration-connection-lost"],
    ["migration 0011", "after", TEXT_0011, "migration-connection-lost"],
    ["COMMIT", "before", "COMMIT", "migration-commit-unknown"],
    ["COMMIT", "after", "COMMIT", "migration-commit-unknown"],
    ["ROLLBACK", "before", "ROLLBACK", "22012"],
    ["ROLLBACK", "after", "ROLLBACK", "22012"],
  ] as const)(
    "silence at %s, %s the server got it: bounded, connection destroyed, a rerun is safe",
    async (point, mode, match, code) => {
      const db = await freshDatabase({ migrate: false });
      const dir = mkdtempSync(join(tmpdir(), "aqd-migration-silent-"));
      for (const v of versions) copyFileSync(join(MIGRATIONS, `${v}.sql`), join(dir, `${v}.sql`));
      // ROLLBACK is sent after a refused statement: a last file that fails midway.
      const failing = "CREATE TABLE left_over ();\nSELECT 1 / 0;\n";
      if (point === "ROLLBACK") writeFileSync(join(dir, "9999_failing.sql"), failing);
      const proxy = await silentProxy(db.roleUrl("migrator"), match, mode);
      const through = createPool(proxy.url, { max: 1, applicationName: SILENT });
      const sockets = socketsOf(through);
      const admin = db.pool({ max: 1 });
      try {
        const error = (await rejection(
          migrate(through, dir, { queryTimeoutMs: WAIT }),
          secret(proxy.url),
        )) as Error;
        expect(error).toMatchObject({ code });
        if (point !== "ROLLBACK") expect(error.message).toContain(`no answer within ${WAIT} ms`);
        expect(sockets.map((s) => s.destroyed)).toEqual([true]);
        expect(through.totalCount).toBe(0);
        expect(["BEGIN", "COMMIT", "ROLLBACK"].map((q) => proxy.sent(q))).toEqual([
          1,
          point === "COMMIT" ? 1 : 0,
          point === "ROLLBACK" ? 1 : 0,
        ]);

        // The proxy still holds the server's side open: the rerun depends on no cleanup of ours.
        const committed = point === "COMMIT" && mode === "after";
        const direct = db.rolePool("migrator", { max: 1 });
        const { applied, current } = await migrate(direct, MIGRATIONS);
        expect(applied).toEqual(committed ? [] : versions);
        expect(current).toEqual(versions);
        const recorded = await admin.query(
          `SELECT array_agg(version ORDER BY version) AS versions,
                  count(DISTINCT xmin::text)::int AS transactions,
                  to_regclass('public.left_over') AS left_over
             FROM schema_migrations`,
        );
        expect(recorded.rows).toEqual([{ versions, transactions: 1, left_over: null }]);
        expect((await migrate(direct, MIGRATIONS)).applied).toEqual([]);
        await through.end();
        await proxy.close();
        const left = async () => (await admin.query(sessions)).rows[0].n as number;
        const deadline = performance.now() + 5_000;
        while ((await left()) > 0 && performance.now() < deadline) await sleep(50);
        expect(await left()).toBe(0);
      } finally {
        await through.end().catch(() => undefined);
        await proxy.close();
        await db.drop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it("the timeout does not cancel the server's work: an abandoned file runs on, commits nothing, and a rerun waits for it; a file longer than the statement limit succeeds", async () => {
    const db = await freshDatabase({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), "aqd-migration-slow-"));
    // 1.4 s in all, more than the statement limit of 1 s, which each single statement keeps.
    writeFileSync(
      join(dir, "0001_slow.sql"),
      "CREATE TABLE slow_a ();\nSELECT pg_sleep(0.7);\nCREATE TABLE slow_b ();\nSELECT pg_sleep(0.7);\n",
    );
    const admin = db.pool({ max: 1 });
    const runner = db.rolePool("migrator", {
      max: 1,
      statementTimeoutMs: 1_000,
      applicationName: SILENT,
    });
    const state = async () =>
      (
        await admin.query(
          `SELECT (SELECT count(*)::int FROM pg_locks l JOIN pg_stat_activity a USING (pid)
                    WHERE l.locktype = 'advisory' AND l.granted AND a.state = 'active'
                      AND a.datname = current_database() AND a.application_name = $1) AS working,
                  to_regclass('public.slow_a') AS a, to_regclass('public.slow_b') AS b,
                  to_regclass('public.schema_migrations') AS records`,
          [SILENT],
        )
      ).rows[0];
    try {
      expect(await rejection(migrate(runner, dir, { queryTimeoutMs: 800 }), [])).toMatchObject({
        code: "migration-connection-lost",
      });
      expect(runner.totalCount).toBe(0);
      expect(await state()).toEqual({ working: 1, a: null, b: null, records: null });
      // Waits for the lock (0.6 s) until the abandoned session ends; then applies everything itself.
      expect((await migrate(runner, dir)).applied).toEqual(["0001_slow"]);
      expect(await state()).toMatchObject({ working: 0, a: "slow_a", b: "slow_b" });
      expect((await migrate(runner, dir)).applied).toEqual([]);
      expect((await admin.query(sessions)).rows).toEqual([{ n: 1 }]); // the runner's own, idle
    } finally {
      await db.drop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
