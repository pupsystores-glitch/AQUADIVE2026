// P8-9a boundaries: architecture isolation (nothing live reaches the ledger; the ledger reaches
// nothing live) and exact integer boundaries (MAX_MINOR is the protocol's; bigint everywhere).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as protocol from "../../../src/protocol";
import { MAX_INT64 } from "../../src/ledger/keys";
import {
  CURRENCY_PATTERN,
  isAmount,
  isBalance,
  isCurrencyCode,
  isEntryAmount,
  MAX_MINOR,
} from "../../src/ledger/money";
import { validatePosting, winEntries } from "../../src/ledger/posting";
import { reconcile } from "../../src/ledger/reconcile";
import { MAX_HISTORICAL_STAKES, MAX_OPEN_STAKES } from "../../src/ledger/verification";
import { EXPECTED_MIGRATIONS } from "../../src/persistence/ledger-reconciler";
import { readMigrations } from "../../src/persistence/migrate";
import { MAX_BETS_PER_ROUND } from "../../src/scheduler/bet-book";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

const SERVER_DIR = fileURLToPath(new URL("../..", import.meta.url));
const SERVER_SRC = join(SERVER_DIR, "src");
const LEDGER_DIR = join(SERVER_SRC, "ledger");
const SETTLEMENT_DIR = join(SERVER_SRC, "settlement");
const MIGRATIONS_DIR = join(SERVER_DIR, "migrations");
/** P8-9b Stage A: the PostgreSQL LedgerStore, the only module outside the ledger that may use it. */
const LEDGER_ADAPTER = join(SERVER_SRC, "persistence", "ledger-store.ts");
/** P8-9c-1: the read-only reconciliation reader, the only other module outside the ledger that may use it. */
const LEDGER_RECONCILER = join(SERVER_SRC, "persistence", "ledger-reconciler.ts");
/** P8-9 Economy, Checkpoint 2: the scheduled verification's reader (read-only, as the auditor) ... */
const LEDGER_VERIFIER = join(SERVER_SRC, "persistence", "ledger-verifier.ts");
/** ... and its schedule. Only the verifier's own process (dev/ledger-verifier-dev.cjs) constructs it. */
const RECONCILIATION_MONITOR = join(SERVER_SRC, "persistence", "reconciliation-monitor.ts");
/** Correction B-1: the independent records, and the Authority's signal, which only reads them. */
const VERIFICATION_RECORDS = join(SERVER_SRC, "persistence", "verification-records.ts");
const VERIFICATION_ADMISSION = join(SERVER_SRC, "persistence", "verification-admission.ts");
const READERS = [LEDGER_RECONCILER, LEDGER_VERIFIER];
const ADAPTERS = [LEDGER_ADAPTER, ...READERS, RECONCILIATION_MONITOR];
/**
 * migrate()'s normalized checksums. 0005 is the owner's pin; 0006 is P8-9b Stage A's; 0007 is
 * P8-9d-3 Stage A's (authority epoch fencing hardening); 0008 is P8-9d-4 Stage A1's (OD-H2 lease
 * transition guard, acquisition-audit constraint trigger, partial audit index); 0009 is P8-9
 * Security & Roles Stage A's (aquadive_identity and aquadive_auditor, grants only); 0010 is
 * P8-9's revocation of the runtime role's 0005 identity privileges; 0011 is P8-9 Holder-Binding
 * Stage A's and A.1's (the lease bound to the holder's login, grants fenced by epoch; its content:
 * persistence/holder-binding.test.ts); 0012 is P8-9 Economy Stage A's (the currency AQC, the
 * replenishment keys and the grant rules; its numbers: ledger/economy.test.ts); 0013 is Correction
 * B-1 Stage A's (the independent verification records and their two roles); 0014 is D-6 Stage A's (a
 * round opens, and takes a stake, only with valid evidence).
 */
const MIGRATION_SHA256: Readonly<Record<string, string>> = {
  "0001_p8_7_rounds_lease": "a5486aeb783bb34c9ac0c3a798ee70596f83404216462a3b8e5d76472a19bc5b",
  "0002_p8_7_lease_observation": "59ecefee724e6bec7789171de22bc829cbe089634b5bfdba0d9a868ad31a248d",
  "0003_p8_7_roles": "bdef51ae9f408149a1205661867e74ff170d5306041486af1ffe5294bd4c66d9",
  "0004_p8_7_single_trip": "1650581e1a5f8d00c6c43c7c29e86c584e4e1912871343db70b959682290eee9",
  "0005_p8_8_identity": "5dac575c360158ca34795bb77770b9ebeb269f27329d9fe0ec5ce88c17b2312c",
  "0006_p8_9b_ledger": "0626c1ef4cee78152a36ce9aa8e73424e0df54a7ae3253ae08484a747f9444ba",
  "0007_p8_9d_fencing": "b7565e4669c06679440f122d829b270d72939ca4c867dacdec1d5221751321db",
  "0008_p8_9d_lease_integrity": "9d93dc877ebc4bcc10b9b72154375e605b0cca5a04474f6ef99e11c98d036efc",
  "0009_p8_9_security_roles": "25c7455c6436d9b587107d1697d407c5d0fa1a3828f3eef243f9b41855111736",
  "0010_p8_9_identity_revoke": "985d5c49e4956db12a56de22b15b6093be08a4f1df314b84e9b2db4c513ce580",
  "0011_p8_9_holder_binding": "1ee767f48932fac6aa908f099ac214f0e75b46f3310184b1f1720be859c503e0",
  "0012_p8_9_economy": "16a9dce1c62a74d79ae97f1dc46269c323e6b8d0ca5a77358f9db60d4d0dfaf0",
  "0013_p8_9_verification_records":
    "61dac371f134a62edd48cc7897c787b9d26d1f0aafde5f709ec960a5982cb82e",
  "0014_p8_9_round_admission": "4cc7d3829ccf171e8d2f98639e65ec99251a020796dde9e01e8cbdcb92789a85",
};

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : walk(p);
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) ? [p] : [];
  });
const specifiers = (file: string) =>
  [
    ...readFileSync(file, "utf8").matchAll(
      /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)["']([^"']+)["']/g,
    ),
  ].map((m) => m[1]!);
/** A source file without its comment lines (`//` lines and block-comment `*` lines). */
const codeOf = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
const inside = (file: string, dir: string) => file.startsWith(dir + sep);
const rel = (file: string) => relative(SERVER_DIR, file);

