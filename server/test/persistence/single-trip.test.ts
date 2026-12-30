// P8-7 hardening (OD-18.9): the one-round-trip ingest path must write EXACTLY what the
// authoritative multi-round-trip path writes, fall back to it whenever one of its assumptions
// fails, stay fenced, and never commit half a batch. Real PostgreSQL; skipped without
// AQUADIVE_PG_TEST_URL.
import { randomBytes } from "node:crypto";
import { Client, type Pool } from "pg";
import { afterAll, expect, it } from "vitest";
import { LeaseKeeper, type LeaseOptions } from "../../src/persistence/lease";
import { RoundStore } from "../../src/persistence/round-store";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";
import { auditedAcquire, takeLease, verified } from "../helpers/pg-ledger";

const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;
const hex = () => randomBytes(32).toString("hex");

const dbs: TestDatabase[] = [];
const keepers: LeaseKeeper[] = [];
afterAll(async () => {
  for (const k of keepers) k.close();
  await Promise.all(dbs.map((d) => d.drop()));
});

async function setup(holder: string, singleTrip: boolean, extra: Partial<LeaseOptions> = {}) {
  const db = await freshDatabase();
  dbs.push(db);
  const k = new LeaseKeeper(db.rolePool("app", { max: 1 }), db.rolePool("app", { max: 2 }), {
    holder,
    autoRenew: extra.now === undefined,
    ...(extra.now !== undefined ? { wallNow: extra.now } : {}),
    ...FAST,
    ...extra,
  });
  keepers.push(k);
  expect(await k.tryAcquire()).toBe(true);
  const probe = db.pool({ max: 1 });
  await verified(probe); // openings need it (migration 0014)
  return { db, k, store: new RoundStore(k, { singleTrip }), probe };
}

/** Every event type the store knows: a floor round, a crash round, a cut round, the halt. */
function stream(ids: string[]) {
  let seq = 0;
  const e = (
    tick: number,
    type: string,
    round: number | null,
    f: Record<string, unknown> = {},
  ) => ({
    seq: ++seq,
    tick,
    type,
    round,
    ...f,
  });
  return [
    e(0, "scheduler.started", null, { firstOpeningTick: 240 }),
    e(240, "round.admitted", 1, { roundId: ids[0], chainIndex: 1 }),
    e(240, "round.betting", 1, { roundId: ids[0], closesAtTick: 540 }),
    e(480, "round.admitted", 2, { roundId: ids[1], chainIndex: 2 }),
    e(540, "round.dive", 1),
    e(600, "round.boost", 1),
    e(1800, "round.impact", 1, { jackpot: 809.5 }),
    e(1884, "round.bonus", 1),
    e(2244, "round.chests", 1, { chests: [1.5, 2, 1e21] }),
    e(2376, "round.ended", 1, { outcome: "floor", reveal: "deferred" }),
    e(2376, "round.betting", 2, { roundId: ids[1], closesAtTick: 2676 }),
    e(2616, "round.admitted", 3, { roundId: ids[2], chainIndex: 3 }),
    e(2676, "round.dive", 2),
    e(2700, "round.crashed", 2, { crashAt: 1.4536530041616833, endsAtTick: 2844 }),
    e(2844, "round.ended", 2, { outcome: "crash", reveal: "unavailable" }),
    e(2844, "round.betting", 3, { roundId: ids[2], closesAtTick: 3144 }),
    e(2900, "round.admitted", 4, { roundId: ids[3], chainIndex: 4 }),
    e(2950, "scheduler.halting", null, { reason: "chain-exhausted" }),
    e(2960, "source.failed", null, { failure: "worker-exited" }),
    e(3000, "scheduler.halted", null, { reason: "owner-stopped", interruptedRound: 3 }),
  ];
}

async function snapshot(probe: Pool) {
  const rounds = await probe.query(
    `SELECT round_number, round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch,
            state, admitted_tick, opened_tick, betting_closes_tick, crash_at, jackpot, chests,
            outcome, reveal_status, ended_tick, interrupted_reason
       FROM rounds ORDER BY round_number`,
  );
  const audit = await probe.query(
    "SELECT actor, write_epoch, action, subject, detail FROM audit_log ORDER BY id",
  );
  const chains = await probe.query("SELECT chain_id, last_seq, write_epoch FROM seed_chains");
  return { rounds: rounds.rows, audit: audit.rows, chains: chains.rows };
}

