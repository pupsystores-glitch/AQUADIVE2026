// TEST ONLY (P8-9b Stage A): fixtures for the PostgreSQL ledger tests, and a loopback TCP proxy
// that loses the answer to a COMMIT.
//
// Every fixture writes ONLY into a disposable database made by freshDatabase() (test/helpers/pg.ts,
// AQUADIVE_PG_TEST_URL: a loopback test cluster) and dropped by the test. The currency
// `XTS` (ISO 4217's code for tests; exponent 2, play money) exists ONLY here, inserted by the fixture:
// migration 0012 limits the grants of the permanent currency AQC, and most ledger tests need other
// amounts. The rules of AQC are tested in ledger/pg-economy.test.ts.
//
// The proxy forwards bytes between the driver and the server unchanged. Armed, it acts on the
// NEXT simple-protocol `COMMIT` a client sends (the store sends COMMIT alone, as a simple query):
//   "drop-before"  the connection is cut BEFORE the COMMIT reaches the server: the server rolls
//                  the transaction back (nothing applied), the client gets no answer;
//   "drop-after"   the COMMIT is forwarded, the server's answer is withheld and the connection is
//                  cut once that answer arrived: the transaction DID commit, the client gets no
//                  answer.
// Both look the same to the client (a lost connection with no SQLSTATE): an indeterminate COMMIT.
import { randomBytes, randomUUID } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { ClientBase, Pool, PoolClient } from "pg";
import { CHAIN_START } from "../../src/ledger/verification";
import { ROLES } from "../../src/persistence/roles";
import { freshDatabase, type TestDatabase } from "./pg";

export const TEST_CURRENCY = "XTS";
export const GAME = "aquadive";

export interface LedgerTestDatabase extends TestDatabase {
  /** Superuser pool (fixtures and deliberate tampering only). */
  readonly admin: Pool;
}

/** A fresh, migrated, disposable database with the test-only currency. */
export async function ledgerDatabase(): Promise<LedgerTestDatabase> {
  const db = await freshDatabase();
  const admin = db.pool({ max: 4 });
  await admin.query(
    "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ($1, 2, true)",
    [TEST_CURRENCY],
  );
  return Object.assign(db, { admin });
}

/** Registers `n` guest players (the ledger's foreign key target); returns their ids. */
export async function addPlayers(admin: Pool, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID());
  for (const id of ids) {
    await admin.query("INSERT INTO players (id, kind) VALUES ($1, 'guest')", [id]);
  }
  return ids;
}

/** The logins that may hold the lease (migration 0011). */
export type SlotLogin = typeof ROLES.app | typeof ROLES.appB;

/**
 * Makes `login` the session_user of the caller's OPEN transaction on `tx` (until its COMMIT or
 * ROLLBACK; the deferred checks at COMMIT still see it). Only a superuser connection may become
 * another login, so production roles cannot do this; the login's own connection may "become"
 * itself. Until then the connection has only that login's privileges.
 */
export async function becomeLogin(tx: ClientBase, login: SlotLogin): Promise<void> {
  await tx.query(`SET LOCAL SESSION AUTHORIZATION '${login}'`);
}

