// P8-9 Correction B-1 (prepared in Stage A, NOT RUN there): migration 0013 on a real PostgreSQL: its
// first run, its refusals, the import of the old audit records (D-2), who may do what, the rules of the
// three tables (AQ050 … AQ052), and what each stolen login could and could not do. Skipped without
// AQUADIVE_PG_TEST_URL. Every database is disposable. The schedule and the signal: pg-verifier.test.ts.
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { sqlState } from "../../src/persistence/db";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { ROLES, type RoleKey } from "../../src/persistence/roles";
import {
  clearDiscrepancy,
  openDiscrepancies,
  PgVerificationRecorder,
  readAdmissionRecords,
  historyIn,
  RECORDS_STATEMENTS,
  withHistory,
  type RunResult,
} from "../../src/persistence/verification-records";
import { describePg, freshDatabase, MIGRATIONS, type TestDatabase } from "../helpers/pg";
import { asLogin, LEDGER_HOLDER, setLease, sqlCode, txCode } from "../helpers/pg-ledger";

const VERSION = "0013_p8_9_verification_records";
const NEXT = "0014_p8_9_round_admission"; // applied with it; it changes none of the three tables
const TABLES = ["verification_runs", "verification_results", "verification_clearances"] as const;
const PRINT = "ab".repeat(32);
const FINDINGS = [{ code: "digest-mismatch", currency: "AQC", count: 1n, samples: [7n] }];
const consistent = (n: number, chain = n.toString(16).padStart(64, "0")): RunResult => ({
  outcome: "consistent",
  position: `${n}`,
  transactions: `${n}`,
  chain,
});
const discrepancy = (code = "digest-mismatch"): RunResult => ({
  outcome: "discrepancy",
  fingerprint: PRINT,
  findings: [{ ...FINDINGS[0]!, code }],
});
const code = (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (e: unknown) => sqlState(e) ?? "no-sqlstate",
  );