describe("architecture isolation (P8-9a is not a live wallet)", () => {
  const ledgerFiles = walk(LEDGER_DIR);
  const settlementFiles = walk(SETTLEMENT_DIR);

  it("holds exactly the allow-listed modules", () => {
    expect(ledgerFiles.map((f) => relative(LEDGER_DIR, f)).sort()).toEqual([
      "account-verification.ts",
      "economy.ts",
      "keys.ts",
      "money.ts",
      "posting.ts",
      "reconcile.ts",
      "reconciliation.ts",
      "store.ts",
      "types.ts",
      "verification.ts",
    ]);
    expect(settlementFiles.map((f) => relative(SETTLEMENT_DIR, f)).sort()).toEqual([
      "internal-ledger-wallet.ts",
      "wallet-port.ts",
    ]);
  });

  it("the ledger imports only node:crypto and itself", () => {
    for (const file of ledgerFiles) {
      for (const spec of specifiers(file)) {
        if (spec.startsWith(".")) {
          expect(inside(resolve(dirname(file), spec), LEDGER_DIR), `${rel(file)}: ${spec}`).toBe(
            true,
          );
        } else {
          expect(spec, rel(file)).toBe("node:crypto");
        }
      }
    }
  });

  it("settlement imports only the ledger and itself", () => {
    for (const file of settlementFiles) {
      for (const spec of specifiers(file)) {
        expect(spec.startsWith("."), `${rel(file)}: ${spec}`).toBe(true);
        const target = resolve(dirname(file), spec);
        expect(
          inside(target, LEDGER_DIR) || inside(target, SETTLEMENT_DIR),
          `${rel(file)}: ${spec}`,
        ).toBe(true);
      }
    }
  });

  it("no other server module imports the ledger, settlement or the ledger adapter (gateway, HTTP, identity, startup, authority, scheduler, round …)", () => {
    // P8-9b Stage A / P8-9c-1: the PostgreSQL adapter and the reconciliation reader are the
    // exceptions, checked separately below.
    const others = walk(SERVER_SRC).filter(
      (f) => !inside(f, LEDGER_DIR) && !inside(f, SETTLEMENT_DIR) && !ADAPTERS.includes(f),
    );
    expect(others.length).toBeGreaterThan(30);
    for (const file of others) {
      for (const spec of specifiers(file)) {
        if (!spec.startsWith(".")) continue;
        const target = resolve(dirname(file), spec);
        expect(
          ADAPTERS.includes(target) || ADAPTERS.includes(`${target}.ts`),
          `${rel(file)} imports ${spec}`,
        ).toBe(false);
      }
      expect(codeOf(file), rel(file)).not.toMatch(
        /ledger-store|PgLedgerStore|ledger-reconciler|LedgerReconciler|reconcileDataset|ledger-verifier|LedgerVerifier|reconciliation-monitor|ReconciliationMonitor|AuditJournal/,
      );
    }
    for (const file of others) {
      for (const spec of specifiers(file)) {
        if (!spec.startsWith(".")) continue;
        const target = resolve(dirname(file), spec);
        expect(
          inside(target, LEDGER_DIR) ||
            inside(target, SETTLEMENT_DIR) ||
            target === LEDGER_DIR ||
            target === SETTLEMENT_DIR,
          `${rel(file)} imports ${spec}`,
        ).toBe(false);
      }
      const source = readFileSync(file, "utf8");
      expect(source, rel(file)).not.toMatch(
        /InternalLedgerWallet|AquaCoinWallet|WalletPort|EconomyPort|LedgerStore|EconomyStore|memory-ledger-store/,
      );
    }
  });

  it("the in-memory ledger lives only under test/helpers and no source file references it", () => {
    for (const file of walk(SERVER_SRC)) {
      expect(codeOf(file), rel(file)).not.toMatch(/memory-ledger|MemoryLedgerStore/);
      // P8-9b Stage A: the only storage implementation in production code is the PostgreSQL
      // adapter; memory is never ledger storage (FI-9).
      if (file !== LEDGER_ADAPTER) {
        expect(codeOf(file), rel(file)).not.toMatch(/implements\s+(Ledger|Economy)Store\b/);
      }
    }
    expect(codeOf(LEDGER_ADAPTER)).toMatch(/class PgLedgerStore implements LedgerStore\b/);
  });

  it("the PostgreSQL adapter imports only the ledger and persistence/db; never settlement", () => {
    for (const spec of specifiers(LEDGER_ADAPTER)) {
      expect(spec.startsWith("."), spec).toBe(true);
      const target = resolve(dirname(LEDGER_ADAPTER), spec);
      expect(
        inside(target, LEDGER_DIR) || target === join(SERVER_SRC, "persistence", "db"),
        spec,
      ).toBe(true);
    }
    expect(codeOf(LEDGER_ADAPTER)).not.toMatch(/InternalLedgerWallet|WalletPort|settlement/);
  });

  it("Holder-Binding A.1: the wallet and the store compare a command's epoch; they never look one up", () => {
    const store = codeOf(LEDGER_ADAPTER);
    expect(store.match(/authority_lease/g)).toHaveLength(1);
    expect(store).toMatch(
      /SELECT 1 FROM authority_lease\s+WHERE game = 'aquadive' AND epoch = \$1::bigint AND expires_at > now\(\) FOR KEY SHARE/,
    );
    for (const file of [...ledgerFiles, ...settlementFiles, LEDGER_ADAPTER]) {
      expect(codeOf(file), rel(file)).not.toMatch(/LeaseKeeper|persistence\/lease|holder_login/);
    }
    for (const file of settlementFiles) {
      expect(codeOf(file), rel(file)).not.toMatch(/authority_lease|currentEpoch|\bquery\(/);
    }
  });

  it("O-9 Option C: only the migration runner and the administrator's hardening name an advisory-lock function", () => {
    const users = walk(SERVER_SRC).filter((f) => /pg_(try_)?advisory_/.test(codeOf(f)));
    expect(users.map((f) => relative(SERVER_SRC, f)).sort()).toEqual([
      join("persistence", "migrate.ts"),
      join("persistence", "roles.ts"),
    ]);
  });

  it("P8-9c-1 / Checkpoint 2: the readers import only the ledger, persistence/db and each other; only the verifier and its schedule use them", () => {
    for (const reader of READERS) {
      for (const spec of specifiers(reader)) {
        expect(spec.startsWith("."), spec).toBe(true);
        const target = resolve(dirname(reader), spec);
        expect(
          inside(target, LEDGER_DIR) ||
            target === join(SERVER_SRC, "persistence", "db") ||
            (reader === LEDGER_VERIFIER && `${target}.ts` === LEDGER_RECONCILER),
          `${rel(reader)}: ${spec}`,
        ).toBe(true);
      }
      // Never the store, the wallet or settlement; never a write or a lock; never COMMIT.
      expect(codeOf(reader)).not.toMatch(
        /ledger-store|LedgerStore|InternalLedgerWallet|WalletPort|settlement/,
      );
      expect(codeOf(reader)).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|COMMIT|nextval|setval|LOCK TABLE|FOR (UPDATE|SHARE|KEY))\b/,
      );
    }
    const code = codeOf(LEDGER_RECONCILER);
    expect(code).toMatch(/"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"/);
    expect(code).toMatch(/"ROLLBACK"/);
    // Who imports them: exactly this chain, and nothing imports the schedule (its own process does).
    const importers = (of: string) =>
      walk(SERVER_SRC)
        .filter((file) =>
          specifiers(file).some(
            (spec) => spec.startsWith(".") && `${resolve(dirname(file), spec)}.ts` === of,
          ),
        )
        .sort();
    expect(importers(LEDGER_RECONCILER)).toEqual([LEDGER_VERIFIER]);
    expect(importers(LEDGER_VERIFIER)).toEqual([RECONCILIATION_MONITOR]);
    expect(importers(RECONCILIATION_MONITOR)).toEqual([]);
    // The pure rules are used only by them (and tests).
    const pure = join(LEDGER_DIR, "verification.ts");
    const byAccount = join(LEDGER_DIR, "account-verification.ts");
    expect(importers(join(LEDGER_DIR, "reconciliation.ts"))).toEqual(
      [pure, byAccount, ...READERS].sort(),
    );
    expect(importers(byAccount)).toEqual([pure, LEDGER_VERIFIER, RECONCILIATION_MONITOR].sort());
    expect(importers(pure)).toEqual([LEDGER_VERIFIER, RECONCILIATION_MONITOR].sort());
  });

  it("B-1: the schedule sends no statement itself; the records module writes only the three tables, one INSERT each", () => {
    const schedule = codeOf(RECONCILIATION_MONITOR);
    expect(schedule).not.toMatch(/\bquery\(|\b(INSERT|UPDATE|DELETE|TRUNCATE) |Pool\b|audit_log/);
    expect(schedule).not.toMatch(/mayOpenRound|clearDiscrepancy|LeaseKeeper/);
    const code = codeOf(VERIFICATION_RECORDS);
    expect(code.match(/\b(INSERT INTO|UPDATE|DELETE FROM|TRUNCATE) \w+/g)).toEqual([
      "INSERT INTO verification_runs",
      "INSERT INTO verification_results",
      "INSERT INTO verification_clearances",
    ]);
    for (const file of [RECONCILIATION_MONITOR, VERIFICATION_RECORDS, VERIFICATION_ADMISSION]) {
      expect(codeOf(file), rel(file)).not.toMatch(
        /audit_log|ledger-store|LedgerStore|Wallet|settlement\b/,
      );
    }
    expect(code).not.toMatch(/ledger_(accounts|transactions|entries|currencies)/);
  });

  it("B-1: the Authority's side only reads: no write, no clearance, no verifier, no pool", () => {
    const admission = codeOf(VERIFICATION_ADMISSION);
    expect(specifiers(VERIFICATION_ADMISSION).sort()).toEqual(["./db", "./verification-records"]);
    expect(admission).toMatch(/import type \{ [\w, ]+ \} from "\.\/verification-records"/);
    expect(admission).not.toMatch(/\bquery\(|\b(INSERT|UPDATE|DELETE|SELECT) |clearDiscrepancy/);
    const importers = (of: string) =>
      walk(SERVER_SRC).filter((file) =>
        specifiers(file).some(
          (spec) => spec.startsWith(".") && `${resolve(dirname(file), spec)}.ts` === of,
        ),
      );
    expect(importers(VERIFICATION_ADMISSION)).toEqual([]);
    expect(importers(VERIFICATION_RECORDS).sort()).toEqual(
      [RECONCILIATION_MONITOR, VERIFICATION_ADMISSION].sort(),
    );
    // The server's startup never reaches it; the harness only with its flag.
    for (const entry of ["main.ts", "app.ts", "identity-runtime.ts"]) {
      expect(codeOf(join(SERVER_SRC, entry))).not.toMatch(/reconcil/i);
    }
    // The Authority's harness has no auditor, verifier or recovery part; each other program has its own.
    const dev = (name: string) => codeOf(join(SERVER_DIR, "dev", name));
    const harness = dev("authority-pg-dev.cjs");
    expect(harness).not.toMatch(
      /AUDITOR|VERIFIER|RECOVERY|ledger-verifier|reconciliation-monitor|PgVerificationRecorder|clearDiscrepancy|openDiscrepancies|child_process/,
    );
    expect(harness).toMatch(/new VerificationAdmission\(/);
    const verifier = dev("ledger-verifier-dev.cjs");
    expect(verifier).not.toMatch(/clearDiscrepancy|VerificationAdmission|LeaseKeeper|RECOVERY/);
    const recovery = dev("ledger-recovery-dev.cjs");
    expect(recovery).not.toMatch(/PgVerificationRecorder|VerificationService|LedgerVerifier/);
    for (const code of [harness, verifier, recovery]) {
      expect(code).toMatch(/forbiddenCredentials\(\s*process\.env/);
    }
  });

  it("S-2: the limits on open stakes are 4 and 32 completely full rounds of the bet book", () => {
    expect(MAX_OPEN_STAKES).toBe(4 * MAX_BETS_PER_ROUND);
    expect(MAX_HISTORICAL_STAKES).toBe(32 * MAX_BETS_PER_ROUND);
  });

  it("P8-9c-1: the reader's schema gate is exactly the migration inventory", () => {
    expect(EXPECTED_MIGRATIONS).toEqual(MIGRATION_SHA256);
    expect(
      Object.fromEntries(readMigrations(MIGRATIONS_DIR).map((m) => [m.version, m.sha256])),
    ).toEqual(EXPECTED_MIGRATIONS);
  });

  it("money is never a number: no float or Number conversion in the ledger, settlement or adapter", () => {
    for (const file of [...ledgerFiles, ...settlementFiles, LEDGER_ADAPTER, ...READERS]) {
      expect(codeOf(file), rel(file)).not.toMatch(
        /\bNumber\(|parseFloat|parseInt|\bMath\.|toFixed/,
      );
    }
  });

  it("migration inventory: 0014 is the last; 0006 is LF-only, seeds no currency (D-1 B); 0001–0013 unchanged", () => {
    const migrations = readdirSync(MIGRATIONS_DIR)
      .filter((n) => n.endsWith(".sql"))
      .sort();
    expect(migrations).toEqual([
      "0001_p8_7_rounds_lease.sql",
      "0002_p8_7_lease_observation.sql",
      "0003_p8_7_roles.sql",
      "0004_p8_7_single_trip.sql",
      "0005_p8_8_identity.sql",
      "0006_p8_9b_ledger.sql",
      "0007_p8_9d_fencing.sql",
      "0008_p8_9d_lease_integrity.sql",
      "0009_p8_9_security_roles.sql",
      "0010_p8_9_identity_revoke.sql",
      "0011_p8_9_holder_binding.sql",
      "0012_p8_9_economy.sql",
      "0013_p8_9_verification_records.sql",
      "0014_p8_9_round_admission.sql",
    ]);
    // Normalized (LF) SHA-256, as migrate() records it: an applied migration never changes.
    expect(
      Object.fromEntries(readMigrations(MIGRATIONS_DIR).map((m) => [m.version, m.sha256])),
    ).toEqual(MIGRATION_SHA256);
    const raw = readFileSync(join(MIGRATIONS_DIR, "0006_p8_9b_ledger.sql"));
    expect(raw.includes(0x0d)).toBe(false);
    const sql = raw
      .toString("utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    // Option B: the schema only. No currency row, account, grant or any other data.
    expect(sql).not.toMatch(/INSERT\s+INTO\s+ledger_currencies/i);
    expect(sql).not.toMatch(/\bAQC\b/);
    expect(sql.match(/INSERT\s+INTO/gi)).toHaveLength(1); // the currency trigger's system accounts
    // Least privilege: nothing beyond the documented runtime grants.
    const grants = sql.match(/^GRANT [^;]*;/gm) ?? [];
    expect(grants).toHaveLength(6);
    for (const g of grants) {
      expect(g).toMatch(/ TO aquadive_app;$/);
      expect(g).not.toMatch(/\b(DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL)\b/);
    }
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(sql).not.toMatch(/aquadive_reader|\bTO\s+PUBLIC\b/i);
  });

  it("P8-9d-3 migration 0007: exactly one non-deferrable UNIQUE (game, epoch); no data, grant or other DDL", () => {
    const raw = readFileSync(join(MIGRATIONS_DIR, "0007_p8_9d_fencing.sql"));
    expect(raw.includes(0x0d)).toBe(false);
    const sql = raw
      .toString("utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    // The one schema change: a key-column constraint on the lease, immediate (never deferred).
    const alters = sql.match(/\bALTER\s+TABLE\b[^;]*;/gi) ?? [];
    expect(alters).toHaveLength(1);
    expect(alters[0]!.replace(/\s+/g, " ")).toBe(
      "ALTER TABLE authority_lease ADD CONSTRAINT authority_lease_epoch_key UNIQUE (game, epoch) NOT DEFERRABLE INITIALLY IMMEDIATE;",
    );
    expect(sql).not.toMatch(/\bINCLUDE\b|\bUSING\s+INDEX\b|\bSET\s+CONSTRAINTS\b/i);
    // Nothing else: no data, no grant / role / ownership change, no other object, no drop.
    expect(sql).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|DROP|CREATE|COPY|OWNER|SECURITY\s+DEFINER)\b/i,
    );
    expect(sql).not.toMatch(/aquadive_(app|reader|migrator)|\bPUBLIC\b|ledger_|\bAQC\b/i);
    // The catalog self-check runs in the same migration transaction and fails closed (AQ011).
    expect(sql.match(/\bDO\s+\$\$/g)).toHaveLength(1);
    expect(sql.match(/RAISE EXCEPTION[^;]*ERRCODE = 'AQ011'/g)).toHaveLength(3);
    for (const check of [
      /c\.contype IS DISTINCT FROM 'u'/,
      /c\.condeferrable IS DISTINCT FROM false/,
      /c\.condeferred IS DISTINCT FROM false/,
      /c\.conkey IS DISTINCT FROM ARRAY\[game_att, epoch_att\]::smallint\[\]/,
      /i\.indisunique IS DISTINCT FROM true/,
      /i\.indimmediate IS DISTINCT FROM true/,
      /i\.indnkeyatts IS DISTINCT FROM 2::smallint/,
      /i\.indexprs IS NOT NULL OR i\.indpred IS NOT NULL/,
      /contype = 'p' AND conkey = ARRAY\[game_att\]::smallint\[\]\) <> 1/,
    ]) {
      expect(sql).toMatch(check);
    }
  });

  it("P8-9d-4 migration 0008: the lease guard, the deferred audit check and index only; no data, clock or widened grant", () => {
    const raw = readFileSync(join(MIGRATIONS_DIR, "0008_p8_9d_lease_integrity.sql"));
    expect(raw.includes(0x0d)).toBe(false);
    const sql = raw
      .toString("utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    // The self-check (one DO block, last) is checked apart: its string literals quote DDL.
    expect(sql.match(/^DO \$\$$/gm)).toHaveLength(1);
    const at = sql.indexOf("\nDO $$\n");
    const ddl = sql.slice(0, at);
    const check = sql.slice(at);
    expect(check.trimEnd().endsWith("END $$;")).toBe(true);

    // Exactly two trigger functions: PL/pgSQL, SECURITY INVOKER, fixed search_path.
    expect(
      [...ddl.matchAll(/\bCREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+(\w+)/gi)].map((m) => m[2]),
    ).toEqual(["lease_transition_guard", "lease_acquisition_audited"]);
    expect(ddl).not.toMatch(/\bOR\s+REPLACE\b|SECURITY\s+DEFINER/i);
    expect(
      ddl.match(
        /RETURNS trigger\n {2}LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS \$\$/g,
      ),
    ).toHaveLength(2);
    // Exactly these four triggers: AFTER (not BEFORE) row guard on UPDATE, INSERT/DELETE refused,
    // TRUNCATE refused, and the deferred audit check only when the epoch changes.
    expect((ddl.match(/\bCREATE\s+(?:CONSTRAINT\s+)?TRIGGER\b[^;]*;/gi) ?? []).map(norm)).toEqual([
      "CREATE TRIGGER authority_lease_transition AFTER UPDATE ON authority_lease FOR EACH ROW EXECUTE FUNCTION lease_transition_guard();",
      "CREATE TRIGGER authority_lease_no_insert_delete AFTER INSERT OR DELETE ON authority_lease FOR EACH ROW EXECUTE FUNCTION lease_transition_guard();",
      "CREATE TRIGGER authority_lease_no_truncate BEFORE TRUNCATE ON authority_lease FOR EACH STATEMENT EXECUTE FUNCTION append_only();",
      "CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON authority_lease DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.epoch IS DISTINCT FROM NEW.epoch) EXECUTE FUNCTION lease_acquisition_audited();",
    ]);
    // Exactly one index: partial, on the acquisition audit rows' epoch.
    expect((ddl.match(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*;/gi) ?? []).map(norm)).toEqual([
      "CREATE INDEX audit_log_acquired_epoch_idx ON audit_log (write_epoch) WHERE action = 'authority.acquired';",
    ]);
    // Function EXECUTE only, to the runtime role; PUBLIC's default revoked. No other grant.
    expect((ddl.match(/^(?:GRANT|REVOKE)\b[^;]*;/gm) ?? []).map(norm)).toEqual([
      "REVOKE ALL ON FUNCTION lease_transition_guard(), lease_acquisition_audited() FROM PUBLIC;",
      "GRANT EXECUTE ON FUNCTION lease_transition_guard(), lease_acquisition_audited() TO aquadive_app;",
    ]);
    // No data, no other DDL, no bypass, no other role; clock-agnostic (no database clock).
    expect(ddl).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|COPY|SET|RESET)\b/im);
    expect(ddl).not.toMatch(
      /\b(ALTER|DROP|COPY|OWNER|DISABLE|session_replication_role|aquadive_reader|aquadive_migrator|ledger_|AQC)\b/i,
    );
    expect(ddl).not.toMatch(
      /\bnow\s*\(|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp|localtimestamp/i,
    );
    // The transition rules (AQ040) and the acquisition-audit rule (AQ041), as qualified (d4-feas).
    expect(ddl.match(/ERRCODE = 'AQ040'/g)).toHaveLength(3);
    expect(ddl.match(/ERRCODE = 'AQ041'/g)).toHaveLength(1);
    for (const rule of [
      /IF TG_OP <> 'UPDATE' THEN/,
      /IF \(to_jsonb\(NEW\) - moving\) IS DISTINCT FROM \(to_jsonb\(OLD\) - moving\) THEN/,
      /ELSIF NEW\.epoch = OLD\.epoch \+ 1 THEN/,
      /IF NEW\.renewals = OLD\.renewals \+ 1 AND NEW\.holder IS NOT NULL\s+AND NEW\.acquired_at IS NOT NULL AND isfinite\(NEW\.expires_at\) THEN/,
      /ELSIF epoch_same AND holder_same AND acq_same AND NEW\.renewals = OLD\.renewals \+ 1 THEN/,
      /IF OLD\.holder IS NOT NULL AND OLD\.expires_at <> '-infinity' AND isfinite\(NEW\.expires_at\) THEN/,
      /ELSIF epoch_same AND holder_same AND acq_same AND ren_same AND NEW\.expires_at = '-infinity' THEN/,
      /WHERE a\.xmin = pg_current_xact_id\(\)::xid\s+AND a\.action = 'authority\.acquired'\s+AND a\.write_epoch = NEW\.epoch;/,
      /count\(\*\) FILTER \(WHERE a\.actor = NEW\.holder AND a\.subject = NEW\.game\)/,
      /IF n_all <> 1 OR n_match <> 1 THEN/,
    ]) {
      expect(ddl).toMatch(rule);
    }
    // The catalog self-check fails closed (AQ011) and covers the triggers' enabled state, the
    // functions' privileges, the partial index and 0007's key constraint.
    expect(check.match(/ERRCODE = 'AQ011'/g)).toHaveLength(7);
    for (const covered of [
      /has_function_privilege\('public', guard_fn, 'EXECUTE'\)/,
      /NOT has_function_privilege\('aquadive_app', audit_fn, 'EXECUTE'\)/,
      /WHERE tgrelid = lease AND NOT tgisinternal\) <> 4/,
      /t\.tgenabled IS DISTINCT FROM 'O'/,
      /c\.contype = 't' AND c\.condeferrable AND c\.condeferred/,
      /pg_get_expr\(i\.indpred, i\.indrelid\) IS DISTINCT FROM '\(action = ''authority\.acquired''::text\)'/,
      /conname = 'authority_lease_epoch_key' AND contype = 'u'/,
    ]) {
      expect(check).toMatch(covered);
    }
  });
});

describe("P8-9 Security & Roles migration 0009 (static contract; the catalog is qualified on PostgreSQL)", () => {
  const raw = readFileSync(join(MIGRATIONS_DIR, "0009_p8_9_security_roles.sql"));
  const sql = raw
    .toString("utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  const norm = (x: string) => x.replace(/\s+/g, " ").trim();
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  const statements = blocks
    .reduce((rest, block) => rest.replace(block, ""), sql)
    .split(";")
    .map(norm)
    .filter((x) => x !== "");
  const IDENTITY = [
    "GRANT EXECUTE ON FUNCTION identity_players_guard(), identity_sessions_guard(), identity_tickets_guard() TO aquadive_identity",
    "GRANT SELECT ON players, sessions, ws_tickets TO aquadive_identity",
    "GRANT INSERT (id, kind) ON players TO aquadive_identity",
    "GRANT INSERT (id, player_id, token_hash, expires_at) ON sessions TO aquadive_identity",
    "GRANT INSERT (ticket_hash, session_id, expires_at) ON ws_tickets TO aquadive_identity",
    "GRANT UPDATE (last_seen_at, revoked_at, revoked_reason) ON sessions TO aquadive_identity",
    "GRANT UPDATE (used_at) ON ws_tickets TO aquadive_identity",
  ];
  const AUDITOR = [
    "GRANT SELECT ON ledger_currencies, ledger_accounts, ledger_transactions, ledger_entries TO aquadive_auditor",
    "GRANT SELECT (round_number, authority_epoch) ON rounds TO aquadive_auditor",
    "GRANT SELECT (game, epoch) ON authority_lease TO aquadive_auditor",
    "GRANT SELECT (id) ON players TO aquadive_auditor",
    "GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_auditor",
  ];

  it("LF only; one precondition and one self-check block; grants only, exactly these, to the two new roles", () => {
    expect(raw.includes(0x0d)).toBe(false);
    expect(blocks).toHaveLength(2);
    expect(sql.match(/^DO \$\$$/gm)).toHaveLength(2);
    expect(sql.trimEnd().endsWith("END $$;")).toBe(true);
    expect(statements).toEqual([
      "GRANT USAGE ON SCHEMA public TO aquadive_identity, aquadive_auditor",
      ...IDENTITY,
      "GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_identity",
      ...AUDITOR,
    ]);
    // Expand only (D-1, D-4): no revoke, no object, no data, no ownership, no role or membership
    // change, nothing to PUBLIC or with a grant / admin option, no existing role named as grantee.
    const ddl = statements.join(";\n");
    expect(ddl).not.toMatch(
      /\b(REVOKE|CREATE|ALTER|DROP|DELETE|TRUNCATE|COPY|OWNER|DEFINER|INTO|SET|RESET)\b/i,
    );
    expect(ddl).not.toMatch(/\bTO\s+PUBLIC\b|\bWITH\s+(GRANT|ADMIN|INHERIT|SET)\b/i);
    expect(ddl).not.toMatch(/aquadive_(app|reader|migrator)|\bAQC\b/);
    // The auditor reads only.
    for (const g of AUDITOR) expect(g).toMatch(/^GRANT SELECT\b/);
    // No block grants, revokes, creates, alters or writes either.
    for (const block of blocks) {
      expect(block).not.toMatch(
        /^\s*(GRANT|REVOKE|CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE|COPY|SET|RESET|PERFORM|EXECUTE)\b/im,
      );
    }
  });

  it("D-3: the identity grants mirror migration 0005's grants to the runtime role exactly", () => {
    const m0005 = readFileSync(join(MIGRATIONS_DIR, "0005_p8_8_identity.sql"), "utf8")
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");
    const appGrants = (m0005.match(/^GRANT [^;]*;/gm) ?? [])
      .map((g) => norm(g.slice(0, -1)))
      .filter((g) => g.endsWith(" TO aquadive_app"));
    expect(appGrants).toHaveLength(IDENTITY.length);
    expect(appGrants.map((g) => g.replace(/ TO aquadive_app$/, " TO aquadive_identity"))).toEqual(
      IDENTITY,
    );
  });

  it("the precondition (AQ010) and the self-check (AQ011) cover roles, memberships, ownership and every grant", () => {
    const [pre, check] = blocks as [string, string];
    expect(pre.match(/ERRCODE = 'AQ010'/g)).toHaveLength(2);
    expect(pre).toMatch(/rolname IN \('aquadive_identity', 'aquadive_auditor'\)\) <> 2/);
    expect(pre).toMatch(
      /has_database_privilege\('aquadive_auditor', current_database\(\), 'CONNECT'\)/,
    );
    expect(check.match(/ERRCODE = 'AQ011'/g)).toHaveLength(10);
    for (const covered of [
      /rolcanlogin AND NOT rolinherit AND NOT rolsuper\s+AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls\) <> 2/,
      /WHERE member = ANY \(roles\) OR roleid = ANY \(roles\)/,
      /refclassid = 'pg_authid'::regclass AND refobjid = ANY \(roles\) AND deptype = 'o'/,
      /has_database_privilege\(auditor_oid, current_database\(\), 'TEMPORARY'\)/,
      /has_database_privilege\(auditor_oid, current_database\(\), 'CREATE'\)/,
      /has_schema_privilege\(auditor_oid, n\.oid, 'CREATE'\)/,
      /CROSS JOIN LATERAL aclexplode\(c\.relacl\) a JOIN pg_roles r ON r\.oid = a\.grantee/,
      /CROSS JOIN LATERAL aclexplode\(t\.attacl\) a JOIN pg_roles r ON r\.oid = a\.grantee/,
      /IF NOT \(got @> want AND got <@ want\) OR cardinality\(got\) <> cardinality\(want\) THEN/,
      /a\.grantee = ANY \(roles\) AND a\.is_grantable/,
      /has_table_privilege\(auditor_oid, c\.oid,\s+'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'\)/,
      /has_any_column_privilege\(auditor_oid, c\.oid, 'INSERT, UPDATE, REFERENCES'\)/,
      /has_function_privilege\(auditor_oid, p\.oid, 'EXECUTE'\)/,
      /NOT has_column_privilege\('aquadive_app', 'authority_lease', 'epoch', 'UPDATE'\)/,
      /has_function_privilege\('public', 'lease_transition_guard\(\)', 'EXECUTE'\)/,
      /tgrelid = 'authority_lease'::regclass AND NOT tgisinternal\) <> 4/,
      /conname = 'authority_lease_epoch_key'\s+AND contype = 'u' AND NOT condeferrable AND NOT condeferred AND convalidated\) <> 1/,
    ]) {
      expect(check).toMatch(covered);
    }
    // Every grant of the migration is listed in the self-check's exact table or column inventory.
    for (const [role, cols] of [
      [
        "aquadive_auditor",
        [
          "rounds.round_number",
          "rounds.authority_epoch",
          "authority_lease.game",
          "authority_lease.epoch",
          "players.id",
          "schema_migrations.version",
          "schema_migrations.sha256",
        ],
      ],
      [
        "aquadive_identity",
        [
          "players.id",
          "players.kind",
          "sessions.last_seen_at",
          "ws_tickets.used_at",
          "schema_migrations.sha256",
        ],
      ],
    ] as const) {
      for (const col of cols)
        expect(check, `${role} ${col}`).toMatch(
          new RegExp(`'${role} [A-Z]+ public\\.${col.replace(".", "\\.")}'`),
        );
    }
  });
});

