// P8-7: durable rounds, reveals, recovery and the fenced publishing path against a REAL PostgreSQL.
// Skipped (not passed) without AQUADIVE_PG_TEST_URL. Events here are synthetic but have exactly the
// scheduler's public shapes (src/scheduler/events.ts EVENT_FIELDS); the compiled end-to-end test
// (authority-e2e.test.ts) drives the real Authority.
import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { SpectateBroadcaster } from "../../src/gateway/spectate/broadcaster";
import { sqlState } from "../../src/persistence/db";
import {
  FencedRoundSource,
  gateFrames,
  type AuthorityReads,
} from "../../src/persistence/fenced-source";
import { latestRounds } from "../../src/persistence/history";
import { LeaseKeeper, type LeaseOptions } from "../../src/persistence/lease";
import { RoundStore } from "../../src/persistence/round-store";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";
import { releaseLease, verified } from "../helpers/pg-ledger";

// Ratios as the defaults; a 1.5 s stall tolerance (fence − renew) survives the full parallel suite
// on this machine (600 ms did not: a loaded acquisition then self-fences, correctly but uselessly).
const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;
const hex = () => randomBytes(32).toString("hex");
const sha = (h: string) => createHash("sha256").update(Buffer.from(h, "hex")).digest("hex");

let db: TestDatabase;
let probe: Pool;
const keepers: LeaseKeeper[] = [];

beforeAll(async () => {
  db = await freshDatabase();
  probe = db.pool({ max: 2 });
}, 60_000);
afterAll(async () => {
  for (const k of keepers) k.close();
  await db?.drop();
});

function keeper(holder: string, extra: Partial<LeaseOptions> = {}): LeaseKeeper {
  // The least-privilege runtime role (migration 0003) carries every store operation.
  const k = new LeaseKeeper(db.rolePool("app", { max: 1 }), db.rolePool("app", { max: 2 }), {
    holder,
    // Real-clock keepers renew like production; frozen / fake clocks are driven by the test.
    autoRenew: extra.now === undefined,
    ...(extra.now !== undefined && extra.wallNow === undefined ? { wallNow: extra.now } : {}),
    ...FAST,
    ...extra,
  });
  keepers.push(k);
  return k;
}
/** Test reset: the lease as after a planned release (immediate acquisition allowed). */
async function freeLease(): Promise<void> {
  await releaseLease(probe); // as the login that holds it (migration 0011)
}
async function waitExpired(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await probe.query("SELECT expires_at <= now() AS e FROM authority_lease");
    if (r.rows[0].e) return;
    await sleep(50);
  }
  throw new Error("lease never expired");
}
const frozen = () => 0;

/** A public event stream in the scheduler's shapes: round 1 crashes, round 2 is admitted. */
function eventsFor(ids: { r1: string; r2: string; r3?: string }) {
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
  return {
    round1: [
      e(0, "scheduler.started", null, { firstOpeningTick: 240 }),
      e(240, "round.admitted", 1, { roundId: ids.r1, chainIndex: 1 }),
      e(240, "round.betting", 1, { roundId: ids.r1, closesAtTick: 540 }),
      e(480, "round.admitted", 2, { roundId: ids.r2, chainIndex: 2 }),
      e(540, "round.dive", 1),
      e(600, "round.boost", 1),
    ],
    round1End: [
      e(805, "round.crashed", 1, { crashAt: 1.4536530041616833, endsAtTick: 925 }),
      e(925, "round.ended", 1, { outcome: "crash", reveal: "deferred" }),
      e(925, "round.betting", 2, { roundId: ids.r2, closesAtTick: 1225 }),
      e(1225, "round.dive", 2),
    ],
  };
}

