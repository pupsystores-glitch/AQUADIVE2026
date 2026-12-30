// P8-9 Checkpoint 3: does something notice when one database protection is gone? PLAY MONEY ONLY.
// Runs only with AQUADIVE_PG_MUTATION=1, AQUADIVE_PG_TEST_URL and AQUADIVE_PG_EXPECT_SYSTEM_ID.
// Asked for with anything missing it FAILS: it never skips silently.
//
// MUTANTS is a fixed inventory (README §40.4). Each one removes or weakens ONE protection and names
// the exact expected result of three questions:
//   probe      raw SQL that breaks the invariant. `baseline`: its SQLSTATE while the protection is
//              there; `mutant`: without it: "ok", or the code of the next layer that refuses it;
//   policy     what the privilege check (O-6) finds in the changed schema: every reason, exactly;
//   reconcile  what the pure reconciliation finds in the ledger the probe left behind.
// A mutant that no layer notices is a survivor; so is any difference from the expectation. Both fail
// and are printed. Sweeps then change every trigger, function, constraint, index, column, table and
// sequence in turn: O-6 must see each one. What it cannot see is listed, and fails.
//
// Isolation: one disposable database; every change is made by the superuser in a transaction that is
// ALWAYS rolled back; the schema and the rows are compared before and after, and the database is
// dropped. The migrations are only read. No role, membership or cluster setting is touched.
import { createHash, randomUUID } from "node:crypto";
import { Client, type Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AQC } from "../../src/ledger/economy";
import { betKey, commandOfRecord, digestOf, grantKey, replenishKey } from "../../src/ledger/keys";
import { entriesFor, playerDelta } from "../../src/ledger/posting";
import { reconcile, type FindingCode } from "../../src/ledger/reconcile";
import type { TransactionKind } from "../../src/ledger/types";
import { sqlState } from "../../src/persistence/db";
import { PgLedgerStore, type LedgerClient } from "../../src/persistence/ledger-store";
import { readMigrations } from "../../src/persistence/migrate";
import {
  checkPrivilegePolicy,
  expectedEntries,
  type PrivilegeFinding,
  type PrivilegeReason,
} from "../../src/persistence/privilege-policy";
import { ROLES, type RoleKey } from "../../src/persistence/roles";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { MIGRATIONS, PG_URL } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  ledgerDatabase,
  setLease,
  TEST_CURRENCY,
  verifiedIn,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";

const FILES = readMigrations(MIGRATIONS);
const POLICY = expectedEntries({ role: "app", migrations: FILES });

/** Whether the run was asked for. An incomplete request throws. */
function asked(env: Readonly<Record<string, string | undefined>>): boolean {
  if (env.AQUADIVE_PG_MUTATION !== "1") return false;
  if (!env.AQUADIVE_PG_TEST_URL) throw new Error("AQUADIVE_PG_TEST_URL is missing");
  if (!/^[0-9]{1,20}$/.test(env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "")) {
    throw new Error("AQUADIVE_PG_EXPECT_SYSTEM_ID is missing");
  }
  return true;
}

// ── Raw SQL, around the store ───────────────────────────────────────────────────────────────────

interface Fixture {
  /** A betting round, and an ended one whose reveal is deferred. */
  readonly round: bigint;
  readonly ended: bigint;
  /** XTS: a grant of 1,000, an open bet of 100, a lost bet of 50. */
  readonly rich: string;
  readonly openBet: string;
  readonly lostBet: string;
  /** XTS: a grant of 1,000. */
  readonly other: string;
  /** AQC: a balance of 0; the same, but replenished just now; 5.00 and an open bet; 1,000.00. */
  readonly poor: string;
  readonly cooling: string;
  readonly busy: string;
  readonly busyBet: string;
  readonly full: string;
  /** No account. */
  readonly fresh: string;
}

interface Tx {
  readonly kind: TransactionKind;
  readonly player: string;
  readonly amount: bigint;
  readonly currency?: string;
  readonly bet?: string;
  readonly round?: bigint;
  readonly stake?: bigint;
  readonly epoch?: bigint | null;
  readonly key?: string;
  readonly count?: number;
}
const literal = (v: bigint | string | null | undefined) => (v == null ? "NULL" : `'${v}'`);
const keyOf = (t: Tx) =>
  t.key ?? (t.kind === "grant" ? grantKey(t.player) : betKey(t.kind, t.bet!));
const seqOf = (key: string) =>
  `(SELECT seq FROM ledger_transactions WHERE idempotency_key = '${key}' ORDER BY seq DESC LIMIT 1)`;
const account = (owner: string, currency: string) =>
  /^[0-9a-f]{8}-/.test(owner)
    ? `(SELECT id FROM ledger_accounts WHERE player_id = '${owner}' AND currency = '${currency}')`
    : `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}' AND currency = '${currency}')`;

/** The transaction row, with the right digest for what it says. */
function row(t: Tx): string {
  const currency = t.currency ?? TEST_CURRENCY;
  const key = keyOf(t);
  const digest = digestOf(
    commandOfRecord({
      ...{ kind: t.kind, key, currency, playerId: t.player, betId: t.bet ?? null },
      ...{ roundNumber: t.round ?? null, amountMinor: t.amount },
    })!,
  );
  return `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
      round_number, authority_epoch, amount_minor, stake_minor, entry_count)
    VALUES ('${key}', '${digest}', '${t.kind}', '${t.player}', '${currency}', ${literal(t.bet)},
      ${literal(t.round)}, ${literal(t.epoch === undefined ? 1n : t.epoch)}, ${t.amount},
      ${literal(t.stake)}, ${t.count ?? legsOf(t).length})`;
}
type Leg = readonly [owner: string, amount: bigint | string, number?: number];
/** The legs the posting rules give it. */
const legsOf = (t: Tx): Leg[] =>
  (
    entriesFor({
      ...{ kind: t.kind, playerId: t.player, currency: t.currency ?? TEST_CURRENCY },
      ...{ amountMinor: t.amount, stakeMinor: t.stake ?? null },
    }) ?? []
  ).map((e) => [
    e.account.owner === "player" ? e.account.playerId : e.account.owner,
    e.amountMinor,
  ]);
const legs = (t: Tx, list: readonly Leg[] = legsOf(t)) =>
  list.map(
    ([owner, amount, number], i) =>
      `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
       VALUES (${seqOf(keyOf(t))}, ${number ?? i + 1},
         ${/^[0-9]+$/.test(owner) ? owner : account(owner, t.currency ?? TEST_CURRENCY)},
         '${t.currency ?? TEST_CURRENCY}', ${amount})`,
  );
const open = (player: string, currency: string = TEST_CURRENCY) =>
  `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${player}', '${currency}')`;
function project(t: Tx, delta?: bigint, player = t.player): string {
  const currency = t.currency ?? TEST_CURRENCY;
  const entries = entriesFor({
    ...{ kind: t.kind, playerId: t.player, currency, amountMinor: t.amount },
    ...{ stakeMinor: t.stake ?? null },
  });
  const change = delta ?? playerDelta(entries ?? [], t.player, currency);
  return `UPDATE ledger_accounts SET balance_minor = balance_minor + (${change}),
      ledger_seq = ${seqOf(keyOf(t))} WHERE player_id = '${player}' AND currency = '${currency}'`;
}
/** A whole unit, as the store writes it. */
const post = (t: Tx) => [
  row(t),
  ...legs(t),
  ...(legsOf(t).some(([o]) => o === t.player) ? [project(t)] : []),
];

const BET = "00000000-0000-4000-8000-00000000000a";
const BET_2 = "00000000-0000-4000-8000-00000000000b";
const REQUEST = "00000000-0000-4000-8000-00000000000c";
const stake = (f: Fixture, more: Partial<Tx> = {}): Tx => {
  const amount = more.amount ?? 10n;
  const own = { kind: "stake" as const, player: f.rich, bet: BET, round: f.round };
  return { ...own, amount, stake: amount, ...more };
};
/** The loss of the open bet: the fences refuse it, the stake guards of 0014 do not concern it. */
const settlement = (f: Fixture, more: Partial<Tx> = {}): Tx =>
  stake(f, { kind: "loss", bet: f.openBet, amount: 100n, ...more });
