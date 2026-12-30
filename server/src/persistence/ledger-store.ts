// PostgreSQL LedgerStore (P8-9b Stage A; migration 0006; gate G-1 – G-10). PLAY MONEY ONLY;
// LOCAL DEVELOPMENT ONLY.
//
// NOT WIRED. Nothing in the server constructs PgLedgerStore or imports this file (gateway, HTTP,
// identity, startup, Round Authority, scheduler: test/ledger/boundaries.test.ts). It runs as the
// least-privilege runtime role (aquadive_app) on a loopback pool (persistence/db.ts), and the
// database enforces every ledger rule again (migration 0006 R-1 – R-8): this file is the
// mechanism, the database is the backstop.
//
// One unit = one PostgreSQL transaction at READ COMMITTED on one pooled connection:
//
//   BEGIN ISOLATION LEVEL READ COMMITTED
//   1  player account: SELECT … FOR UPDATE, or (none) INSERT 0/0 ON CONFLICT DO NOTHING + FOR UPDATE
//   2  idempotency / stake / terminal lookups     each a new statement: a new snapshot that sees
//                                                 every unit that held the account before
//   2b a replenishment (migration 0012): what decides it, by the database's clock
//   3  every kind, grants included: the P8-7 lease check   G-2: … epoch … FOR KEY SHARE (0 rows:
//                                                 fenced). The epoch is the plan's, never a read one
//   4  INSERT the transaction (fence triggers: epoch, expiry and the holder's login, migration
//      0011; AQ001 → fenced), its legs, the projection. A stake also needs `mayStake`, asked right
//      before it, and passes the guards of migration 0014: valid ledger verification, and its round
//      in `betting` (AQ071 → StakeRefusedError). No other kind does
//   COMMIT — sent alone, and only if ≥ 1 append succeeded, nothing was fenced and no statement
//   failed; otherwise ROLLBACK (a refused, replayed or fenced unit leaves nothing, not even an
//   empty account: G-4; migration 0006 refuses one at COMMIT too).
//
// Serialization (O-9 Option C; it replaces the advisory subject lock of G-1). The player account row
// (player, currency) is the one lock of a unit, taken before its first lookup: a lookup or an append
// without it is a defect. Every fact of a bet names the same account (migration 0006 R-4, AQ030), so
// all units of one bet serialize on it, settlements without a player leg (a loss) included: a void
// waits for a stake still in flight and then sees it committed, or sees nothing. Two units that
// create the same absent account serialize on its unique index; the second then locks the committed
// row, or creates it itself if the first rolled back.
//
// Units on DIFFERENT accounts are not serialized. If two of them carry one idempotency key (one bet
// id for two players or currencies; one player's initial grant in two currencies) and both looked
// before either committed, the later INSERT waits on the key's unique index: if the first commits,
// it fails (23505) as `rejected` and is rolled back whole; if the first rolls back, it proceeds. The
// next attempt of the refused command finds the committed key and is a `conflict` (owner decision
// D3). On ONE account a unique violation is a defect; it is never reported as a replay.
//
// Lock order (G-3), the same in every unit: player account row FOR UPDATE → lease row FOR KEY SHARE
// → for a stake, its round FOR NO KEY UPDATE (then the inserts: unique keys and foreign-key KEY SHARE locks). A unit holds one player account
// at most. Taking the lease first and an account second (LeaseKeeper.fenced() around a ledger unit)
// would invert it: P8-10 must not do that.
//
// Failures (store.ts; gate §3.10):
//   unavailable    the pool or BEGIN failed, a statement failed for an operational reason (lock or
//                  statement timeout, serialization, connection loss before COMMIT, no SQLSTATE),
//                  COMMIT answered 40001 / 40P01: rolled back, nothing applied;
//   rejected       a statement broke a rule (class 22 / 23, 42501, AQ0xx), COMMIT was refused by
//                  a deferred check (class 23, AQ0xx) or answered ROLLBACK, or the unit itself was
//                  misused: rolled back, nothing applied; a defect to investigate, except the
//                  cross-account key race above;
//   indeterminate  COMMIT was sent and no usable answer came back (connection lost, 08xxx, 57P0x,
//                  no SQLSTATE, anything else): it may or may not have committed. Nothing is
//                  retried here: the caller retries the SAME command and its key decides.
// A connection whose state is uncertain (a failed ROLLBACK, an error event, any COMMIT failure)
// is destroyed, never returned to the pool.
//
// 64-bit values cross the driver as text both ways and become `bigint` through a strict pattern;
// no amount is ever a JavaScript number.