describePg("P8-7 round store (real PostgreSQL)", () => {
  beforeEach(freeLease, 10_000);

  it("persists public events exactly once; refuses gaps and impossible transitions", async () => {
    const a = keeper("store-a");
    expect(await a.tryAcquire()).toBe(true);
    await verified(probe);
    const store = new RoundStore(a);
    const chainId = hex();
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    const ids = { r1: hex(), r2: hex() };
    const ev = eventsFor(ids);
    expect((await store.ingest(chainId, ev.round1)).applied).toBe(6);
    expect((await store.ingest(chainId, ev.round1)).applied).toBe(0); // replay: nothing
    // Undisclosed facts are never stored early: while diving, no crash point exists in the row.
    const diving = await probe.query("SELECT state, crash_at FROM rounds WHERE round_id = $1", [
      ids.r1,
    ]);
    expect(diving.rows[0]).toEqual({ state: "diving", crash_at: null });
    // A gap fails closed and commits nothing.
    await expect(store.ingest(chainId, ev.round1End.slice(1))).rejects.toMatchObject({
      code: "event-gap",
    });
    const res = await store.ingest(chainId, ev.round1End);
    expect(res.applied).toBe(4);
    expect(res.ended).toEqual([{ chainRound: 1, roundNumber: expect.any(String) }]);
    const rows = await probe.query(
      "SELECT chain_round, state, crash_at, outcome, reveal_status FROM rounds WHERE chain_id = $1 ORDER BY chain_round",
      [chainId],
    );
    expect(rows.rows).toEqual([
      {
        chain_round: 1,
        state: "ended",
        crash_at: "1.4536530041616833",
        outcome: "crash",
        reveal_status: "deferred",
      },
      { chain_round: 2, state: "diving", crash_at: null, outcome: null, reveal_status: null },
    ]);
    // F-2: ended is terminal; no backwards moves.
    const back = await a
      .fenced((tx) =>
        tx.query("UPDATE rounds SET state = 'diving', write_epoch = $1 WHERE round_id = $2", [
          tx.epoch.toString(),
          ids.r1,
        ]),
      )
      .catch((e: unknown) => e);
    expect(sqlState(back)).toBe("AQ004");
    // A chain commitment is used once only (no replay of known outcomes).
    await expect(store.registerChain({ chainId, chainLength: 100, fv: 1 })).rejects.toMatchObject({
      code: "chain-reused",
    });
    await a.release();
  });

  it("reveals: refused before the end, refused with a wrong link, stored once after the end", async () => {
    const a = keeper("reveal-a");
    expect(await a.tryAcquire()).toBe(true);
    await verified(probe);
    const store = new RoundStore(a);
    const chainId = hex();
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    const ids = { r1: hex(), r2: hex() };
    const ev = eventsFor(ids);
    await store.ingest(chainId, [...ev.round1, ...ev.round1End]);
    const record = (round: number, seed: string, link = sha(seed)) => ({
      schema: "aquadive.authority.reveal",
      version: 1,
      chainId,
      chainLength: 100,
      fv: 1,
      round,
      chainIndex: round,
      seed,
      previousLink: link,
      salt: hex(),
    });
    // Round 2 is still diving: its outcome is undisclosed, so no reveal.
    const early = await store.recordReveal(chainId, record(2, hex())).catch((e: unknown) => e);
    expect(sqlState(early)).toBe("AQ005");
    const wrong = await store
      .recordReveal(chainId, record(1, hex(), hex()))
      .catch((e: unknown) => e);
    expect(sqlState(wrong)).toBe("AQ005");
    const seed = hex();
    await store.recordReveal(chainId, record(1, seed));
    const again = await store.recordReveal(chainId, record(1, seed)).catch((e: unknown) => e);
    expect(sqlState(again)).not.toBeNull();
    const hist = (await latestRounds(probe, 10)).filter((r) => r.chainId === chainId);
    expect(
      hist.map((r) => [r.chainRound, r.state, r.revealStatus, r.reveal?.seed ?? null]),
    ).toEqual([
      [2, "diving", null, null],
      [1, "ended", "revealed", seed],
    ]);
    // Reveals and the audit log are append-only.
    for (const sql of [
      "UPDATE round_reveals SET salt = salt",
      "DELETE FROM round_reveals",
      "DELETE FROM audit_log",
    ]) {
      expect(sqlState(await probe.query(sql).catch((e: unknown) => e))).toBe("AQ002");
    }
    await a.release();
  });

  it("restart recovery: in-flight rounds become interrupted, missing reveals lost, nothing fabricated", async () => {
    const a = keeper("rec-a", { now: frozen });
    expect(await a.tryAcquire()).toBe(true);
    await verified(probe);
    const storeA = new RoundStore(a);
    const chainId = hex();
    await storeA.registerChain({ chainId, chainLength: 100, fv: 1 });
    const ids = { r1: hex(), r2: hex() };
    const ev = eventsFor(ids);
    await storeA.ingest(chainId, [...ev.round1, ...ev.round1End]); // r1 ended (reveal pending), r2 diving
    // Authority A dies (no renewal, no release). B takes over after expiry.
    await waitExpired();
    const b = keeper("rec-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    const report = await new RoundStore(b).recover();
    const mine = await probe.query(
      "SELECT round_number::text AS n, chain_round, state, interrupted_reason, reveal_status, outcome, crash_at FROM rounds WHERE chain_id = $1 ORDER BY chain_round",
      [chainId],
    );
    expect(mine.rows.map(({ n: _n, ...r }) => r)).toEqual([
      {
        chain_round: 1,
        state: "ended",
        interrupted_reason: null,
        reveal_status: "lost",
        outcome: "crash",
        crash_at: "1.4536530041616833",
      },
      {
        chain_round: 2,
        state: "interrupted",
        interrupted_reason: "authority-failover",
        reveal_status: null,
        outcome: null,
        crash_at: null,
      },
    ]);
    expect(report.interrupted).toContainEqual({ roundNumber: mine.rows[1].n, fromState: "diving" });
    expect(report.revealsLost).toContain(mine.rows[0].n);
    expect(report.chainsRetired).toContain(chainId);
    const audit = await probe.query(
      "SELECT action, subject FROM audit_log WHERE write_epoch = $1 AND action LIKE 'recovery.%' ORDER BY id",
      [b.epoch!.toString()],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        "recovery.round-interrupted",
        "recovery.reveal-lost",
        "recovery.chain-retired",
        "recovery.completed",
      ]),
    );
    // Nothing can complete or reveal the interrupted round afterwards — not even the new authority.
    const complete = await b
      .fenced((tx) =>
        tx.query(
          "UPDATE rounds SET state = 'ended', outcome = 'crash', ended_tick = 1, reveal_status = 'deferred', write_epoch = $1 WHERE round_number = $2",
          [tx.epoch.toString(), mine.rows[1].n],
        ),
      )
      .catch((e: unknown) => e);
    expect(sqlState(complete)).toBe("AQ004");
    // The dead authority's late batch (its local clock never noticed) is refused by the fence.
    await expect(
      storeA.ingest(chainId, [{ seq: 11, tick: 1300, type: "round.boost", round: 2 }]),
    ).rejects.toMatchObject({
      reason: "fenced",
    });
    await b.release();
  });
});

