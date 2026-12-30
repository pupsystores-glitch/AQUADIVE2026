// P8-9c-1: LedgerReconciler control flow WITHOUT PostgreSQL. A scripted fake connection answers the
// reader's statements (with real keyset paging over an in-memory row set), so these tests prove the
// reader's own decisions: statement order, ROLLBACK and never COMMIT, verification of isolation and
// read-only state, the auditor role check (P8-9 D-5), the schema gate, counts and caps before any row is loaded, page bounds and key
// order, error classification, deadline, disposal of doubtful connections, and that the pure
// computation runs only after the connection was released. They are NOT database evidence: the
// database's behaviour is proven only by pg-reconciler.test.ts on a real PostgreSQL.
import { describe, expect, it } from "vitest";
import { digestOf, grantKey } from "../../src/ledger/keys";
import { grantEntries } from "../../src/ledger/posting";
import {
  AUDITOR_ROLE,
  capsOf,
  classifyReadError,
  EXPECTED_MIGRATIONS,
  LedgerReconciler,
  RECONCILER_LIMITS,
  RECONCILER_STATEMENTS,
  reconcilerLimits,
  roleVerified,
  type ReconcilerClient,
  type ReconcilerOptions,
  type ReconcilerPool,
  type ReconcilerQueryResult,
} from "../../src/persistence/ledger-reconciler";
import { ROLES } from "../../src/persistence/roles";

type Row = Record<string, unknown>;
const pgError = (code?: string) =>
  Object.assign(new Error("fake"), code === undefined ? {} : { code });

const LABELS: Record<string, string> = {};
for (const [i, name] of [
  "begin",
  "settings",
  "verify",
  "role",
  "schema",
  "counts",
  "currencies",
  "accounts",
  "transactions",
  "entries",
  "rounds",
  "lease",
  "unknown-players",
  "rollback",
].entries()) {
  LABELS[RECONCILER_STATEMENTS[i]!] = name;
}
const label = (sql: string) => LABELS[sql] ?? `other:${sql.slice(0, 30)}`;