describePg("P8-7 one-round-trip ingest (real PostgreSQL)", () => {
  it("writes exactly what the multi-trip path writes, for every event type and batch shape", async () => {
    const chainId = hex();
    const ids = [hex(), hex(), hex(), hex()];
    const events = stream(ids);
    // Batch shapes: singles, pairs, a large batch, singles again.
    const batches = [
      events.slice(0, 1),
      events.slice(1, 2),
      events.slice(2, 4),
      events.slice(4, 5),
      events.slice(5, 12),
      events.slice(12, 13),
      events.slice(13, 15),
      events.slice(15, 17),
      events.slice(17, 18),
      events.slice(18, 20),
    ];
    const out = [];
    for (const singleTrip of [true, false]) {
      const { store, probe } = await setup("eq-holder", singleTrip);
      await store.registerChain({ chainId, chainLength: 100, fv: 1 });
      const results = [];
      for (const b of batches) results.push(await store.ingest(chainId, b));
      out.push({
        results,
        snap: await snapshot(probe),
        oneTrips: store.oneTripBatches,
        fallbacks: store.fallbacks,
      });
    }
    const [one, multi] = out;
    // Every transaction but the first (cursor unknown). An opening stands alone (P8-9 D-6): the third
    // and the eighth batch take two transactions, the fifth takes three.
    expect(one!.oneTrips).toBe(batches.length + 4 - 1);
    expect(one!.fallbacks).toBe(0);
    expect(multi!.oneTrips).toBe(0);
    expect(one!.results).toEqual(multi!.results);
    expect(one!.snap).toEqual(multi!.snap);
    // Sanity of what was compared.
    expect(one!.snap.rounds.map((r) => [r.chain_round, r.state, r.interrupted_reason])).toEqual([
      [1, "ended", null],
      [2, "ended", null],
      [3, "interrupted", "owner-stopped"],
      [4, "interrupted", "not-opened"],
    ]);
    expect(one!.snap.rounds[0]).toMatchObject({ jackpot: "809.5", chests: ["1.5", "2", "1e+21"] });
    expect(one!.results.flatMap((r) => r.ended)).toEqual([{ chainRound: 1, roundNumber: "1" }]);
  }, 60_000);

  it("a replayed batch changes nothing; a stale cursor falls back and skips correctly", async () => {
    const { k, store, probe } = await setup("replay", true);
    const chainId = hex();
    const events = stream([hex(), hex(), hex(), hex()]);
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    await store.ingest(chainId, events.slice(0, 3));
    await store.ingest(chainId, events.slice(3, 5));
    expect(await store.ingest(chainId, events.slice(0, 5))).toEqual({
      ...{ applied: 0, ended: [] },
      refused: null,
    });
    // A second writer of the same authority advances the chain: this store's cursor goes stale.
    const other = new RoundStore(k);
    expect((await other.ingest(chainId, events.slice(0, 7))).applied).toBe(2);
    const before = store.fallbacks;
    const r = await store.ingest(chainId, events.slice(5, 9)); // 6, 7 already stored
    expect(store.fallbacks).toBe(before + 1);
    expect(r.applied).toBe(2);
    const c = await probe.query("SELECT last_seq FROM seed_chains WHERE chain_id = $1", [chainId]);
    expect(Number(c.rows[0].last_seq)).toBe(9);
  }, 30_000);

  it("an event that does not match its round rolls the whole batch back and fails closed", async () => {
    const { store, probe } = await setup("mismatch", true);
    const chainId = hex();
    const events = stream([hex(), hex(), hex(), hex()]);
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    await store.ingest(chainId, events.slice(0, 5));
    const bad = { seq: 7, tick: 700, type: "round.crashed", round: 99, crashAt: 2 };
    await expect(store.ingest(chainId, [events[5]!, bad])).rejects.toMatchObject({
      code: "event-mismatch",
    });
    const c = await probe.query("SELECT last_seq FROM seed_chains WHERE chain_id = $1", [chainId]);
    expect(Number(c.rows[0].last_seq)).toBe(5); // event 6 did not commit either
    // A wrong round id on round.betting is refused the same way.
    const wrongId = { ...events[10]!, seq: 6, roundId: hex() };
    await store.ingest(chainId, [events[5]!]);
    const ok = await store.ingest(chainId, events.slice(6, 10));
    expect(ok.applied).toBe(4);
    await expect(store.ingest(chainId, [{ ...wrongId, seq: 11 }])).rejects.toMatchObject({
      code: "event-mismatch",
    });
  }, 30_000);

  it("is ordered against an in-flight takeover (KEY SHARE waits for the acquirer, then refuses)", async () => {
    const { db, k, store, probe } = await setup("inflight-one", true, { now: () => 0 });
    const chainId = hex();
    const events = stream([hex(), hex(), hex(), hex()]);
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    await store.ingest(chainId, events.slice(0, 2)); // cursor known: next batch is one-trip
    // An acquirer mid-takeover: holds the lease row FOR UPDATE with the new epoch uncommitted.
    const acquirer = new Client({ connectionString: db.url });
    await acquirer.connect();
    try {
      await acquirer.query("BEGIN");
      await acquirer.query("SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR UPDATE");
      // The audited acquisition (migration 0008), left uncommitted in the acquirer's transaction.
      await auditedAcquire(acquirer, "next");
      let settled = false;
      const write = store
        .ingest(chainId, events.slice(2, 3))
        .then(
          () => "committed",
          (e: { code?: string }) => e.code,
        )
        .finally(() => (settled = true));
      await sleep(400);
      expect(settled).toBe(false); // waits for the takeover to finish
      await acquirer.query("COMMIT");
      expect(await write).toBe("lease-lost"); // then sees the new epoch and refuses
    } finally {
      await acquirer.end();
    }
    expect(k.state).toBe("lost");
    const r = await probe.query("SELECT count(*)::int AS n FROM rounds WHERE state = 'betting'");
    expect(r.rows[0].n).toBe(0);
  }, 30_000);

  it("stays fenced: a stale epoch is refused in the single message and the keeper self-fences", async () => {
    const { db, k, store, probe } = await setup("stale-one", true, { now: () => 0 });
    const chainId = hex();
    const events = stream([hex(), hex(), hex(), hex()]);
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    await store.ingest(chainId, events.slice(0, 2)); // cursor known: next batch is one-trip
    // A takeover as the database sees it (the frozen local clock never trips the gate): an
    // audited acquisition, the only epoch change migration 0008 accepts.
    await takeLease(db.pool({ max: 1 }), "next");
    await expect(store.ingest(chainId, events.slice(2, 3))).rejects.toMatchObject({
      code: "lease-lost",
      reason: "fenced",
    });
    expect(k.state).toBe("lost");
    const r = await probe.query("SELECT count(*)::int AS n FROM rounds WHERE state = 'betting'");
    expect(r.rows[0].n).toBe(0);
  }, 30_000);
});