/** A fake relay: public events in batches, then reveals once "released". */
function fakeRelay(
  chainId: string,
  ids: { r1: string; r2: string },
  seed: string,
): AuthorityReads & { feed(n: number): void } {
  const ev = eventsFor(ids);
  const all = [...ev.round1, ...ev.round1End];
  let visible = 0;
  let cursor = 0;
  return {
    feed(n: number) {
      visible = Math.min(all.length, visible + n);
    },
    async snapshot() {
      const last = all[visible - 1];
      return {
        snapshot: {
          schema: "aquadive.scheduler.snapshot",
          version: 1,
          state: "running",
          tick: last?.tick ?? 0,
          lastSeq: visible,
          lastRound: 0,
          round: null,
          halting: null,
          halted: null,
        },
      };
    },
    async events(limit = 256) {
      const out = all.slice(cursor, Math.min(visible, cursor + limit));
      cursor += out.length;
      return { events: out, more: cursor < visible };
    },
    async stop() {
      throw new Error("stop: only after a refused opening");
    },
    async reveal(round: number) {
      if (round !== 1) return { round, status: "not-ended", record: null };
      return {
        round,
        status: "revealed",
        record: {
          schema: "aquadive.authority.reveal",
          version: 1,
          chainId,
          chainLength: 100,
          fv: 1,
          round: 1,
          chainIndex: 1,
          seed,
          previousLink: sha(seed),
          salt: hex(),
        },
      };
    },
  };
}