const P = (n: number) => `0190a0b0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

/** A consistent ledger of `n` grants (one per player) as raw rows. */
function ledger(n: number) {
  const accounts: Row[] = ["house", "escrow", "issuance"].map((owner, i) => ({
    id: `${i + 1}`,
    owner_kind: owner,
    player_id: null,
    currency: "AQC",
    balance_minor: null,
    ledger_seq: null,
  }));
  const transactions: Row[] = [];
  const entries: Row[] = [];
  for (let i = 1; i <= n; i += 1) {
    const playerId = P(i);
    const seq = `${i}`;
    accounts.push({
      id: `${100 + i}`,
      owner_kind: "player",
      player_id: playerId,
      currency: "AQC",
      balance_minor: "500",
      ledger_seq: seq,
    });
    const command = { kind: "grant" as const, playerId, currency: "AQC", amountMinor: 500n };
    transactions.push({
      seq,
      key: grantKey(playerId),
      digest: digestOf(command),
      kind: "grant",
      player_id: playerId,
      currency: "AQC",
      bet_id: null,
      round_number: null,
      // Mixed: every other grant is a historical one, from before migration 0011.
      authority_epoch: i % 2 === 0 ? "1" : null,
      amount_minor: "500",
      stake_minor: null,
      entry_count: "2",
      created_us: `${1_800_000_000_000_000n + BigInt(i)}`,
    });
    grantEntries(playerId, "AQC", 500n).forEach((e, leg) =>
      entries.push({
        tx_seq: seq,
        leg: `${leg + 1}`,
        account_id: e.account.owner === "player" ? `${100 + i}` : "3",
        currency: "AQC",
        amount_minor: e.amountMinor.toString(),
      }),
    );
  }
  return {
    currencies: [{ code: "AQC", minor_exponent: "2", is_play_money: true }] as Row[],
    accounts,
    transactions,
    entries,
    rounds: [] as Row[],
  };
}

/** The role check's row for a correctly provisioned aquadive_auditor (migration 0009). */
const AUDITOR_ROW: Readonly<Row> = Object.freeze({
  session_role: "aquadive_auditor",
  current_role: "aquadive_auditor",
  elevated: false,
  inherits: false,
  memberships: "0",
  owned: "0",
  owned_relations: "0",
  database_create: false,
  schema_create: "0",
  relation_grants: "0",
  column_grants: "0",
  functions: "0",
});

type Reply = Row[] | Error | undefined;
class FakeClient implements ReconcilerClient {
  readonly log: string[] = [];
  readonly values: unknown[][] = [];
  released: boolean | undefined = undefined;
  releaseCount = 0;
  listeners: ((e: Error) => void)[] = [];
  settings: string[] = [];
  /** Per label: replace the reply (rows) or fail (Error); undefined = default. */
  readonly override: Record<string, (values: unknown[], call: number) => Reply> = {};
  private calls: Record<string, number> = {};

  constructor(readonly data = ledger(3)) {}

  async query(text: string, values: unknown[] = []): Promise<ReconcilerQueryResult> {
    await Promise.resolve();
    const name = label(text);
    this.log.push(name);
    this.values.push(values);
    const call = (this.calls[name] = (this.calls[name] ?? 0) + 1);
    const o = this.override[name]?.(values, call);
    if (o instanceof Error) throw o;
    if (o !== undefined) return { rows: o };
    return { rows: this.defaultRows(name, values) };
  }

  private page(rows: Row[], key: (r: Row) => bigint[] | string, after: unknown[], limit: unknown) {
    const cmp = (a: bigint[] | string, b: bigint[] | string) => {
      if (typeof a === "string") return a < (b as string) ? -1 : a > (b as string) ? 1 : 0;
      for (let i = 0; i < a.length; i += 1) {
        if (a[i]! !== (b as bigint[])[i]!) return a[i]! < (b as bigint[])[i]! ? -1 : 1;
      }
      return 0;
    };
    const from =
      after[0] === null
        ? null
        : typeof after[0] === "string" && !/^-?[0-9]+$/.test(after[0])
          ? after[0]
          : after.map((v) => BigInt(v as string));
    return [...rows]
      .sort((a, b) => cmp(key(a), key(b)))
      .filter((r) => from === null || cmp(key(r), from) > 0)
      .slice(0, limit as number);
  }

  private defaultRows(name: string, v: unknown[]): Row[] {
    const d = this.data;
    const big = (x: unknown) => BigInt(x as string);
    switch (name) {
      case "settings":
        this.settings = v as string[];
        return [{ statement_timeout: v[0], lock_timeout: v[1], idle_timeout: v[2] }];
      case "verify":
        return [
          {
            isolation: "repeatable read",
            read_only: "on",
            statement_timeout: this.settings[0],
            lock_timeout: this.settings[1],
            role: AUDITOR_ROLE,
            pid: "4242",
            no_xid: true,
          },
        ];
      case "role":
        return [{ ...AUDITOR_ROW }];
      case "schema":
        return Object.entries(EXPECTED_MIGRATIONS).map(([version, sha256]) => ({
          version,
          sha256,
        }));
      case "counts":
        return [
          {
            currencies: `${d.currencies.length}`,
            accounts: `${d.accounts.length}`,
            transactions: `${d.transactions.length}`,
            entries: `${d.entries.length}`,
            rounds: `${new Set(d.transactions.map((t) => t.round_number).filter((r) => r !== null)).size}`,
            leases: "1",
          },
        ];
      case "currencies":
        return this.page(d.currencies, (r) => r.code as string, v.slice(0, 1), v[1]);
      case "accounts":
        return this.page(d.accounts, (r) => [big(r.id)], v.slice(0, 1), v[1]);
      case "transactions":
        return this.page(d.transactions, (r) => [big(r.seq)], v.slice(0, 1), v[1]);
      case "entries":
        return this.page(d.entries, (r) => [big(r.tx_seq), big(r.account_id)], v.slice(0, 2), v[2]);
      case "rounds":
        return d.rounds.filter((r) => (v[0] as string[]).includes(r.round_number as string));
      case "lease":
        return [{ epoch: "1" }];
      case "unknown-players":
        return [{ accounts: "0", transactions: "0", samples: [] }];
      default:
        return [];
    }
  }

  release(destroy?: boolean): void {
    this.released = destroy === true;
    this.releaseCount += 1;
  }
  on(_event: "error", listener: (e: Error) => void) {
    this.listeners.push(listener);
    return this;
  }
  off(_event: "error", listener: (e: Error) => void) {
    this.listeners = this.listeners.filter((l) => l !== listener);
    return this;
  }
}

const poolOf = (client: FakeClient): ReconcilerPool => ({ connect: async () => client });
const reconcile = (client: FakeClient, options: ReconcilerOptions = {}) =>
  new LedgerReconciler(poolOf(client), options).run();
const DATA_PAGES = ["currencies", "accounts", "transactions", "entries", "rounds"];

describe("statements and their bounds", () => {
  it("every statement is BEGIN … READ ONLY, a bounded SELECT, or ROLLBACK; none locks or writes", () => {
    expect(RECONCILER_STATEMENTS[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(RECONCILER_STATEMENTS.at(-1)).toBe("ROLLBACK");
    for (const sql of RECONCILER_STATEMENTS.slice(1, -1)) {
      expect(sql, sql).toMatch(/^SELECT\b/);
      expect(sql, sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|COMMIT|LOCK\s+TABLE|FOR\s+(UPDATE|SHARE|NO KEY|KEY)|nextval|setval|pg_advisory)/i,
      );
    }
    for (const name of ["currencies", "accounts", "transactions", "entries"]) {
      const sql = RECONCILER_STATEMENTS.find((s) => LABELS[s] === name)!;
      expect(sql).toMatch(/ORDER BY [^\n]+ LIMIT \$\d+::integer$/);
    }
    expect(RECONCILER_STATEMENTS.find((s) => LABELS[s] === "schema")).toMatch(/LIMIT 64$/);
    expect(RECONCILER_STATEMENTS.find((s) => LABELS[s] === "lease")).toMatch(/LIMIT 2$/);
    expect(RECONCILER_STATEMENTS.find((s) => LABELS[s] === "rounds")).toMatch(
      /= ANY\(\$1::bigint\[\]\)/,
    );
  });

  it("a consistent run: verified transaction, schema, counts, keyset pages, final check, ROLLBACK", async () => {
    const c = new FakeClient(ledger(5));
    const r = await reconcile(c, { limits: { pageSize: 2 } });
    expect(r.status).toBe("consistent");
    expect(r.reason).toBeNull();
    expect(r.discrepancies).toEqual([]);
    expect(r.counted).toEqual({
      currencies: 1n,
      accounts: 8n,
      transactions: 5n,
      entries: 10n,
      rounds: 0n,
      leases: 1n,
    });
    expect(r.totals).toMatchObject({ transactions: 5, entries: 10, accounts: 8 });
    expect(c.log).toEqual([
      "begin",
      "settings",
      "verify",
      "role",
      "schema",
      "counts",
      "currencies",
      "accounts",
      "accounts",
      "accounts",
      "accounts",
      "accounts", // 8 rows: four full pages, then an empty one ends the keyset
      "transactions",
      "transactions",
      "transactions",
      "entries",
      "entries",
      "entries",
      "entries",
      "entries",
      "entries",
      "lease",
      "unknown-players",
      "verify",
      "rollback",
    ]);
    expect(c.log).not.toContain("commit");
    expect(c.released).toBe(false);
    expect(c.releaseCount).toBe(1);
    expect(r.evidence).toMatchObject({
      isolation: "repeatable read",
      readOnly: true,
      role: "aquadive_auditor",
      roleVerified: true,
      backendPid: "4242",
      noTransactionId: true,
      rolledBack: true,
      statements: c.log.length,
      pages: 15,
    });
    // Every page asks for exactly pageSize rows.
    c.log.forEach((name, i) => {
      if (["currencies", "accounts", "transactions", "entries"].includes(name)) {
        expect(c.values[i]!.at(-1)).toBe(2);
      }
    });
    // The settings are the limits, LOCAL to the transaction.
    expect(c.values[1]).toEqual(["5000", "1000", "5000"]);
  });

  it("the referenced rounds are read by id in chunks of at most pageSize", async () => {
    const data = ledger(1);
    const base = data.transactions[0]!;
    for (let i = 0; i < 5; i += 1) {
      data.transactions.push({ ...base, seq: `${50 + i}`, round_number: `${10 + i}` });
      data.rounds.push({ round_number: `${10 + i}`, authority_epoch: "1" });
    }
    const c = new FakeClient(data);
    const r = await reconcile(c, { limits: { pageSize: 2 } });
    expect(r.counted?.rounds).toBe(5n);
    const chunks = c.log.flatMap((n, i) => (n === "rounds" ? [c.values[i]![0] as string[]] : []));
    expect(chunks.map((x) => x.length)).toEqual([2, 2, 1]);
    expect(chunks.flat().sort()).toEqual(["10", "11", "12", "13", "14"]);
    // The corrupt grants are found, but the read itself was complete.
    expect(r.status).toBe("discrepancies");
  });

  it("the pure computation runs only after ROLLBACK and release", async () => {
    const c = new FakeClient(ledger(2));
    let readEarly = false;
    for (const t of c.data.transactions) {
      const digest = t.digest;
      // The reader never reads `digest`; only reconcileDataset() does.
      Object.defineProperty(t, "digest", {
        get() {
          if (c.releaseCount === 0) readEarly = true;
          return digest;
        },
      });
    }
    const r = await reconcile(c);
    expect(r.status).toBe("consistent");
    expect(readEarly).toBe(false);
  });

  it("discrepancies found in a complete read are reported with codes only", async () => {
    const c = new FakeClient(ledger(3));
    c.data.accounts.find((a) => a.owner_kind === "player")!.balance_minor = "499";
    const r = await reconcile(c);
    expect(r.status).toBe("discrepancies");
    expect(r.discrepancies).toEqual([
      { code: "player-balance-mismatch", currency: "AQC", count: 1n, samples: [] },
    ]);
  });

  it("the test hook sees every page, in order, with the backend pid", async () => {
    const c = new FakeClient(ledger(1));
    const events: string[] = [];
    await reconcile(c, { onPage: (e) => void events.push(`${e.table}:${e.page}:${e.backendPid}`) });
    expect(events).toEqual([
      "currencies:1:4242",
      "accounts:2:4242",
      "transactions:3:4242",
      "entries:4:4242",
    ]);
  });
});

// FIX1 regression (PostgreSQL run c1-q1). In PostgreSQL an unqualified ORDER BY name that is also
// an output column name sorts that OUTPUT column; with `id::text AS id` that is text order
// ("10" < "9"), while the keyset WHERE (which cannot see output aliases) compares the bigint source
// column. The model below applies exactly that rule to the statement text it is given, so it is a
// model of name resolution, NOT database evidence (that is pg-reconciler.test.ts).
const stmt = (name: string) => RECONCILER_STATEMENTS.find((s) => LABELS[s] === name)!;
const KEYSET = ["currencies", "accounts", "transactions", "entries"] as const;

interface OrderTerm {
  readonly column: string;
  /** "source": the table's own column; "text-alias": a `::text AS column` output column. */
  readonly sorts: "source" | "text-alias";
  readonly qualified: boolean;
}
/** The table; the FROM inside `extract(epoch FROM …)` names none. */
const fromTable = (sql: string) => /(?<!\(epoch )\bFROM (\w+)/.exec(sql)![1]!;
const termsOf = (sql: string, list: string): OrderTerm[] =>
  list.split(",").map((raw) => {
    const t = raw.trim().replace(/ COLLATE "C"$/, "");
    const q = /^(\w+)\.(\w+)$/.exec(t);
    if (q !== null) {
      expect(q[1], sql).toBe(fromTable(sql));
      return { column: q[2]!, sorts: "source", qualified: true };
    }
    expect(t, sql).toMatch(/^\w+$/);
    const alias = new RegExp(`::text AS ${t}\\b`).test(sql);
    return { column: t, sorts: alias ? "text-alias" : "source", qualified: false };
  });
const orderTermsOf = (sql: string) => termsOf(sql, /\bORDER BY (.+?)(?: LIMIT |$)/s.exec(sql)![1]!);
const keysetTermsOf = (sql: string) =>
  termsOf(sql, /\bOR\s+\(?([^()]+?)\)? > \(?\$1::/s.exec(sql)![1]!);

/** Answers a keyset statement as PostgreSQL would resolve the ORDER BY of `sql`. */
function pgPage(sql: string, rows: Row[], values: unknown[]): Row[] {
  const order = orderTermsOf(sql);
  const n = order.length;
  const after = values.slice(0, n);
  const limit = values[n] as number;
  const big = (r: Row, c: string) => BigInt(r[c] as string);
  const where = keysetTermsOf(sql).map((t) => t.column);
  const cmpSource = (r: Row) => {
    for (let i = 0; i < n; i += 1) {
      const a = big(r, where[i]!);
      const b = BigInt(after[i] as string);
      if (a !== b) return a > b ? 1 : -1;
    }
    return 0;
  };
  const cmpOrder = (x: Row, y: Row) => {
    for (const t of order) {
      if (t.sorts === "text-alias") {
        const a = x[t.column] as string;
        const b = y[t.column] as string;
        if (a !== b) return a < b ? -1 : 1;
      } else {
        const a = big(x, t.column);
        const b = big(y, t.column);
        if (a !== b) return a < b ? -1 : 1;
      }
    }
    return 0;
  };
  return rows
    .filter((r) => after[0] === null || cmpSource(r) > 0)
    .sort(cmpOrder)
    .slice(0, limit);
}

/** A fake whose numeric keyset statements are answered by pgPage() for the given statement text. */
function pgOrderedClient(data: ReturnType<typeof ledger>, sqlOf: (name: string) => string) {
  const c = new FakeClient(data);
  c.override.accounts = (v) => pgPage(sqlOf("accounts"), c.data.accounts, v);
  c.override.transactions = (v) => pgPage(sqlOf("transactions"), c.data.transactions, v);
  c.override.entries = (v) => pgPage(sqlOf("entries"), c.data.entries, v);
  return c;
}
const keysetArgs = (c: FakeClient, name: string) =>
  c.log.flatMap((n, i) => (n === name ? [c.values[i]!.slice(0, -1)] : []));

// The c1-q1 statement shapes (before FIX1), kept only to prove the model detects text order.
const C1_Q1: Record<string, string> = {
  accounts: `SELECT id::text AS id, owner_kind FROM ledger_accounts
 WHERE $1::bigint IS NULL OR id > $1::bigint ORDER BY id LIMIT $2::integer`,
  transactions: `SELECT seq::text AS seq, kind FROM ledger_transactions
 WHERE $1::bigint IS NULL OR seq > $1::bigint ORDER BY seq LIMIT $2::integer`,
  entries: `SELECT tx_seq::text AS tx_seq, account_id::text AS account_id FROM ledger_entries
 WHERE $1::bigint IS NULL OR (tx_seq, account_id) > ($1::bigint, $2::bigint)
 ORDER BY tx_seq, account_id LIMIT $3::integer`,
};

describe("FIX1: numeric keyset order (fake connection, NOT PostgreSQL evidence)", () => {
  it("every keyset statement orders and pages by the same table-qualified source columns", () => {
    for (const name of KEYSET) {
      const sql = stmt(name);
      const order = orderTermsOf(sql);
      const keyset = keysetTermsOf(sql);
      expect(order, sql).toEqual(keyset);
      for (const t of order)
        expect(t, `${name}.${t.column}`).toMatchObject({ qualified: true, sorts: "source" });
    }
    expect(orderTermsOf(stmt("accounts")).map((t) => t.column)).toEqual(["id"]);
    expect(orderTermsOf(stmt("transactions")).map((t) => t.column)).toEqual(["seq"]);
    expect(orderTermsOf(stmt("entries")).map((t) => t.column)).toEqual(["tx_seq", "account_id"]);
    expect(orderTermsOf(stmt("rounds"))).toEqual([
      { column: "round_number", sorts: "source", qualified: true },
    ]);
    // The output aliases (bigint decoded as text) are unchanged.
    for (const [name, alias] of [
      ["accounts", "id::text AS id"],
      ["transactions", "seq::text AS seq"],
      ["entries", "tx_seq::text AS tx_seq"],
      ["entries", "account_id::text AS account_id"],
      ["rounds", "round_number::text AS round_number"],
    ] as const) {
      expect(stmt(name)).toContain(alias);
    }
    // No numeric key is cast to text in the predicate or the ordering.
    for (const name of ["accounts", "transactions", "entries", "rounds"]) {
      const sql = stmt(name);
      expect(/\bORDER BY (.+?)(?: LIMIT |$)/s.exec(sql)![1], sql).not.toContain("::text");
      expect(/\bWHERE (.+?) ORDER BY/s.exec(sql)![1], sql).not.toContain("::text");
    }
  });

  it("the model resolves a bare aliased ORDER BY name to the text output column (the c1-q1 shape)", () => {
    expect(orderTermsOf(C1_Q1.accounts!)).toEqual([
      { column: "id", sorts: "text-alias", qualified: false },
    ]);
    expect(orderTermsOf(C1_Q1.entries!).map((t) => t.sorts)).toEqual(["text-alias", "text-alias"]);
    const rows = ["8", "9", "10", "11", "100"].map((id) => ({ id }));
    expect(pgPage(C1_Q1.accounts!, rows, [null, 10]).map((r) => r.id)).toEqual([
      "10",
      "100",
      "11",
      "8",
      "9",
    ]);
    expect(pgPage(stmt("accounts"), rows, [null, 10]).map((r) => r.id)).toEqual([
      "8",
      "9",
      "10",
      "11",
      "100",
    ]);
    expect(pgPage(stmt("accounts"), rows, ["9", 2]).map((r) => r.id)).toEqual(["10", "11"]);
  });

  it("12 grants page numerically across 9 → 10 → 11 and every page boundary; consistent", async () => {
    const c = pgOrderedClient(ledger(12), stmt);
    const r = await reconcile(c, { limits: { pageSize: 3 } });
    expect(r).toMatchObject({ status: "consistent", reason: null });
    expect(r.counted).toMatchObject({ accounts: 15n, transactions: 12n, entries: 24n });
    // Boundaries 3 | 4, 6 | 7, 9 | 10, then 10 → 11 → 12 inside one page, then an empty page.
    expect(keysetArgs(c, "transactions")).toEqual([[null], ["3"], ["6"], ["9"], ["12"]]);
    // System ids 1–3, then player ids 101–112 (a "101" < "3" text order would reverse them).
    expect(keysetArgs(c, "accounts")).toEqual([[null], ["3"], ["103"], ["106"], ["109"], ["112"]]);
    // Composite (tx_seq, account_id): issuance 3 sorts before player 10x within a transaction.
    const expected = c.data.entries
      .map((e) => [BigInt(e.tx_seq as string), BigInt(e.account_id as string)] as const)
      .sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : 1));
    const boundaries = [
      [null, null],
      ...expected.filter((_, i) => i % 3 === 2).map((k) => k.map(String)),
    ];
    expect(keysetArgs(c, "entries")).toEqual(boundaries);
    // A page ends at (9, 109); the next starts (10, 3), (10, 110), (11, 3).
    expect(keysetArgs(c, "entries")).toContainEqual(["9", "109"]);
    expect(keysetArgs(c, "entries")).toContainEqual(["11", "3"]);
    expect(keysetArgs(c, "entries")).toHaveLength(9);
  });

  for (const pageSize of [1, 2, 4, 5, 500]) {
    it(`page size ${pageSize}: the same 12-grant ledger is complete and consistent`, async () => {
      const c = pgOrderedClient(ledger(12), stmt);
      const r = await reconcile(c, { limits: { pageSize } });
      expect(r).toMatchObject({ status: "consistent", reason: null });
      expect(r.totals).toMatchObject({ transactions: 12, entries: 24, accounts: 15 });
    });
  }

  for (const table of ["accounts", "transactions", "entries"] as const) {
    it(`text order of ${table} (the c1-q1 statement) fails closed: incomplete (page-order), never consistent`, async () => {
      const c = pgOrderedClient(ledger(12), (name) => (name === table ? C1_Q1[name]! : stmt(name)));
      const r = await reconcile(c, { limits: { pageSize: 500 } });
      expect(r).toMatchObject({ status: "incomplete", reason: "page-order", totals: null });
      expect(r.discrepancies).toEqual([]);
      expect(c.log.at(-1)).toBe("rollback");
    });
  }
});

describe("verification of the transaction", () => {
  for (const [what, patch] of [
    ["isolation read committed", { isolation: "read committed" }],
    ["serializable", { isolation: "serializable" }],
    ["not read-only", { read_only: "off" }],
    ["statement timeout not applied", { statement_timeout: "0" }],
    ["lock timeout not applied", { lock_timeout: "2000" }],
    ["a transaction id already assigned", { no_xid: false }],
    ["no row", null],
  ] as const) {
    it(`${what} → incomplete (isolation-unverified); nothing loaded; ROLLBACK; connection kept`, async () => {
      const c = new FakeClient();
      c.override.verify = () => {
        if (patch === null) return [];
        const base: Row = {
          isolation: "repeatable read",
          read_only: "on",
          statement_timeout: "5000",
          lock_timeout: "1000",
          role: "x",
          pid: "1",
          no_xid: true,
        };
        return [Object.assign(base, patch)];
      };
      const r = await reconcile(c);
      expect(r).toMatchObject({ status: "incomplete", reason: "isolation-unverified" });
      expect(r.discrepancies).toEqual([]);
      expect(c.log).toEqual(["begin", "settings", "verify", "rollback"]);
      expect(r.evidence.roleVerified).toBeNull();
      expect(c.released).toBe(false);
    });
  }

  it("a write detected at the end (a transaction id was assigned) → incomplete (write-detected)", async () => {
    const c = new FakeClient();
    c.override.verify = (_v, call) =>
      call === 1 ? undefined : [{ isolation: "repeatable read", read_only: "on", no_xid: false }];
    const r = await reconcile(c);
    expect(r).toMatchObject({ status: "incomplete", reason: "write-detected", totals: null });
    expect(r.evidence.noTransactionId).toBe(false);
    expect(c.log.at(-1)).toBe("rollback");
  });
});

describe("auditor role verification (P8-9 D-5; fake rows, NOT PostgreSQL evidence)", () => {
  it("the role statement reads only the catalog: one SELECT, no write, lock or role switch", () => {
    const sql = RECONCILER_STATEMENTS.find((s) => LABELS[s] === "role")!;
    expect(RECONCILER_STATEMENTS.indexOf(sql)).toBe(
      RECONCILER_STATEMENTS.findIndex((s) => LABELS[s] === "verify") + 1,
    );
    expect(sql).toMatch(
      /^SELECT session_user::text AS session_role, current_user::text AS current_role,/,
    );
    expect(sql).toMatch(/FROM pg_roles r WHERE r\.rolname = current_user$/);
    for (const covered of [
      /r\.rolsuper OR r\.rolcreaterole OR r\.rolcreatedb OR r\.rolreplication OR r\.rolbypassrls AS elevated/,
      /r\.rolinherit AS inherits/,
      /WHERE m\.member = r\.oid OR m\.roleid = r\.oid\)::text AS memberships/,
      /d\.refobjid = r\.oid AND d\.deptype = 'o'\)::text AS owned/,
      /has_database_privilege\(current_database\(\), 'TEMPORARY'\) AS database_create/,
      /has_schema_privilege\(n\.oid, 'CREATE'\)/,
      /aclexplode\(c\.relacl\) a[\s\S]+a\.grantee IN \(r\.oid, 0::oid\) AND a\.privilege_type <> 'SELECT'\)::text\s+AS relation_grants/,
      /aclexplode\(t\.attacl\) a[\s\S]+a\.grantee IN \(r\.oid, 0::oid\) AND a\.privilege_type <> 'SELECT'\)::text\s+AS column_grants/,
      /has_function_privilege\(p\.oid, 'EXECUTE'\)\)::text AS functions/,
    ]) {
      expect(sql).toMatch(covered);
    }
    expect(sql).not.toMatch(/\bSET\s+ROLE\b|\bRESET\b|set_config/i);
  });

  it("the accepted role is migration 0009's auditor, nothing else", () => {
    expect(AUDITOR_ROLE).toBe(ROLES.auditor);
    expect(AUDITOR_ROLE).toBe("aquadive_auditor");
    expect(roleVerified({ ...AUDITOR_ROW })).toBe(true);
    expect(roleVerified(undefined)).toBe(false);
    expect(roleVerified({})).toBe(false);
  });

  const cases: [string, Row | null][] = [
    ["the runtime role aquadive_app", { session_role: ROLES.app, current_role: ROLES.app }],
    ["the other Authority slot", { session_role: ROLES.appB, current_role: ROLES.appB }],
    ["aquadive_reader", { session_role: ROLES.reader, current_role: ROLES.reader }],
    [
      "the migrator (schema owner)",
      {
        session_role: ROLES.migrator,
        current_role: ROLES.migrator,
        owned: "40",
        owned_relations: "40",
      },
    ],
    ["aquadive_identity", { session_role: ROLES.identity, current_role: ROLES.identity }],
    ["a superuser", { session_role: "postgres", current_role: "postgres", elevated: true }],
    ["a superuser that SET ROLE to the auditor", { session_role: "postgres" }],
    ["the auditor that SET ROLE to another role", { current_role: ROLES.reader }],
    ["an elevated attribute (CREATEROLE …)", { elevated: true }],
    ["INHERIT", { inherits: true }],
    ["a membership (either direction: a SET ROLE path)", { memberships: "1" }],
    ["an owned object elsewhere in the cluster", { owned: "1" }],
    ["an owned relation here", { owned_relations: "1" }],
    ["CREATE or TEMPORARY on the database", { database_create: true }],
    ["CREATE on a schema", { schema_create: "1" }],
    [
      "a non-SELECT table grant (write, TRUNCATE, REFERENCES, TRIGGER; lease or posting)",
      { relation_grants: "1" },
    ],
    ["a column write grant (e.g. UPDATE (epoch) on the lease)", { column_grants: "1" }],
    ["EXECUTE on a function", { functions: "1" }],
    ["a count as a number, not text", { memberships: 0 }],
    ["a flag as text, not boolean", { elevated: "false" }],
    ["a missing column", { functions: undefined }],
    ["no row", null],
  ];
  for (const [what, patch] of cases) {
    it(`${what} → incomplete (role-unverified) before any read; nothing partial; ROLLBACK; kept`, async () => {
      const c = new FakeClient(ledger(3));
      c.override.role = () => (patch === null ? [] : [{ ...AUDITOR_ROW, ...patch }]);
      const r = await reconcile(c);
      expect(r).toMatchObject({
        status: "incomplete",
        reason: "role-unverified",
        sqlState: null,
        counted: null,
        totals: null,
      });
      expect(r.discrepancies).toEqual([]);
      expect(r.evidence.roleVerified).toBe(false);
      expect(c.log).toEqual(["begin", "settings", "verify", "role", "rollback"]);
      expect(c.log.some((n) => DATA_PAGES.includes(n) || n === "counts" || n === "schema")).toBe(
        false,
      );
      expect(c.released).toBe(false);
    });
  }

  it("two role rows → incomplete (role-unverified)", async () => {
    const c = new FakeClient();
    c.override.role = () => [{ ...AUDITOR_ROW }, { ...AUDITOR_ROW }];
    expect(await reconcile(c)).toMatchObject({ status: "incomplete", reason: "role-unverified" });
  });

  it("a refused or failed role check (42501, 42883) is unverified; an unavailable server stays unavailable", async () => {
    for (const code of ["42501", "42883", "42P01"]) {
      const c = new FakeClient();
      c.override.role = () => pgError(code);
      const r = await reconcile(c);
      expect(r, code).toMatchObject({
        status: "incomplete",
        reason: "role-unverified",
        sqlState: code,
        counted: null,
      });
      expect(c.log.at(-1)).toBe("rollback");
    }
    const d = new FakeClient();
    d.override.role = () => pgError("57P01");
    expect(await reconcile(d)).toMatchObject({
      status: "unavailable",
      reason: "query",
      sqlState: "57P01",
      counted: null,
    });
    expect(d.released).toBe(true);
  });

  it("a ledger read by the wrong role is never consistent, even when the data are", async () => {
    // A complete, balanced ledger that the default fake would report consistent.
    const ok = await reconcile(new FakeClient(ledger(4)));
    expect(ok.status).toBe("consistent");
    for (const role of [ROLES.app, ROLES.appB, ROLES.reader, ROLES.migrator, "postgres"]) {
      const c = new FakeClient(ledger(4));
      c.override.role = () => [{ ...AUDITOR_ROW, session_role: role, current_role: role }];
      const r = await reconcile(c);
      expect(r.status, role).toBe("incomplete");
      expect(r.reason, role).toBe("role-unverified");
      expect(r.totals, role).toBeNull();
    }
  });
});

describe("schema gate", () => {
  const all = Object.entries(EXPECTED_MIGRATIONS).map(([version, sha256]) => ({ version, sha256 }));
  const without = (i: number) => all.filter((_, j) => j !== i);
  const replaced = (i: number, row: { version: string; sha256: string }) =>
    all.map((r, j) => (j === i ? row : r));
  for (const [what, rows] of [
    ["0014 missing (a database migrated only through 0013)", all.slice(0, 13)],
    ["0013 and 0014 missing (a database migrated only through 0012)", all.slice(0, 12)],
    ["0012 to 0014 missing (a database migrated only through 0011)", all.slice(0, 11)],
    ["0011 to 0014 missing (a database migrated only through 0010)", all.slice(0, 10)],
    ["0010 to 0014 missing (a database migrated only through 0009)", all.slice(0, 9)],
    ["0009 to 0014 missing (a database migrated only through 0008)", all.slice(0, 8)],
    ["0008 to 0014 missing (a database migrated only through 0007)", all.slice(0, 7)],
    ["0013 missing", without(12)],
    ["0012 missing", without(11)],
    ["0011 missing", without(10)],
    ["0010 missing", without(9)],
    ["0009 missing", without(8)],
    ["0008 missing", without(7)],
    ["0007 missing", without(6)],
    ["0006 missing", without(5)],
    ["an unexpected 0015", [...all, { version: "0015_x", sha256: "0".repeat(64) }]],
    [
      "a foreign 0007 in place of 0007_p8_9d_fencing",
      replaced(6, { version: "0007_x", sha256: all[6]!.sha256 }),
    ],
    [
      "a foreign 0008 in place of 0008_p8_9d_lease_integrity",
      replaced(7, { version: "0008_x", sha256: all[7]!.sha256 }),
    ],
    [
      "a foreign 0009 in place of 0009_p8_9_security_roles",
      replaced(8, { version: "0009_x", sha256: all[8]!.sha256 }),
    ],
    [
      "a foreign 0010 in place of 0010_p8_9_identity_revoke",
      replaced(9, { version: "0010_x", sha256: all[9]!.sha256 }),
    ],
    [
      "a foreign 0011 in place of 0011_p8_9_holder_binding",
      replaced(10, { version: "0011_x", sha256: all[10]!.sha256 }),
    ],
    [
      "a foreign 0012 in place of 0012_p8_9_economy",
      replaced(11, { version: "0012_x", sha256: all[11]!.sha256 }),
    ],
    [
      "a foreign 0013 in place of 0013_p8_9_verification_records",
      replaced(12, { version: "0013_x", sha256: all[12]!.sha256 }),
    ],
    [
      "a foreign 0014 in place of 0014_p8_9_round_admission",
      replaced(13, { version: "0014_x", sha256: all[13]!.sha256 }),
    ],
    [
      "a changed 0006 checksum",
      all.map((r, i) => (i === 5 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0007 checksum",
      all.map((r, i) => (i === 6 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0008 checksum",
      all.map((r, i) => (i === 7 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0009 checksum",
      all.map((r, i) => (i === 8 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0010 checksum",
      all.map((r, i) => (i === 9 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0011 checksum",
      all.map((r, i) => (i === 10 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0012 checksum",
      all.map((r, i) => (i === 11 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0013 checksum",
      all.map((r, i) => (i === 12 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    [
      "a changed 0014 checksum",
      all.map((r, i) => (i === 13 ? { ...r, sha256: "f".repeat(64) } : r)),
    ],
    ["0006 and 0007 swapped (order)", [...all.slice(0, 5), all[6]!, all[5]!, ...all.slice(7)]],
    ["0007 and 0008 swapped (order)", [...all.slice(0, 6), all[7]!, all[6]!, ...all.slice(8)]],
    ["0008 and 0009 swapped (order)", [...all.slice(0, 7), all[8]!, all[7]!, ...all.slice(9)]],
    ["0009 and 0010 swapped (order)", [...all.slice(0, 8), all[9]!, all[8]!, ...all.slice(10)]],
    ["0010 and 0011 swapped (order)", [...all.slice(0, 9), all[10]!, all[9]!, ...all.slice(11)]],
    ["0011 and 0012 swapped (order)", [...all.slice(0, 10), all[11]!, all[10]!, ...all.slice(12)]],
    ["0012 and 0013 swapped (order)", [...all.slice(0, 11), all[12]!, all[11]!, all[13]!]],
    ["0013 and 0014 swapped (order)", [...all.slice(0, 12), all[13]!, all[12]!]],
    ["a duplicated row", [...all, all[13]!]],
    ["nothing", []],
  ] as const) {
    it(`${what} → incomplete (schema-mismatch), before any count or row`, async () => {
      const c = new FakeClient();
      c.override.schema = () => rows as Row[];
      const r = await reconcile(c);
      expect(r).toMatchObject({ status: "incomplete", reason: "schema-mismatch", counted: null });
      expect(c.log).toEqual(["begin", "settings", "verify", "role", "schema", "rollback"]);
    });
  }

  it("an absent table or column (42P01 / 42703) is a schema mismatch; 42501 is a privilege limit", async () => {
    for (const [code, reason] of [
      ["42P01", "schema-mismatch"],
      ["42703", "schema-mismatch"],
      ["42501", "insufficient-privilege"],
    ] as const) {
      const c = new FakeClient();
      c.override.schema = () => pgError(code);
      const r = await reconcile(c);
      expect(r).toMatchObject({ status: "incomplete", reason, sqlState: code });
      expect(c.log.at(-1)).toBe("rollback");
    }
  });

  it("the expected checksums are migrate()'s pins, 0001–0014 only, in version order", () => {
    expect(Object.keys(EXPECTED_MIGRATIONS)).toHaveLength(14);
    expect(Object.keys(EXPECTED_MIGRATIONS)).toEqual(Object.keys(EXPECTED_MIGRATIONS).sort());
    expect(EXPECTED_MIGRATIONS["0005_p8_8_identity"]).toBe(
      "5dac575c360158ca34795bb77770b9ebeb269f27329d9fe0ec5ce88c17b2312c",
    );
    expect(EXPECTED_MIGRATIONS["0006_p8_9b_ledger"]).toBe(
      "0626c1ef4cee78152a36ce9aa8e73424e0df54a7ae3253ae08484a747f9444ba",
    );
    expect(EXPECTED_MIGRATIONS["0007_p8_9d_fencing"]).toBe(
      "b7565e4669c06679440f122d829b270d72939ca4c867dacdec1d5221751321db",
    );
    expect(EXPECTED_MIGRATIONS["0008_p8_9d_lease_integrity"]).toBe(
      "9d93dc877ebc4bcc10b9b72154375e605b0cca5a04474f6ef99e11c98d036efc",
    );
    expect(EXPECTED_MIGRATIONS["0009_p8_9_security_roles"]).toBe(
      "25c7455c6436d9b587107d1697d407c5d0fa1a3828f3eef243f9b41855111736",
    );
    expect(EXPECTED_MIGRATIONS["0010_p8_9_identity_revoke"]).toBe(
      "985d5c49e4956db12a56de22b15b6093be08a4f1df314b84e9b2db4c513ce580",
    );
    expect(EXPECTED_MIGRATIONS["0011_p8_9_holder_binding"]).toBe(
      "1ee767f48932fac6aa908f099ac214f0e75b46f3310184b1f1720be859c503e0",
    );
    expect(EXPECTED_MIGRATIONS["0012_p8_9_economy"]).toBe(
      "16a9dce1c62a74d79ae97f1dc46269c323e6b8d0ca5a77358f9db60d4d0dfaf0",
    );
    expect(EXPECTED_MIGRATIONS["0013_p8_9_verification_records"]).toBe(
      "61dac371f134a62edd48cc7897c787b9d26d1f0aafde5f709ec960a5982cb82e",
    );
    expect(EXPECTED_MIGRATIONS["0014_p8_9_round_admission"]).toBe(
      "4cc7d3829ccf171e8d2f98639e65ec99251a020796dde9e01e8cbdcb92789a85",
    );
    expect(Object.keys(EXPECTED_MIGRATIONS).at(-1)).toBe("0014_p8_9_round_admission");
  });

  it("the exact inventory (0001–0014, in order) passes the schema gate", async () => {
    const c = new FakeClient();
    c.override.schema = () => all as unknown as Row[];
    const r = await reconcile(c);
    expect(r.status).toBe("consistent");
    expect(c.log).toContain("schema");
  });
});

describe("capacity, page bounds and snapshot counts", () => {
  it("over the transaction cap → incomplete (capacity) after the counts, before any row", async () => {
    const c = new FakeClient(ledger(6));
    const r = await reconcile(c, { limits: { maxTransactions: 5 } });
    expect(r).toMatchObject({ status: "incomplete", reason: "capacity" });
    expect(r.counted?.transactions).toBe(6n);
    expect(c.log).toEqual(["begin", "settings", "verify", "role", "schema", "counts", "rollback"]);
  });

  it("every counted table has a cap derived from the limits", async () => {
    const caps = capsOf(reconcilerLimits({ maxTransactions: 10 }));
    expect(caps).toEqual({
      currencies: 16n,
      accounts: 58n,
      transactions: 10n,
      entries: 40n,
      rounds: 10n,
      leases: 16n,
    });
    for (const table of Object.keys(caps) as (keyof typeof caps)[]) {
      const c = new FakeClient(ledger(1));
      c.override.counts = () => [
        {
          currencies: "1",
          accounts: "4",
          transactions: "1",
          entries: "2",
          rounds: "0",
          leases: "1",
          [table]: `${caps[table] + 1n}`,
        },
      ];
      const r = await reconcile(c, { limits: { maxTransactions: 10 } });
      expect(r.reason, table).toBe("capacity");
      expect(
        c.log.some((n) => DATA_PAGES.includes(n)),
        table,
      ).toBe(false);
    }
  });

  it("a page above its LIMIT → incomplete (page-bound)", async () => {
    const c = new FakeClient(ledger(4));
    c.override.transactions = () => c.data.transactions.slice(0, 3);
    const r = await reconcile(c, { limits: { pageSize: 2 } });
    expect(r).toMatchObject({ status: "incomplete", reason: "page-bound" });
  });

  it("a key that does not increase, or cannot be read → incomplete (page-order)", async () => {
    const c = new FakeClient(ledger(4));
    c.override.accounts = () => [c.data.accounts[1]!, c.data.accounts[0]!];
    expect((await reconcile(c, { limits: { pageSize: 2 } })).reason).toBe("page-order");
    const d = new FakeClient(ledger(2));
    d.override.entries = (_v, call) => (call === 1 ? [{ ...d.data.entries[0], tx_seq: 7 }] : []);
    expect((await reconcile(d)).reason).toBe("page-order");
  });

  it("loaded rows that differ from the snapshot's counts → incomplete (snapshot-count-mismatch)", async () => {
    const fewer = new FakeClient(ledger(3));
    fewer.override.counts = () => [
      { currencies: "1", accounts: "6", transactions: "4", entries: "6", rounds: "0", leases: "1" },
    ];
    expect((await reconcile(fewer)).reason).toBe("snapshot-count-mismatch");
    // More rows than counted stops the load at once, before the table's remaining pages.
    const more = new FakeClient(ledger(6));
    more.override.counts = () => [
      {
        currencies: "1",
        accounts: "9",
        transactions: "2",
        entries: "12",
        rounds: "0",
        leases: "1",
      },
    ];
    const r = await reconcile(more, { limits: { pageSize: 3 } });
    expect(r.reason).toBe("snapshot-count-mismatch");
    expect(more.log.filter((n) => n === "transactions")).toHaveLength(1);
  });

  it("malformed counts or unknown-player aggregates → unavailable", async () => {
    const c = new FakeClient();
    c.override.counts = () => [{ currencies: 1 }];
    expect(await reconcile(c)).toMatchObject({ status: "unavailable", reason: "query" });
    const d = new FakeClient();
    d.override["unknown-players"] = () => [{ accounts: "0", transactions: "x", samples: [] }];
    expect(await reconcile(d)).toMatchObject({ status: "unavailable", reason: "query" });
  });
});

describe("failures: nothing partial is ever reported", () => {
  it("connect fails → unavailable (connect); nothing sent", async () => {
    const pool: ReconcilerPool = {
      connect: async () => {
        throw pgError("08006");
      },
    };
    const r = await new LedgerReconciler(pool).run();
    expect(r).toMatchObject({ status: "unavailable", reason: "connect", sqlState: "08006" });
    expect(r.evidence.statements).toBe(0);
  });

  it("BEGIN fails → unavailable (begin); no ROLLBACK; connection destroyed", async () => {
    const c = new FakeClient();
    c.override.begin = () => pgError("57P01");
    const r = await reconcile(c);
    expect(r).toMatchObject({ status: "unavailable", reason: "begin" });
    expect(c.log).toEqual(["begin"]);
    expect(c.released).toBe(true);
  });

  for (const [code, at] of [
    ["57P01", "entries"], // backend terminated mid-read
    ["57014", "transactions"], // statement timeout or cancel
    ["55P03", "accounts"], // lock timeout
    ["40001", "currencies"],
    [undefined, "lease"], // connection lost: no SQLSTATE
  ] as const) {
    it(`a ${code ?? "no-SQLSTATE"} failure while reading ${at} → unavailable; partial findings discarded`, async () => {
      const c = new FakeClient(ledger(4));
      c.data.accounts.find((a) => a.owner_kind === "player")!.balance_minor = "1"; // a real finding
      c.override[at] = (_v, call) => (call === 2 || at !== "entries" ? pgError(code) : undefined);
      const r = await reconcile(c, { limits: { pageSize: 2 } });
      expect(r).toMatchObject({ status: "unavailable", reason: "query", sqlState: code ?? null });
      expect(r.discrepancies).toEqual([]);
      expect(r.totals).toBeNull();
      expect(c.log.at(-1)).toBe("rollback");
      expect(c.released).toBe(true);
    });
  }

  it("a connection error event during the read → unavailable (connection-lost); destroyed", async () => {
    const c = new FakeClient(ledger(3));
    c.override.transactions = () => {
      for (const l of c.listeners) l(new Error("socket closed"));
      return undefined;
    };
    const r = await reconcile(c);
    expect(r).toMatchObject({ status: "unavailable", reason: "connection-lost" });
    expect(c.released).toBe(true);
    expect(c.listeners).toHaveLength(0);
  });

  it("ROLLBACK fails after a complete read → unavailable (rollback); the findings are discarded", async () => {
    const c = new FakeClient(ledger(3));
    c.data.accounts.find((a) => a.owner_kind === "player")!.balance_minor = "1";
    c.override.rollback = () => pgError(undefined);
    const r = await reconcile(c);
    expect(r).toMatchObject({ status: "unavailable", reason: "rollback", discrepancies: [] });
    expect(r.evidence.rolledBack).toBe(false);
    expect(c.released).toBe(true);
  });

  it("a test hook that throws → unavailable; ROLLBACK; destroyed", async () => {
    const c = new FakeClient();
    const r = await reconcile(c, {
      onPage: () => {
        throw new Error("hook");
      },
    });
    expect(r).toMatchObject({ status: "unavailable", reason: "query", sqlState: null });
    expect(c.log.at(-1)).toBe("rollback");
  });

  it("the deadline is checked before every statement → incomplete (deadline)", async () => {
    const c = new FakeClient(ledger(5));
    let t = 0;
    const r = await reconcile(c, {
      limits: { deadlineMs: 100, pageSize: 1 },
      now: () => (t += 7),
    });
    expect(r).toMatchObject({ status: "incomplete", reason: "deadline" });
    expect(c.log.at(-1)).toBe("rollback");
    expect(c.released).toBe(false);
    expect(r.evidence.elapsedMs).toBeGreaterThan(100);
  });

  it("classifyReadError", () => {
    expect(classifyReadError(pgError("42501"))).toEqual({
      status: "incomplete",
      reason: "insufficient-privilege",
    });
    for (const code of ["42P01", "42703", "42883"]) {
      expect(classifyReadError(pgError(code)).reason).toBe("schema-mismatch");
    }
    for (const code of ["57P01", "57014", "55P03", "08006", "25006", "XX000", undefined]) {
      expect(classifyReadError(pgError(code))).toEqual({ status: "unavailable", reason: "query" });
    }
  });
});

describe("limits", () => {
  it("defaults are the owner's provisional development limits", () => {
    expect(RECONCILER_LIMITS).toEqual({
      maxTransactions: 20_000,
      pageSize: 500,
      deadlineMs: 30_000,
      statementTimeoutMs: 5_000,
      lockTimeoutMs: 1_000,
    });
    expect(new LedgerReconciler(poolOf(new FakeClient())).limits).toEqual(RECONCILER_LIMITS);
  });

  it("a caller may lower a limit, never raise it or pass a non-integer", () => {
    expect(reconcilerLimits({ pageSize: 1, maxTransactions: 3 })).toMatchObject({
      pageSize: 1,
      maxTransactions: 3,
    });
    for (const bad of [
      { pageSize: 501 },
      { maxTransactions: 20_001 },
      { deadlineMs: 30_001 },
      { statementTimeoutMs: 5_001 },
      { lockTimeoutMs: 1_001 },
      { pageSize: 0 },
      { pageSize: 1.5 },
      { pageSize: Number.NaN },
    ]) {
      expect(() => new LedgerReconciler(poolOf(new FakeClient()), { limits: bad })).toThrow(
        RangeError,
      );
    }
  });
});
