// P8-9 Holder-Binding (migration 0011; owner decisions HB-1 … HB-11): the lease is bound to the
// database login that acquired it. The first part needs no database (the migration's text, the slot
// check on scripted catalog rows, the keeper on scripted pools: NOT database evidence). The second
// part runs against a REAL PostgreSQL (AQUADIVE_PG_TEST_URL; skipped, never passed, without it).
//
// A "process" below is a LeaseKeeper and a wallet on their own pools. Every grant names the epoch it
// was authorized under (Stage A.1), so a stale process is refused on its own slot too. One test
// states a known open risk, not a guarantee: a standby's credential can take the lease by force
// (HB-6).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { digestOf, grantKey, keyOf } from "../../src/ledger/keys";
import { grantEntries } from "../../src/ledger/posting";
import { reconcile } from "../../src/ledger/reconcile";
import { createPool, sqlState } from "../../src/persistence/db";
import { LedgerReconciler } from "../../src/persistence/ledger-reconciler";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { LeaseKeeper } from "../../src/persistence/lease";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import {
  AUTHORITY_SLOTS,
  AUTHORITY_SLOTS_SQL,
  type AuthoritySlotFailure,
  bootstrapRoles,
  ROLES,
  type RoleKey,
  verifyAuthoritySlots,
} from "../../src/persistence/roles";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import type { GrantOutcome } from "../../src/settlement/wallet-port";
import {
  describePg,
  describePgExclusive,
  freshDatabase,
  MIGRATIONS,
  PG_URL,
  rolePassword,
  sleep,
  type TestDatabase,
} from "../helpers/pg";
import {
  addPlayers,
  addRound,
  TEST_CURRENCY,
  auditedAcquire,
  commitProxy,
  ledgerDatabase,
  type LedgerTestDatabase,
  sqlCode,
  takeLease,
  txCode,
} from "../helpers/pg-ledger";

const VERSION = "0011_p8_9_holder_binding";
/** The migrations after it: 0012 and 0014 add triggers that 0011's self-check does not know. */
const NEXT = ["0012_p8_9_economy", "0013_p8_9_verification_records", "0014_p8_9_round_admission"];
const read = (version: string) =>
  readFileSync(join(MIGRATIONS, `${version}.sql`), "utf8").replace(/\r\n/g, "\n");
const uncommented = (sql: string) => sql.replace(/--.*$/gm, "");
const DO_BLOCK = /^DO \$\$\n[\s\S]*?^END \$\$;$/gm;
/** 0011's three DO blocks: [precondition, 0006's grant CHECK dropped, self-check]. */
const blocks = () => read(VERSION).match(DO_BLOCK) ?? [];
/** The statements outside comments and DO blocks, one line each; function bodies left out. */
const statementsOf = (sql: string) =>
  uncommented(sql)
    .replace(DO_BLOCK, "")
    .replace(/AS \$\$[\s\S]*?\$\$/g, "AS BODY")
    .split(";")
    .map((x) => x.replace(/\s+/g, " ").trim())
    .filter((x) => x !== "");

/** `role`'s grants in `statements`, one entry per privilege, object and column. */
function grantsTo(role: string, statements: readonly string[]): string[] {
  const list = (s: string) => s.split(/,(?![^(]*\))/).map((x) => x.trim());
  return statements
    .flatMap((s) => {
      const m = /^GRANT (.+?) ON (?:(FUNCTION|SCHEMA) )?(.+) TO ([\w, ]+)$/.exec(s);
      if (m === null || !list(m[4]!).includes(role)) return [];
      return list(m[1]!).flatMap((p) => {
        const [, privilege, columns] = /^(\w+)(?: \((.+)\))?$/.exec(p)!;
        return list(m[3]!).flatMap((object) =>
          (columns === undefined ? [""] : list(columns).map((c) => `.${c}`)).map(
            (c) => `${privilege} ${m[2] ?? "TABLE"} ${object}${c}`,
          ),
        );
      });
    })
    .sort();
}

describe("migration 0011 (static: the migration's text, NOT database evidence)", () => {
  const sql = read(VERSION);
  const statements = statementsOf(sql);

  it("is LF only, with one precondition first, one constraint lookup and one self-check last", () => {
    expect(readFileSync(join(MIGRATIONS, `${VERSION}.sql`)).includes(0x0d)).toBe(false);
    expect(blocks()).toHaveLength(3);
    expect(sql.trimEnd().endsWith(blocks()[2]!)).toBe(true);
    expect(uncommented(sql).trimStart().startsWith("DO $$")).toBe(true);
    expect(blocks()[0]).toContain("AQ010");
    expect(blocks()[1]).toContain("AQ010");
    expect(blocks()[2]).toContain("AQ011");
  });

  it("replaces 0006's grant CHECK: found by its exact definition, exactly one, then only relaxed for grants", () => {
    const block = blocks()[1]!;
    // The expression 0006 declares, as PostgreSQL prints it back (Stage B proves the printed form).
    expect(read("0006_p8_9b_ledger")).toContain(
      "CHECK ((kind = 'grant') = (authority_epoch IS NULL)),",
    );
    expect(block).toContain("'CHECK (((kind = ''grant''::text) = (authority_epoch IS NULL)))'");
    // All CHECKs on the column are compared first; the one match is counted; only then the DROP.
    expect(block).toMatch(
      /got IS DISTINCT FROM ARRAY\[old_check, 'CHECK \(\(authority_epoch > 0\)\)'\]\s+OR cardinality\(names\) <> 1 THEN\s+RAISE EXCEPTION/,
    );
    expect(block.indexOf("RAISE EXCEPTION")).toBeLessThan(block.indexOf("DROP CONSTRAINT"));
    expect(uncommented(sql).match(/\bDROP\b/g)).toHaveLength(1);
    expect(block).not.toMatch(/\bUPDATE\b|\bINSERT\b/); // no backfill
    expect(statements).toContain(
      "ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_epoch_by_kind CHECK (kind = 'grant' OR authority_epoch IS NOT NULL)",
    );
  });

  it("the grant fence: an epoch is required (AQ042), current, live and held by session_user (AQ001), under its own lock", () => {
    const body = /CREATE FUNCTION grant_holder_fence\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$/.exec(
      uncommented(sql),
    )![1]!;
    expect(body.replace(/\s+/g, " ").trim()).toBe(
      "BEGIN IF NEW.authority_epoch IS NULL THEN " +
        "RAISE EXCEPTION 'ledger grant refused: no authority epoch' USING ERRCODE = 'AQ042'; END IF; " +
        "PERFORM 1 FROM public.authority_lease l WHERE l.game = 'aquadive' " +
        "AND l.epoch = NEW.authority_epoch AND l.expires_at > now() " +
        "AND l.holder_login = session_user::text FOR KEY SHARE; " +
        "IF NOT FOUND THEN RAISE EXCEPTION 'stale authority epoch (ledger grant)' " +
        "USING ERRCODE = 'AQ001'; END IF; RETURN NEW; END",
    );
  });

  it("adds two nullable columns without a default, one CHECK, five functions and two triggers; no data, drop, definer or role change", () => {
    const starting = (prefix: string) => statements.filter((s) => s.startsWith(prefix));
    expect(starting("ALTER")).toHaveLength(3);
    for (const s of starting("ALTER").slice(0, 2)) {
      expect(s).toMatch(/^ALTER TABLE (authority_lease|audit_log) ADD COLUMN \w+ text NULL\b/);
      expect(s).not.toMatch(/\bDEFAULT\b|\bNOT NULL\b/);
    }
    const functions = statements.flatMap(
      (s) => /^CREATE (?:OR REPLACE )?FUNCTION (\w+)/.exec(s)?.[1] ?? [],
    );
    expect(functions.sort()).toEqual([
      "audit_db_login",
      "fence_epoch",
      "grant_holder_fence",
      "lease_acquisition_audited",
      "lease_transition_guard",
    ]);
    for (const s of statements.filter((x) => /^CREATE (OR REPLACE )?FUNCTION/.test(x))) {
      expect(s).toContain("LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS BODY");
    }
    // The lease keeps its four 0008 triggers: none is created, dropped or re-timed here.
    expect(starting("CREATE TRIGGER")).toEqual([
      "CREATE TRIGGER audit_log_db_login BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_db_login()",
      "CREATE TRIGGER ledger_transactions_grant_fence BEFORE INSERT ON ledger_transactions FOR EACH ROW WHEN (NEW.kind = 'grant') EXECUTE FUNCTION grant_holder_fence()",
    ]);
    for (const s of statements) {
      expect(s).toMatch(/^(ALTER TABLE|CREATE|GRANT|REVOKE)\b/);
      expect(s).not.toMatch(
        /SECURITY DEFINER|\bDROP\b|\bOWNER\b|WITH (GRANT|ADMIN)|\bTO PUBLIC\b/i,
      );
    }
  });

  it("names the login only as session_user: never current_user, a setting or another input", () => {
    const code = uncommented(sql).replace(blocks()[2]!, "");
    expect(code.match(/session_user/g)!.length).toBeGreaterThanOrEqual(6);
    expect(code).not.toMatch(/current_user|current_setting|current_role|application_name/i);
  });

  it("gives slot b exactly aquadive_app's 0003 / 0004 / 0006 / 0008 grants, and both slots the same new ones", () => {
    const before = readMigrations(MIGRATIONS)
      .filter((m) => m.version < VERSION && !m.version.startsWith("0005")) // 0005: revoked by 0010
      .flatMap((m) => statementsOf(m.sql.replace(/\r\n/g, "\n")));
    const added = grantsTo(ROLES.app, statements);
    expect(added).toEqual([
      "EXECUTE FUNCTION audit_db_login()",
      "EXECUTE FUNCTION grant_holder_fence()",
      "UPDATE TABLE authority_lease.holder_login",
    ]);
    const app = [...grantsTo(ROLES.app, before), ...added].sort();
    expect(app.length).toBeGreaterThan(60);
    expect(grantsTo(ROLES.appB, statements)).toEqual(app);
    for (const s of statements.filter((x) => x.startsWith("GRANT"))) {
      expect(s).toMatch(/ TO (aquadive_app, )?aquadive_app_b$/); // no other role
    }
  });
});