/** Runs `work` as `login` in one committed transaction on `pool` (see becomeLogin). */
export async function asLogin<T>(
  pool: Pool,
  login: SlotLogin,
  work: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await becomeLogin(client, login);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The holder every ledger fixture acquires the lease as. */
export const LEDGER_HOLDER = "ledger-test";

/**
 * One audited authority acquisition, the only epoch change migration 0008 accepts (P8-9d-4 OD-H2),
 * in the caller's OPEN transaction on `tx`. It runs lease.ts tryAcquire's statements: lock the
 * row FOR UPDATE, set epoch + 1, renewals + 1, the holder and its login, acquired_at = now() and an expiry one
 * hour out (finite; the audit row's fence needs an unexpired lease), then append the matching
 * 'authority.acquired' audit row (actor = holder, subject = the game, write_epoch = the new
 * epoch). The transaction runs as `login` from here to its end (becomeLogin): migration 0011 binds
 * the lease to session_user. 0008's deferred check (AQ041) verifies that row at COMMIT. The helper checks its own
 * post-conditions and throws on any difference; it never commits.
 */
export async function auditedAcquire(
  tx: ClientBase,
  holder: string,
  login: SlotLogin = ROLES.app,
): Promise<bigint> {
  await becomeLogin(tx, login);
  const before = await tx.query(
    `SELECT epoch::text AS epoch, renewals::text AS renewals FROM authority_lease
      WHERE game = $1 FOR UPDATE`,
    [GAME],
  );
  if (before.rowCount !== 1) throw new Error("auditedAcquire: no lease row");
  const prev = before.rows[0] as { epoch: string; renewals: string };
  const moved = await tx.query(
    `UPDATE authority_lease
        SET holder = $2, holder_login = session_user, epoch = epoch + 1, renewals = renewals + 1,
            expires_at = now() + interval '1 hour', acquired_at = now()
      WHERE game = $1
      RETURNING epoch::text AS epoch, renewals::text AS renewals, holder, holder_login,
                acquired_at = now() AS acquired_now, isfinite(expires_at) AS finite,
                expires_at > now() AS live`,
    [GAME, holder],
  );
  const row = moved.rows[0] as {
    epoch: string;
    renewals: string;
    holder: string;
    holder_login: string;
    acquired_now: boolean;
    finite: boolean;
    live: boolean;
  };
  const epoch = BigInt(row.epoch);
  if (
    moved.rowCount !== 1 ||
    epoch !== BigInt(prev.epoch) + 1n ||
    BigInt(row.renewals) !== BigInt(prev.renewals) + 1n ||
    row.holder !== holder ||
    row.holder_login !== login ||
    !row.acquired_now ||
    !row.finite ||
    !row.live
  ) {
    throw new Error("auditedAcquire: the lease row is not the acquisition it should be");
  }
  const audit = await tx.query(
    `INSERT INTO audit_log (actor, write_epoch, action, subject, detail)
     VALUES ($1, $2::bigint, 'authority.acquired', $3, $4)
     RETURNING actor, write_epoch::text AS e, subject, db_login, xmin = pg_current_xact_id()::xid AS same_tx`,
    [holder, epoch.toString(), GAME, JSON.stringify({ previousEpoch: prev.epoch, fixture: true })],
  );
  const a = audit.rows[0] as {
    actor: string;
    e: string;
    subject: string;
    db_login: string;
    same_tx: boolean;
  };
  if (
    a.actor !== holder ||
    a.e !== epoch.toString() ||
    a.subject !== GAME ||
    a.db_login !== login ||
    !a.same_tx
  ) {
    throw new Error("auditedAcquire: the acquisition audit row is not the expected one");
  }
  return epoch;
}

/** One audited acquisition (auditedAcquire) in its own committed transaction; the new epoch. */
export async function takeLease(
  pool: Pool,
  holder: string,
  login: SlotLogin = ROLES.app,
): Promise<bigint> {
  return asLogin(pool, login, (tx) => auditedAcquire(tx, holder, login));
}

/** The login that holds the lease now, or null (never acquired since migration 0011). */
export async function leaseLogin(pool: Pool): Promise<SlotLogin | null> {
  const r = await pool.query("SELECT holder_login FROM authority_lease WHERE game = $1", [GAME]);
  return (r.rows[0] as { holder_login: SlotLogin | null }).holder_login;
}

/** Releases the lease as the login that holds it, whoever that is (no-op without one). */
export async function releaseLease(admin: Pool): Promise<void> {
  const login = await leaseLogin(admin);
  if (login === null) return;
  await asLogin(admin, login, (tx) =>
    tx.query("UPDATE authority_lease SET expires_at = '-infinity' WHERE game = $1", [GAME]),
  );
}

/**
 * Makes `epoch` the current lease epoch, held by LEDGER_HOLDER, valid for an hour (or already
 * expired), by legal transitions only (migration 0008):
 *   epoch above the current one: consecutive audited acquisitions (takeLease), +1 each;
 *   epoch equal to the current one: a renewal (renewals + 1, holder and acquired_at unchanged);
 *     it requires the lease to be held by LEDGER_HOLDER and not released, else it throws;
 *   epoch below the current one: throws (an epoch regression is refused; fail closed).
 * `expired` ends with a renewal whose finite expiry is one second in the past (still held, not
 * released): the fence then refuses the epoch, exactly as for a lapsed holder. Every transition
 * runs as aquadive_app (becomeLogin), the login the lease is bound to.
 */
export async function setLease(admin: Pool, epoch: bigint, expired = false): Promise<void> {
  const r = await admin.query(
    `SELECT epoch::text AS epoch, holder, expires_at = '-infinity' AS released
       FROM authority_lease WHERE game = $1`,
    [GAME],
  );
  const cur = r.rows[0] as { epoch: string; holder: string | null; released: boolean };
  const current = BigInt(cur.epoch);
  if (epoch < current) {
    throw new Error(`setLease: epoch regression ${current} → ${epoch} refused`);
  }
  if (epoch === current && (cur.holder !== LEDGER_HOLDER || cur.released)) {
    throw new Error(`setLease: epoch ${epoch} is not held by ${LEDGER_HOLDER}; no renewal`);
  }
  for (let e = current; e < epoch; e += 1n) await takeLease(admin, LEDGER_HOLDER);
  if (epoch === current || expired) {
    const renewed = await asLogin(admin, ROLES.app, (tx) =>
      tx.query(
        `UPDATE authority_lease
          SET renewals = renewals + 1,
              expires_at = CASE WHEN $4 THEN now() - interval '1 second'
                                ELSE now() + interval '1 hour' END
        WHERE game = $1 AND holder = $2 AND epoch = $3::bigint AND expires_at <> '-infinity'`,
        [GAME, LEDGER_HOLDER, epoch.toString(), expired],
      ),
    );
    if (renewed.rowCount !== 1) throw new Error(`setLease: renewal of epoch ${epoch} refused`);
  }
}

/**
 * The verification evidence migration 0014 asks for before a round may open or a stake may be placed: in
 * the CURRENT epoch, a full and an incremental run of one new instance, both `consistent`, written as
 * aquadive_verifier under all rules of 0013. It repeats the newest trusted position (or the empty
 * ledger), so it claims nothing new; a verifier that runs later goes on from the same position. The
 * incremental run counts for 180 seconds: a longer test calls this again. NOT a way around the rules:
 * with an uncleared discrepancy, or a later run of another instance, the database still refuses.
 */
export async function verified(admin: Pool): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await verifiedIn(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The same in the superuser's OPEN transaction on `client`, which goes on as the superuser. */
export async function verifiedIn(client: ClientBase): Promise<void> {
  const instance = randomUUID();
  await client.query(`SET LOCAL SESSION AUTHORIZATION '${ROLES.verifier}'`);
  const trusted = await client.query(
    `SELECT ledger_position::text AS p, transactions::text AS t, chain FROM verification_results
        WHERE outcome = 'consistent' ORDER BY ledger_position DESC, id DESC LIMIT 1`,
  );
  const { p, t, chain } = (trusted.rows[0] ?? { p: "0", t: "0", chain: CHAIN_START }) as {
    p: string;
    t: string;
    chain: string;
  };
  for (const kind of ["full", "incremental"]) {
    const run = await client.query(
      `INSERT INTO verification_runs (instance, kind, authority_epoch)
         SELECT $1, $2, epoch FROM authority_lease WHERE game = $3 RETURNING id::text AS id`,
      [instance, kind, GAME],
    );
    await client.query(
      `INSERT INTO verification_results (run_id, outcome, ledger_position, transactions, chain)
         VALUES ($1::bigint, 'consistent', $2::bigint, $3::bigint, $4)`,
      [(run.rows[0] as { id: string }).id, p, t, chain],
    );
  }
  await client.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
}

let chainRound = 0;
/**
 * One round that takes bets under the current lease epoch, by the legal way (migration 0014): admitted,
 * then opened, as the lease's login. Writes the evidence for it (verified) unless `evidence` is false:
 * then the caller has a real verifier, or evidence of its own. Returns its round_number.
 */
export async function addRound(admin: Pool, epoch: bigint, evidence = true): Promise<bigint> {
  if (evidence) await verified(admin);
  const chain = randomBytes(32).toString("hex");
  chainRound += 1;
  const login = (await leaseLogin(admin)) ?? ROLES.app;
  return asLogin(admin, login, async (tx) => {
    await tx.query(
      `INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch)
     VALUES ($1, 1, 1000000, $2::bigint, $2::bigint)`,
      [chain, epoch.toString()],
    );
    const r = await tx.query(
      `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch,
                         state, admitted_tick)
     VALUES ($1, $2, $3::integer, $3::bigint, $4::bigint, $4::bigint, 'admitted', 0)
     RETURNING round_number::text AS n`,
      [randomBytes(32).toString("hex"), chain, chainRound, epoch.toString()],
    );
    const { n } = r.rows[0] as { n: string };
    await tx.query(
      `UPDATE rounds SET state = 'betting', opened_tick = 0, betting_closes_tick = 300,
              write_epoch = $2::bigint WHERE round_number = $1::bigint`,
      [n, epoch.toString()],
    );
    return BigInt(n);
  });
}

/** The SQLSTATE a statement fails with, or "ok". */
export async function sqlCode(pool: Pool, sql: string, values: unknown[] = []): Promise<string> {
  try {
    await pool.query(sql, values);
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "no-sqlstate";
  }
}

/** Runs `statements` in one transaction on one connection; the SQLSTATE of the first failure
 * (including one raised at COMMIT by a deferred check), or "ok" once committed.
 * With `login`, the transaction runs as that Authority slot (becomeLogin). */
export async function txCode(
  pool: Pool,
  statements: readonly string[],
  login: SlotLogin | null = null,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (login !== null) await becomeLogin(client, login);
    for (const s of statements) await client.query(s);
    await client.query("COMMIT");
    return "ok";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    return (error as { code?: string }).code ?? "no-sqlstate";
  } finally {
    client.release();
  }
}

export type ProxyMode = "drop-before" | "drop-after";

export interface CommitProxy {
  readonly port: number;
  /** `url` with its host and port replaced by the proxy's. */
  via(url: string): string;
  /** Acts on the next COMMIT (once); resolves when that COMMIT's connection was cut. */
  arm(mode: ProxyMode): Promise<void>;
  close(): Promise<void>;
}

const SSL_OR_GSS = new Set([80877103, 80877104]);

/** A loopback TCP proxy to the server of `url` (see the file comment). */
export async function commitProxy(url: string): Promise<CommitProxy> {
  const target = new URL(url);
  const host =
    target.hostname === "localhost" ? "127.0.0.1" : target.hostname.replace(/^\[|\]$/g, "");
  const port = target.port === "" ? 5432 : Number.parseInt(target.port, 10);
  let armed: { mode: ProxyMode; done: () => void } | null = null;
  const sockets = new Set<Socket>();

  const server: Server = createServer((down) => {
    const up = connect({ host, port });
    sockets.add(down).add(up);
    const cut = () => {
      down.destroy();
      up.destroy();
    };
    down.on("close", () => up.destroy());
    up.on("close", () => down.destroy());
    down.on("error", cut);
    up.on("error", cut);

    let startup = true;
    let pending = Buffer.alloc(0);
    let withhold: (() => void) | null = null;
    up.on("data", (chunk: Buffer) => {
      if (withhold !== null) {
        const done = withhold;
        withhold = null;
        cut();
        done();
        return;
      }
      down.write(chunk);
    });
    down.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (startup) {
          if (pending.length < 8) return;
          const len = pending.readInt32BE(0);
          if (pending.length < len) return;
          const message = pending.subarray(0, len);
          pending = pending.subarray(len);
          if (!SSL_OR_GSS.has(message.readInt32BE(4))) startup = false;
          up.write(message);
          continue;
        }
        if (pending.length < 5) return;
        const len = pending.readInt32BE(1);
        if (pending.length < len + 1) return;
        const message = pending.subarray(0, len + 1);
        pending = pending.subarray(len + 1);
        const isCommit =
          message[0] === 0x51 /* 'Q' */ &&
          message.subarray(5, len).toString("utf8").replace(/\0$/, "").trim().toUpperCase() ===
            "COMMIT";
        if (isCommit && armed !== null) {
          const { mode, done } = armed;
          armed = null;
          if (mode === "drop-before") {
            cut();
            done();
            return;
          }
          withhold = done;
        }
        up.write(message);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("proxy address");

  return {
    port: address.port,
    via(u: string) {
      const x = new URL(u);
      x.hostname = "127.0.0.1";
      x.port = String(address.port);
      return x.toString();
    },
    arm(mode: ProxyMode) {
      return new Promise<void>((resolve) => {
        armed = { mode, done: resolve };
      });
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
