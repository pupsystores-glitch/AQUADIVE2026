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
import { EXPECTED_MIGRATIONS } from "../../src/persistence/ledger-reconciler";
import { readMigrations } from "../../src/persistence/migrate";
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
const ADAPTERS = [LEDGER_ADAPTER, LEDGER_RECONCILER];
/**
 * migrate()'s normalized checksums. 0005 is the owner's pin; 0006 is P8-9b Stage A's; 0007 is
 * P8-9d-3 Stage A's (authority epoch fencing hardening).
 */
const MIGRATION_SHA256: Readonly<Record<string, string>> = {
  "0001_p8_7_rounds_lease": "a5486aeb783bb34c9ac0c3a798ee70596f83404216462a3b8e5d76472a19bc5b",
  "0002_p8_7_lease_observation": "59ecefee724e6bec7789171de22bc829cbe089634b5bfdba0d9a868ad31a248d",
  "0003_p8_7_roles": "bdef51ae9f408149a1205661867e74ff170d5306041486af1ffe5294bd4c66d9",
  "0004_p8_7_single_trip": "1650581e1a5f8d00c6c43c7c29e86c584e4e1912871343db70b959682290eee9",
  "0005_p8_8_identity": "5dac575c360158ca34795bb77770b9ebeb269f27329d9fe0ec5ce88c17b2312c",
  "0006_p8_9b_ledger": "0626c1ef4cee78152a36ce9aa8e73424e0df54a7ae3253ae08484a747f9444ba",
  "0007_p8_9d_fencing": "b7565e4669c06679440f122d829b270d72939ca4c867dacdec1d5221751321db",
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
      "keys.ts",
      "money.ts",
      "posting.ts",
      "reconcile.ts",
      "reconciliation.ts",
      "store.ts",
      "types.ts",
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
        /ledger-store|PgLedgerStore|ledger-reconciler|LedgerReconciler|reconcileDataset/,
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
        /InternalLedgerWallet|WalletPort|LedgerStore|memory-ledger-store/,
      );
    }
  });

  it("the in-memory ledger lives only under test/helpers and no source file references it", () => {
    for (const file of walk(SERVER_SRC)) {
      expect(codeOf(file), rel(file)).not.toMatch(/memory-ledger|MemoryLedgerStore/);
      // P8-9b Stage A: the only storage implementation in production code is the PostgreSQL
      // adapter; memory is never ledger storage (FI-9).
      if (file !== LEDGER_ADAPTER) {
        expect(codeOf(file), rel(file)).not.toMatch(/implements\s+LedgerStore\b/);
      }
    }
    expect(codeOf(LEDGER_ADAPTER)).toMatch(/class PgLedgerStore implements LedgerStore\b/);
  });

  it("the PostgreSQL adapter imports only the ledger, persistence/db and node:crypto; never settlement", () => {
    for (const spec of specifiers(LEDGER_ADAPTER)) {
      if (!spec.startsWith(".")) {
        expect(spec, spec).toBe("node:crypto");
        continue;
      }
      const target = resolve(dirname(LEDGER_ADAPTER), spec);
      expect(
        inside(target, LEDGER_DIR) || target === join(SERVER_SRC, "persistence", "db"),
        spec,
      ).toBe(true);
    }
    expect(codeOf(LEDGER_ADAPTER)).not.toMatch(/InternalLedgerWallet|WalletPort|settlement/);
  });

  it("P8-9c-1: the reconciliation reader imports only the ledger and persistence/db; nothing imports it", () => {
    for (const spec of specifiers(LEDGER_RECONCILER)) {
      expect(spec.startsWith("."), spec).toBe(true);
      const target = resolve(dirname(LEDGER_RECONCILER), spec);
      expect(
        inside(target, LEDGER_DIR) || target === join(SERVER_SRC, "persistence", "db"),
        spec,
      ).toBe(true);
    }
    const code = codeOf(LEDGER_RECONCILER);
    // Never the store, the wallet or settlement; never a write; ends with ROLLBACK, never COMMIT.
    expect(code).not.toMatch(/ledger-store|LedgerStore|InternalLedgerWallet|WalletPort|settlement/);
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|COMMIT|nextval|setval)\b/);
    expect(code).toMatch(/"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"/);
    expect(code).toMatch(/"ROLLBACK"/);
    // Nothing else in the server or in the ledger reaches it (not wired: no job, alert or metric).
    for (const file of walk(SERVER_SRC).filter((f) => f !== LEDGER_RECONCILER)) {
      for (const spec of specifiers(file)) {
        if (!spec.startsWith(".")) continue;
        const target = resolve(dirname(file), spec);
        expect(
          target === LEDGER_RECONCILER || `${target}.ts` === LEDGER_RECONCILER,
          `${rel(file)} imports ${spec}`,
        ).toBe(false);
      }
    }
    // The pure reconciliation is used only by the reader (and tests).
    const pure = join(LEDGER_DIR, "reconciliation.ts");
    for (const file of walk(SERVER_SRC).filter((f) => f !== LEDGER_RECONCILER && f !== pure)) {
      expect(codeOf(file), rel(file)).not.toMatch(/reconciliation"|reconcileDataset/);
    }
  });

  it("P8-9c-1: the reader's schema gate is exactly the migration inventory", () => {
    expect(EXPECTED_MIGRATIONS).toEqual(MIGRATION_SHA256);
    expect(
      Object.fromEntries(readMigrations(MIGRATIONS_DIR).map((m) => [m.version, m.sha256])),
    ).toEqual(EXPECTED_MIGRATIONS);
  });

  it("money is never a number: no float or Number conversion in the ledger, settlement or adapter", () => {
    for (const file of [...ledgerFiles, ...settlementFiles, ...ADAPTERS]) {
      expect(codeOf(file), rel(file)).not.toMatch(
        /\bNumber\(|parseFloat|parseInt|\bMath\.|toFixed/,
      );
    }
  });

  it("migration inventory: 0007 is the last; 0006 is LF-only, seeds no currency (D-1 B); 0001–0006 unchanged", () => {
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
    const g = await wallet.grant({ playerId: P, currency: "AQC", amountMinor: odd * 3n });
    expect(g.status === "ok" && g.balance.balanceMinor).toBe(27_021_597_764_222_979n);
    const s = await wallet.reserveStake({
      betId: B,
      playerId: P,
      currency: "AQC",
      stakeMinor: odd,
      roundNumber: 1n,
      authorityEpoch: 1n,
    });
    expect(s.status === "ok" && s.balance.balanceMinor).toBe(18_014_398_509_481_986n);
    const w = await wallet.settleWin({
      betId: B,
      kind: "jackpot",
      payoutMinor: odd * 100n + 1n, // 900719925474099301 ≤ MAX_MINOR
      authorityEpoch: 1n,
    });
    expect(w.status === "ok" && w.balance.balanceMinor).toBe(918_734_323_983_581_287n);
    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("house:AQC")).toBe(-(odd * 99n + 1n));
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
        currency: "AQC",
        stakeMinor,
        roundNumber: 1n,
        authorityEpoch: 1n,
      });

    expect(
      (await wallet.grant({ playerId: P, currency: "AQC", amountMinor: MAX_MINOR })).status,
    ).toBe("ok");
    expect((await place(1, MAX_MINOR)).status).toBe("ok");
    const win = await wallet.settleWin({
      betId: bet(1),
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
        kind: "jackpot",
        payoutMinor: MAX_MINOR,
        authorityEpoch: 1n,
      }),
    ).toEqual({ status: "not-representable" });
    expect((await wallet.voidBet({ betId: bet(2), authorityEpoch: 1n })).status).toBe("ok");
    expect((await place(3, MAX_MINOR)).status).toBe("ok");
    expect((await wallet.settleLoss({ betId: bet(3), authorityEpoch: 1n })).status).toBe("ok");
    expect((await place(4, 1n)).status).toBe("insufficient-funds");

    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("house:AQC")).toBe(MAX_MINOR);
    expect(report.balances.get("issuance:AQC")).toBe(-MAX_MINOR);
    expect(report.balances.get("escrow:AQC")).toBe(0n);
  });

  it("a win of MAX_MINOR on a stake of 1 posts a house leg of −(MAX_MINOR − 1) exactly", () => {
    const entries = winEntries("0190a0b0-0000-7000-8000-000000000001", "AQC", 1n, MAX_MINOR);
    expect(entries.map((e) => e.amountMinor)).toEqual([-1n, -(MAX_MINOR - 1n), MAX_MINOR]);
    expect(validatePosting(entries)).toBeNull();
  });

  it("system accounts are derived without a bound: escrow may exceed MAX_MINOR exactly", async () => {
    const store = new MemoryLedgerStore();
    const wallet = new InternalLedgerWallet(store);
    const players = [1, 2, 3].map((n) => `0190a0b0-0000-7000-8000-00000000000${n}`);
    for (const [i, P] of players.entries()) {
      await wallet.grant({ playerId: P, currency: "AQC", amountMinor: MAX_MINOR });
      const r = await wallet.reserveStake({
        betId: `0190a0b0-0000-7000-8000-0000000000b${i}`,
        playerId: P,
        currency: "AQC",
        stakeMinor: MAX_MINOR,
        roundNumber: 1n,
        authorityEpoch: 1n,
      });
      expect(r.status).toBe("ok");
    }
    const report = reconcile(store.snapshot());
    expect(report.findings).toEqual([]);
    expect(report.balances.get("escrow:AQC")).toBe(3n * MAX_MINOR);
    expect(report.balances.get("issuance:AQC")).toBe(-3n * MAX_MINOR);
  });
});