describe("Correction B-1 migration 0013 (static contract; the catalog is qualified on PostgreSQL)", () => {
  const raw = readFileSync(join(MIGRATIONS_DIR, "0013_p8_9_verification_records.sql"));
  const sql = raw
    .toString("utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  const norm = (x: string) => x.replace(/\s+/g, " ").trim();
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  const functions = sql.match(/^CREATE FUNCTION [\s\S]*?^END \$\$;$/gm) ?? [];
  const statements = [...blocks, ...functions]
    .reduce((rest, block) => rest.replace(block, () => ""), sql)
    .split(";")
    .map(norm)
    .filter((x) => x !== "");

  it("LF only; creates three tables, three indexes, two guards and nine triggers, and alters or drops nothing", () => {
    expect(raw.includes(0x0d)).toBe(false);
    expect(blocks).toHaveLength(3); // precondition, import, self-check (last)
    expect(sql.match(/^DO \$\$$/gm)).toHaveLength(3);
    expect(sql.trimEnd().endsWith("END $$;")).toBe(true);
    const created = [...sql.matchAll(/^CREATE (\w+(?: \w+)*?) (verification_\w+)/gm)].map(
      (m) => `${m[1]} ${m[2]}`,
    );
    const of = (kind: string) => created.filter((c) => c.startsWith(`${kind} `));
    expect(of("TABLE")).toEqual([
      "TABLE verification_runs",
      "TABLE verification_results",
      "TABLE verification_clearances",
    ]);
    expect(of("INDEX")).toHaveLength(3);
    expect(of("FUNCTION")).toHaveLength(2);
    expect(of("TRIGGER")).toHaveLength(9);
    expect(sql.match(/^CREATE /gm)).toHaveLength(created.length);
    expect(sql).not.toMatch(/\b(DROP|ALTER|OR REPLACE|SECURITY DEFINER|WITH GRANT OPTION)\b/);
    expect(sql).not.toMatch(/\b(DELETE FROM|TRUNCATE (TABLE )?\w+;|UPDATE \w+ SET|COPY)\b/);
  });

  it("besides these: one lock, no PUBLIC default, and exactly the grants of the three parts", () => {
    const ALL = "verification_runs, verification_results, verification_clearances";
    expect(statements.filter((s) => !s.startsWith("CREATE "))).toEqual([
      "LOCK TABLE audit_log IN SHARE MODE",
      `REVOKE ALL ON ${ALL} FROM PUBLIC`,
      "REVOKE ALL ON FUNCTION verification_record_guard(), verification_clearance_guard() FROM PUBLIC",
      "GRANT USAGE ON SCHEMA public TO aquadive_verifier, aquadive_recovery",
      `GRANT SELECT ON ${ALL} TO aquadive_app, aquadive_app_b, aquadive_verifier, aquadive_recovery`,
      "GRANT INSERT (instance, kind, authority_epoch) ON verification_runs TO aquadive_verifier",
      "GRANT INSERT (run_id, outcome, ledger_position, transactions, chain, fingerprint, findings, reason) ON verification_results TO aquadive_verifier",
      "GRANT INSERT (result_id, fingerprint, clean_run_id, approval) ON verification_clearances TO aquadive_recovery",
      "GRANT EXECUTE ON FUNCTION verification_record_guard() TO aquadive_verifier",
      "GRANT EXECUTE ON FUNCTION verification_clearance_guard() TO aquadive_recovery",
      "GRANT SELECT (game, epoch) ON authority_lease TO aquadive_verifier",
      "GRANT SELECT (version, sha256, applied_at) ON schema_migrations TO aquadive_verifier",
      "GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_recovery",
    ]);
  });

  it("the guards stamp login and time, never write, and hold the fixed SQLSTATEs", () => {
    const [record, clearance] = functions as [string, string];
    for (const f of functions) {
      expect(f).toMatch(/LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/);
      expect(f).toMatch(/NEW\.db_login := session_user;/);
      expect(f).not.toMatch(/\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|EXECUTE)\b/);
    }
    expect(record).toMatch(/NEW\.began_at := now\(\);/); // the START of the transaction
    expect(record).toMatch(/NEW\.recorded_at := clock_timestamp\(\);/);
    expect(new Set(record.match(/AQ\d{3}/g))).toEqual(new Set(["AQ050", "AQ051"]));
    expect(new Set(clearance.match(/AQ\d{3}/g))).toEqual(new Set(["AQ052"]));
  });

  it("D-3: lost or rewritten history can never be cleared; the codes are those of the check", () => {
    const permanent = /IN \(([^)]*'cursor-ledger-mismatch'[^)]*)\)/.exec(functions[1]!)![1]!;
    expect([...permanent.matchAll(/'([\w-]+)'/g)].map((m) => m[1])).toEqual([
      "cursor-ledger-mismatch",
      "history-chain-mismatch",
      "legacy-record-malformed",
    ]);
    const checks = readFileSync(join(LEDGER_DIR, "verification.ts"), "utf8");
    for (const code of ["cursor-ledger-mismatch", "history-chain-mismatch"]) {
      expect(checks).toContain(`"${code}"`);
    }
  });

  it("D-2: the import takes every recorded discrepancy and never looks at a clearance", () => {
    const imported = blocks[1]!;
    expect(imported).toMatch(/WHERE a\.action = 'reconciliation\.discrepancy' ORDER BY a\.id LOOP/);
    expect(imported.match(/INSERT INTO [\w.]+/g)).toEqual([
      "INSERT INTO public.verification_results",
      "INSERT INTO public.verification_results",
    ]);
    expect(sql).not.toMatch(/reconciliation\.cleared/);
  });
});