/** Applies, as aquadive_migrator, the migrations before 0013. */
async function before0013(db: TestDatabase): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "aqd-b1-"));
  try {
    for (const { version } of readMigrations(MIGRATIONS)) {
      if (version < VERSION) {
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
      }
    }
    await migrate(db.rolePool("migrator", { max: 1 }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const upgrade = (db: TestDatabase) =>
  migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS).then(
    (r) => r.applied,
    (e: unknown) => sqlState(e) ?? "no-sqlstate",
  );
/** An audit record as the Authority's login could write it. Returns its id. */
const audit = (admin: Pool, action: string, detail: unknown) =>
  asLogin(admin, ROLES.app, async (tx) => {
    const r = await tx.query(
      `INSERT INTO audit_log (actor, write_epoch, action, detail)
       VALUES ($1, 1, $2, $3::jsonb) RETURNING id::text AS id`,
      [LEDGER_HOLDER, action, JSON.stringify(detail)],
    );
    return (r.rows[0] as { id: string }).id;
  });

describePg("migration 0013: application and import", () => {
  it("through 0012 → 0013 (and 0014): each once; the old records are imported open, also cleared ones; audit_log keeps every row", async () => {
    const db = await freshDatabase({ migrate: false });
    try {
      await before0013(db);
      const admin = db.pool({ max: 2 });
      await setLease(admin, 1n);
      const good = {
        fingerprint: PRINT,
        findings: [{ code: "digest-mismatch", currency: null, count: "2", samples: ["3"] }],
      };
      const lost = {
        fingerprint: "cd".repeat(32),
        findings: [{ code: "cursor-ledger-mismatch", currency: null, count: "1", samples: [] }],
      };
      const ids = [
        await audit(admin, "reconciliation.discrepancy", good),
        await audit(admin, "reconciliation.discrepancy", good), // the same finding twice: two records
        await audit(admin, "reconciliation.discrepancy", lost),
        // Malformed in every way that must not be lost:
        await audit(admin, "reconciliation.discrepancy", {}),
        await audit(admin, "reconciliation.discrepancy", "x"),
        await audit(admin, "reconciliation.discrepancy", {
          fingerprint: "x",
          findings: good.findings,
        }),
        await audit(admin, "reconciliation.discrepancy", {
          fingerprint: PRINT,
          findings: [{ code: "x" }],
        }),
        await audit(admin, "reconciliation.discrepancy", { fingerprint: PRINT, findings: [] }),
      ];
      await audit(admin, "reconciliation.cleared", {
        record: ids[0],
        fingerprint: PRINT,
        approval: "FORGED-1",
      });
      await audit(admin, "reconciliation.full", { position: "9" });
      const log = async () =>
        (await admin.query("SELECT to_jsonb(a) AS a FROM audit_log a ORDER BY id")).rows;
      const before = await log();
      expect(await upgrade(db)).toEqual([VERSION, NEXT]);
      expect(await log()).toEqual(before);
      const rows = async () =>
        (
          await admin.query(
            `SELECT legacy_record::text AS from, fingerprint, findings, outcome, run_id
               FROM verification_results ORDER BY id`,
          )
        ).rows as { from: string; fingerprint: string; findings: { code: string }[] }[];
      const imported = await rows();
      expect(imported.map((r) => r.from)).toEqual(ids); // each exactly once, in order
      expect(imported.slice(0, 3).map((r) => [r.fingerprint, r.findings])).toEqual([
        [PRINT, good.findings],
        [PRINT, good.findings],
        [lost.fingerprint, lost.findings],
      ]);
      expect(imported.slice(3).map((r) => r.findings[0]!.code)).toEqual(
        Array(5).fill("legacy-record-malformed"),
      );
      expect(new Set(imported.slice(3).map((r) => r.fingerprint)).size).toBe(5);
      expect(await upgrade(db)).toEqual([]);
      expect(await rows()).toEqual(imported);

      // All open: no round in any epoch. Only those that are not permanent can ever be cleared.
      const app = db.rolePool("app", { max: 1 });
      expect((await readAdmissionRecords(app, 1n)).discrepancyOpen).toBe(true);
      const recovery = db.rolePool("recovery", { max: 1 });
      const { open } = await openDiscrepancies(recovery);
      expect(open.map((d) => d.importedFrom)).toEqual(ids);
      const v = new PgVerificationRecorder(db.rolePool("verifier", { max: 1 }));
      const run = await v.begin("full", 1n);
      await v.finish(run, consistent(0));
      const outcomes = [];
      for (const d of open) {
        const r = await clearDiscrepancy(recovery, { ...d, cleanRun: run, approval: "TEST-1" });
        outcomes.push(r.status);
      }
      expect(outcomes).toEqual(["cleared", "cleared", ...Array(6).fill("refused")]);
      expect((await readAdmissionRecords(app, 1n)).discrepancyOpen).toBe(true);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("a role without CONNECT: AQ010, nothing applied", async () => {
    for (const role of [ROLES.verifier, ROLES.recovery]) {
      const db = await freshDatabase({ migrate: false });
      try {
        await before0013(db);
        const admin = db.pool({ max: 1 });
        await admin.query(`REVOKE CONNECT ON DATABASE ${db.name} FROM ${role}`);
        expect([role, await upgrade(db)]).toEqual([role, "AQ010"]);
        const left = await admin.query(
          `SELECT to_regclass('public.verification_runs') IS NULL AS none,
                  (SELECT count(*)::int FROM schema_migrations WHERE version = $1) AS recorded`,
          [VERSION],
        );
        expect(left.rows).toEqual([{ none: true, recorded: 0 }]);
      } finally {
        await db.drop();
      }
    }
  }, 60_000);

  it("the self-check passes on the real catalog and refuses every changed variant (AQ011; rolled back)", async () => {
    const sql = readFileSync(join(MIGRATIONS, `${VERSION}.sql`), "utf8").replaceAll("\r\n", "\n");
    const check = sql.slice(sql.lastIndexOf("\nDO $$\n") + 1);
    const db = await freshDatabase();
    try {
      const c = await db.pool({ max: 1 }).connect();
      try {
        for (const [ddl, want] of [
          ["SELECT 1", "ok"],
          [`GRANT INSERT ON verification_results TO ${ROLES.app}`, "AQ011"],
          [`GRANT INSERT (approval) ON verification_clearances TO ${ROLES.verifier}`, "AQ011"],
          [`GRANT INSERT (db_login) ON verification_runs TO ${ROLES.verifier}`, "AQ011"],
          [`GRANT SELECT ON verification_runs TO ${ROLES.reader}`, "AQ011"],
          ["GRANT SELECT ON verification_runs TO PUBLIC", "AQ011"],
          [`GRANT SELECT ON verification_runs TO ${ROLES.app} WITH GRANT OPTION`, "AQ011"],
          [`REVOKE SELECT ON verification_clearances FROM ${ROLES.appB}`, "AQ011"],
          [`GRANT SELECT ON audit_log TO ${ROLES.verifier}`, "AQ011"],
          [`GRANT EXECUTE ON FUNCTION append_only() TO ${ROLES.recovery}`, "AQ011"],
          ["GRANT EXECUTE ON FUNCTION verification_record_guard() TO PUBLIC", "AQ011"],
          [`GRANT CREATE ON SCHEMA public TO ${ROLES.verifier}`, "AQ011"],
          [`GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.recovery}`, "AQ011"],
          ["ALTER FUNCTION verification_clearance_guard() SECURITY DEFINER", "AQ011"],
          ["ALTER TABLE verification_runs DISABLE TRIGGER verification_runs_guard", "AQ011"],
          ["DROP TRIGGER verification_results_append_only ON verification_results", "AQ011"],
          [`GRANT ${ROLES.verifier} TO ${ROLES.app}`, "AQ011"],
          [`ALTER ROLE ${ROLES.recovery} CREATEDB`, "AQ011"],
        ] as const) {
          await c.query("BEGIN");
          try {
            await c.query(ddl);
            expect([ddl, await code(c.query(check))]).toEqual([ddl, want]);
          } finally {
            await c.query("ROLLBACK");
          }
        }
      } finally {
        c.release();
      }
    } finally {
      await db.drop();
    }
  }, 60_000);
});

describePg("who may do what (each role's real login)", () => {
  let db: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
    await setLease(admin, 1n);
    const v = new PgVerificationRecorder(db.rolePool("verifier", { max: 1 }));
    await v.finish(await v.begin("full", 1n), discrepancy());
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  it("reading and writing the records: exactly the matrix of 0013", async () => {
    const run = `INSERT INTO verification_runs (instance, kind, authority_epoch) VALUES ('${randomUUID()}', 'full', 1)`;
    const result =
      "INSERT INTO verification_results (run_id, outcome, reason) VALUES (1, 'incomplete', 'x')";
    const clearance = `INSERT INTO verification_clearances (result_id, fingerprint, clean_run_id, approval) VALUES (1, '${PRINT}', 1, 'TEST-1')`;
    const readers: RoleKey[] = ["app", "appB", "verifier", "recovery"];
    for (const key of Object.keys(ROLES) as RoleKey[]) {
      if (key === "migrator") continue; // the owner: B-2
      const pool = db.rolePool(key, { max: 1 });
      const denied = (got: string) => (["42501", "25006"].includes(got) ? "denied" : got);
      for (const t of TABLES) {
        const want = readers.includes(key) ? "ok" : "denied";
        expect([key, t, denied(await sqlCode(pool, `SELECT * FROM ${t}`))]).toEqual([key, t, want]);
        for (const sql of [
          `UPDATE ${t} SET db_login = db_login`,
          `DELETE FROM ${t}`,
          `TRUNCATE ${t} CASCADE`,
          `ALTER TABLE ${t} DISABLE TRIGGER ALL`,
          `DROP TABLE ${t} CASCADE`,
          `SELECT setval('${t}_id_seq', 1)`,
        ]) {
          expect([key, sql, denied(await sqlCode(pool, sql))]).toEqual([key, sql, "denied"]);
        }
      }
      const writes = [run, result, clearance].map((sql) => sqlCode(pool, sql).then(denied));
      expect([key, await Promise.all(writes)]).toEqual([
        key,
        key === "verifier"
          ? ["ok", "23505", "denied"]
          : key === "recovery"
            ? ["denied", "denied", "AQ052"] // may write one, but not this one
            : ["denied", "denied", "denied"],
      ]);
    }
  }, 60_000);

  it("the writer cannot name its own time, login or origin", async () => {
    const verifier = db.rolePool("verifier", { max: 1 });
    for (const [t, column, value] of [
      ["verification_runs", "began_at", "now() + interval '1 day'"],
      ["verification_runs", "db_login", "'aquadive_verifier'"],
      ["verification_results", "recorded_at", "now()"],
      ["verification_results", "legacy_record", "1"],
      ["verification_results", "db_login", "'x'"],
    ]) {
      const sql = `INSERT INTO ${t} (${column}) VALUES (${value})`;
      expect([sql, await sqlCode(verifier, sql)]).toEqual([sql, "42501"]);
    }
    const recovery = db.rolePool("recovery", { max: 1 });
    expect(
      await sqlCode(recovery, "INSERT INTO verification_clearances (cleared_at) VALUES (now())"),
    ).toBe("42501");
  });

  it("verifier and recovery reach nothing else: no ledger, no audit log, no identity, no other role", async () => {
    for (const key of ["verifier", "recovery"] as const) {
      const pool = db.rolePool(key, { max: 1 });
      for (const sql of [
        "SELECT 1 FROM ledger_accounts",
        "SELECT 1 FROM ledger_transactions",
        "SELECT 1 FROM audit_log",
        "SELECT 1 FROM players",
        "SELECT 1 FROM sessions",
        "SELECT holder FROM authority_lease",
        "UPDATE authority_lease SET epoch = epoch + 1",
        "CREATE TABLE x (y int)",
        "CREATE TEMP TABLE x (y int)",
        ...Object.values(ROLES)
          .filter((r) => r !== ROLES[key])
          .map((r) => `SET ROLE ${r}`),
      ]) {
        expect([key, sql, await sqlCode(pool, sql)]).toEqual([key, sql, "42501"]);
      }
    }
  });

  it("append-only for the owner and the superuser as well, while the triggers stand", async () => {
    const migrator = db.rolePool("migrator", { max: 1 });
    for (const pool of [admin, migrator]) {
      for (const t of ["verification_runs", "verification_results"]) {
        expect(await sqlCode(pool, `UPDATE ${t} SET db_login = 'x'`)).toBe("AQ002");
        expect(await sqlCode(pool, `DELETE FROM ${t}`)).toBe("AQ002");
        expect(await sqlCode(pool, `TRUNCATE ${t} CASCADE`)).toBe("AQ002");
      }
    }
    // Their own login is stamped too: they cannot pass as the verifier.
    const run = `INSERT INTO verification_runs (instance, kind, authority_epoch, began_at, db_login)
                 VALUES ('${randomUUID()}', 'full', 1, now(), '${ROLES.verifier}')`;
    for (const pool of [admin, migrator]) expect(await sqlCode(pool, run)).toBe("23514");
  });
});

describePg("the rules (AQ050 … AQ052)", () => {
  let db: TestDatabase;
  let admin: Pool;
  let verifier: Pool;
  let recovery: Pool;
  const instance = () => new PgVerificationRecorder(verifier);
  const rows = async (sql: string) => (await admin.query(sql)).rows as Record<string, unknown>[];
  beforeEach(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
    verifier = db.rolePool("verifier", { max: 2 });
    recovery = db.rolePool("recovery", { max: 1 });
    await setLease(admin, 1n);
    return () => db.drop();
  }, 60_000);

  it("AQ050: only the current epoch; an incremental run only after this instance's consistent full run in it", async () => {
    const v = instance();
    expect(await v.epoch()).toBe(1n);
    for (const epoch of [0n, 2n]) expect(await code(v.begin("full", epoch))).toBe("AQ050");
    expect(await code(v.begin("incremental", 1n))).toBe("AQ050");
    const full = await v.begin("full", 1n);
    expect(await code(v.begin("incremental", 1n))).toBe("AQ050"); // not finished
    await v.finish(full, { outcome: "incomplete", reason: "57014" });
    expect(await code(v.begin("incremental", 1n))).toBe("AQ050"); // not consistent
    await v.finish(await v.begin("full", 1n), consistent(3));
    expect(await code(instance().begin("incremental", 1n))).toBe("AQ050"); // another instance's
    await v.finish(await v.begin("incremental", 1n), consistent(3));
    await setLease(admin, 2n);
    expect(await code(v.begin("full", 1n))).toBe("AQ050");
    expect(await code(v.begin("incremental", 2n))).toBe("AQ050"); // the full run was epoch 1's
    expect(await code(v.begin("full", 2n))).toBe("ok");
  });

  it("AQ050: an instance that found a discrepancy begins nothing more, in no epoch; another one can", async () => {
    const v = instance();
    await v.finish(await v.begin("full", 1n), discrepancy());
    expect(await code(v.begin("full", 1n))).toBe("AQ050");
    await setLease(admin, 2n);
    expect(await code(v.begin("full", 2n))).toBe("AQ050");
    expect(await code(instance().begin("full", 2n))).toBe("ok");
  });

  it("AQ051: no consistent result for another epoch, nor after a later run began; a denial is always accepted", async () => {
    const [v, w] = [instance(), instance()];
    const old = await v.begin("full", 1n);
    const second = await v.begin("full", 1n);
    expect(await code(v.finish(old, consistent(3)))).toBe("AQ051");
    expect(await code(v.finish(old, { outcome: "incomplete", reason: "stopped" }))).toBe("ok");
    const other = await w.begin("full", 1n); // another instance took over
    expect(await code(v.finish(second, consistent(3)))).toBe("AQ051");
    await setLease(admin, 2n);
    expect(await code(w.finish(other, consistent(3)))).toBe("AQ051");
    expect(await code(w.finish(other, discrepancy()))).toBe("ok");
    expect(await code(v.finish("999", consistent(3)))).toBe("AQ051");
  });

  it("AQ051: the trusted position never goes back and is never contradicted, also by another instance or epoch", async () => {
    const v = instance();
    await v.finish(await v.begin("full", 1n), consistent(10));
    expect((await v.basis()).trusted).toMatchObject({ position: "10" });
    await setLease(admin, 2n);
    const w = instance();
    const run = await w.begin("full", 2n);
    const point = { position: "10", transactions: "10" };
    for (const bad of [
      consistent(9),
      consistent(10, "f".repeat(64)),
      { ...consistent(10), ...point, transactions: "9" } as RunResult,
      { ...consistent(10), ...point, transactions: "11" } as RunResult,
      { ...consistent(11), transactions: "9" } as RunResult,
    ]) {
      expect(await code(w.finish(run, bad))).toBe("AQ051");
    }
    expect(await code(w.finish(run, consistent(10)))).toBe("ok");
  });

  it("one result per run: the same one again resolves, another one is refused; login and times are stamped", async () => {
    const v = instance();
    const run = await v.begin("full", 1n);
    await v.finish(run, consistent(3));
    await v.finish(run, consistent(3));
    expect(await code(v.finish(run, { outcome: "incomplete", reason: "x1" }))).toBe("23505");
    const other = instance();
    const found = await other.begin("full", 1n);
    await other.finish(found, discrepancy());
    await other.finish(found, discrepancy());
    expect(await code(other.finish(found, discrepancy("other-code")))).toBe("23505");
    expect(
      await rows(
        `SELECT v.db_login AS a, r.db_login AS b, v.began_at <= r.recorded_at AS ordered,
                r.recorded_at <= clock_timestamp() AS past FROM verification_runs v
           JOIN verification_results r ON r.run_id = v.id`,
      ),
    ).toEqual(Array(2).fill({ a: ROLES.verifier, b: ROLES.verifier, ordered: true, past: true }));
  });

  it("a run counts from the START of its transaction, also when that waits", async () => {
    const c = await verifier.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_sleep(1)");
      await c.query(RECORDS_STATEMENTS.begin!, [randomUUID(), "full", "1"]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const [r] = (await readAdmissionRecords(db.rolePool("app", { max: 1 }), 1n)).full;
    expect(r!.ageMs).toBeGreaterThanOrEqual(1_000);
  });

  it("the shape of a result: every malformed one is refused (AQ051 or 23514)", async () => {
    const run = await instance().begin("full", 1n);
    const insert = (columns: Record<string, unknown>) => {
      const names = ["run_id", ...Object.keys(columns)];
      const marks = names.map((_, i) => `$${i + 1}`).join(", ");
      return sqlCode(
        verifier,
        `INSERT INTO verification_results (${names.join(", ")}) VALUES (${marks})`,
        [run, ...Object.values(columns)],
      );
    };
    const item = { code: "digest-mismatch", currency: "AQC", count: "1", samples: ["7"] };
    const found = (findings: unknown, fingerprint: unknown = PRINT) => ({
      outcome: "discrepancy",
      fingerprint,
      findings: findings === null ? null : JSON.stringify(findings),
    });
    const point = { ledger_position: 1, transactions: 1, chain: PRINT };
    for (const bad of [
      { outcome: "fine" },
      { outcome: "consistent" },
      { outcome: "consistent", ...point, chain: "x" },
      { outcome: "consistent", ...point, ledger_position: -1 },
      { outcome: "consistent", ...point, reason: "x" },
      { outcome: "incomplete" },
      { outcome: "incomplete", reason: "two words" },
      { outcome: "incomplete", reason: "x", ...point },
      { ...found([item]), reason: "x" },
      found([item], null),
      found([item], "AB".repeat(32)),
      found(null),
      found([]),
      found({}),
      found("x"),
      found([1]),
      found([null]),
      found([{ ...item, player: "x" }]), // nothing beyond the four fields
      found([{ code: item.code, currency: null, count: "1" }]),
      found([{ ...item, code: "X" }]),
      found([{ ...item, code: 1 }]),
      found([{ ...item, count: "0" }]),
      found([{ ...item, count: 1 }]),
      found([{ ...item, currency: "aqc" }]),
      found([{ ...item, currency: 1 }]),
      found([{ ...item, samples: null }]),
      found([{ ...item, samples: ["x"] }]),
      found([{ ...item, samples: [7] }]),
      found([{ ...item, samples: Array(21).fill("1") }]),
      found([item, { ...item, samples: "x" }]),
    ]) {
      expect(["AQ051", "23514"], JSON.stringify(bad)).toContain(await insert(bad));
    }
    expect(await insert(found([{ ...item, currency: null, samples: ["0", "-1"] }, item]))).toBe(
      "ok",
    );
  });

  it("AQ052: one named discrepancy, its fingerprint, the newest consistent full run after it", async () => {
    const v = instance();
    const early = await v.begin("full", 1n);
    await v.finish(early, consistent(3));
    const bad = await v.begin("incremental", 1n);
    await v.finish(bad, discrepancy());
    const { open } = await openDiscrepancies(recovery);
    expect(open).toMatchObject([{ fingerprint: PRINT, importedFrom: null }]);
    const clear = (over: object) =>
      clearDiscrepancy(recovery, { ...open[0]!, cleanRun: early, approval: "TEST-1", ...over });
    const refused = { status: "refused", reason: "rule" };
    expect(await clear({})).toEqual(refused); // before it
    expect(await clear({ cleanRun: bad })).toEqual(refused); // itself
    expect(await clear({ cleanRun: "999" })).toEqual(refused);

    const w = instance();
    const incomplete = await w.begin("full", 1n);
    expect(await clear({ cleanRun: incomplete })).toEqual(refused); // no result yet
    await w.finish(incomplete, { outcome: "incomplete", reason: "57014" });
    expect(await clear({ cleanRun: incomplete })).toEqual(refused);
    const clean = await w.begin("full", 1n);
    await w.finish(clean, consistent(3));
    const later = await w.begin("incremental", 1n);
    await w.finish(later, consistent(3));
    expect(await clear({ cleanRun: later })).toEqual(refused); // not a full run
    expect(await clear({ cleanRun: clean, fingerprint: "0".repeat(64) })).toEqual(refused);
    expect(await clear({ cleanRun: clean, result: "1" })).toEqual(refused); // a consistent result
    const newest = await w.begin("full", 1n);
    await w.finish(newest, { outcome: "incomplete", reason: "57014" });
    expect(await clear({ cleanRun: clean })).toEqual(refused); // no longer the newest full result
    const last = await w.begin("full", 1n);
    await w.finish(last, consistent(3));
    expect((await clear({ cleanRun: last })).status).toBe("cleared");
    expect(await clear({ cleanRun: last })).toEqual({
      status: "refused",
      reason: "already-cleared",
    });
    expect(await rows("SELECT db_login, approval FROM verification_clearances")).toEqual([
      { db_login: ROLES.recovery, approval: "TEST-1" },
    ]);
    // Of this epoch: the clearance opens it, but a new discrepancy closes it again, whatever was cleared.
    const app = db.rolePool("app", { max: 1 });
    expect((await readAdmissionRecords(app, 1n)).discrepancyOpen).toBe(false);
    await w.finish(await w.begin("incremental", 1n), discrepancy());
    expect((await readAdmissionRecords(app, 1n)).discrepancyOpen).toBe(true);
    const [second] = (await openDiscrepancies(recovery)).open;
    expect(await clear({ ...second!, cleanRun: last })).toEqual(refused);
  });

  it("a history beside a finding: accepted as it is, read back exactly, written twice only as the same; cleared only on a run of a build that compares it", async () => {
    const top = `${2n ** 63n - 1n}`;
    const small = { position: "3", transactions: "2", chain: "0123456789abcdef".repeat(4) };
    for (const point of [small, { position: top, transactions: top, chain: "f".repeat(64) }]) {
      const v = instance();
      const run = await v.begin("full", 1n);
      const result = (chain: string): RunResult => ({
        outcome: "discrepancy",
        fingerprint: PRINT,
        findings: withHistory(FINDINGS, { ...point, chain }),
      });
      await v.finish(run, result(point.chain));
      await v.finish(run, result(point.chain));
      expect(await code(v.finish(run, result("e".repeat(64))))).toBe("23505");
      const { open } = await v.basis();
      expect(open).toHaveLength(1);
      expect([open[0]!.fingerprint, historyIn(open[0]!.findings)]).toEqual([PRINT, point]);
      if (point !== small) continue;
      const [d] = (await openDiscrepancies(recovery)).open;
      const after = async (w: PgVerificationRecorder) => {
        const cleanRun = await w.begin("full", 1n);
        await w.finish(cleanRun, { outcome: "consistent", ...small });
        return clearDiscrepancy(recovery, { ...d!, cleanRun, approval: "TEST-1" });
      };
      // randomUUID(): version 4, as every build before this one.
      expect(await after(new PgVerificationRecorder(verifier, randomUUID()))).toEqual({
        ...{ status: "refused", reason: "history" },
      });
      expect((await after(instance())).status).toBe("cleared");
      expect((await v.basis()).open).toEqual([]);
    }
  });

  it("D-3: lost or rewritten history can never be cleared, however clean everything after it is", async () => {
    for (const permanent of ["cursor-ledger-mismatch", "history-chain-mismatch"]) {
      const v = instance();
      const run = await v.begin("full", 1n);
      await v.finish(run, {
        outcome: "discrepancy",
        fingerprint: PRINT,
        findings: [FINDINGS[0]!, { ...FINDINGS[0]!, code: permanent }],
      });
    }
    const w = instance();
    const clean = await w.begin("full", 1n);
    await w.finish(clean, consistent(3));
    const { open } = await openDiscrepancies(recovery);
    expect(open).toHaveLength(2);
    for (const d of open) {
      expect(
        await clearDiscrepancy(recovery, { ...d, cleanRun: clean, approval: "TEST-1" }),
      ).toEqual({
        status: "refused",
        reason: "rule",
      });
    }
  });

  it("old audit records written after the migration count for nothing, whoever wrote them", async () => {
    await audit(admin, "reconciliation.discrepancy", { fingerprint: PRINT, findings: [] });
    await audit(admin, "reconciliation.cleared", { record: "1" });
    await audit(admin, "reconciliation.full", {});
    expect(await rows("SELECT 1 FROM verification_results")).toEqual([]);
    expect(await readAdmissionRecords(db.rolePool("app", { max: 1 }), 1n)).toEqual({
      discrepancyOpen: false,
      full: [],
      incremental: [],
    });
    // Nor can the verifier import one.
    const sql = `INSERT INTO verification_results (outcome, fingerprint, findings)
                 VALUES ('discrepancy', '${PRINT}', '[]')`;
    expect(await txCode(verifier, [sql])).toBe("AQ051");
  });

  it("the newest two runs of each kind, of one epoch only, newest first", async () => {
    const v = instance();
    for (let i = 0; i < 3; i += 1) await v.finish(await v.begin("full", 1n), consistent(3));
    const pending = await v.begin("incremental", 1n);
    const app = db.rolePool("app", { max: 1 });
    const r = await readAdmissionRecords(app, 1n);
    expect(r.full.map((x) => [x.run, x.outcome])).toEqual([
      ["3", "consistent"],
      ["2", "consistent"],
    ]);
    expect(r.incremental).toMatchObject([{ run: pending, instance: v.instance, outcome: null }]);
    expect((await readAdmissionRecords(app, 2n)).full).toEqual([]);
  });
});