describe("verifyAuthoritySlots (scripted catalog rows, NOT database evidence)", () => {
  type SlotRow = Record<string, unknown>;
  const GRANTS = "CONNECT database\nUPDATE public.authority_lease.holder_login\nUSAGE public";
  const slot = (role: string, patch: SlotRow = {}): SlotRow => ({
    role,
    login: true,
    inherits: false,
    elevated: false,
    memberships: "0",
    owned: "0",
    grant_options: "0",
    privileges: GRANTS,
    ...patch,
  });
  const A = slot(ROLES.app);
  const ROLE_PAIR = [ROLES.app, ROLES.appB];
  const withB = (patch: SlotRow) => ({ rows: [A, slot(ROLES.appB, patch)] });
  const verdict = async (result: unknown) => {
    const sent: unknown[][] = [];
    const db = {
      query: async (...args: unknown[]) => {
        sent.push(args);
        return result as { rows: unknown[] };
      },
    };
    const outcome = await verifyAuthoritySlots(db).then(
      () => "ok",
      (e: unknown) => {
        const { name, detail, message } = e as { name: string; detail: string; message: string };
        expect(name).toBe("AuthoritySlotError");
        expect(message).toBe(`authority login slots refused: ${detail}`);
        return detail;
      },
    );
    expect(sent).toEqual([[AUTHORITY_SLOTS_SQL]]); // one fixed query, no parameters
    return outcome;
  };

  it("two equal slots pass, in any row order", async () => {
    expect(AUTHORITY_SLOTS).toEqual({ a: "app", b: "appB" });
    expect(await verdict(withB({}))).toBe("ok");
    expect(await verdict({ rows: withB({}).rows.reverse() })).toBe("ok");
  });

  it.each<[string, unknown, AuthoritySlotFailure]>([
    ["a null result", null, "slot-inventory"],
    ["a null row", { rows: [A, null] }, "slot-inventory"],
    ["no slot", { rows: [] }, "slot-inventory"],
    ["a missing slot", { rows: [A] }, "slot-inventory"],
    ["the same slot twice", { rows: [A, A] }, "slot-inventory"],
    ["another role in its place", { rows: [A, slot(ROLES.identity)] }, "slot-inventory"],
    ["a third row", { rows: [...withB({}).rows, slot("x")] }, "slot-inventory"],
    ["privileges unknown (NULL)", withB({ privileges: null }), "slot-inventory"],
    ["memberships as a number", withB({ memberships: 0 }), "slot-inventory"],
    ["elevated unknown (NULL)", withB({ elevated: null }), "slot-inventory"],
    ["NOLOGIN", withB({ login: false }), "slot-roles"],
    ["INHERIT", withB({ inherits: true }), "slot-roles"],
    ["an elevated attribute", withB({ elevated: true }), "slot-roles"],
    ["a role membership", withB({ memberships: "1" }), "slot-roles"],
    ["an owned object", withB({ owned: "1" }), "slot-roles"],
    ["a grant option", withB({ grant_options: "1" }), "slot-privileges"],
    ["one more grant", withB({ privileges: `${GRANTS}\nUSAGE x` }), "slot-privileges"],
    ["one grant less", withB({ privileges: GRANTS.slice(0, -13) }), "slot-privileges"],
    [
      "two slots that both lack the holder-binding grant",
      { rows: ROLE_PAIR.map((r) => slot(r, { privileges: "USAGE public" })) },
      "slot-privileges",
    ],
  ])("refuses %s", async (_name, result, detail) => {
    expect(await verdict(result)).toBe(detail);
  });

  it("a failing query is rethrown unchanged; the SQL is one fixed, read-only catalog query", async () => {
    const failure = new Error("driver failure");
    await expect(verifyAuthoritySlots({ query: () => Promise.reject(failure) })).rejects.toBe(
      failure,
    );
    expect(AUTHORITY_SLOTS_SQL).toMatch(/^WITH acl AS \(\s+SELECT /);
    expect(AUTHORITY_SLOTS_SQL).not.toMatch(/;|\$\d/);
    expect(AUTHORITY_SLOTS_SQL).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|GRANT|REVOKE|SET|CREATE|ALTER|DROP)\s+(INTO|ROLE|TABLE|ON|FROM)\b/,
    );
  });
});

