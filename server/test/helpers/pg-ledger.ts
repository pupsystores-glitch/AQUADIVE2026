// TEST ONLY (P8-9b Stage A): fixtures for the PostgreSQL ledger tests, and a loopback TCP proxy
// that loses the answer to a COMMIT.
//
// Every fixture writes ONLY into a disposable database made by freshDatabase() (test/helpers/pg.ts,
// AQUADIVE_PG_TEST_URL: a loopback test cluster) and dropped by the test. Owner decision D-1
// (option B): the currency `AQC` (minor exponent 2, play money) exists ONLY here, inserted by the
// fixture; migration 0006 seeds no currency.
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
import type { Pool } from "pg";
import { freshDatabase, type TestDatabase } from "./pg";

export const AQC = "AQC";
export const GAME = "aquadive";

export interface LedgerTestDatabase extends TestDatabase {
  /** Superuser pool (fixtures and deliberate tampering only). */
  readonly admin: Pool;
}

/** A fresh, migrated, disposable database with the test-only currency AQC. */
export async function ledgerDatabase(): Promise<LedgerTestDatabase> {
  const db = await freshDatabase();
  const admin = db.pool({ max: 4 });
  await admin.query(
    "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ($1, 2, true)",
    [AQC],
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

/** Makes `epoch` the current lease epoch, valid for an hour (or already expired). */
export async function setLease(admin: Pool, epoch: bigint, expired = false): Promise<void> {
  await admin.query(
    `UPDATE authority_lease SET holder = 'ledger-test', epoch = $1::bigint, acquired_at = now(),
            renewals = renewals + 1,
            expires_at = CASE WHEN $2 THEN now() - interval '1 second' ELSE now() + interval '1 hour' END
      WHERE game = $3`,
    [epoch.toString(), expired, GAME],
  );
}

let chainRound = 0;
/** Admits one round under the current lease epoch; returns its round_number. */
export async function addRound(admin: Pool, epoch: bigint): Promise<bigint> {
  const chain = randomBytes(32).toString("hex");
  await admin.query(
    `INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch)
     VALUES ($1, 1, 1000000, $2::bigint, $2::bigint)`,
    [chain, epoch.toString()],
  );
  chainRound += 1;
  const r = await admin.query(
    `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch,
                         state, admitted_tick)
     VALUES ($1, $2, $3::integer, $3::bigint, $4::bigint, $4::bigint, 'betting', 0)
     RETURNING round_number::text AS n`,
    [randomBytes(32).toString("hex"), chain, chainRound, epoch.toString()],
  );
  return BigInt((r.rows[0] as { n: string }).n);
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
 * (including one raised at COMMIT by a deferred check), or "ok" once committed. */
export async function txCode(pool: Pool, statements: readonly string[]): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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