describePg("P8-7 fenced publishing (real PostgreSQL + the unchanged M1 broadcaster)", () => {
  beforeEach(freeLease, 10_000);

  it("persists before publishing, stores the reveal after the end, and goes silent on lease loss", async () => {
    const a = keeper("pub-a", { now: frozen });
    expect(await a.tryAcquire()).toBe(true);
    await verified(probe);
    const store = new RoundStore(a);
    const chainId = hex();
    await store.registerChain({ chainId, chainLength: 100, fv: 1 });
    const ids = { r1: hex(), r2: hex() };
    const seed = hex();
    const relay = fakeRelay(chainId, ids, seed);
    const source = new FencedRoundSource(relay, store, a, chainId, { mayOpen: () => null });
    let failure: string | null = null;
    const broadcaster = new SpectateBroadcaster(source, { onFailure: (w) => (failure = w) });
    const frames: string[] = [];
    broadcaster.subscribe(gateFrames(a, (f) => frames.push(f)));
    broadcaster.start();
    relay.feed(6);
    await broadcaster.poll();
    relay.feed(3); // up to round 1's end and round 2's betting; round 2's dive is held back
    await broadcaster.poll();
    await broadcaster.poll();
    // Every event a frame carried is already durable.
    const published = frames.flatMap((f) =>
      JSON.parse(f).events.map((e: { seq: number }) => e.seq),
    );
    const last = await probe.query(
      "SELECT last_seq::int AS s FROM seed_chains WHERE chain_id = $1",
      [chainId],
    );
    expect(Math.max(...published)).toBe(9);
    expect(last.rows[0].s).toBe(9);
    expect(source.stats.revealsStored).toBe(1);
    const r1 = (await latestRounds(probe, 5)).find((r) => r.roundId === ids.r1);
    expect(r1).toMatchObject({ state: "ended", revealStatus: "revealed", reveal: { seed } });
    // A stalled authority whose local clock did not notice (frozen) loses its lease to B. Its next
    // batch is refused by the DATABASE fence, so that batch is never published.
    await waitExpired();
    const b = keeper("pub-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    const before = frames.length;
    relay.feed(1);
    await broadcaster.poll();
    await broadcaster.poll();
    expect(frames.length).toBe(before);
    const after = await probe.query(
      "SELECT last_seq::int AS s FROM seed_chains WHERE chain_id = $1",
      [chainId],
    );
    expect(after.rows[0].s).toBe(9);
    expect(broadcaster.state).toBe("failed");
    expect(failure).toBe("source-failed");
    expect(a.state).toBe("lost");
    await b.release();
  });

  it("the frame gate drops a frame built before the deadline but sent after it", async () => {
    let t = 0;
    const a = keeper("gate-a", { now: () => t });
    expect(await a.tryAcquire()).toBe(true);
    const sent: string[] = [];
    const send = gateFrames(a, (f) => sent.push(f));
    send("before");
    t = FAST.fenceAfterMs + 1; // the process "wakes up" past its deadline
    send("after");
    expect(sent).toEqual(["before"]);
    expect(a.state).toBe("lost");
  });
});