describe("LeaseKeeper: both pools are one Authority slot (scripted pools, NOT database evidence)", () => {
  const scripted = (login: unknown) => {
    const asked: string[] = [];
    let connects = 0;
    const pool = {
      asked,
      connects: () => connects,
      async query(text: string) {
        asked.push(text);
        return { rows: login === undefined ? [] : [{ login }], rowCount: 1 };
      },
      async connect() {
        connects += 1;
        throw new Error("connected");
      },
    };
    return pool;
  };
  const keeper = (lease: unknown, data: unknown) =>
    new LeaseKeeper(lease as Pool, data as Pool, { holder: "slot-test", autoRenew: false });

  it.each<[string, unknown, unknown]>([
    ["two different slots", ROLES.app, ROLES.appB],
    ["another role on both", ROLES.identity, ROLES.identity],
    ["a superuser on the data pool", ROLES.app, "postgres"],
    ["no answer", undefined, undefined],
  ])(
    "%s: refused with slot-mismatch, never retried, before any lease statement",
    async (_n, a, b) => {
      const [lease, data] = [scripted(a), scripted(b)];
      const k = keeper(lease, data);
      await expect(k.tryAcquire()).rejects.toMatchObject({ code: "slot-mismatch" });
      await expect(k.acquire({ pollMs: 1 })).rejects.toMatchObject({ code: "slot-mismatch" });
      expect([lease.connects(), data.connects(), k.state]).toEqual([0, 0, "idle"]);
    },
  );

  it("one slot on both pools passes, and is asked for only once", async () => {
    for (const login of [ROLES.app, ROLES.appB]) {
      const [lease, data] = [scripted(login), scripted(login)];
      const k = keeper(lease, data);
      await expect(k.tryAcquire()).rejects.toThrow("connected");
      await expect(k.tryAcquire()).rejects.toThrow("connected");
      expect([lease.asked.length, data.asked.length, lease.connects()]).toEqual([1, 1, 2]);
    }
  });
});

// ── PostgreSQL (Stage B) ──────────────────────────────────────────────────────────────────────────

const FAST = { ttlMs: 2_000, renewEveryMs: 400, fenceAfterMs: 1_400 } as const;
const STALE = { status: "stale-epoch" };
const UNCERTAIN = { status: "unavailable", applied: "unknown", reason: "commit-indeterminate" };
type Slot = "app" | "appB";
const LEASE_ROW = "SELECT to_jsonb(l) AS l FROM authority_lease l";
const HOUR = "expires_at = now() + interval '1 hour'";
const acquisition = (holder: string, login: string) =>
  `UPDATE authority_lease SET holder = '${holder}', holder_login = ${login}, epoch = epoch + 1,
          renewals = renewals + 1, acquired_at = now(), ${HOUR} WHERE game = 'aquadive'`;
const auditInsert = (epoch: bigint, action = "test.hb") =>
  `INSERT INTO audit_log (actor, write_epoch, action) VALUES ('hb', ${epoch}, '${action}')`;

/** One Authority process as far as the database can see: its own pools, keeper and wallet. */
function processOf(db: TestDatabase, slot: Slot, holder: string) {
  const data = db.rolePool(slot, { max: 2 });
  const keeper = new LeaseKeeper(db.rolePool(slot, { max: 1 }), data, { holder, ...FAST });
  const store = new PgLedgerStore(data);
  const wallet = new InternalLedgerWallet(store);
  return {
    keeper,
    data,
    store,
    wallet,
    /** A grant authorized under `authorityEpoch`: whatever epoch the process still believes in. */
    grant: async (playerId: string, authorityEpoch: bigint, amountMinor = 100n) =>
      (await wallet.grant({
        playerId,
        currency: TEST_CURRENCY,
        amountMinor,
        authorityEpoch,
      })) as unknown,
    stake: (playerId: string, roundNumber: bigint, authorityEpoch: bigint) =>
      wallet.reserveStake({
        betId: randomUUID(),
        playerId,
        currency: TEST_CURRENCY,
        stakeMinor: 10n,
        roundNumber,
        authorityEpoch,
      }),
    write: (epoch: bigint) => sqlCode(data, auditInsert(epoch)),
  };
}
const OK = expect.objectContaining({ status: "ok" });
/** The outcome of a replay of the grant committed under `epoch` (null: a historical one). */
const replayOf = (epoch: bigint | null) =>
  expect.objectContaining({
    status: "replayed",
    transaction: expect.objectContaining({ authorityEpoch: epoch }) as unknown,
  });
/** Everything a ledger unit could change: a refusal or a replay leaves it equal. */
const ledgerState = async (admin: Pool) =>
  (
    await admin.query(`SELECT
       (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.seq) FROM ledger_transactions t) AS transactions,
       (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.tx_seq, e.leg) FROM ledger_entries e) AS entries,
       (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM ledger_accounts a) AS accounts`)
  ).rows[0] as object;
/** A grant's statements up to its transaction row, as direct SQL (no store, no store fence). */
const rawGrant = (playerId: string, epoch: bigint | null) => [
  `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${playerId}', '${TEST_CURRENCY}')`,
  `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
                                    authority_epoch, amount_minor, entry_count)
   VALUES ('${grantKey(playerId)}', repeat('0', 64), 'grant', '${playerId}', '${TEST_CURRENCY}',
           ${epoch ?? "NULL"}, 100, 2)`,
];
/** Waits until a backend named `applicationName` is blocked by another one. */
async function waitUntilBlocked(admin: Pool, applicationName: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const r = await admin.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
      [applicationName],
    );
    if (r.rows.length > 0) return;
    await sleep(25);
  }
  throw new Error(`${applicationName} never waited`);
}