const replenish = (player: string, amount = 50_000n): Tx => ({
  ...{ kind: "grant", player, amount, currency: AQC, key: replenishKey(player, REQUEST) },
});
/** Fails with 22012 (division by zero) unless `condition` holds. */
const must = (condition: string) => `SELECT 1 / (${condition})::int`;
const lease = (set: string) => `UPDATE authority_lease SET ${set} WHERE game = 'aquadive'`;
const RENEW = "renewals = renewals + 1";
const SEED = "ab".repeat(32);
const LINK = createHash("sha256").update(Buffer.from(SEED, "hex")).digest("hex");
const reveal = (round: bigint, link: string) =>
  `INSERT INTO round_reveals (round_number, chain_id, chain_index, seed, previous_link, salt, record,
      write_epoch)
   SELECT round_number, chain_id, chain_index, '${SEED}', '${link}', '${SEED}', '{}', 1
     FROM rounds WHERE round_number = ${round}`;
const verificationRun = (kind: string, epoch = 1, instance: string = randomUUID()) =>
  `INSERT INTO verification_runs (instance, kind, authority_epoch)
   VALUES ('${instance}', '${kind}', ${epoch})`;
const LAST_RUN = "(SELECT max(id) FROM verification_runs)";
const consistentResult = (position: number) =>
  `INSERT INTO verification_results (run_id, outcome, ledger_position, transactions, chain)
   VALUES (${LAST_RUN}, 'consistent', ${position}, 10, '${"a".repeat(64)}')`;

const DISCREPANCY = `INSERT INTO verification_results (run_id, outcome, fingerprint, findings)
   VALUES (${LAST_RUN}, 'discrepancy', '${"b".repeat(64)}',
           '[{"code": "key-mismatch", "count": "1", "currency": null, "samples": []}]')`;
/** For a probe that needs more than one login: the rest of it runs as this one. */
const from = (login: RoleKey) => `SET LOCAL SESSION AUTHORIZATION '${ROLES[login]}'`;
/** Another verifier has begun: the evidence is no longer of one instance. */
const OTHER_VERIFIER = [from("verifier"), verificationRun("full"), from("app")];
/** A found discrepancy that nobody cleared, and valid evidence after it. */
const UNCLEARED = [
  ...[from("verifier"), verificationRun("full"), DISCREPANCY],
  ...[verificationRun("full", 1, REQUEST), consistentResult(10)],
  ...[verificationRun("incremental", 1, REQUEST), consistentResult(10), from("app")],
];
const NEXT_ROUND = "cd".repeat(32);
const nextRound = (f: Fixture, state: string) =>
  `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch, state,
                       admitted_tick)
   SELECT '${NEXT_ROUND}', chain_id, chain_round + 1, chain_index + 1, 1, 1, '${state}', 0
     FROM rounds WHERE round_number = ${f.round}`;
const OPEN_NEXT = `UPDATE rounds SET state = 'betting' WHERE round_id = '${NEXT_ROUND}'`;

// ── The inventory ───────────────────────────────────────────────────────────────────────────────

type Change =
  /** `find` must occur exactly once in the function. */
  | { readonly fn: string; readonly find: string; readonly replace: string }
  | { readonly trigger: string; readonly on: string }
  | {
      /** Found by table, type, exact columns and, where that is ambiguous, a part of its definition. */
      readonly constraint: "c" | "f" | "u";
      readonly on: string;
      readonly columns: string;
      readonly contains?: string;
    }
  | { readonly sql: string };

interface Mutant {
  readonly id: string;
  /** The financial invariants of docs/09 §18.1 it belongs to. */
  readonly fi?: string;
  readonly change: Change;
  /** The login the probe runs as; the superuser if absent. */
  readonly as?: RoleKey;
  readonly probe: (f: Fixture) => readonly string[];
  readonly baseline: string;
  readonly mutant: string;
  readonly policy: readonly PrivilegeReason[];
  /** Codes that must be among the findings; "unreadable": the snapshot is refused. */
  readonly reconcile?: readonly FindingCode[] | "unreadable";
}

const body = (fn: string, find: string, replace: string) => ({
  ...{ change: { fn, find, replace }, policy: ["function-integrity"] as const },
});
const without = (trigger: string, on: string) => ({
  ...{ change: { trigger, on }, policy: ["trigger-integrity"] as const },
});
const unconstrained = (
  constraint: "c" | "f" | "u",
  on: string,
  columns: string,
  contains?: string,
): Pick<Mutant, "change" | "policy"> => ({
  change: { constraint, on, columns, ...(contains === undefined ? {} : { contains }) },
  policy: ["constraint-integrity"],
});
const sql = (text: string, ...policy: PrivilegeReason[]) => ({ change: { sql: text }, policy });