import {
  isGrantAmountAllowed,
  REPLENISHMENT_BALANCE_BELOW_MINOR,
  type ReplenishmentState,
} from "../ledger/economy";
import { grantKey, isAuthorityEpoch, isLedgerId, parseGrantKey } from "../ledger/keys";
import { isCurrencyCode } from "../ledger/money";
import { playerDelta, validatePosting } from "../ledger/posting";
import type { LedgerSnapshot } from "../ledger/reconcile";
import {
  LedgerStoreError,
  type AppendResult,
  type EconomyScope,
  type EconomyStore,
  type LedgerStore,
  type LedgerStoreFailure,
} from "../ledger/store";
import type {
  AccountRef,
  Entry,
  LedgerTransaction,
  PlayerAccountState,
  PostingPlan,
  SystemAccountOwner,
  TransactionKind,
} from "../ledger/types";
import { sqlState } from "./db";

/** The result fields this store reads (pg's QueryResult satisfies it). */
export interface LedgerQueryResult {
  readonly rows: Record<string, unknown>[];
  readonly rowCount: number | null;
  readonly command: string;
}

/** The connection operations this store uses (pg's PoolClient satisfies it). */
export interface LedgerClient {
  query(text: string, values?: unknown[]): Promise<LedgerQueryResult>;
  release(destroy?: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

/** The pool operations this store uses (pg's Pool satisfies it). */
export interface LedgerPool {
  connect(): Promise<LedgerClient>;
  query(text: string, values?: unknown[]): Promise<LedgerQueryResult>;
}

const TERMINAL_SQL = "('cashout', 'loss', 'jackpot', 'void')";
const KINDS: readonly TransactionKind[] = ["grant", "stake", "cashout", "loss", "jackpot", "void"];
const SYSTEM_OWNERS: readonly SystemAccountOwner[] = ["house", "escrow", "issuance"];
const INT64_TEXT = /^-?[0-9]{1,19}$/;
const BET_KEY = /^(?:stake|cashout|loss|jackpot|void):([0-9a-f-]{36})$/;

const SELECT_TRANSACTION = `SELECT t.seq::text AS seq, t.idempotency_key AS key, t.digest, t.kind,
       t.player_id::text AS player_id, t.currency, t.bet_id::text AS bet_id,
       t.round_number::text AS round_number, t.authority_epoch::text AS authority_epoch,
       t.amount_minor::text AS amount_minor, t.stake_minor::text AS stake_minor,
       (SELECT json_agg(json_build_array(a.owner_kind, a.player_id::text, e.currency,
                                         e.amount_minor::text) ORDER BY e.leg)
          FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
         WHERE e.tx_seq = t.seq) AS entries
  FROM ledger_transactions t`;

/**
 * What decides a replenishment of one account (economy.ts), in one statement under its lock. now() is
 * the start of this unit, as in migration 0012's trigger; the time left is rounded up to 1 ms.
 * Looking for an open bet reads every stake the account ever placed, so it is done (CASE) only if the
 * balance is low and the 24 hours are over: a refusal for one of those reasons stays cheap while the
 * lock is held, and then says nothing about open bets.
 */
const REPLENISHMENT_STATE = `SELECT
  EXISTS (SELECT 1 FROM ledger_transactions t
           WHERE t.idempotency_key = $3 AND t.currency = $2) AS initial_grant,
  CASE WHEN a.balance_minor < ${REPLENISHMENT_BALANCE_BELOW_MINOR} AND c.ms = 0 THEN
    EXISTS (SELECT 1 FROM ledger_transactions s
             WHERE s.player_id = $1::uuid AND s.currency = $2 AND s.kind = 'stake'
               AND NOT EXISTS (SELECT 1 FROM ledger_transactions t
                                WHERE t.bet_id = s.bet_id AND t.kind IN ${TERMINAL_SQL}))
  ELSE false END AS unresolved_bet,
  c.ms::text AS cooldown_ms
  FROM ledger_accounts a,
       (SELECT greatest(0, ceil(1000 * extract(epoch FROM
                          max(t.created_at) + interval '24 hours' - now())))::bigint AS ms
          FROM ledger_transactions t
         WHERE t.player_id = $1::uuid AND t.currency = $2 AND t.kind = 'grant'
           AND t.idempotency_key <> $3) c
 WHERE a.owner_kind = 'player' AND a.player_id = $1::uuid AND a.currency = $2`;

/** The business subject an idempotency key names (`bet:<id>` or `player:<id>`), or null. */
export function subjectOfKey(key: string): string | null {
  const grant = parseGrantKey(key);
  if (grant !== null) return `player:${grant.playerId}`;
  const bet = BET_KEY.exec(key);
  if (bet !== null) return isLedgerId(bet[1]) ? `bet:${bet[1]}` : null;
  return null;
}

/**
 * A stake the database or the caller's own evidence does not admit (P8-9 D-6). Nothing was applied, and
 * the same command may be sent again. Unlike other `rejected` failures it is no defect: betting closed,
 * or new bets are stopped. Accepted stakes and their settlement are not concerned.
 */
export class StakeRefusedError extends LedgerStoreError {
  /** `database`: AQ071. `admission`: `mayStake` did not answer true. */
  constructor(readonly by: "database" | "admission") {
    super("rejected", `stake refused (${by})`);
  }
}

export interface PgLedgerStoreOptions {
  /**
   * Asked synchronously right before a new stake is sent (never for a replay or a settlement): anything
   * but `true`, or a throw, refuses it. It must not query. Whoever wires this store (P8-10) must give
   * it the Authority's own evidence, which the database cannot see; the database applies its own rules
   * (migration 0014) in any case.
   */
  readonly mayStake?: () => boolean;
}

/** How a failed statement inside a unit (before COMMIT) is reported. Nothing was applied. */
export function classifyStatementError(error: unknown): "rejected" | "unavailable" {
  const code = sqlState(error);
  if (code === null) return "unavailable";
  if (code.startsWith("22") || code.startsWith("23") || code.startsWith("AQ") || code === "42501") {
    return "rejected";
  }
  return "unavailable";
}

/** How a failed COMMIT is reported: only an answered refusal proves that nothing was applied. */
export function classifyCommitError(error: unknown): LedgerStoreFailure {
  const code = sqlState(error);
  if (code === null) return "indeterminate";
  if (code.startsWith("23") || code.startsWith("AQ")) return "rejected";
  if (code === "40001" || code === "40P01") return "unavailable";
  return "indeterminate";
}

const statementFailure = (error: unknown, what: string) =>
  new LedgerStoreError(
    classifyStatementError(error),
    `${what} failed (${sqlState(error) ?? "no sqlstate"})`,
  );
const defect = (message: string) => new LedgerStoreError("rejected", message);
const malformed = () => defect("malformed ledger row");

function big(v: unknown): bigint {
  if (typeof v !== "string" || !INT64_TEXT.test(v)) throw malformed();
  return BigInt(v);
}
const optBig = (v: unknown): bigint | null => (v === null ? null : big(v));
function text(v: unknown): string {
  if (typeof v !== "string") throw malformed();
  return v;
}
const optText = (v: unknown): string | null => (v === null ? null : text(v));

function toEntry(raw: unknown): Entry {
  if (!Array.isArray(raw) || raw.length !== 4) throw malformed();
  const [owner, playerId, currency, amount] = raw as unknown[];
  const c = text(currency);
  let account: AccountRef;
  if (owner === "player") {
    account = Object.freeze({ owner: "player", playerId: text(playerId), currency: c });
  } else if (SYSTEM_OWNERS.includes(owner as SystemAccountOwner) && playerId === null) {
    account = Object.freeze({ owner: owner as SystemAccountOwner, currency: c });
  } else {
    throw malformed();
  }
  return Object.freeze({ account, currency: c, amountMinor: big(amount) });
}

function toTransaction(row: Record<string, unknown>): LedgerTransaction {
  const kind = row.kind as TransactionKind;
  if (!KINDS.includes(kind) || !Array.isArray(row.entries)) throw malformed();
  return Object.freeze({
    kind,
    key: text(row.key),
    digest: text(row.digest),
    playerId: text(row.player_id),
    currency: text(row.currency),
    betId: optText(row.bet_id),
    roundNumber: optBig(row.round_number),
    authorityEpoch: optBig(row.authority_epoch),
    amountMinor: big(row.amount_minor),
    stakeMinor: optBig(row.stake_minor),
    entries: Object.freeze((row.entries as unknown[]).map(toEntry)),
    seq: big(row.seq),
  });
}

function freezeTransaction(plan: PostingPlan, seq: bigint): LedgerTransaction {
  const entries = plan.entries.map((e): Entry =>
    Object.freeze({
      account: Object.freeze({ ...e.account }),
      currency: e.currency,
      amountMinor: e.amountMinor,
    }),
  );
  return Object.freeze({ ...plan, entries: Object.freeze(entries), seq });
}

const toAccount = (
  playerId: string,
  currency: string,
  row: Record<string, unknown>,
): PlayerAccountState =>
  Object.freeze({
    playerId,
    currency,
    balanceMinor: big(row.balance_minor),
    ledgerSeq: big(row.ledger_seq),
  });

/** Watches a checked-out connection for an asynchronous error (a drop while idle). */
function watch(client: LedgerClient): { failed(): boolean; off(): void } {
  let failed = false;
  const onError = () => {
    failed = true;
  };
  client.on("error", onError);
  return { failed: () => failed, off: () => void client.off("error", onError) };
}

async function rollback(client: LedgerClient): Promise<boolean> {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

type SystemAccounts = Readonly<Record<SystemAccountOwner, string>>;
const STALE: AppendResult = Object.freeze({ status: "stale-epoch" });

/** One unit's state: what it holds, what it appended, and whether it may still commit. */
class PgUnit {
  appended = 0;
  /** A fenced append: the unit must not commit (the server may also have aborted it). */
  poisoned = false;
  /** The first failure: the unit rolls back and this is thrown, even if `work` swallowed it. */
  failure: LedgerStoreError | null = null;
  private closed = false;
  private inflight: Promise<unknown> | null = null;
  private player: { playerId: string; currency: string; accountId: string } | null = null;

  constructor(
    private readonly client: LedgerClient,
    private readonly store: PgLedgerStore,
  ) {}

  /**
   * Ends the unit: no statement is sent from now on (an operation `work` left running cannot
   * reach the connection after the ROLLBACK or COMMIT, where it would run in autocommit). Waits
   * for such an operation's current statement to settle; true if there was one (a defect).
   */
  async end(): Promise<boolean> {
    this.closed = true;
    const pending = this.inflight;
    if (pending === null) return false;
    await pending.catch(() => undefined);
    return true;
  }

  fail(error: LedgerStoreError): LedgerStoreError {
    this.failure ??= error;
    return error;
  }

  /** One scope operation at a time, never after the unit ended, failed or was fenced. */
  private async run<T>(op: () => Promise<T>): Promise<T> {
    if (this.closed) throw defect("ledger scope used after its unit ended");
    if (this.failure !== null) throw this.failure;
    if (this.poisoned) throw this.fail(defect("the unit was aborted by its authority fence"));
    if (this.inflight !== null) throw this.fail(defect("concurrent operations in one ledger unit"));
    const pending = op();
    this.inflight = pending;
    try {
      return await pending;
    } catch (error) {
      this.fail(error instanceof LedgerStoreError ? error : defect("ledger unit operation failed"));
      throw error;
    } finally {
      this.inflight = null;
    }
  }

  /** Sends one statement of this unit (refused once the unit ended); failures are classified. */
  private async query(sql: string, values: unknown[], what: string): Promise<LedgerQueryResult> {
    if (this.closed) throw defect("ledger unit ended");
    try {
      return await this.client.query(sql, values);
    } catch (error) {
      throw statementFailure(error, what);
    }
  }

  /**
   * The unit's one lock, before any lookup: the player's account row, created at 0/0 (uncommitted,
   * G-4) when it does not exist.
   */
  private async lockPlayer(playerId: string, currency: string): Promise<PlayerAccountState | null> {
    if (!isLedgerId(playerId) || !isCurrencyCode(currency)) throw defect("invalid player account");
    const held = this.player;
    if (held !== null && (held.playerId !== playerId || held.currency !== currency)) {
      throw defect("a ledger unit locks one player account at most");
    }
    const select = `SELECT id::text AS id, balance_minor::text AS balance_minor,
                           ledger_seq::text AS ledger_seq
                      FROM ledger_accounts
                     WHERE owner_kind = 'player' AND player_id = $1::uuid AND currency = $2
                       FOR UPDATE`;
    let r = await this.query(select, [playerId, currency], "player lock");
    if (r.rows.length === 0) {
      await this.query(
        `INSERT INTO ledger_accounts (player_id, currency) VALUES ($1::uuid, $2)
         ON CONFLICT (player_id, currency) WHERE owner_kind = 'player' DO NOTHING`,
        [playerId, currency],
        "player account",
      );
      r = await this.query(select, [playerId, currency], "player lock");
    }
    if (r.rows.length !== 1) throw defect("player account not found after creation");
    const row = r.rows[0]!;
    this.player = { playerId, currency, accountId: text(row.id) };
    const state = toAccount(playerId, currency, row);
    // An account with no transaction yet is "none yet" (store.ts), exactly like the test oracle.
    return state.ledgerSeq === 0n ? null : state;
  }

  /** Every lookup and append runs under the account lock: without it, it could miss a unit in flight. */
  private lockedAccount(): { playerId: string; currency: string; accountId: string } {
    if (this.player === null) throw defect("the player account must be locked first");
    return this.player;
  }

  private async system(currency: string): Promise<SystemAccounts> {
    const cached = this.store.systemAccounts.get(currency);
    if (cached !== undefined) return cached;
    const r = await this.query(
      `SELECT owner_kind, id::text AS id FROM ledger_accounts
        WHERE owner_kind <> 'player' AND currency = $1`,
      [currency],
      "system accounts",
    );
    const found: Partial<Record<SystemAccountOwner, string>> = {};
    for (const row of r.rows) found[row.owner_kind as SystemAccountOwner] = text(row.id);
    if (!SYSTEM_OWNERS.every((o) => found[o] !== undefined) || r.rows.length !== 3) {
      throw defect(`currency ${currency} has no system accounts`);
    }
    const accounts = Object.freeze(found as Record<SystemAccountOwner, string>);
    // System accounts are immutable (migration 0006: no update, no delete): safe to keep.
    this.store.systemAccounts.set(currency, accounts);
    return accounts;
  }

  private async append(plan: PostingPlan): Promise<AppendResult> {
    // Structural backstops before any statement (the database checks all of them again).
    const violation = validatePosting(plan.entries);
    if (violation !== null) throw defect(`${plan.key}: ${violation}`);
    if (plan.entries.some((e) => e.currency !== plan.currency)) {
      throw defect(`${plan.key}: an entry is not in the transaction's currency`);
    }
    // Only a grant committed before migration 0011 has no epoch: nothing new is stored without one.
    const epoch = plan.authorityEpoch;
    if (!isAuthorityEpoch(epoch)) {
      throw defect(`${plan.key}: a new transaction needs its authority epoch`);
    }
    const playerLegs = plan.entries.filter((e) => e.account.owner === "player");
    if (
      playerLegs.some((e) => e.account.owner === "player" && e.account.playerId !== plan.playerId)
    ) {
      throw defect(`${plan.key}: a player leg is not the transaction's player`);
    }
    const subject = plan.kind === "grant" ? `player:${plan.playerId}` : `bet:${plan.betId}`;
    if (subjectOfKey(plan.key) !== subject) throw defect(`${plan.key}: key and plan disagree`);
    const grant = plan.kind === "grant" ? parseGrantKey(plan.key) : null;
    if (grant !== null) {
      // The exact amounts (G2-2), before any statement; migration 0012 refuses the same (AQ043).
      const type = grant.requestId === null ? "initial" : "replenishment";
      if (!isGrantAmountAllowed(type, plan.currency, plan.amountMinor)) {
        throw defect(`${type} grant: not the approved currency and amount`);
      }
    }
    const { playerId, currency, accountId } = this.lockedAccount();
    if (playerId !== plan.playerId || currency !== plan.currency) {
      throw defect(`${plan.key}: the locked account is not the transaction's`);
    }

    // G-2: the P8-7 lease check. KEY SHARE conflicts with a takeover's FOR UPDATE, so a
    // takeover waits for this unit to end: its writes are ordered before the new epoch.
    const fence = await this.query(
      `SELECT 1 FROM authority_lease
        WHERE game = 'aquadive' AND epoch = $1::bigint AND expires_at > now() FOR KEY SHARE`,
      [epoch.toString()],
      "authority fence",
    );
    if (fence.rows.length !== 1) {
      this.poisoned = true;
      return STALE;
    }
    const system = await this.system(plan.currency);

    let seq: bigint;
    if (this.closed) throw defect("ledger unit ended");
    if (plan.kind === "stake" && !this.store.mayStake()) throw new StakeRefusedError("admission");
    try {
      const r = await this.client.query(
        `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
                                          round_number, authority_epoch, amount_minor, stake_minor,
                                          entry_count)
         VALUES ($1, $2, $3, $4::uuid, $5, $6::uuid, $7::bigint, $8::bigint, $9::bigint,
                 $10::bigint, $11::smallint)
         RETURNING seq::text AS seq`,
        [
          plan.key,
          plan.digest,
          plan.kind,
          plan.playerId,
          plan.currency,
          plan.betId,
          plan.roundNumber?.toString() ?? null,
          epoch.toString(),
          plan.amountMinor.toString(),
          plan.stakeMinor?.toString() ?? null,
          `${plan.entries.length}`,
        ],
      );
      seq = big(r.rows[0]?.seq);
    } catch (error) {
      if (error instanceof LedgerStoreError) throw error;
      if (sqlState(error) === "AQ001") {
        // A fence trigger (F-1; also another login's lease, 0011): the server aborted the transaction; nothing of it commits.
        this.poisoned = true;
        return STALE;
      }
      if (sqlState(error) === "AQ071") throw new StakeRefusedError("database");
      throw statementFailure(error, "transaction");
    }

    const accountIds = plan.entries.map((e) =>
      e.account.owner === "player" ? accountId : system[e.account.owner],
    );
    const legs = await this.query(
      `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
       SELECT $1::bigint, v.leg, v.account_id, $2, v.amount_minor
         FROM unnest($3::smallint[], $4::bigint[], $5::bigint[]) AS v(leg, account_id, amount_minor)`,
      [
        seq.toString(),
        plan.currency,
        plan.entries.map((_, i) => `${i + 1}`),
        accountIds,
        plan.entries.map((e) => e.amountMinor.toString()),
      ],
      "entries",
    );
    if (legs.rowCount !== plan.entries.length) throw defect(`${plan.key}: not every leg stored`);

    let account: PlayerAccountState;
    if (playerLegs.length > 0) {
      const delta = playerDelta(plan.entries, plan.playerId, plan.currency);
      const u = await this.query(
        `UPDATE ledger_accounts SET balance_minor = balance_minor + $1::bigint, ledger_seq = $2::bigint
          WHERE id = $3::bigint
          RETURNING balance_minor::text AS balance_minor, ledger_seq::text AS ledger_seq`,
        [delta.toString(), seq.toString(), accountId],
        "projection",
      );
      if (u.rows.length !== 1) throw defect(`${plan.key}: projection matched no account`);
      account = toAccount(plan.playerId, plan.currency, u.rows[0]!);
    } else {
      // No player leg (a loss): the player's account is unchanged; report it as it stands.
      const a = await this.query(
        `SELECT balance_minor::text AS balance_minor, ledger_seq::text AS ledger_seq
           FROM ledger_accounts WHERE id = $1::bigint`,
        [accountId],
        "player account",
      );
      if (a.rows.length !== 1) throw defect(`${plan.key}: the locked account is missing`);
      account = toAccount(plan.playerId, plan.currency, a.rows[0]!);
    }
    this.appended += 1;
    return { status: "appended", transaction: freezeTransaction(plan, seq), account };
  }

  private async find(where: string, value: string): Promise<LedgerTransaction | null> {
    const r = await this.query(`${SELECT_TRANSACTION} WHERE ${where}`, [value], "lookup");
    if (r.rows.length > 1) throw defect("lookup matched more than one transaction");
    return r.rows.length === 0 ? null : toTransaction(r.rows[0]!);
  }

  private async replenishmentState(): Promise<ReplenishmentState> {
    const { playerId, currency } = this.lockedAccount();
    const r = await this.query(
      REPLENISHMENT_STATE,
      [playerId, currency, grantKey(playerId)],
      "replenishment state",
    );
    const row = r.rows[0];
    const initialGrant = row?.initial_grant;
    const unresolvedBet = row?.unresolved_bet;
    if (typeof initialGrant !== "boolean" || typeof unresolvedBet !== "boolean") throw malformed();
    const cooldownMs = big(row?.cooldown_ms);
    if (cooldownMs < 0n) throw malformed();
    return Object.freeze({ initialGrant, unresolvedBet, cooldownMs });
  }

  readonly scope: EconomyScope = Object.freeze({
    findByKey: (key: string) =>
      this.run(async () => {
        if (subjectOfKey(key) === null) throw defect("malformed idempotency key");
        this.lockedAccount();
        return this.find("t.idempotency_key = $1", key);
      }),
    findTerminal: (betId: string) =>
      this.run(async () => {
        if (!isLedgerId(betId)) throw defect("malformed bet id");
        this.lockedAccount();
        return this.find(`t.bet_id = $1::uuid AND t.kind IN ${TERMINAL_SQL}`, betId);
      }),
    lockPlayerAccount: (playerId: string, currency: string) =>
      this.run(() => this.lockPlayer(playerId, currency)),
    append: (plan: PostingPlan) => this.run(() => this.append(plan)),
    replenishmentState: () => this.run(() => this.replenishmentState()),
  });
}

/** The PostgreSQL ledger (see the file comment). Constructed nowhere in the server yet. */
export class PgLedgerStore implements LedgerStore, EconomyStore {
  /** Per currency: its house, escrow and issuance account ids (immutable rows). */
  readonly systemAccounts = new Map<string, SystemAccounts>();

  constructor(
    private readonly pool: LedgerPool,
    private readonly options: PgLedgerStoreOptions = {},
  ) {}

  /** Whether the caller's own evidence admits a new stake now. */
  mayStake(): boolean {
    const { mayStake } = this.options;
    if (mayStake === undefined) return true;
    try {
      return mayStake() === true;
    } catch {
      return false;
    }
  }

  async transact<T>(work: (scope: EconomyScope) => Promise<T>): Promise<T> {
    let client: LedgerClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw new LedgerStoreError(
        "unavailable",
        `connect failed (${sqlState(error) ?? "no sqlstate"})`,
      );
    }
    const watcher = watch(client);
    let destroy = false;
    try {
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      } catch (error) {
        destroy = true;
        throw new LedgerStoreError(
          "unavailable",
          `BEGIN failed (${sqlState(error) ?? "no sqlstate"})`,
        );
      }
      const unit = new PgUnit(client, this);
      let result: T;
      try {
        result = await work(unit.scope);
      } catch (error) {
        await unit.end();
        destroy = !(await rollback(client));
        throw error;
      }
      if (await unit.end()) unit.fail(defect("ledger unit ended with an operation in flight"));
      if (unit.failure !== null) {
        destroy = !(await rollback(client));
        throw unit.failure;
      }
      if (unit.appended === 0 || unit.poisoned) {
        // A refusal, a replay or a fenced append: nothing may commit.
        destroy = !(await rollback(client));
        return result;
      }
      if (watcher.failed()) {
        // The connection reported an error before COMMIT was sent: the server rolls back.
        destroy = true;
        await rollback(client);
        throw new LedgerStoreError("unavailable", "connection lost before COMMIT");
      }
      let reply: LedgerQueryResult;
      try {
        reply = await client.query("COMMIT");
      } catch (error) {
        destroy = true;
        throw new LedgerStoreError(
          classifyCommitError(error),
          `COMMIT failed (${sqlState(error) ?? "no answer"})`,
        );
      }
      if (reply.command !== "COMMIT") {
        // PostgreSQL answers COMMIT of an aborted transaction with ROLLBACK: nothing applied.
        destroy = true;
        throw new LedgerStoreError("rejected", `COMMIT answered ${reply.command}`);
      }
      return result;
    } finally {
      watcher.off();
      client.release(destroy || watcher.failed());
    }
  }

  async playerAccount(playerId: string, currency: string): Promise<PlayerAccountState | null> {
    let r: LedgerQueryResult;
    try {
      r = await this.pool.query(
        `SELECT balance_minor::text AS balance_minor, ledger_seq::text AS ledger_seq
           FROM ledger_accounts
          WHERE owner_kind = 'player' AND player_id = $1::uuid AND currency = $2`,
        [playerId, currency],
      );
    } catch (error) {
      throw new LedgerStoreError(
        "unavailable",
        `read failed (${sqlState(error) ?? "no sqlstate"})`,
      );
    }
    if (r.rows.length > 1) throw defect("player account is not unique");
    return r.rows.length === 0 ? null : toAccount(playerId, currency, r.rows[0]!);
  }

  /**
   * The whole committed ledger as one consistent snapshot (REPEATABLE READ, READ ONLY), for the
   * pure reconcile() (P8-9a) and the PostgreSQL tests. P8-9c replaces it with SQL aggregates.
   */
  async snapshot(): Promise<LedgerSnapshot> {
    let client: LedgerClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw new LedgerStoreError(
        "unavailable",
        `connect failed (${sqlState(error) ?? "no sqlstate"})`,
      );
    }
    const watcher = watch(client);
    let destroy = false;
    try {
      const run = async (sql: string) => {
        try {
          return await client.query(sql);
        } catch (error) {
          destroy = true;
          throw new LedgerStoreError(
            "unavailable",
            `snapshot failed (${sqlState(error) ?? "no sqlstate"})`,
          );
        }
      };
      await run("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const tx = await run(`${SELECT_TRANSACTION} ORDER BY t.seq`);
      const accounts = await run(
        `SELECT player_id::text AS player_id, currency, balance_minor::text AS balance_minor,
                ledger_seq::text AS ledger_seq
           FROM ledger_accounts WHERE owner_kind = 'player' ORDER BY id`,
      );
      await run("COMMIT");
      return {
        transactions: tx.rows.map(toTransaction),
        playerAccounts: accounts.rows.map((row) =>
          toAccount(text(row.player_id), text(row.currency), row),
        ),
      };
    } finally {
      if (destroy) await rollback(client);
      watcher.off();
      client.release(destroy || watcher.failed());
    }
  }
}