/** Applies, as aquadive_migrator, the migrations up to `last`; the versions applied now. */
async function through(db: TestDatabase, last: string): Promise<readonly string[]> {
  const dir = mkdtempSync(join(tmpdir(), "aqd-hb-"));
  try {
    for (const { version } of readMigrations(MIGRATIONS)) {
      if (version <= last)
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
    }
    return (await migrate(db.rolePool("migrator", { max: 1 }), dir)).applied;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const BEFORE = "0010_p8_9_identity_revoke";

describePg("Holder-Binding on PostgreSQL: who may write, grant, renew and release", () => {
  let db: LedgerTestDatabase;
  let players: string[];
  const keepers: LeaseKeeper[] = [];
  const process = (slot: Slot, holder: string) => {
    const p = processOf(db, slot, holder);
    keepers.push(p.keeper);
    return p;
  };
  const player = () => players.pop()!;
  const lease = async () => (await db.admin.query(LEASE_ROW)).rows[0].l as Record<string, unknown>;
  beforeAll(async () => {
    db = await ledgerDatabase();
    players = await addPlayers(db.admin, 90);
  }, 60_000);
  afterAll(async () => {
    for (const k of keepers) k.close();
    if (db) {
      const report = reconcile(await new PgLedgerStore(db.rolePool("app", { max: 1 })).snapshot());
      expect(report.findings).toEqual([]);
    }
    await db?.drop();
  }, 60_000);

  it("planned handover A → B → A: only the holder's login writes and grants; the standby's connection is reused throughout", async () => {
    const a = process("app", "hand-a");
    const b = process("appB", "hand-b");
    // Nobody holds the lease yet: no grant at all.
    expect(await a.grant(player(), 1n)).toEqual(STALE);
    expect(await a.keeper.tryAcquire()).toBe(true);
    const e1 = a.keeper.epoch!;
    expect(await lease()).toMatchObject({ holder: "hand-a", holder_login: ROLES.app });
    const round = await addRound(db.admin, e1);
    const [pa, pb] = [player(), player()];
    expect(await a.grant(pa, e1)).toEqual(OK);
    expect(await a.stake(pa, round, e1)).toEqual(OK);
    expect(await a.write(e1)).toBe("ok");
    // The standby: right epoch, wrong login.
    const pid = async () =>
      (await b.data.query("SELECT pg_backend_pid() AS p")).rows[0].p as number;
    expect(await b.write(e1)).toBe("AQ001");
    const pidB = await pid(); // after the refusal: pg-pool drops the connection of a failed query
    const untouched = await ledgerState(db.admin);
    expect(await b.grant(pb, e1)).toEqual(STALE);
    expect(await b.stake(pa, round, e1)).toEqual({ status: "stale-epoch" });
    expect(await b.keeper.tryAcquire()).toBe(false);

    await a.keeper.release({ planned: true });
    expect(await a.grant(player(), e1)).toEqual(STALE); // released: nobody's
    expect(await ledgerState(db.admin)).toEqual(untouched);
    expect(await b.keeper.tryAcquire()).toBe(true);
    const e2 = b.keeper.epoch!;
    expect(e2).toBe(e1 + 1n);
    expect(await lease()).toMatchObject({ holder: "hand-b", holder_login: ROLES.appB });
    expect(await b.write(e2)).toBe("ok");
    expect(await b.grant(pb, e2)).toEqual(OK);
    expect(await pid()).toBe(pidB); // the same session: the binding follows the lease, not the pool
    // The former holder: right epoch with the wrong login, and its own old epoch.
    expect([await a.write(e2), await a.write(e1)]).toEqual(["AQ001", "AQ001"]);
    expect(await a.grant(player(), e2)).toEqual(STALE);
    expect(await a.grant(player(), e1)).toEqual(STALE);

    await b.keeper.release({ planned: true });
    const a2 = process("app", "hand-a2");
    expect(await a2.keeper.tryAcquire()).toBe(true);
    const e3 = a2.keeper.epoch!;
    expect(await a2.write(e3)).toBe("ok");
    // The right login again, but an epoch of its first tenure.
    expect(await a2.write(e1)).toBe("AQ001");
    const stillUngranted = player();
    expect(await a2.grant(stillUngranted, e1)).toEqual(STALE);
    expect(await a.grant(stillUngranted, e1)).toEqual(STALE);
    expect(await b.grant(stillUngranted, e2)).toEqual(STALE);
    expect(await b.grant(stillUngranted, e3)).toEqual(STALE);
    expect(await a2.grant(stillUngranted, e3)).toEqual(OK);
    await a2.keeper.release();
  }, 60_000);

  it("crash takeover by the other slot: after the observation period; the crashed process can do nothing more", async () => {
    const a = process("app", "crash-a");
    const b = process("appB", "crash-b");
    expect(await a.keeper.tryAcquire()).toBe(true);
    const e = a.keeper.epoch!;
    a.keeper.close(); // no release, no renewal: a crash as the database sees it
    expect(await b.keeper.acquire({ pollMs: 50 })).toBe(e + 1n);
    expect(await a.write(e)).toBe("AQ001");
    expect(await a.write(e + 1n)).toBe("AQ001");
    expect(await a.grant(player(), e)).toEqual(STALE);
    expect(await a.grant(player(), e + 1n)).toEqual(STALE);
    const set = (s: string) => `UPDATE authority_lease SET ${s} WHERE game = 'aquadive'`;
    expect(await sqlCode(a.data, set(`renewals = renewals + 1, ${HOUR}`))).toBe("AQ040");
    expect(await sqlCode(a.data, set("expires_at = '-infinity'"))).toBe("AQ040");
    expect(await b.write(e + 1n)).toBe("ok");
    await b.keeper.release();
  }, 60_000);

  it("an expired lease authorizes nobody, not even its own login with its own epoch", async () => {
    const a = process("app", "lapse-a");
    expect(await a.keeper.tryAcquire()).toBe(true);
    const e = a.keeper.epoch!;
    a.keeper.close();
    const expired = "SELECT expires_at <= now() AS x FROM authority_lease";
    for (let i = 0; i < 100 && !(await db.admin.query(expired)).rows[0].x; i += 1) await sleep(50);
    expect(await a.write(e)).toBe("AQ001");
    expect(await a.grant(player(), e)).toEqual(STALE);
    expect(await lease()).toMatchObject({ holder: "lapse-a", holder_login: ROLES.app });
  }, 30_000);

  it("same-slot restart: the epoch stops the old process, its grants included, on old and new connections", async () => {
    const old = process("app", "restart-1");
    await old.keeper.acquire({ pollMs: 50 });
    const e1 = old.keeper.epoch!;
    old.keeper.close();
    const next = process("app", "restart-2");
    expect(await next.keeper.acquire({ pollMs: 50 })).toBe(e1 + 1n);
    const round = await addRound(db.admin, e1 + 1n);
    const p = player();
    expect(await next.grant(p, e1 + 1n)).toEqual(OK);
    const before = await ledgerState(db.admin);
    expect(await old.write(e1)).toBe("AQ001");
    expect(await old.stake(p, round, e1)).toEqual({ status: "stale-epoch" });
    // The same login as the holder's: only the epoch tells the two processes apart.
    const q = player();
    expect(await old.grant(q, e1)).toEqual(STALE);
    // Reconnecting gives the old process nothing: its commands still carry the old epoch.
    await db.admin.query("SELECT pg_terminate_backend($1::integer)", [
      (await old.data.query("SELECT pg_backend_pid() AS p")).rows[0].p,
    ]);
    await sleep(200);
    expect(await old.grant(q, e1)).toEqual(STALE);
    // Direct SQL, past the store's own check: the database refuses it too.
    expect(await txCode(old.data, rawGrant(q, e1))).toBe("AQ001");
    expect(await txCode(old.data, rawGrant(q, null))).toBe("AQ042");
    expect(await ledgerState(db.admin)).toEqual(before);
    expect(await next.grant(q, e1 + 1n)).toEqual(OK);
    expect(await next.stake(p, round, e1 + 1n)).toEqual(OK);
    await next.keeper.release();
  }, 60_000);

  it("reconnection: the holder's new sessions keep its rights, without a new epoch", async () => {
    const b = process("appB", "reconnect-b");
    await b.keeper.acquire({ pollMs: 50 });
    const e = b.keeper.epoch!;
    const pid = (await b.data.query("SELECT pg_backend_pid() AS p")).rows[0].p as number;
    await db.admin.query("SELECT pg_terminate_backend($1::integer)", [pid]);
    await sleep(200);
    expect(await b.write(e)).toBe("ok");
    expect(await b.grant(player(), e)).toEqual(OK);
    expect((await b.data.query("SELECT pg_backend_pid() AS p")).rows[0].p).not.toBe(pid);
    expect([b.keeper.state, b.keeper.epoch]).toEqual(["held", e]);
    await b.keeper.release();
  }, 30_000);

  it("a login cannot be claimed: holder_login, db_login, SET ROLE and SET SESSION AUTHORIZATION", async () => {
    const [app, appB] = [db.rolePool("app", { max: 1 }), db.rolePool("appB", { max: 1 })];
    const e = await takeLease(app, "claim-a");
    const before = await lease();
    const set = (s: string) => `UPDATE authority_lease SET ${s} WHERE game = 'aquadive'`;
    for (const [pool, sql, want] of [
      // An acquisition in the other slot's name, or without a login, or in a foreign one.
      [app, acquisition("x", `'${ROLES.appB}'`), "AQ040"],
      [appB, acquisition("x", `'${ROLES.app}'`), "AQ040"],
      [appB, acquisition("x", "holder_login"), "AQ040"],
      [app, acquisition("x", "NULL"), "AQ040"],
      [app, acquisition("x", `'${ROLES.identity}'`), "23514"],
      // The login alone, or together with a renewal.
      [appB, set("holder_login = session_user"), "AQ040"],
      [app, set(`holder_login = '${ROLES.appB}'`), "AQ040"],
      [appB, set(`holder_login = session_user, renewals = renewals + 1, ${HOUR}`), "AQ040"],
      // A renewal or a release by the other slot, whatever holder and epoch it names.
      [appB, set(`renewals = renewals + 1, ${HOUR}`), "AQ040"],
      [appB, set("expires_at = '-infinity'"), "AQ040"],
      // Becoming the other slot.
      [appB, `SET ROLE ${ROLES.app}`, "42501"],
      [appB, `SET SESSION AUTHORIZATION ${ROLES.app}`, "42501"],
      [app, `SET ROLE ${ROLES.appB}`, "42501"],
    ] as const) {
      expect([sql, await sqlCode(pool, sql)]).toEqual([sql, want]);
    }
    expect(await lease()).toEqual(before);
    // The database stamps the audit login over any supplied value.
    const r = await app.query(
      `INSERT INTO audit_log (actor, write_epoch, action, db_login)
       VALUES ('claim-a', $1::bigint, 'test.claim', '${ROLES.appB}') RETURNING db_login`,
      [e.toString()],
    );
    expect(r.rows).toEqual([{ db_login: ROLES.app }]);
    // A superuser that only SET ROLEs to the holder's login still has its own session_user.
    const c = await db.admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${ROLES.app}`);
      await expect(c.query(auditInsert(e))).rejects.toMatchObject({ code: "AQ001" });
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }, 30_000);

  it("OPEN RISK (HB-6): a standby's credential can take a live lease by force; it is audited under its own login", async () => {
    const app = db.rolePool("app", { max: 1 });
    const appB = db.rolePool("appB", { max: 1 });
    const e = await takeLease(app, "victim");
    expect(await txCode(appB, [acquisition("forced", "session_user")])).toBe("AQ041"); // never silent
    expect(await takeLease(appB, "forced", ROLES.appB)).toBe(e + 1n);
    const r = await db.admin.query(
      `SELECT actor, db_login FROM audit_log
        WHERE action = 'authority.acquired' AND write_epoch = $1::bigint`,
      [(e + 1n).toString()],
    );
    expect(r.rows).toEqual([{ actor: "forced", db_login: ROLES.appB }]);
    expect(await sqlCode(app, auditInsert(e))).toBe("AQ001");
  }, 30_000);

  it("replay across epochs: one credit, the original epoch; a changed grant is a conflict; nothing is written", async () => {
    const [a, b] = [processOf(db, "app", "replay-a"), processOf(db, "appB", "replay-b")];
    const e = await takeLease(a.data, "replay-a");
    const p = player();
    expect(await a.grant(p, e)).toEqual(OK);
    await takeLease(b.data, "replay-b", ROLES.appB);
    const before = await ledgerState(db.admin);
    // The new holder, and the stale one, repeat the committed grant.
    expect(await b.grant(p, e + 1n)).toEqual(replayOf(e));
    expect(await a.grant(p, e)).toEqual(replayOf(e));
    for (const [x, epoch] of [[b, e + 1n] as const, [a, e] as const]) {
      expect(await x.grant(p, epoch, 101n)).toEqual({ status: "conflict", key: grantKey(p) });
    }
    expect(await ledgerState(db.admin)).toEqual(before);
  }, 30_000);

  it("an uncertain COMMIT, then a takeover: replayed if it committed, otherwise applied once under the new epoch", async () => {
    const [a, b] = [processOf(db, "app", "lost-a"), processOf(db, "appB", "lost-b")];
    const proxy = await commitProxy(db.roleUrl("app"));
    const viaProxy = createPool(proxy.via(db.roleUrl("app")), { max: 1 });
    try {
      const wallet = new InternalLedgerWallet(new PgLedgerStore(viaProxy));
      for (const mode of ["drop-after", "drop-before"] as const) {
        const e = await takeLease(a.data, `lost-${mode}`);
        const p = player();
        const command = {
          playerId: p,
          currency: TEST_CURRENCY,
          amountMinor: 100n,
          authorityEpoch: e,
        };
        const dropped = proxy.arm(mode);
        expect(await wallet.grant(command)).toEqual(UNCERTAIN);
        await dropped;
        // The takeover waits for whatever is left of the lost unit.
        expect(await takeLease(b.data, `lost-${mode}-b`, ROLES.appB)).toBe(e + 1n);
        const committed = mode === "drop-after";
        expect(await a.grant(p, e)).toEqual(committed ? replayOf(e) : STALE);
        expect(await b.grant(p, e + 1n)).toEqual(committed ? replayOf(e) : OK);
        const r = await db.admin.query(
          `SELECT t.authority_epoch::text AS e, a.balance_minor::text AS balance
             FROM ledger_transactions t JOIN ledger_accounts a ON a.player_id = t.player_id
            WHERE t.player_id = $1`,
          [p],
        );
        expect(r.rows).toEqual([{ e: (committed ? e : e + 1n).toString(), balance: "100" }]);
      }
    } finally {
      await viaProxy.end().catch(() => undefined);
      await proxy.close();
    }
  }, 60_000);

  it("a takeover first: a grant of the old epoch waits for it, is refused on COMMIT and proceeds on ROLLBACK", async () => {
    const WAITER = "aqd-hb-grant-wait";
    const app = db.rolePool("app", { max: 1 });
    const waiting = db.rolePool("app", { max: 1, applicationName: WAITER });
    const standby = db.rolePool("appB", { max: 1 });
    const wallet = new InternalLedgerWallet(new PgLedgerStore(waiting));
    const viaStore = async (playerId: string, authorityEpoch: bigint): Promise<string> =>
      (await wallet.grant({ playerId, currency: TEST_CURRENCY, amountMinor: 100n, authorityEpoch }))
        .status;
    // Direct SQL has no store check: only the trigger's own lock can wait. The statements stop at the
    // transaction row, so a grant that passes the fence is then refused at COMMIT as incomplete.
    const direct = (playerId: string, epoch: bigint) => txCode(waiting, rawGrant(playerId, epoch));
    for (const [run, end, want] of [
      [viaStore, "ROLLBACK", "ok"],
      [viaStore, "COMMIT", "stale-epoch"],
      [direct, "ROLLBACK", "AQ031"],
      [direct, "COMMIT", "AQ001"],
    ] as const) {
      const e = await takeLease(app, "wait-a");
      const c = await standby.connect();
      try {
        await c.query("BEGIN");
        await auditedAcquire(c, "wait-b", ROLES.appB); // open: locked FOR UPDATE, epoch moved
        const result = run(player(), e);
        await waitUntilBlocked(db.admin, WAITER);
        await c.query(end);
        expect([run.name, end, await result]).toEqual([run.name, end, want]);
        expect(await lease()).toMatchObject({ holder: end === "COMMIT" ? "wait-b" : "wait-a" });
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    }
  }, 60_000);

  it("a grant past its fence check blocks a takeover until it ends; afterwards the old login grants nothing", async () => {
    const app = processOf(db, "app", "unused");
    const epoch = await takeLease(app.data, "inflight-a");
    const playerId = player();
    const command = {
      kind: "grant" as const,
      playerId,
      currency: TEST_CURRENCY,
      amountMinor: 100n,
    };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let appended!: () => void;
    const passed = new Promise<void>((r) => (appended = r));
    const unit = app.store.transact(async (s) => {
      await s.lockPlayerAccount(playerId, TEST_CURRENCY);
      const r = await s.append({
        ...command,
        key: keyOf(command),
        digest: digestOf(command),
        betId: null,
        roundNumber: null,
        authorityEpoch: epoch,
        stakeMinor: null,
        entries: grantEntries(playerId, TEST_CURRENCY, 100n),
      });
      appended();
      await gate;
      return r.status;
    });
    await Promise.race([passed, unit]);
    const standby = db.rolePool("appB", { max: 1, lockTimeoutMs: 400 });
    const lock = "SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR UPDATE";
    expect(await sqlCode(standby, lock)).toBe("55P03");
    release();
    expect(await unit).toBe("appended");
    // The trigger's own lock, without the store's: a direct INSERT holds the takeover back as well.
    const direct = await app.data.connect();
    try {
      await direct.query("BEGIN");
      for (const s of rawGrant(player(), epoch)) await direct.query(s);
      expect(await sqlCode(standby, lock)).toBe("55P03");
    } finally {
      await direct.query("ROLLBACK");
      direct.release();
    }
    await takeLease(standby, "inflight-b", ROLES.appB);
    expect(await app.grant(player(), epoch)).toEqual(STALE);
  }, 30_000);

  it("concurrent ledger units during repeated takeovers: each is applied once or refused, none by a login without the lease", async () => {
    const [app, appB] = [processOf(db, "app", "u1"), processOf(db, "appB", "u2")];
    // The epoch each login last acquired: what its process still believes in.
    const known = new Map([[app, await takeLease(app.data, "race-0")]]);
    const count = async () =>
      (await db.admin.query("SELECT count(*)::int AS n FROM ledger_transactions")).rows[0]
        .n as number;
    const before = await count();
    const work = [app, appB].map(async (p) => {
      const results: { status: string; presented: bigint; recorded?: bigint | null }[] = [];
      for (let i = 0; i < 12; i += 1) {
        const presented = known.get(p) ?? 1n;
        const r = (await p.grant(player(), presented)) as GrantOutcome;
        results.push({
          status: r.status,
          presented,
          ...(r.status === "ok" ? { recorded: r.transaction.authorityEpoch } : {}),
        });
      }
      return results;
    });
    const takeovers = (async () => {
      for (let i = 0; i < 6; i += 1) {
        const [p, login] =
          i % 2 === 0 ? ([appB, ROLES.appB] as const) : ([app, ROLES.app] as const);
        known.set(p, await takeLease(p.data, `race-${i + 1}`, login));
        await sleep(20);
      }
    })();
    const [results] = await Promise.all([Promise.all(work), takeovers]);
    const flat = results.flat();
    for (const r of flat) {
      if (r.status === "ok") expect(r.recorded).toBe(r.presented);
      else expect(r.status).toBe("stale-epoch");
    }
    // Every grant's epoch was acquired by a real holder.
    const orphans = await db.admin.query(
      `SELECT count(*)::int AS n FROM ledger_transactions t
        WHERE t.authority_epoch IS NULL OR NOT EXISTS (
          SELECT 1 FROM audit_log h
           WHERE h.action = 'authority.acquired' AND h.write_epoch = t.authority_epoch)`,
    );
    expect(orphans.rows).toEqual([{ n: 0 }]);
    expect(await count()).toBe(before + flat.filter((r) => r.status === "ok").length);
  }, 60_000);

  it("audit attribution: every row of an epoch carries the login that acquired it", async () => {
    const r = await db.admin.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE a.db_login IS DISTINCT FROM h.db_login)::int AS wrong
         FROM audit_log a
         JOIN audit_log h ON h.action = 'authority.acquired' AND h.write_epoch = a.write_epoch`,
    );
    expect(r.rows[0].n).toBeGreaterThan(20);
    expect(r.rows[0].wrong).toBe(0);
  });

  it("the real slots pass the startup check from either login; every asymmetric, linked or widened variant is refused (rolled back)", async () => {
    for (const slot of ["app", "appB"] as const) {
      await verifyAuthoritySlots(db.rolePool(slot, { max: 1 }));
    }
    const c = await db.admin.connect();
    try {
      for (const [ddl, want] of [
        [`REVOKE INSERT ON audit_log FROM ${ROLES.appB}`, "slot-privileges"],
        [`REVOKE UPDATE (epoch) ON authority_lease FROM ${ROLES.app}`, "slot-privileges"],
        [`GRANT SELECT ON players TO ${ROLES.appB}`, "slot-privileges"],
        [`GRANT CREATE ON SCHEMA public TO ${ROLES.appB}`, "slot-privileges"],
        [`GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.app}`, "slot-privileges"],
        [
          `REVOKE UPDATE (holder_login) ON authority_lease FROM ${ROLES.app}, ${ROLES.appB}`,
          "slot-privileges",
        ],
        [`GRANT SELECT ON rounds TO ${ROLES.appB} WITH GRANT OPTION`, "slot-privileges"],
        [`GRANT ${ROLES.app} TO ${ROLES.appB}`, "slot-roles"],
        [`ALTER ROLE ${ROLES.appB} INHERIT`, "slot-roles"],
        [`ALTER ROLE ${ROLES.appB} NOLOGIN`, "slot-roles"],
        [`ALTER FUNCTION append_only() OWNER TO ${ROLES.appB}`, "slot-roles"],
        [`ALTER ROLE ${ROLES.appB} RENAME TO aqd_t_renamed_slot`, "slot-inventory"],
      ] as const) {
        await c.query("BEGIN");
        try {
          await c.query(ddl);
          const got = await verifyAuthoritySlots(c).then(
            () => "ok",
            (e: unknown) => (e as { detail?: string }).detail ?? sqlState(e),
          );
          expect([ddl, got]).toEqual([ddl, want]);
        } finally {
          await c.query("ROLLBACK");
        }
      }
      await verifyAuthoritySlots(c); // all rolled back
    } finally {
      c.release();
    }
  }, 60_000);

  it("0011's self-check passes on the real catalog and refuses every changed variant (AQ011; rolled back)", async () => {
    const [pre, , check] = blocks() as [string, string, string];
    // As 0011 left the catalog: 0012 to 0014 extend the exact lists this check compares.
    const own = await freshDatabase({ migrate: false });
    await through(own, VERSION);
    const c = await own.pool({ max: 1 }).connect();
    const verdict = async (ddl: string, block: string) => {
      await c.query("BEGIN");
      try {
        await c.query(ddl);
        return await c.query(block).then(
          () => "ok",
          (e: unknown) => sqlState(e),
        );
      } finally {
        await c.query("ROLLBACK");
      }
    };
    try {
      expect(await verdict("SELECT 1", pre)).toBe("ok");
      expect(await verdict("SELECT 1", check)).toBe("ok");
      expect(await verdict(`ALTER ROLE ${ROLES.appB} RENAME TO aqd_t_renamed_slot`, pre)).toBe(
        "AQ010",
      );
      for (const ddl of [
        `REVOKE INSERT ON audit_log FROM ${ROLES.appB}`,
        `REVOKE UPDATE (holder_login) ON authority_lease FROM ${ROLES.app}`,
        `GRANT SELECT ON sessions TO ${ROLES.app}`,
        `GRANT ${ROLES.appB} TO ${ROLES.app}`,
        `GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_xact_lock(bigint) TO ${ROLES.appB}`,
        `GRANT UPDATE (holder_login) ON authority_lease TO ${ROLES.identity}`,
        "GRANT EXECUTE ON FUNCTION grant_holder_fence() TO PUBLIC",
        "GRANT SELECT ON rounds TO PUBLIC",
        "DROP TRIGGER ledger_transactions_grant_fence ON ledger_transactions",
        `DROP TRIGGER ledger_transactions_grant_fence ON ledger_transactions;
         CREATE TRIGGER ledger_transactions_grant_fence BEFORE INSERT ON ledger_transactions
           FOR EACH ROW WHEN (NEW.authority_epoch IS NULL) EXECUTE FUNCTION grant_holder_fence()`,
        "ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_epoch_by_kind",
        "ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_authority_epoch_check",
        "ALTER TABLE ledger_transactions ADD CHECK (authority_epoch < 5) NOT VALID",
        `ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_epoch_by_kind;
         ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_epoch_by_kind
           CHECK (kind = 'grant' OR authority_epoch IS NOT NULL) NOT VALID`,
        "ALTER TABLE audit_log DISABLE TRIGGER audit_log_db_login",
        "DROP TRIGGER authority_lease_transition ON authority_lease",
        "ALTER FUNCTION fence_epoch() SET search_path = public",
        "ALTER FUNCTION grant_holder_fence() SECURITY DEFINER",
        "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_holder_login_slot",
        "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key",
        "ALTER TABLE audit_log ALTER COLUMN db_login SET DEFAULT 'x'",
      ]) {
        expect([ddl, await verdict(ddl, check)]).toEqual([ddl, "AQ011"]);
      }
    } finally {
      c.release();
      await own.drop();
    }
  }, 60_000);
});

describePg("Holder-Binding upgrade 0010 → 0011 on PostgreSQL, with a held lease", () => {
  it("keeps the lease and audit rows; the unbound lease authorizes nobody; the next acquisition binds it", async () => {
    const db = await freshDatabase({ migrate: false });
    const keepers: LeaseKeeper[] = [];
    try {
      await through(db, BEFORE);
      const admin = db.pool({ max: 1 });
      const old = db.rolePool("app", { max: 1 });
      // A process from before 0011 holds the lease (its statements know no login).
      const legacy = acquisition("legacy", "").replace(" holder_login = ,", "");
      expect(
        await txCode(old, [
          legacy,
          `INSERT INTO audit_log (actor, write_epoch, action, subject)
           VALUES ('legacy', 1, 'authority.acquired', 'aquadive')`,
        ]),
      ).toBe("ok");
      const row = async () => (await admin.query(LEASE_ROW)).rows[0].l as object;
      const audit = async () =>
        (await admin.query("SELECT to_jsonb(a) - 'db_login' AS a FROM audit_log a ORDER BY id"))
          .rows;
      const [leaseBefore, auditBefore] = [await row(), await audit()];

      const { applied } = await migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS);
      expect(applied).toEqual([VERSION, ...NEXT]);
      expect(await row()).toEqual({ ...leaseBefore, holder_login: null });
      expect(await audit()).toEqual(auditBefore);
      const logins = "SELECT write_epoch::text AS e, db_login FROM audit_log ORDER BY id";
      expect((await admin.query(logins)).rows).toEqual([{ e: "1", db_login: null }]);

      // The old process: write, renewal, release and re-acquisition are all refused.
      const set = (s: string) => `UPDATE authority_lease SET ${s} WHERE game = 'aquadive'`;
      expect(await sqlCode(old, auditInsert(1n))).toBe("AQ001");
      expect(await sqlCode(old, set(`renewals = renewals + 1, ${HOUR}`))).toBe("AQ040");
      expect(await sqlCode(old, set("expires_at = '-infinity'"))).toBe("AQ040");
      expect(await sqlCode(old, legacy)).toBe("AQ040");

      // A new process takes it over after its observation period, as from any crashed holder.
      const p = processOf(db, "appB", "after-upgrade");
      keepers.push(p.keeper);
      const t0 = performance.now();
      expect(await p.keeper.acquire({ pollMs: 50 })).toBe(2n);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(FAST.ttlMs);
      expect(await row()).toMatchObject({ holder: "after-upgrade", holder_login: ROLES.appB });
      expect((await admin.query(logins)).rows).toEqual([
        { e: "1", db_login: null },
        { e: "2", db_login: ROLES.appB },
      ]);
      await p.keeper.release();
    } finally {
      for (const k of keepers) k.close();
      await db.drop();
    }
  }, 60_000);

  it("historical grants: unchanged and unattributed; they replay, conflict and reconcile next to new ones", async () => {
    const db = await freshDatabase({ migrate: false });
    try {
      await through(db, BEFORE);
      const admin = db.pool({ max: 2 });
      await admin.query("INSERT INTO ledger_currencies VALUES ($1, 2, true)", [TEST_CURRENCY]);
      const [historical, fresh] = (await addPlayers(admin, 2)) as [string, string];
      const digest = digestOf({
        kind: "grant",
        playerId: historical,
        currency: TEST_CURRENCY,
        amountMinor: 100n,
      });
      const account = (owner: string) =>
        `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}')`;
      const seq = "(SELECT max(seq) FROM ledger_transactions)";
      // What the store wrote before 0011: a grant without an epoch, without any lease.
      expect(
        await txCode(db.rolePool("app", { max: 1 }), [
          ...rawGrant(historical, null).map((s) => s.replace("repeat('0', 64)", `'${digest}'`)),
          `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
           VALUES (${seq}, 1, ${account("issuance")}, '${TEST_CURRENCY}', -100),
                  (${seq}, 2, ${account("player")}, '${TEST_CURRENCY}', 100)`,
          `UPDATE ledger_accounts SET balance_minor = 100, ledger_seq = ${seq}
            WHERE owner_kind = 'player'`,
        ]),
      ).toBe("ok");
      const before = await ledgerState(admin);

      expect(await through(db, VERSION)).toEqual([VERSION]);
      expect(await ledgerState(admin)).toEqual(before);

      const p = processOf(db, "appB", "unused");
      const e = await takeLease(admin, "after-upgrade", ROLES.appB);
      expect(await p.grant(historical, e)).toEqual(replayOf(null));
      expect(await p.grant(historical, e, 101n)).toEqual({
        status: "conflict",
        key: grantKey(historical),
      });
      expect(await ledgerState(admin)).toEqual(before);
      // Append-only still holds: nobody can attribute it afterwards.
      const attribute = "UPDATE ledger_transactions SET authority_epoch = 1";
      expect(await sqlCode(admin, attribute)).toBe("AQ002");
      expect(await p.grant(fresh, e)).toEqual(OK);
      const epochs = await admin.query(
        "SELECT authority_epoch::text AS e FROM ledger_transactions ORDER BY seq",
      );
      expect(epochs.rows).toEqual([{ e: null }, { e: e.toString() }]);
      expect(reconcile(await p.store.snapshot()).findings).toEqual([]);
      // The reader needs the whole inventory; 0012 to 0014 rewrite no transaction.
      const { applied } = await migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS);
      expect(applied).toEqual(NEXT);
      const report = await new LedgerReconciler(db.rolePool("auditor", { max: 1 })).run();
      expect([report.status, report.discrepancies]).toEqual(["consistent", []]);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("fails closed and applies nothing on an asymmetric, linked or unexpected configuration", async () => {
    const db = await freshDatabase({ migrate: false });
    try {
      await through(db, BEFORE);
      const admin = db.pool({ max: 1 });
      const columns = `SELECT count(*)::int AS n FROM pg_attribute
                        WHERE attname IN ('holder_login', 'db_login') AND NOT attisdropped
                          AND attrelid IN ('authority_lease'::regclass, 'audit_log'::regclass)`;
      const GRANT_CHECK = "CHECK ((kind = 'grant') = (authority_epoch IS NULL))";
      const DROP_GRANT_CHECK = `DO $do$ BEGIN
        EXECUTE (SELECT format('ALTER TABLE ledger_transactions DROP CONSTRAINT %I', conname)
                   FROM pg_constraint
                  WHERE conrelid = 'ledger_transactions'::regclass AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%= (authority_epoch IS NULL)%');
      END $do$`;
      const attempt = () =>
        migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS).then(
          () => "ok",
          (e: unknown) => sqlState(e) ?? "no-sqlstate",
        );
      for (const [change, undo, want] of [
        [
          `REVOKE CONNECT ON DATABASE ${db.name} FROM ${ROLES.appB}`,
          `GRANT CONNECT ON DATABASE ${db.name} TO ${ROLES.appB}`,
          "AQ010",
        ],
        [
          `GRANT SELECT ON players TO ${ROLES.app}`,
          `REVOKE SELECT ON players FROM ${ROLES.app}`,
          "AQ011",
        ],
        [
          `GRANT CREATE ON SCHEMA public TO ${ROLES.appB}`,
          `REVOKE CREATE ON SCHEMA public FROM ${ROLES.appB}`,
          "AQ011",
        ],
        // 0006's grant CHECK: twice, beside an unknown one on its column, not validated, or missing.
        [
          `ALTER TABLE ledger_transactions ADD CONSTRAINT twin ${GRANT_CHECK}`,
          "ALTER TABLE ledger_transactions DROP CONSTRAINT twin",
          "AQ010",
        ],
        [
          "ALTER TABLE ledger_transactions ADD CONSTRAINT foreign_check CHECK (authority_epoch < 100)",
          "ALTER TABLE ledger_transactions DROP CONSTRAINT foreign_check",
          "AQ010",
        ],
        [
          `${DROP_GRANT_CHECK}; ALTER TABLE ledger_transactions ADD CONSTRAINT lax ${GRANT_CHECK} NOT VALID`,
          `ALTER TABLE ledger_transactions DROP CONSTRAINT lax;
           ALTER TABLE ledger_transactions ADD ${GRANT_CHECK}`,
          "AQ010",
        ],
        [DROP_GRANT_CHECK, `ALTER TABLE ledger_transactions ADD ${GRANT_CHECK}`, "AQ010"],
      ] as const) {
        await admin.query(change);
        expect([change, await attempt()]).toEqual([change, want]);
        expect((await admin.query(columns)).rows).toEqual([{ n: 0 }]);
        await admin.query(undo);
      }
      expect(await attempt()).toBe("ok");
      expect((await admin.query(columns)).rows).toEqual([{ n: 2 }]);
    } finally {
      await db.drop();
    }
  }, 60_000);
});

describePgExclusive(
  "Holder-Binding credential rotation (cluster-wide passwords: run alone)",
  () => {
    it("rotating one slot's password ends its old credential for new sessions only, and leaves the other slot alone", async () => {
      const db = await freshDatabase();
      const admin = new Client({ connectionString: PG_URL });
      await admin.connect();
      const current = Object.fromEntries(
        (Object.keys(ROLES) as RoleKey[]).map((k) => [k, rolePassword(k)]),
      ) as Record<RoleKey, string>;
      const login = async (role: RoleKey, password: string) => {
        const u = new URL(db.roleUrl(role));
        u.password = encodeURIComponent(password);
        const c = new Client({ connectionString: u.toString() });
        c.on("error", () => undefined);
        return c
          .connect()
          .then(
            () => "ok",
            (e: unknown) => sqlState(e) ?? "no-sqlstate",
          )
          .finally(() => c.end().catch(() => undefined));
      };
      try {
        // Needs password authentication (not `trust`): a wrong password must fail first.
        expect(await login("app", "wrong-password-0123456789")).toBe("28P01");
        const open = db.rolePool("app", { max: 1 });
        await takeLease(open, "rotate");
        const rotated = createHash("sha256").update(randomBytes(32)).digest("base64url");
        await bootstrapRoles(admin, { ...current, app: rotated });
        expect(await login("app", current.app)).toBe("28P01");
        expect(await login("app", rotated)).toBe("ok");
        expect(await login("appB", current.appB)).toBe("ok");
        // Open sessions keep running until their process restarts; the lease stays bound to the slot.
        expect(await sqlCode(open, auditInsert(1n))).toBe("ok");
        // One password for both slots is refused; nothing changes.
        await expect(
          bootstrapRoles(admin, { ...current, app: rotated, appB: rotated }),
        ).rejects.toMatchObject({ code: "invalid-password" });
        expect(await login("appB", current.appB)).toBe("ok");
      } finally {
        await bootstrapRoles(admin, current);
        await admin.end();
        await db.drop();
      }
    }, 60_000);
  },
);
