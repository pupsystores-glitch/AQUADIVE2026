// P8-7: migrations, the authority lease and fencing against a REAL PostgreSQL (test/helpers/pg.ts).
// Skipped (not passed) without AQUADIVE_PG_TEST_URL. Keepers connect as the least-privilege runtime
// role aquadive_app (migration 0003). Since OD-18.9 a lease that was not released is taken over
// only after the standby has SEEN it unchanged for a full TTL on its own monotonic clock.
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { checkDatabaseUrl, PersistenceError, sqlState } from "../../src/persistence/db";
import {
  LeaseKeeper,
  LeaseLostError,
  type LeaseOptions,
  type LostReason,
} from "../../src/persistence/lease";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { describePg, freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";

// Short timings so expiry tests stay fast; the ratios match the defaults (1 : 3 : 5).
// Ratios as the defaults; a 1.5 s stall tolerance (fence − renew) survives the full parallel suite
// on this machine (600 ms did not: a loaded acquisition then self-fences, correctly but uselessly).
const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;

let db: TestDatabase;
let probe: Pool;

beforeAll(async () => {
  db = await freshDatabase();
  probe = db.pool({ max: 2 });
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

const keepers: LeaseKeeper[] = [];
function keeper(holder: string, extra: Partial<LeaseOptions> = {}, poolLimits = {}): LeaseKeeper {
  const k = new LeaseKeeper(
    db.rolePool("app", { max: 1, ...poolLimits }),
    db.rolePool("app", { max: 2, ...poolLimits }),
    {
      holder,
      // Real-clock keepers renew like production; frozen / fake clocks are driven by the test
      // (both the monotonic and the wall deadline then follow the fake clock).
      autoRenew: extra.now === undefined,
      ...(extra.now !== undefined && extra.wallNow === undefined ? { wallNow: extra.now } : {}),
      ...FAST,
      ...extra,
    },
  );
  keepers.push(k);
  return k;
}

/** Waits until the database considers the lease expired. */
async function waitExpired(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await probe.query(
      "SELECT expires_at <= now() AS e FROM authority_lease WHERE game = 'aquadive'",
    );
    if (r.rows[0].e) return;
    await sleep(50);
  }
  throw new Error("lease never expired");
}

/** Test reset: the lease as after a planned release (immediate acquisition allowed). */
async function freeLease(): Promise<void> {
  await probe.query("UPDATE authority_lease SET expires_at = '-infinity' WHERE game = 'aquadive'");
}

const lease = async () =>
  (
    await probe.query(
      "SELECT holder, epoch::text AS epoch FROM authority_lease WHERE game = 'aquadive'",
    )
  ).rows[0];

/** A frozen monotonic clock: the local gate never trips, so only the DATABASE fence can refuse. */
const frozen = () => 0;

describePg("P8-7 migrations", () => {
  it("are recorded once, are idempotent, serialize concurrent runners and refuse changed files", async () => {
    const other = await freshDatabase({ migrate: false });
    try {
      const pools = [1, 2, 3, 4].map(() => other.pool({ max: 1 }));
      const results = await Promise.all(pools.map((p) => migrate(p, MIGRATIONS)));
      expect(results.flatMap((r) => r.applied)).toEqual([
        "0001_p8_7_rounds_lease",
        "0002_p8_7_lease_observation",
        "0003_p8_7_roles",
        "0004_p8_7_single_trip",
        "0005_p8_8_identity",
        "0006_p8_9b_ledger",
      ]);
      const again = await migrate(pools[0]!, MIGRATIONS);
      expect(again.applied).toEqual([]);
      const files = readMigrations(MIGRATIONS);
      const row = (await pools[0]!.query("SELECT sha256 FROM schema_migrations ORDER BY version"))
        .rows;
      expect(row).toEqual(files.map((f) => ({ sha256: f.sha256 })));
      // A tampered record (= a changed file) is refused, never re-run.
      await pools[0]!.query("UPDATE schema_migrations SET sha256 = repeat('0', 64)");
      await expect(migrate(pools[0]!, MIGRATIONS)).rejects.toMatchObject({
        code: "migration-changed",
      });
    } finally {
      await other.drop();
    }
  }, 60_000); // four runners, all migrations; slow only under the full parallel suite

  it("the database URL must be loopback", () => {
    expect(() => checkDatabaseUrl("postgres://u:p@10.0.0.5:5432/db")).toThrow(PersistenceError);
    expect(() => checkDatabaseUrl("postgres://u:p@db.example.com/db")).toThrow(/loopback/);
    expect(() => checkDatabaseUrl("postgres://u:p@127.0.0.1/db?host=10.0.0.5")).toThrow(/override/);
    expect(() => checkDatabaseUrl("mysql://127.0.0.1/db")).toThrow(/postgres/);
    expect(checkDatabaseUrl("postgres://u:p@127.0.0.1:55432/db").port).toBe("55432");
  });
});

describePg("P8-7 authority lease and fencing (real PostgreSQL)", () => {
  // Each case starts with a free lease (a previous case may have left one to lapse).
  beforeEach(freeLease, 10_000);

  it("concurrent acquisition: exactly one of 12 contenders becomes authority", async () => {
    const ks = Array.from({ length: 12 }, (_, i) => keeper(`race-${i}`));
    const won = await Promise.all(ks.map((k) => k.tryAcquire()));
    expect(won.filter(Boolean)).toHaveLength(1);
    const winner = ks[won.indexOf(true)]!;
    expect(winner.state).toBe("held");
    expect(await lease()).toEqual({ holder: winner.holder, epoch: winner.epoch!.toString() });
    for (const k of ks) if (k !== winner) expect(k.state).toBe("idle");
    // A live lease is not taken over.
    expect(await keeper("late").tryAcquire()).toBe(false);
    await winner.release();
  });

  it("lease expiration: a standby takes over only after seeing the lease unchanged for a TTL", async () => {
    const a = keeper("exp-a", { autoRenew: false }); // must lapse
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("exp-b");
    expect(await b.tryAcquire()).toBe(false); // first sight of (epoch, renewals)
    const firstSeen = performance.now();
    await waitExpired();
    const before = a.epoch!;
    expect(await b.acquire({ pollMs: 50 })).toBe(before + 1n);
    expect(performance.now() - firstSeen).toBeGreaterThanOrEqual(FAST.ttlMs);
    expect(b.state).toBe("held");
    const audit = await probe.query(
      "SELECT actor, write_epoch::text AS e, detail FROM audit_log WHERE action = 'authority.acquired' ORDER BY id DESC LIMIT 1",
    );
    expect(audit.rows[0]).toMatchObject({ actor: "exp-b", e: b.epoch!.toString() });
    expect(audit.rows[0].detail).toMatchObject({
      previousHolder: "exp-a",
      previousEpoch: before.toString(),
      takeover: "observed-stale",
    });
    await b.release();
  });

  it("renewal keeps the lease past its TTL; a release hands over at once", async () => {
    const a = keeper("renew-a", { autoRenew: true });
    expect(await a.tryAcquire()).toBe(true);
    // A standby polling all along never takes over a holder that keeps renewing.
    const watcher = keeper("renew-watch");
    const stop = new AbortController();
    const watching = watcher.acquire({ pollMs: 50, signal: stop.signal }).catch((e) => e);
    await sleep(FAST.ttlMs * 2.5);
    expect(watcher.state).toBe("idle");
    stop.abort();
    expect(await watching).toMatchObject({ code: "aborted" });
    expect(a.state).toBe("held");
    expect(a.canPublish()).toBe(true);
    expect(await keeper("renew-b").tryAcquire()).toBe(false);
    await a.release();
    expect(a.state).toBe("released");
    expect(a.canPublish()).toBe(false);
    const c = keeper("renew-c");
    expect(await c.tryAcquire()).toBe(true); // no TTL wait after a planned release
    await c.release();
  });

  it("stale fencing token: the database refuses the old epoch even when the local gate passes", async () => {
    const lost: LostReason[] = [];
    const a = keeper("stale-a", { now: frozen, onLost: (r) => lost.push(r) });
    expect(await a.tryAcquire()).toBe(true);
    await a.fenced((tx) =>
      tx.query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.before')",
        [tx.holder, tx.epoch.toString()],
      ),
    );
    await waitExpired();
    const b = keeper("stale-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    expect(a.canPublish()).toBe(true); // frozen clock: only the database knows
    await expect(
      a.fenced((tx) =>
        tx.query(
          "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.stale')",
          [tx.holder, tx.epoch.toString()],
        ),
      ),
    ).rejects.toMatchObject({ code: "lease-lost", reason: "fenced" });
    expect(a.state).toBe("lost");
    expect(lost).toEqual(["fenced"]);
    expect(a.canPublish()).toBe(false);
    // LOST is terminal: no re-acquisition by this keeper.
    await expect(a.tryAcquire()).rejects.toBeInstanceOf(LeaseLostError);
    const stale = await probe.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'test.stale'",
    );
    expect(stale.rows[0].n).toBe(0);
    await b.release();
  });

  it("the database fence (trigger) refuses a stale epoch even without the application's check", async () => {
    const a = keeper("trig-a", { autoRenew: false }); // must lapse
    expect(await a.tryAcquire()).toBe(true);
    const old = a.epoch! - 1n;
    const err = await probe
      .query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ('rogue', $1, 'test.rogue')",
        [(old > 0n ? old : 999n).toString()],
      )
      .catch((e: unknown) => e);
    expect(sqlState(err)).toBe("AQ001");
    // And with the current epoch but an EXPIRED lease.
    await waitExpired();
    const err2 = await probe
      .query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ('rogue', $1, 'test.rogue')",
        [a.epoch!.toString()],
      )
      .catch((e: unknown) => e);
    expect(sqlState(err2)).toBe("AQ001");
    a.close();
  });

  it("a fenced write in flight is ordered before a takeover (KEY SHARE vs FOR UPDATE)", async () => {
    const a = keeper("flight-a", { now: frozen }, { idleInTransactionMs: 15_000 }); // outlives the TTL
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("flight-b", {}, { lockTimeoutMs: 5_000 });
    expect(await b.tryAcquire()).toBe(false); // b starts observing
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let checked!: () => void;
    const passedCheck = new Promise<void>((r) => (checked = r));
    const write = a.fenced(async (tx) => {
      checked();
      await gate; // the authority stalls after its fence check, holding FOR KEY SHARE
      await tx.query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.inflight')",
        [tx.holder, tx.epoch.toString()],
      );
    });
    await passedCheck;
    await waitExpired();
    await sleep(FAST.ttlMs); // b's observation period has passed too
    let bDone = false;
    const takeover = b.tryAcquire().then((v) => ((bDone = true), v));
    await sleep(300);
    expect(bDone).toBe(false); // waits for the in-flight fenced transaction
    release();
    await write;
    expect(await takeover).toBe(true);
    const order = await probe.query(
      `SELECT action, write_epoch::text AS e FROM audit_log
        WHERE action IN ('test.inflight', 'authority.acquired') AND id >= (SELECT max(id) - 1 FROM audit_log)
        ORDER BY id`,
    );
    expect(order.rows).toEqual([
      { action: "test.inflight", e: a.epoch!.toString() },
      { action: "authority.acquired", e: b.epoch!.toString() },
    ]);
    // After the takeover, the old authority's next write is refused.
    await expect(a.fenced(async () => undefined)).rejects.toMatchObject({ reason: "fenced" });
    await b.release();
  });

  it("a paused authority's open transaction is aborted by the server; the standby takes over", async () => {
    const a = keeper("pause-a", { now: frozen }, { idleInTransactionMs: 800 });
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("pause-b");
    expect(await b.tryAcquire()).toBe(false); // b starts observing
    const write = a
      .fenced(async (tx) => {
        await sleep(2_500); // "paused" with an open transaction
        await tx.query(
          "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.paused')",
          [tx.holder, tx.epoch.toString()],
        );
      })
      .then(
        () => "committed",
        () => "refused",
      );
    await waitExpired();
    await sleep(FAST.ttlMs);
    const t0 = performance.now();
    expect(await b.tryAcquire()).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1_500);
    expect(await write).toBe("refused");
    const n = await probe.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'test.paused'",
    );
    expect(n.rows[0].n).toBe(0);
    await b.release();
  });

  it("a refused renewal and a missed local deadline both self-fence (terminal)", async () => {
    const lost: LostReason[] = [];
    const a = keeper("dead-a", { now: frozen, onLost: (r) => lost.push(r) });
    expect(await a.tryAcquire()).toBe(true);
    await waitExpired();
    const b = keeper("dead-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    expect(await a.renewOnce()).toBe(false);
    expect([a.state, a.lostReason, lost]).toEqual(["lost", "renew-refused", ["renew-refused"]]);
    await b.release();

    let t = 0;
    const c = keeper("dead-c", { now: () => t });
    expect(await c.tryAcquire()).toBe(true);
    t = FAST.fenceAfterMs - 1;
    expect(c.canPublish()).toBe(true);
    t = FAST.fenceAfterMs; // e.g. the process wakes up from a pause
    expect(c.canPublish()).toBe(false);
    expect(c.lostReason).toBe("deadline-passed");
    expect(() => c.assertPublish()).toThrow(LeaseLostError);
    await expect(c.fenced(async () => undefined)).rejects.toBeInstanceOf(LeaseLostError);
    // A renewal reply cannot revive it.
    t = 0;
    expect(await c.renewOnce()).toBe(false);
    expect(c.state).toBe("lost");
  });

  it("a renewal sent late cannot extend the deadline beyond its send time", async () => {
    let t = 0;
    const a = keeper("late-a", { now: () => t });
    expect(await a.tryAcquire()).toBe(true);
    t = 500;
    const renewal = a.renewOnce(); // sent at 500 …
    t = 2_450; // … and the reply is read only at 2,450 (the process stalled meanwhile)
    expect(await renewal).toBe(true);
    expect(a.remainingMs()).toBe(50); // deadline = SEND time 500 + 2,000, not reply time + 2,000
    t = 2_499;
    expect(a.canPublish()).toBe(true);
    t = 2_500;
    expect(a.canPublish()).toBe(false);
  });

  it("refuses inconsistent timings", () => {
    const p = db.pool({ max: 1 });
    expect(
      () =>
        new LeaseKeeper(p, p, { holder: "x", ttlMs: 1000, renewEveryMs: 500, fenceAfterMs: 1000 }),
    ).toThrow(RangeError);
    expect(() => new LeaseKeeper(p, p, { holder: "bad holder" })).toThrow(RangeError);
  });
});

afterAll(() => {
  for (const k of keepers) k.close();
});