describe("D-6 migration 0014 (static contract; the catalog is qualified on PostgreSQL)", () => {
  const raw = readFileSync(join(MIGRATIONS_DIR, "0014_p8_9_round_admission.sql"));
  const sql = raw
    .toString("utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  const functions = sql.match(/^CREATE FUNCTION [\s\S]*?^END \$\$;$/gm) ?? [];
  const [admission, stake] = functions as [string, string];

  it("LF only; two functions, four triggers, EXECUTE for the two slots, a self-check, and nothing else", () => {
    expect(raw.includes(0x0d)).toBe(false);
    expect([blocks.length, functions.length]).toEqual([1, 2]);
    expect(sql.trimEnd().endsWith("END $$;")).toBe(true);
    const statements = [...blocks, ...functions]
      .reduce((rest, block) => rest.replace(block, () => ""), sql)
      .split(";")
      .map((x) => x.replace(/\s+/g, " ").trim())
      .filter((x) => x !== "");
    const names = "round_admission_guard(), stake_round_guard()";
    expect(statements).toEqual([
      "CREATE TRIGGER rounds_insert_guard BEFORE INSERT ON rounds FOR EACH ROW EXECUTE FUNCTION round_admission_guard()",
      "CREATE TRIGGER rounds_opening_guard BEFORE UPDATE ON rounds FOR EACH ROW WHEN (OLD.state = 'admitted' AND NEW.state = 'betting') EXECUTE FUNCTION round_admission_guard()",
      "CREATE TRIGGER ledger_transactions_stake_admission BEFORE INSERT ON ledger_transactions FOR EACH ROW WHEN (NEW.kind = 'stake') EXECUTE FUNCTION round_admission_guard()",
      "CREATE TRIGGER ledger_transactions_stake_round BEFORE INSERT ON ledger_transactions FOR EACH ROW WHEN (NEW.kind = 'stake') EXECUTE FUNCTION stake_round_guard()",
      `REVOKE ALL ON FUNCTION ${names} FROM PUBLIC`,
      `GRANT EXECUTE ON FUNCTION ${names} TO aquadive_app, aquadive_app_b`,
    ]);
    expect(sql).not.toMatch(/\b(DROP|ALTER|OR REPLACE|SECURITY DEFINER|WITH GRANT OPTION)\b/);
  });

  it("the guards write nothing, lock the lease and then the round, and hold the fixed SQLSTATEs", () => {
    for (const f of functions) {
      expect(f).toMatch(/LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/);
      expect(f).not.toMatch(/\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|EXECUTE)\b|NEW\.\w+ :=/);
    }
    expect(new Set(admission.match(/AQ\d{3}/g))).toEqual(new Set(["AQ001", "AQ070", "AQ071"]));
    expect(new Set(stake.match(/AQ\d{3}/g))).toEqual(new Set(["AQ071"]));
    // The lease is locked before the evidence is read, and the real clock is asked after the wait.
    const lock = admission.indexOf("FOR KEY SHARE");
    expect(lock).toBeGreaterThan(admission.indexOf("'read committed'"));
    expect(admission.indexOf("clock_timestamp()")).toBeGreaterThan(lock);
    expect(admission.indexOf("verification_runs")).toBeGreaterThan(lock);
    expect(admission).not.toMatch(/\bnow\(\)|\bFOR (UPDATE|NO KEY UPDATE)\b/);
    expect(stake).toMatch(/FOR NO KEY UPDATE;/); // not FOR SHARE: it would overtake the closing
    // Triggers of one event fire by name: the fences, then the lease, then the round.
    const order = [
      "fence",
      "grant_fence",
      "grant_rules",
      "guard",
      "stake_admission",
      "stake_round",
    ];
    expect([...order].sort()).toEqual(order);
    expect(["rounds_fence", "rounds_insert_guard", "rounds_opening_guard"].sort()[0]).toBe(
      "rounds_fence",
    );
  });

  it("its ages are those of the Authority's own signal", () => {
    const signal = codeOf(VERIFICATION_ADMISSION);
    expect(admission).toMatch(/'full' THEN interval '72 hours' ELSE interval '180 seconds'/);
    expect(signal).toMatch(/maxAgeMs: 180_000,/);
    expect(signal).toMatch(/fullStopMs: 72 \* HOUR,/);
  });
});