const MUTANTS: readonly Mutant[] = [
  // Append-only history.
  {
    id: "transactions-append-only",
    ...without("ledger_transactions_append_only", "ledger_transactions"),
    probe: (f) => [
      `UPDATE ledger_transactions SET digest = '${"0".repeat(64)}'
        WHERE idempotency_key = 'stake:${f.lostBet}'`,
    ],
    ...{ baseline: "AQ002", mutant: "ok", reconcile: ["digest-mismatch"] },
  },
  {
    id: "entries-append-only-update",
    fi: "FI-5",
    ...without("ledger_entries_append_only", "ledger_entries"),
    probe: (f) => [
      `UPDATE ledger_entries SET amount_minor = amount_minor * 2
        WHERE tx_seq = ${seqOf(`stake:${f.lostBet}`)}`,
    ],
    ...{ baseline: "AQ002", mutant: "ok" },
    reconcile: ["posting-rule-mismatch", "player-balance-mismatch"],
  },
  {
    id: "entries-append-only-delete",
    fi: "FI-4",
    ...without("ledger_entries_append_only", "ledger_entries"),
    probe: (f) => [`DELETE FROM ledger_entries WHERE tx_seq = ${seqOf(`stake:${f.lostBet}`)}`],
    ...{ baseline: "AQ002", mutant: "ok", reconcile: "unreadable" },
  },
  {
    id: "entries-no-truncate",
    ...without("ledger_entries_no_truncate", "ledger_entries"),
    probe: () => ["TRUNCATE ledger_entries"],
    ...{ baseline: "AQ002", mutant: "ok", reconcile: "unreadable" },
  },
  {
    id: "accounts-no-delete",
    ...without("ledger_accounts_no_delete", "ledger_accounts"),
    probe: (f) => [`DELETE FROM ledger_accounts WHERE player_id = '${f.rich}'`],
    ...{ baseline: "AQ002", mutant: "23503" },
  },
  {
    id: "currencies-append-only",
    ...without("ledger_currencies_append_only", "ledger_currencies"),
    probe: () => [
      `UPDATE ledger_currencies SET minor_exponent = 3 WHERE code = '${TEST_CURRENCY}'`,
    ],
    ...{ baseline: "AQ002", mutant: "ok" },
  },
  {
    id: "currency-system-accounts",
    ...without("ledger_currencies_accounts", "ledger_currencies"),
    probe: () => [
      `INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('XQB', 2, true)`,
      must("(SELECT count(*) FROM ledger_accounts WHERE currency = 'XQB') = 3"),
    ],
    ...{ baseline: "ok", mutant: "22012" },
  },
  // The stored balance.
  {
    id: "projection-guard",
    fi: "FI-5",
    ...without("ledger_accounts_guard", "ledger_accounts"),
    as: "app",
    probe: (f) => [
      `UPDATE ledger_accounts SET balance_minor = balance_minor + 1 WHERE player_id = '${f.rich}'`,
    ],
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "projection-amount",
    fi: "FI-5",
    ...body(
      "ledger_accounts_guard",
      "NEW.balance_minor IS DISTINCT FROM OLD.balance_minor + applied",
      "false",
    ),
    as: "app",
    probe: (f) => [row(stake(f)), ...legs(stake(f)), project(stake(f), -9n)],
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "projection-applied-twice",
    fi: "FI-5 FI-8",
    ...body(
      "ledger_accounts_guard",
      "NEW.ledger_seq IS NULL OR NEW.ledger_seq <= OLD.ledger_seq",
      "false",
    ),
    as: "app",
    probe: (f) => [
      `UPDATE ledger_accounts a SET balance_minor = balance_minor +
         (SELECT amount_minor FROM ledger_entries e WHERE e.account_id = a.id AND e.tx_seq = a.ledger_seq)
        WHERE player_id = '${f.full}'`,
    ],
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "projection-skips-an-entry",
    fi: "FI-5",
    ...body("ledger_accounts_guard", "tx_seq < NEW.ledger_seq", "tx_seq < 0"),
    as: "app",
    probe: (f) => {
      const second = stake(f, { bet: BET_2 });
      return [row(stake(f)), ...legs(stake(f)), ...post(second)];
    },
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "account-born-with-a-balance",
    fi: "FI-5",
    ...body("ledger_accounts_guard", "NEW.balance_minor IS DISTINCT FROM 0", "false"),
    probe: (f) => [
      `INSERT INTO ledger_accounts (player_id, currency, balance_minor)
       VALUES ('${f.fresh}', '${TEST_CURRENCY}', 5)`,
    ],
    ...{ baseline: "AQ030", mutant: "AQ031" },
  },
  {
    id: "balance-range",
    fi: "FI-5",
    ...unconstrained("c", "ledger_accounts", "balance_minor"),
    as: "app",
    probe: (f) => post(stake(f, { amount: 5_000n })),
    ...{ baseline: "23514", mutant: "ok", reconcile: ["player-balance-out-of-range"] },
  },
  {
    id: "one-account-per-player",
    fi: "FI-5",
    ...sql("DROP INDEX ledger_accounts_player_uq", "constraint-integrity"),
    as: "app",
    probe: (f) => [open(f.rich)],
    ...{ baseline: "23505", mutant: "AQ031" },
  },
  // Settlements and their stakes.
  {
    id: "settlement-needs-a-stake",
    ...without("ledger_transactions_guard", "ledger_transactions"),
    as: "app",
    probe: (f) => post(stake(f, { kind: "cashout", amount: 20n, stake: 10n })),
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["stake-missing"] },
  },
  {
    id: "settlement-matches-its-stake",
    ...body("ledger_transactions_guard", "s.amount_minor <> NEW.stake_minor", "false"),
    as: "app",
    probe: (f) => post(stake(f, { kind: "cashout", bet: f.openBet, amount: 300n, stake: 200n })),
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["terminal-stake-mismatch"] },
  },
  {
    id: "one-settlement-per-bet",
    fi: "FI-8",
    ...sql("DROP INDEX ledger_transactions_terminal_uq", "constraint-integrity"),
    as: "app",
    probe: (f) => post(stake(f, { kind: "void", bet: f.lostBet, amount: 50n })),
    ...{ baseline: "23505", mutant: "ok", reconcile: ["terminal-duplicate"] },
  },
  {
    id: "win-not-below-its-stake",
    fi: "FI-7",
    ...unconstrained("c", "ledger_transactions", "amount_minor kind stake_minor", ">= stake_minor"),
    as: "app",
    probe: (f) => {
      const t = stake(f, { kind: "cashout", bet: f.openBet, amount: 60n, stake: 100n, count: 3 });
      const list: Leg[] = [
        ["escrow", -100n],
        ["house", 40n],
        [f.rich, 60n],
      ];
      return [row(t), ...legs(t, list), project(t, 60n)];
    },
    ...{ baseline: "23514", mutant: "ok", reconcile: ["posting-rule-mismatch"] },
  },
  // The legs.
  {
    id: "leg-of-another-player",
    ...body("ledger_entries_guard", "tx_player IS DISTINCT FROM a.player_id", "false"),
    as: "app",
    probe: (f) => {
      const list: Leg[] = [
        [f.other, -10n],
        ["escrow", 10n],
      ];
      return [row(stake(f)), ...legs(stake(f), list), project(stake(f), -10n, f.other)];
    },
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["posting-rule-mismatch"] },
  },
  {
    id: "leg-below-the-projection",
    fi: "FI-5",
    ...body("ledger_entries_guard", "NEW.tx_seq <= a.ledger_seq", "false"),
    as: "app",
    probe: (f) => [row(stake(f)), ...post(stake(f, { bet: BET_2 })), ...legs(stake(f))],
    ...{ baseline: "AQ030", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "legs-sum-to-zero",
    fi: "FI-4",
    ...body("ledger_check_transaction", "HAVING sum(amount_minor::numeric) <> 0", "HAVING false"),
    as: "app",
    probe: (f) => {
      const list: Leg[] = [
        [f.rich, -10n],
        ["escrow", 9n],
      ];
      return [row(stake(f)), ...legs(stake(f), list), project(stake(f))];
    },
    ...{ baseline: "AQ031", mutant: "ok", reconcile: ["posting-invalid", "currency-unbalanced"] },
  },
  {
    id: "every-leg-is-there",
    fi: "FI-4",
    ...body("ledger_check_transaction", "n <> expected", "false"),
    as: "app",
    probe: (f) => {
      const list: Leg[] = [
        [f.rich, -10n, 1],
        ["escrow", 10n, 3],
      ];
      return [row(stake(f, { count: 3 })), ...legs(stake(f), list), project(stake(f))];
    },
    ...{ baseline: "AQ031", mutant: "ok" },
  },
  {
    id: "transaction-without-legs",
    fi: "FI-4 FI-8",
    ...without("ledger_transactions_commit_check", "ledger_transactions"),
    as: "app",
    probe: (f) => [row(stake(f))],
    ...{ baseline: "AQ031", mutant: "ok", reconcile: "unreadable" },
  },
  {
    id: "legs-added-later",
    fi: "FI-4 FI-8",
    ...without("ledger_entries_commit_check", "ledger_entries"),
    as: "app",
    probe: (f) =>
      legs({ kind: "stake", player: f.rich, bet: f.lostBet, amount: 50n }, [
        ["house", 5n, 3],
        ["issuance", -5n, 4],
      ]),
    ...{ baseline: "AQ031", mutant: "ok", reconcile: ["posting-rule-mismatch"] },
  },
  {
    id: "leg-without-projection",
    fi: "FI-5 FI-8",
    ...body("ledger_entries_commit_check", "a.ledger_seq < NEW.tx_seq", "false"),
    as: "app",
    probe: (f) => [row(stake(f)), ...legs(stake(f))],
    ...{ baseline: "AQ031", mutant: "ok", reconcile: ["player-balance-mismatch"] },
  },
  {
    id: "empty-account",
    ...body("ledger_accounts_commit_check", "ledger_seq > 0", "true"),
    as: "app",
    probe: (f) => [open(f.fresh)],
    ...{ baseline: "AQ031", mutant: "ok" },
  },
  {
    id: "leg-of-a-known-transaction",
    fi: "FI-4",
    ...unconstrained("f", "ledger_entries", "currency tx_seq"),
    probe: () => [
      `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
       VALUES (999999999, 1, ${account("house", TEST_CURRENCY)}, '${TEST_CURRENCY}', 5)`,
    ],
    ...{ baseline: "23503", mutant: "AQ031" },
  },
  {
    id: "leg-of-a-known-account",
    fi: "FI-4",
    ...unconstrained("f", "ledger_entries", "account_id currency"),
    as: "app",
    probe: (f) => {
      const list: Leg[] = [
        [f.rich, -10n],
        ["999999999", 10n],
      ];
      return [row(stake(f)), ...legs(stake(f), list), project(stake(f))];
    },
    ...{ baseline: "23503", mutant: "ok", reconcile: ["posting-invalid"] },
  },
  {
    // A bigint column rounds the half away; a numeric one stores it. Its CHECK is printed anew too.
    id: "amounts-are-integers",
    fi: "FI-6",
    ...sql(
      "ALTER TABLE ledger_entries ALTER COLUMN amount_minor TYPE numeric",
      "column-integrity",
      "constraint-integrity",
    ),
    as: "app",
    probe: (f) => {
      const t = stake(f, { kind: "loss", bet: f.openBet, amount: 100n });
      const list: Leg[] = [
        ["escrow", "-100.5"],
        ["house", "100.5"],
      ];
      return [row(t), ...legs(t, list)];
    },
    ...{ baseline: "ok", mutant: "ok", reconcile: "unreadable" },
  },
  // One business fact, one transaction.
  {
    id: "key-used-once",
    fi: "FI-8",
    ...unconstrained("u", "ledger_transactions", "idempotency_key"),
    as: "app",
    probe: (f) => post({ kind: "grant", player: f.full, amount: 100_000n, currency: AQC }),
    ...{ baseline: "23505", mutant: "ok", reconcile: ["duplicate-key"] },
  },
  {
    id: "key-derived-from-the-fact",
    fi: "FI-8",
    ...sql(
      "ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_key_by_kind",
      "constraint-integrity",
    ),
    as: "app",
    probe: (f) => post(stake(f, { key: betKey("stake", BET_2) })),
    ...{ baseline: "23514", mutant: "ok", reconcile: ["key-mismatch"] },
  },
  // The Authority's epoch and login.
  {
    id: "epoch-by-kind",
    ...sql(
      "ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_epoch_by_kind",
      "constraint-integrity",
    ),
    as: "app",
    probe: (f) => post(settlement(f, { epoch: null })),
    ...{ baseline: "23514", mutant: "ok", reconcile: ["invalid-field"] },
  },
  {
    id: "fence-trigger",
    ...without("ledger_transactions_fence", "ledger_transactions"),
    as: "app",
    probe: (f) => post(settlement(f, { epoch: 2n })),
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  {
    id: "fence-epoch",
    ...body("fence_epoch", "l.epoch = claimed", "true"),
    as: "app",
    probe: (f) => post(settlement(f, { epoch: 2n })),
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  {
    id: "fence-expiry",
    ...body("fence_epoch", "l.expires_at > now()", "true"),
    as: "app",
    probe: (f) => [
      lease(`${RENEW}, expires_at = now() - interval '1 second'`),
      ...post(settlement(f)),
    ],
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  {
    id: "fence-login",
    ...body("fence_epoch", "l.holder_login = session_user::text", "true"),
    as: "appB",
    probe: (f) => post(settlement(f)),
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  {
    id: "grant-fence-trigger",
    ...without("ledger_transactions_grant_fence", "ledger_transactions"),
    as: "app",
    probe: (f) => [
      open(f.fresh),
      ...post({ kind: "grant", player: f.fresh, amount: 5n, epoch: null }),
    ],
    ...{ baseline: "AQ042", mutant: "ok" },
  },
  {
    id: "grant-without-an-epoch",
    ...body("grant_holder_fence", "NEW.authority_epoch IS NULL", "false"),
    as: "app",
    probe: (f) => [
      open(f.fresh),
      ...post({ kind: "grant", player: f.fresh, amount: 5n, epoch: null }),
    ],
    ...{ baseline: "AQ042", mutant: "AQ001" },
  },
  // The economy.
  {
    id: "initial-grant-amount",
    ...body("ledger_grant_rules", "NEW.amount_minor IS DISTINCT FROM 100000", "false"),
    as: "app",
    probe: (f) => [
      open(f.fresh, AQC),
      ...post({ kind: "grant", player: f.fresh, amount: 200_000n, currency: AQC }),
    ],
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["initial-grant-violation"] },
  },
  {
    id: "replenishment-amount",
    ...body("ledger_grant_rules", "NEW.amount_minor IS DISTINCT FROM 50000", "false"),
    as: "app",
    probe: (f) => post(replenish(f.poor, 60_000n)),
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  {
    id: "replenishment-needs-an-initial-grant",
    ...body(
      "ledger_grant_rules",
      "t.idempotency_key = initial_key AND t.currency = NEW.currency",
      "true",
    ),
    as: "app",
    probe: (f) => [open(f.fresh, AQC), ...post(replenish(f.fresh))],
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  {
    id: "replenishment-balance",
    ...body("ledger_grant_rules", "account.balance_minor >= 1000", "false"),
    as: "app",
    probe: (f) => post(replenish(f.full)),
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  {
    id: "replenishment-open-bet",
    ...body("ledger_grant_rules", "s.kind = 'stake'", "s.kind = 'none'"),
    as: "app",
    probe: (f) => post(replenish(f.busy)),
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  {
    id: "replenishment-cooldown",
    ...body("ledger_grant_rules", "now() < latest + interval '24 hours'", "false"),
    as: "app",
    probe: (f) => post(replenish(f.cooling)),
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  {
    id: "replenishment-before-a-win-is-projected",
    ...body("ledger_grant_rules", "t.seq > account.ledger_seq", "false"),
    as: "app",
    probe: (f) => {
      const win: Tx = {
        ...{ kind: "void", player: f.busy, bet: f.busyBet, round: f.round, currency: AQC },
        ...{ amount: 99_500n, stake: 99_500n },
      };
      const more = replenish(f.busy);
      return [row(win), ...legs(win), row(more), project(win), ...legs(more), project(more)];
    },
    ...{ baseline: "AQ043", mutant: "ok", reconcile: ["replenishment-rule-violation"] },
  },
  // The lease and the audit log.
  {
    id: "lease-transition",
    ...without("authority_lease_transition", "authority_lease"),
    as: "app",
    probe: () => [lease("epoch = epoch + 5")],
    ...{ baseline: "AQ040", mutant: "AQ041" },
  },
  {
    id: "lease-release-login",
    ...body(
      "lease_transition_guard",
      "OLD.holder IS NOT NULL AND OLD.holder_login = session_user::text",
      "OLD.holder IS NOT NULL",
    ),
    as: "appB",
    probe: () => [lease("expires_at = '-infinity'")],
    ...{ baseline: "AQ040", mutant: "ok" },
  },
  {
    id: "lease-acquisition-audited",
    ...without("authority_lease_acquisition_audit", "authority_lease"),
    as: "app",
    probe: () => [
      lease(`${RENEW}, epoch = epoch + 1, holder = 'mutant', holder_login = session_user,
             acquired_at = now(), expires_at = now() + interval '1 hour'`),
    ],
    ...{ baseline: "AQ041", mutant: "ok" },
  },
  {
    id: "lease-row-stays",
    ...without("authority_lease_no_insert_delete", "authority_lease"),
    probe: () => ["DELETE FROM authority_lease"],
    ...{ baseline: "AQ040", mutant: "ok" },
  },
  {
    id: "lease-holder-login",
    ...sql(
      "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_holder_login_slot",
      "constraint-integrity",
    ),
    probe: () => [lease("holder_login = 'someone'")],
    ...{ baseline: "23514", mutant: "AQ040" },
  },
  {
    // What it is for, that a takeover waits, needs two sessions: pg-fence-race.test.ts T4.
    id: "lease-epoch-is-a-key",
    ...sql(
      "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key",
      "constraint-integrity",
    ),
    probe: () => [],
    ...{ baseline: "ok", mutant: "ok" },
  },
  {
    id: "audit-append-only",
    ...without("audit_log_append_only", "audit_log"),
    probe: () => ["DELETE FROM audit_log"],
    ...{ baseline: "AQ002", mutant: "ok" },
  },
  {
    id: "audit-names-the-login",
    ...without("audit_log_db_login", "audit_log"),
    as: "app",
    probe: () => [
      `INSERT INTO audit_log (actor, write_epoch, action, db_login)
       VALUES ('mutant', 1, 'mutant.probe', '${ROLES.appB}')`,
      must(`(SELECT db_login FROM audit_log WHERE action = 'mutant.probe') = '${ROLES.app}'`),
    ],
    ...{ baseline: "ok", mutant: "22012" },
  },
  // Rounds and reveals.
  {
    id: "round-lifecycle",
    ...without("rounds_transition", "rounds"),
    as: "app",
    probe: (f) => [`UPDATE rounds SET state = 'crashed' WHERE round_number = ${f.round}`],
    ...{ baseline: "AQ004", mutant: "ok" },
  },
  {
    id: "round-fence",
    ...without("rounds_fence", "rounds"),
    as: "app",
    probe: (f) => [
      `UPDATE rounds SET state = 'diving', write_epoch = 2 WHERE round_number = ${f.round}`,
    ],
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  // The admission of rounds and stakes (migration 0014).
  {
    id: "round-begins-admitted",
    ...without("rounds_insert_guard", "rounds"),
    as: "app",
    probe: (f) => [nextRound(f, "betting")],
    ...{ baseline: "AQ070", mutant: "ok" },
  },
  {
    id: "round-opening-trigger",
    ...without("rounds_opening_guard", "rounds"),
    probe: (f) => [...OTHER_VERIFIER, nextRound(f, "admitted"), OPEN_NEXT],
    ...{ baseline: "AQ070", mutant: "ok" },
  },
  {
    id: "stake-admission-trigger",
    ...without("ledger_transactions_stake_admission", "ledger_transactions"),
    probe: (f) => [...OTHER_VERIFIER, ...post(stake(f))],
    ...{ baseline: "AQ071", mutant: "ok" },
  },
  {
    id: "admission-needs-evidence",
    ...body("round_admission_guard", "IF valid IS NOT TRUE THEN", "IF false THEN"),
    probe: (f) => [...OTHER_VERIFIER, nextRound(f, "admitted"), OPEN_NEXT, ...post(stake(f))],
    ...{ baseline: "AQ070", mutant: "ok" },
  },
  {
    id: "admission-uncleared-discrepancy",
    ...body("round_admission_guard", "x.outcome = 'discrepancy'", "false"),
    probe: (f) => [...UNCLEARED, ...post(stake(f))],
    ...{ baseline: "AQ071", mutant: "ok" },
  },
  {
    // The fence compares with now(), the start of the transaction, and lets this one pass.
    id: "admission-expiry-by-the-clock",
    ...body("round_admission_guard", "(expiry > clock_timestamp()) IS NOT TRUE", "false"),
    as: "app",
    probe: (f) => [
      lease(`${RENEW}, expires_at = clock_timestamp() + interval '100 milliseconds'`),
      "SELECT pg_sleep(0.2)",
      ...post(stake(f)),
    ],
    ...{ baseline: "AQ001", mutant: "ok" },
  },
  {
    id: "stake-round-trigger",
    ...without("ledger_transactions_stake_round", "ledger_transactions"),
    as: "app",
    probe: (f) => post(stake(f, { round: f.ended })),
    ...{ baseline: "AQ071", mutant: "ok" },
  },
  {
    id: "stake-needs-a-betting-round",
    ...body("stake_round_guard", "r.state = 'betting'", "true"),
    as: "app",
    probe: (f) => post(stake(f, { round: f.ended })),
    ...{ baseline: "AQ071", mutant: "ok" },
  },
  {
    id: "reveal-matches-its-link",
    ...body(
      "reveal_guard",
      "encode(sha256(decode(NEW.seed, 'hex')), 'hex') <> NEW.previous_link",
      "false",
    ),
    as: "app",
    probe: (f) => [reveal(f.ended, "0".repeat(64))],
    ...{ baseline: "AQ005", mutant: "ok" },
  },
  {
    id: "reveal-after-the-round",
    ...body("reveal_guard", "r.state <> 'ended'", "false"),
    as: "app",
    probe: (f) => [reveal(f.round, LINK)],
    ...{ baseline: "AQ005", mutant: "ok" },
  },
  // Identity.
  {
    id: "player-identity",
    ...without("players_guard", "players"),
    probe: (f) => [
      `UPDATE players SET created_at = created_at - interval '1 day' WHERE id = '${f.rich}'`,
    ],
    ...{ baseline: "AQ020", mutant: "ok" },
  },
  {
    id: "session-revocation-is-final",
    ...body(
      "identity_sessions_guard",
      "OLD.revoked_at IS NOT NULL AND (NEW.revoked_at",
      "false AND (NEW.revoked_at",
    ),
    probe: () => ["UPDATE sessions SET revoked_at = NULL, revoked_reason = NULL"],
    ...{ baseline: "AQ020", mutant: "ok" },
  },
  {
    id: "ticket-is-single-use",
    ...body("identity_tickets_guard", "OLD.used_at IS NOT NULL", "false"),
    probe: () => ["UPDATE ws_tickets SET used_at = now()"],
    ...{ baseline: "AQ020", mutant: "ok" },
  },
  // The verification records.
  {
    id: "run-names-the-epoch",
    ...body(
      "verification_record_guard",
      "IF NEW.authority_epoch IS DISTINCT FROM",
      "IF false AND NEW.authority_epoch IS DISTINCT FROM",
    ),
    as: "verifier",
    probe: () => [verificationRun("full", 2)],
    ...{ baseline: "AQ050", mutant: "ok" },
  },
  {
    id: "incremental-run-needs-a-full-one",
    ...body("verification_record_guard", "NEW.kind = 'incremental' AND", "false AND"),
    as: "verifier",
    probe: () => [verificationRun("incremental")],
    ...{ baseline: "AQ050", mutant: "ok" },
  },
  {
    id: "trusted-position-never-lower",
    ...body("verification_record_guard", "NEW.ledger_position < trusted.ledger_position", "false"),
    as: "verifier",
    probe: () => [verificationRun("full"), consistentResult(5)],
    ...{ baseline: "AQ051", mutant: "ok" },
  },
  {
    id: "run-writer",
    ...sql(
      "ALTER TABLE verification_runs DROP CONSTRAINT verification_runs_writer",
      "constraint-integrity",
    ),
    probe: () => [verificationRun("full")],
    ...{ baseline: "23514", mutant: "ok" },
  },
  {
    id: "clearance-guard",
    ...without("verification_clearances_guard", "verification_clearances"),
    probe: () => [
      ...[from("verifier"), verificationRun("full"), DISCREPANCY, from("recovery")],
      `INSERT INTO verification_clearances (result_id, fingerprint, clean_run_id, approval)
       SELECT id, fingerprint, (SELECT min(id) FROM verification_runs), 'mutant-probe'
         FROM verification_results WHERE outcome = 'discrepancy'`,
    ],
    ...{ baseline: "AQ052", mutant: "23502" },
  },
  // Privileges.
  {
    id: "app-may-delete-entries",
    ...sql(`GRANT DELETE ON ledger_entries TO ${ROLES.app}`, "privilege-excess"),
    as: "app",
    probe: () => ["DELETE FROM ledger_entries"],
    ...{ baseline: "42501", mutant: "AQ002" },
  },
  {
    id: "app-may-create-players",
    ...sql(`GRANT INSERT ON players TO ${ROLES.app}`, "privilege-excess"),
    as: "app",
    probe: () => [`INSERT INTO players (id, kind) VALUES ('${BET}', 'guest')`],
    ...{ baseline: "42501", mutant: "ok" },
  },
  {
    id: "app-may-clear",
    ...sql(`GRANT INSERT ON verification_clearances TO ${ROLES.app}`, "privilege-excess"),
    as: "app",
    probe: () => [
      `INSERT INTO verification_clearances (result_id, fingerprint, clean_run_id, approval)
       VALUES (0, 'x', 0, 'mutant-probe')`,
    ],
    ...{ baseline: "42501", mutant: "AQ052" },
  },
  {
    id: "row-security",
    ...sql("ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY", "constraint-integrity"),
    as: "app",
    probe: (f) => post(stake(f)),
    ...{ baseline: "ok", mutant: "42501" },
  },
];

/** Policed functions without a mutant of their own, and where they are tested. The sweep has them. */
const EXEMPT_FUNCTIONS: Readonly<Record<string, string>> = {
  aquadive_assert: "test/persistence/single-trip.test.ts",
};
/** Invariants that no change to the schema can show. */
const EXEMPT_INVARIANTS: Readonly<Record<string, string>> = {
  "FI-9": "static: test/ledger/boundaries.test.ts (only the PostgreSQL store is durable)",
};

/** What noticed a mutant whose probe ended with `code`. Empty: a survivor. */
function noticedBy(m: Pick<Mutant, "baseline">, code: string, policy: string[], codes: string[]) {
  return [
    ...(policy.length > 0 ? ["policy"] : []),
    ...(codes.length > 0 ? ["reconcile"] : []),
    ...(code !== "ok" && m.baseline !== "ok" ? ["next-layer"] : []),
  ];
}
/** "<table>.<name>" of every constraint, index or column the policy pins, or of those that match. */
const policed = (kind: "constraints" | "indexes" | "columns", which = /^/) =>
  POLICY[kind].filter((e) => which.test(e)).map((e) => /^\w+ (\w+\.\w+) /.exec(e)![1]!);
/** The columns of the primary keys. */
const KEY_COLUMNS = new Set(
  POLICY.constraints.flatMap((e) => {
    const m = /^constraint (\w+)\.\w+ .* PRIMARY KEY \((.+)\)$/.exec(e);
    return m === null ? [] : m[2]!.split(", ").map((c) => `${m[1]}.${c}`);
  }),
);

// ── Without a database ──────────────────────────────────────────────────────────────────────────

/** The text of the last CREATE of a function in the migrations: header and body. */
function lastDefinition(fn: string): string {
  let last = "";
  for (const { sql: text } of FILES as readonly { sql: string }[]) {
    const pattern = new RegExp(
      `CREATE (?:OR REPLACE )?FUNCTION ${fn}\\([\\s\\S]*?\\nEND \\$\\$;`,
      "g",
    );
    for (const m of text.matchAll(pattern)) last = m[0];
  }
  return last;
}
const occurrences = (text: string, part: string) => text.split(part).length - 1;
/** Trigger name → its function, from the policy. */
const TRIGGER_FUNCTIONS = new Map(
  POLICY.triggers.map((e) => {
    const m = /^trigger O public\.(\w+) .* TRIGGER (\w+) .* ON public\.(\w+) /.exec(e)!;
    return [`${m[3]}.${m[2]}`, m[1]!] as const;
  }),
);

describe("the mutation inventory without a database", () => {
  it("runs only when asked for; an incomplete request is an error, not a skip", () => {
    const complete = {
      AQUADIVE_PG_MUTATION: "1",
      AQUADIVE_PG_TEST_URL: "postgres://127.0.0.1/x",
      AQUADIVE_PG_EXPECT_SYSTEM_ID: "7",
    };
    expect(asked({})).toBe(false);
    expect(asked({ ...complete, AQUADIVE_PG_MUTATION: undefined })).toBe(false);
    expect(asked(complete)).toBe(true);
    for (const key of ["AQUADIVE_PG_TEST_URL", "AQUADIVE_PG_EXPECT_SYSTEM_ID"]) {
      expect(() => asked({ ...complete, [key]: undefined })).toThrow(key);
    }
  });

  it("every mutant is named once and is expected to be noticed", () => {
    expect(new Set(MUTANTS.map((m) => m.id)).size).toBe(MUTANTS.length);
    for (const m of MUTANTS) {
      const codes = m.reconcile === "unreadable" ? ["unreadable"] : [...(m.reconcile ?? [])];
      const by = noticedBy(m, m.mutant, [...m.policy], codes);
      expect(by, m.id).not.toEqual([]);
      expect(m.policy, m.id).not.toEqual([]); // since its extension O-6 sees every one of them
    }
  });

  it("every changed protection exists in the migrations or the policy exactly as named", () => {
    for (const { id, change } of MUTANTS) {
      if ("fn" in change) {
        expect(occurrences(lastDefinition(change.fn), change.find), id).toBe(1);
      } else if ("trigger" in change) {
        expect(TRIGGER_FUNCTIONS.has(`${change.on}.${change.trigger}`), id).toBe(true);
      } else if ("sql" in change) {
        const named = /DROP CONSTRAINT (\w+)/.exec(change.sql)?.[1];
        if (named !== undefined) {
          expect(policed("constraints").some((c) => c.endsWith(`.${named}`))).toBe(true);
        }
      }
    }
  });

  it("every function O-6 pins is mutated, by body or by its trigger, or is exempt by name", () => {
    const covered = new Set(
      MUTANTS.flatMap(({ change }) => {
        if ("fn" in change) return [change.fn];
        return "trigger" in change
          ? [TRIGGER_FUNCTIONS.get(`${change.on}.${change.trigger}`)!]
          : [];
      }),
    );
    const pinned = POLICY.functions.map((e) => /^function public\.(\w+)\(/.exec(e)![1]!);
    expect(pinned).toHaveLength(25);
    expect(pinned.filter((fn) => !covered.has(fn)).sort()).toEqual(
      Object.keys(EXEMPT_FUNCTIONS).sort(),
    );
  });

  it("FI-4 … FI-9 are each covered by a mutant, or exempt by name", () => {
    const covered = new Set(MUTANTS.flatMap((m) => m.fi?.split(" ") ?? []));
    for (const fi of ["FI-4", "FI-5", "FI-6", "FI-7", "FI-8", "FI-9"]) {
      expect(covered.has(fi) !== fi in EXEMPT_INVARIANTS, fi).toBe(true);
    }
  });

  it("a mutant nobody notices is a survivor", () => {
    expect(noticedBy({ baseline: "23514" }, "ok", [], [])).toEqual([]);
    expect(noticedBy({ baseline: "ok" }, "22012", [], [])).toEqual([]);
    expect(noticedBy({ baseline: "AQ030" }, "AQ031", [], [])).toEqual(["next-layer"]);
  });
});

// ── On PostgreSQL ───────────────────────────────────────────────────────────────────────────────

const describeMutation = process.env.AQUADIVE_PG_MUTATION === "1" ? describe : describe.skip;

describeMutation("database mutations on PostgreSQL", () => {
  let db: LedgerTestDatabase | null = null;
  let root: Pool;
  let f: Fixture;
  let before: unknown;

  /** `work` as the superuser in one transaction, ALWAYS rolled back. */
  async function rolledBack<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await root.connect();
    try {
      await tx.query("BEGIN");
      return await work(tx);
    } finally {
      const gone = await tx.query("ROLLBACK").then(
        () => false,
        () => true,
      );
      tx.release(gone);
    }
  }
  const become = (tx: PoolClient, login: RoleKey) =>
    tx.query(`SET LOCAL SESSION AUTHORIZATION '${ROLES[login]}'`);

  async function apply(tx: PoolClient, change: Change): Promise<void> {
    if ("sql" in change) {
      await tx.query(change.sql);
    } else if ("trigger" in change) {
      await tx.query(`DROP TRIGGER ${change.trigger} ON ${change.on}`);
    } else if ("fn" in change) {
      const r = await tx.query(
        `SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`,
        [change.fn],
      );
      const def = r.rows[0]?.def as string;
      if (r.rowCount !== 1 || occurrences(def, change.find) !== 1) throw new Error("no such text");
      await tx.query(def.replace(change.find, () => change.replace));
    } else {
      const r = await tx.query(
        `SELECT format('ALTER TABLE %s DROP CONSTRAINT %I', c.conrelid::regclass, c.conname) AS sql
           FROM pg_constraint c
          WHERE c.conrelid = $1::regclass AND c.contype::text = $2
            AND position($4::text IN pg_get_constraintdef(c.oid)) > 0
            AND (SELECT string_agg(a.attname, ' ' ORDER BY a.attname::text COLLATE "C")
                   FROM pg_attribute a
                  WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = $3`,
        [change.on, change.constraint, change.columns, change.contains ?? ""],
      );
      if (r.rowCount !== 1) throw new Error("not exactly one such constraint");
      await tx.query(r.rows[0].sql as string);
    }
  }

  /** The SQLSTATE of the first refusal, the checks at COMMIT included, or "ok". */
  async function attempt(tx: PoolClient, m: Mutant): Promise<string> {
    try {
      if (m.as !== undefined) await become(tx, m.as);
      for (const s of m.probe(f)) await tx.query(s);
      await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
      await tx.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
      return "ok";
    } catch (error) {
      return sqlState(error) ?? "no-sqlstate";
    }
  }

  /** reconcile() on what the open transaction sees, read by the store's own snapshot. */
  async function findings(tx: PoolClient): Promise<string[]> {
    const client: LedgerClient = {
      query: (text, values) =>
        /^(BEGIN|COMMIT|ROLLBACK)\b/.test(text)
          ? Promise.resolve({ rows: [], rowCount: 0, command: "" })
          : tx.query(text, values),
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    };
    const times = await tx.query(
      `SELECT seq::text AS seq, (extract(epoch FROM created_at) * 1000000)::bigint::text AS us
         FROM ledger_transactions`,
    );
    const createdAtUs = new Map(
      (times.rows as { seq: string; us: string }[]).map((r) => [BigInt(r.seq), BigInt(r.us)]),
    );
    let snapshot;
    try {
      const store = new PgLedgerStore({ connect: async () => client, query: client.query });
      snapshot = await store.snapshot();
    } catch {
      return ["unreadable"];
    }
    const r = reconcile({ ...snapshot, createdAtUs }, { economySinceUs: 0n });
    return [...new Set(r.findings.map((x) => x.code as string))].sort();
  }

  /** What O-6 finds, as the app login, in the open transaction. */
  async function policyFindings(tx: PoolClient): Promise<string[]> {
    await become(tx, "app");
    await tx.query("SET LOCAL search_path = pg_catalog, pg_temp");
    const found: PrivilegeFinding[] = [];
    await checkPrivilegePolicy(tx, { role: "app", migrations: FILES }, found);
    return [...new Set(found.map((x) => x.reason as string))].sort();
  }

  /** Every definition, privilege and row the mutants touch, as digests. */
  async function fingerprint(): Promise<unknown> {
    const digest = (what: string, from: string) =>
      `(SELECT md5(string_agg(x, E'\\n' ORDER BY x COLLATE "C")) FROM (SELECT ${what} AS x FROM ${from}) s)`;
    const ours = "relnamespace = 'public'::regnamespace";
    const tables = [
      ...["ledger_currencies", "ledger_accounts", "ledger_transactions", "ledger_entries"],
      ...["authority_lease", "audit_log", "rounds", "round_reveals", "players", "sessions"],
      ...["ws_tickets", "verification_runs", "verification_results", "verification_clearances"],
    ];
    const r = await root.query(
      `SELECT ${digest("pg_get_functiondef(p.oid) || coalesce(p.proacl::text, '')", "pg_proc p WHERE p.pronamespace = 'public'::regnamespace")} AS functions,
              ${digest("pg_get_triggerdef(t.oid) || t.tgenabled::text", `pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.${ours}`)} AS triggers,
              ${digest("c.conrelid::regclass::text || c.conname || pg_get_constraintdef(c.oid)", "pg_constraint c WHERE c.connamespace = 'public'::regnamespace")} AS constraints,
              ${digest("pg_get_indexdef(i.indexrelid)", `pg_index i JOIN pg_class c ON c.oid = i.indrelid WHERE c.${ours}`)} AS indexes,
              ${digest("c.relname::text || coalesce(c.relacl::text, '') || c.relrowsecurity::text || c.relpersistence::text", `pg_class c WHERE c.${ours}`)} AS relations,
              ${digest("a.attrelid::regclass::text || a.attname || a.atttypid::text || a.attnotnull::text || a.attidentity::text || a.atthasdef::text || coalesce(a.attacl::text, '')", `pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.attnum > 0 AND c.${ours}`)} AS columns,
              ${tables.map((t) => `${digest("t::text", `public.${t} t`)} AS rows_${t}`).join(", ")}`,
    );
    return r.rows[0];
  }

  beforeAll(async () => {
    asked(process.env);
    db = await ledgerDatabase();
    const { admin } = db;
    const system = await admin.query(
      "SELECT system_identifier::text AS id, current_database() AS name FROM pg_control_system()",
    );
    if (
      system.rows[0].id !== process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ||
      system.rows[0].name !== db.name ||
      !/^aqd_t_[0-9a-f]{12}$/.test(db.name)
    ) {
      throw new Error("not the disposable database: nothing is changed");
    }
    root = db.pool({ max: 1, idleInTransactionMs: 60_000, statementTimeoutMs: 30_000 });
    await setLease(admin, 1n);
    const round = await addRound(admin, 1n);
    const ended = await addRound(admin, 1n);
    const app = db.rolePool("app", { max: 2 });
    for (const set of [
      "state = 'diving'",
      "state = 'crashed'",
      "state = 'ended', outcome = 'crash', ended_tick = 9, reveal_status = 'deferred'",
    ]) {
      await app.query(`UPDATE rounds SET ${set} WHERE round_number = $1`, [`${ended}`]);
    }

    const [rich, other, poor, cooling, busy, full, fresh] = (await addPlayers(admin, 7)) as [
      ...[string, string, string, string, string, string, string],
    ];
    const wallet = new AquaCoinWallet(new PgLedgerStore(app));
    const ok = (r: { status: string }) => {
      if (r.status !== "ok") throw new Error(`fixture: ${r.status}`);
    };
    const own = (playerId: string, currency: string = AQC) => ({
      ...{ playerId, currency, authorityEpoch: 1n },
    });
    const bet = async (player: string, stakeMinor: bigint, currency: string = AQC) => {
      const betId = randomUUID();
      const command = { ...own(player, currency), betId, stakeMinor, roundNumber: round };
      ok(await wallet.reserveStake(command));
      return betId;
    };
    const lose = async (player: string, amount: bigint, currency: string = AQC) => {
      const betId = await bet(player, amount, currency);
      ok(await wallet.settleLoss({ ...own(player, currency), betId }));
      return betId;
    };
    for (const p of [rich, other]) {
      ok(await wallet.grant({ ...own(p, TEST_CURRENCY), amountMinor: 1_000n }));
    }
    const openBet = await bet(rich, 100n, TEST_CURRENCY);
    const lostBet = await lose(rich, 50n, TEST_CURRENCY);
    for (const p of [poor, cooling, busy, full]) ok(await wallet.grantInitial(own(p)));
    for (const p of [poor, cooling]) await lose(p, 100_000n);
    ok(await wallet.replenish({ ...own(cooling), requestId: randomUUID() }));
    await lose(cooling, 50_000n);
    const busyBet = await bet(busy, 99_500n);

    const session = randomUUID();
    await admin.query(
      `INSERT INTO sessions (id, player_id, token_hash, expires_at)
       VALUES ($1, $2, sha256('session'), now() + interval '1 hour')`,
      [session, rich],
    );
    await admin.query(
      `INSERT INTO ws_tickets (ticket_hash, session_id, expires_at)
       VALUES (sha256('ticket'), $1, now() + interval '20 seconds')`,
      [session],
    );
    await admin.query("UPDATE ws_tickets SET used_at = now()");
    await admin.query("UPDATE sessions SET revoked_at = now(), revoked_reason = 'logout'");

    const verifier = db.rolePool("verifier", { max: 1 });
    await verifier.query(verificationRun("full"));
    await verifier.query(consistentResult(10));

    f = {
      ...{ round, ended, rich, openBet, lostBet, other },
      ...{ poor, cooling, busy, busyBet, full, fresh },
    };
    before = await fingerprint();
  }, 120_000);

  afterAll(async () => {
    if (db === null) return;
    const { name } = db;
    await db.drop();
    const check = new Client({ connectionString: PG_URL });
    await check.connect();
    try {
      const r = await check.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
      expect(r.rowCount).toBe(0);
    } finally {
      await check.end();
    }
  }, 60_000);

  it("unchanged, the fixture is consistent and O-6 finds nothing", async () => {
    expect(await rolledBack(findings)).toEqual([]);
    expect(await rolledBack(policyFindings)).toEqual([]);
  });

  it("every mutant ends exactly as expected; none survives unnoticed", async () => {
    const unexpected: string[] = [];
    const survivors: string[] = [];
    for (const m of MUTANTS) {
      let seen: { baseline: string; mutant: string; policy: string[]; reconcile: string[] };
      try {
        // Its own evidence each time (migration 0014): the fixture's counts for 180 seconds.
        const baseline = await rolledBack(async (tx) => {
          await verifiedIn(tx);
          return attempt(tx, m);
        });
        const [mutant, codes] = await rolledBack(async (tx) => {
          await verifiedIn(tx);
          await apply(tx, m.change);
          const code = await attempt(tx, m);
          return [code, code === "ok" ? await findings(tx) : []] as const;
        });
        const policy = await rolledBack(async (tx) => {
          await apply(tx, m.change);
          return policyFindings(tx);
        });
        seen = { baseline, mutant, policy, reconcile: codes };
      } catch (error) {
        unexpected.push(`${m.id}: not run (${sqlState(error) ?? (error as Error).message})`);
        continue;
      }
      const wanted = m.reconcile === "unreadable" ? ["unreadable"] : (m.reconcile ?? []);
      const matches =
        seen.baseline === m.baseline &&
        seen.mutant === m.mutant &&
        JSON.stringify(seen.policy) === JSON.stringify([...m.policy].sort()) &&
        wanted.every((code) => seen.reconcile.includes(code));
      const by = noticedBy(m, seen.mutant, seen.policy, seen.reconcile);
      if (!matches) unexpected.push(m.id);
      if (by.length === 0) survivors.push(m.id);
      console.log(`MUTANT-OBS ${JSON.stringify({ id: m.id, ...seen, noticedBy: by, matches })}`);
    }
    console.log(`MUTANT-OBS ${JSON.stringify({ mutants: MUTANTS.length, unexpected, survivors })}`);
    expect({ unexpected, survivors }).toEqual({ unexpected: [], survivors: [] });
  }, 300_000);

  /** Applies each change alone; `<name> → what O-6 finds`. */
  async function sweep(changes: readonly { name: string; sql: string }[]) {
    const seen = new Map<string, string[]>();
    for (const c of changes) {
      const found = await rolledBack(async (tx) => {
        await tx.query(c.sql);
        return policyFindings(tx);
      });
      seen.set(c.name, found);
    }
    return seen;
  }
  const list = async (text: string) =>
    (await root.query(text)).rows as { name: string; sql: string }[];

  it("sweep: O-6 sees every disabled trigger and every changed function", async () => {
    const triggers = await sweep(
      await list(
        `SELECT c.relname || '.' || t.tgname AS name,
                format('ALTER TABLE %s DISABLE TRIGGER %I', t.tgrelid::regclass, t.tgname) AS sql
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace`,
      ),
    );
    expect([...triggers.keys()].sort()).toEqual([...TRIGGER_FUNCTIONS.keys()].sort());
    for (const [name, found] of triggers) expect(found, name).toEqual(["trigger-integrity"]);

    const functions = await list(
      `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS sql FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace`,
    );
    expect(functions).toHaveLength(POLICY.functions.length);
    const changed = await sweep(
      functions.map((x) => ({ ...x, sql: x.sql.replace(/\nBEGIN\n/, "\nBEGIN\n  NULL;\n") })),
    );
    for (const [name, found] of changed) expect(found, name).toEqual(["function-integrity"]);
  }, 300_000);

  /** Every change alone must be found, for `reason` and nothing else. What is not seen is printed. */
  async function expectSeen(
    what: string,
    seen: ReadonlyMap<string, readonly string[]>,
    names: readonly string[],
    reason: PrivilegeReason,
  ) {
    const blind = [...seen].filter(([, found]) => found.length === 0).map(([name]) => name);
    console.log(
      `MUTANT-OBS ${JSON.stringify({ sweep: what, changes: seen.size, blind: blind.sort() })}`,
    );
    expect([...seen.keys()].sort()).toEqual([...names].sort());
    expect(blind).toEqual([]);
    for (const [name, found] of seen) expect(found, name).toEqual([reason]);
  }

  it("sweep: O-6 sees the loss of every constraint and of every index", async () => {
    const constraints = await sweep(
      await list(
        `SELECT t.relname || '.' || c.conname AS name,
                format('ALTER TABLE %s DROP CONSTRAINT %I CASCADE', c.conrelid::regclass, c.conname) AS sql
           FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
          WHERE c.connamespace = 'public'::regnamespace AND c.contype IN ('c', 'f', 'p', 'u')
          UNION ALL
         SELECT t.relname || '.' || x.relname, format('DROP INDEX %s', i.indexrelid::regclass)
           FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid JOIN pg_class x ON x.oid = i.indexrelid
          WHERE t.relnamespace = 'public'::regnamespace
            AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)`,
      ),
    );
    const names = new Set([...policed("constraints"), ...policed("indexes")]);
    expect(names.size).toBe(120 + 14); // 14 indexes belong to no constraint
    await expectSeen("constraints and indexes", constraints, [...names], "constraint-integrity");
  }, 300_000);

  it("sweep: O-6 sees a constraint that is weaker under its own name, and one not validated", async () => {
    const again = async (weaker: (definition: string) => string) =>
      sweep(
        (
          await list(
            `SELECT t.relname || '.' || c.conname AS name,
                    format('ALTER TABLE %s DROP CONSTRAINT %I; ALTER TABLE %s ADD CONSTRAINT %I ',
                      c.conrelid::regclass, c.conname, c.conrelid::regclass, c.conname)
                      || '|' || pg_get_constraintdef(c.oid) AS sql
               FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
              WHERE c.connamespace = 'public'::regnamespace AND c.contype = 'c'`,
          )
        ).map(({ name, sql: text }) => {
          const [change, definition] = [
            text.slice(0, text.indexOf("|")),
            text.slice(text.indexOf("|") + 1),
          ];
          return { name, sql: change + weaker(definition) };
        }),
      );
    const checks = policed("constraints", / index=none CHECK /);
    const always = await again((d) => d.replace(/^CHECK \(([\s\S]*)\)$/, "CHECK (($1) OR true)"));
    await expectSeen("weaker CHECK, same name", always, checks, "constraint-integrity");
    const unproved = await again((d) => `${d} NOT VALID`);
    await expectSeen("CHECK not validated", unproved, checks, "constraint-integrity");
  }, 300_000);

  it("sweep: O-6 sees every unique index that is replaced by a plain one of the same name", async () => {
    const plain = await sweep(
      await list(
        `SELECT t.relname || '.' || x.relname AS name,
                format('DROP INDEX %s; ', i.indexrelid::regclass)
                  || replace(pg_get_indexdef(i.indexrelid), 'CREATE UNIQUE INDEX', 'CREATE INDEX') AS sql
           FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid JOIN pg_class x ON x.oid = i.indexrelid
          WHERE t.relnamespace = 'public'::regnamespace AND i.indisunique
            AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)`,
      ),
    );
    const keys = new Set(policed("constraints"));
    const unique = policed("indexes", / unique=true /).filter((n) => !keys.has(n));
    await expectSeen("unique index made plain", plain, unique, "constraint-integrity");
  }, 300_000);

  it("sweep: O-6 sees every column's NOT NULL, default, identity and name", async () => {
    const columns = (change: string, where: string) =>
      list(
        `SELECT c.relname || '.' || a.attname AS name,
                format('ALTER TABLE %s ${change}', a.attrelid::regclass, a.attname) AS sql
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
            AND a.attnum > 0 AND NOT a.attisdropped AND ${where}`,
      );
    const nullable = await sweep(
      (
        await columns("ALTER COLUMN %I DROP NOT NULL", "a.attnotnull AND a.attidentity = ''")
      ).filter(
        ({ name }) => !KEY_COLUMNS.has(name), // PostgreSQL refuses it
      ),
    );
    const required = policed("columns", / notnull=true identity=- /);
    await expectSeen(
      ...(["NOT NULL dropped", nullable, required.filter((n) => !KEY_COLUMNS.has(n))] as const),
      "column-integrity",
    );
    const bare = await sweep(await columns("ALTER COLUMN %I DROP DEFAULT", "a.atthasdef"));
    await expectSeen(
      ...(["default dropped", bare, policed("columns", / default=(?!-$)/)] as const),
      "column-integrity",
    );
    const chosen = await sweep(
      await columns("ALTER COLUMN %I SET GENERATED BY DEFAULT", "a.attidentity <> ''"),
    );
    await expectSeen(
      ...(["identity may be chosen", chosen, policed("columns", / identity=a /)] as const),
      "column-integrity",
    );
    // A new name also changes the constraints, indexes and triggers that print it. Not
    // schema_migrations, whose columns the check itself reads by name.
    const renamed = await sweep(
      await columns("RENAME COLUMN %I TO mutant_column", "c.relname <> 'schema_migrations'"),
    );
    expect(renamed.size).toBe(130 - 3);
    for (const [name, found] of renamed) expect(found, name).toContain("column-integrity");
  }, 300_000);

  it("sweep: O-6 sees every UNLOGGED table, every changed sequence", async () => {
    // PostgreSQL refuses it for a table that a logged one references: those keys go first.
    const unlogged = await sweep(
      await list(
        `SELECT t.relname AS name,
                coalesce((SELECT string_agg(format('ALTER TABLE %s DROP CONSTRAINT %I; ',
                                    k.conrelid::regclass, k.conname), '')
                            FROM pg_constraint k WHERE k.confrelid = t.oid), '')
                  || format('ALTER TABLE %s SET UNLOGGED', t.oid::regclass) AS sql
           FROM pg_class t WHERE t.relnamespace = 'public'::regnamespace AND t.relkind = 'r'`,
      ),
    );
    expect(unlogged.size).toBe(16);
    for (const [name, found] of unlogged) expect(found, name).toContain("storage-integrity");
    for (const change of ["CYCLE", "INCREMENT BY 2", "SET UNLOGGED"]) {
      const sequences = await sweep(
        await list(
          `SELECT s.relname AS name, format('ALTER SEQUENCE %s ${change}', s.oid::regclass) AS sql
             FROM pg_class s WHERE s.relnamespace = 'public'::regnamespace AND s.relkind = 'S'`,
        ),
      );
      expect(sequences.size).toBe(7);
      for (const [name, found] of sequences) expect(found, name).toEqual(["storage-integrity"]);
    }
  }, 300_000);

  it("nothing is left: every definition, privilege and row is as before", async () => {
    expect(await fingerprint()).toEqual(before);
  });
});