describe("numeric boundaries are exact (bigint, protocol MAX_MINOR)", () => {
  it("MAX_MINOR and the currency pattern are the protocol's own", () => {
    expect(MAX_MINOR).toBe(protocol.MAX_MINOR);
    expect(MAX_MINOR).toBe(999_999_999_999_999_999n);
    expect(protocol.formatMinor(MAX_MINOR)).toBe("999999999999999999");
    expect(MAX_MINOR < MAX_INT64).toBe(true);
    for (const code of [
      "AQC",
      "XQA",
      "A1B",
      "ABCDEFGH",
      "AB",
      "ABCDEFGHI",
      "aqc",
      "1AQ",
      "AQ-C",
      "",
    ]) {
      expect(isCurrencyCode(code), code).toBe(protocol.CurrencyCodeSchema.safeParse(code).success);
      expect(CURRENCY_PATTERN.test(code), code).toBe(isCurrencyCode(code));
    }
  });

  it("guards accept exactly the representable range and only bigint", () => {
    expect(isAmount(1n)).toBe(true);
    expect(isAmount(MAX_MINOR)).toBe(true);
    expect(isAmount(0n)).toBe(false);
    expect(isAmount(MAX_MINOR + 1n)).toBe(false);
    expect(isAmount(1)).toBe(false);
    expect(isAmount(1e18)).toBe(false);
    expect(isAmount("1")).toBe(false);
    expect(isBalance(0n)).toBe(true);
    expect(isBalance(MAX_MINOR)).toBe(true);
    expect(isBalance(-1n)).toBe(false);
    expect(isBalance(MAX_MINOR + 1n)).toBe(false);
    expect(isEntryAmount(-MAX_MINOR)).toBe(true);
    expect(isEntryAmount(MAX_MINOR)).toBe(true);
    expect(isEntryAmount(-MAX_MINOR - 1n)).toBe(false);
    expect(isEntryAmount(0n)).toBe(false);
  });

  it("amounts above 2^53 stay exact through grant, stake and settlement", async () => {
    const store = new MemoryLedgerStore();
    const wallet = new InternalLedgerWallet(store);
    const P = "0190a0b0-0000-7000-8000-000000000001";
    const B = "0190a0b0-0000-7000-8000-0000000000b1";
    const odd = 2n ** 53n + 1n; // 9007199254740993: not representable as a double
    expect(Number(odd)).toBe(2 ** 53); // what a float would silently do
    const g = await wallet.grant({
      playerId: P,
      currency: "XTS",
      amountMinor: odd * 3n,
      authorityEpoch: 1n,
    });
    expect(g.status === "ok" && g.balance.balanceMinor).toBe(27_021_597_764_222_979n);
    const s = await wallet.reserveStake({
      betId: B,
      playerId: P,
      currency: "XTS",
      stakeMinor: odd,
      roundNumber: 1n,
      authorityEpoch: 1n,
    });
    expect(s.status === "ok" && s.balance.balanceMinor).toBe(18_014_398_509_481_986n);
    const w = await wallet.settleWin({
      betId: B,
      playerId: P,
      currency: "XTS",
      kind: "jackpot",
      payoutMinor: odd * 100n + 1n, // 900719925474099301 ≤ MAX_MINOR
      authorityEpoch: 1n,
    });
    expect(w.status === "ok" && w.balance.balanceMinor).toBe(918_734_323_983_581_287n);
    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("house:XTS")).toBe(-(odd * 99n + 1n));
  });

  it("MAX_MINOR moves through every rule exactly; the zero house leg is omitted", async () => {
    const store = new MemoryLedgerStore();
    const wallet = new InternalLedgerWallet(store);
    const P = "0190a0b0-0000-7000-8000-000000000001";
    const bet = (n: number) => `0190a0b0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
    const place = (n: number, stakeMinor: bigint) =>
      wallet.reserveStake({
        betId: bet(n),
        playerId: P,
        currency: "XTS",
        stakeMinor,
        roundNumber: 1n,
        authorityEpoch: 1n,
      });

    expect(
      (
        await wallet.grant({
          playerId: P,
          currency: "XTS",
          amountMinor: MAX_MINOR,
          authorityEpoch: 1n,
        })
      ).status,
    ).toBe("ok");
    expect((await place(1, MAX_MINOR)).status).toBe("ok");
    const win = await wallet.settleWin({
      betId: bet(1),
      playerId: P,
      currency: "XTS",
      kind: "cashout",
      payoutMinor: MAX_MINOR,
      authorityEpoch: 1n,
    });
    expect(win.status === "ok" && win.transaction.entries.length).toBe(2);
    expect(win.status === "ok" && win.balance.balanceMinor).toBe(MAX_MINOR);

    expect((await place(2, 1n)).status).toBe("ok");
    expect(
      await wallet.settleWin({
        betId: bet(2),
        playerId: P,
        currency: "XTS",
        kind: "jackpot",
        payoutMinor: MAX_MINOR,
        authorityEpoch: 1n,
      }),
    ).toEqual({ status: "not-representable" });
    expect(
      (await wallet.voidBet({ betId: bet(2), playerId: P, currency: "XTS", authorityEpoch: 1n }))
        .status,
    ).toBe("ok");
    expect((await place(3, MAX_MINOR)).status).toBe("ok");
    expect(
      (await wallet.settleLoss({ betId: bet(3), playerId: P, currency: "XTS", authorityEpoch: 1n }))
        .status,
    ).toBe("ok");
    expect((await place(4, 1n)).status).toBe("insufficient-funds");

    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("house:XTS")).toBe(MAX_MINOR);
    expect(report.balances.get("issuance:XTS")).toBe(-MAX_MINOR);
    expect(report.balances.get("escrow:XTS")).toBe(0n);
  });

  it("a win of MAX_MINOR on a stake of 1 posts a house leg of −(MAX_MINOR − 1) exactly", () => {
    const entries = winEntries("0190a0b0-0000-7000-8000-000000000001", "XTS", 1n, MAX_MINOR);
    expect(entries.map((e) => e.amountMinor)).toEqual([-1n, -(MAX_MINOR - 1n), MAX_MINOR]);
    expect(validatePosting(entries)).toBeNull();
  });

  it("system accounts are derived without a bound: escrow may exceed MAX_MINOR exactly", async () => {
    const store = new MemoryLedgerStore();
    const wallet = new InternalLedgerWallet(store);
    const players = [1, 2, 3].map((n) => `0190a0b0-0000-7000-8000-00000000000${n}`);
    for (const [i, P] of players.entries()) {
      await wallet.grant({
        playerId: P,
        currency: "XTS",
        amountMinor: MAX_MINOR,
        authorityEpoch: 1n,
      });
      const r = await wallet.reserveStake({
        betId: `0190a0b0-0000-7000-8000-0000000000b${i}`,
        playerId: P,
        currency: "XTS",
        stakeMinor: MAX_MINOR,
        roundNumber: 1n,
        authorityEpoch: 1n,
      });
      expect(r.status).toBe("ok");
    }
    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("escrow:XTS")).toBe(3n * MAX_MINOR);
    expect(report.balances.get("issuance:XTS")).toBe(-3n * MAX_MINOR);
  });
});
