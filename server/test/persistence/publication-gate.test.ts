// OD-18.10 (Decision 2): the publication gate at the output boundary. PLAY MONEY ONLY.
//
// Part 1 drives the gate with a scripted lease, so every race (a confirmation in flight while the
// lease is lost, a late reply, a frame queued during a confirmation, a clock discontinuity in the
// middle of a delivery) happens at an exact point. Part 2 runs the real LeaseKeeper against a REAL
// PostgreSQL (skipped, not passed, without AQUADIVE_PG_TEST_URL): a takeover committed while the
// confirmation waits on the lease row, an unavailable database, a real event-loop pause, and a
// takeover while both local clocks stand still.
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { LeaseKeeper, type LeaseOptions, type LostReason } from "../../src/persistence/lease";
import {
  PublicationGate,
  type GateLease,
  type GateOpening,
  type GateOpenings,
  type RevokeReason,
} from "../../src/persistence/publication-gate";
import { describePg, freshDatabase, sleep, type TestDatabase } from "../helpers/pg";
import { auditedAcquire, takeLease } from "../helpers/pg-ledger";

class ScriptedLease implements GateLease {
  fenceAfterMs = 2_000;
  state = "held";
  clocksOk = true;
  readonly revoked: (LostReason | undefined)[] = [];
  readonly pending: ((v: boolean | Error) => void)[] = [];
  canPublish(): boolean {
    return this.state === "held" && this.clocksOk;
  }
  confirm(): Promise<boolean> {
    return new Promise((resolve, reject) =>
      this.pending.push((v) => (v instanceof Error ? reject(v) : resolve(v))),
    );
  }
  revoke(reason?: LostReason): void {
    this.revoked.push(reason);
    this.state = "lost";
  }
  /** Answers the oldest confirmation, then lets its continuation run. */
  async answer(v: boolean | Error): Promise<void> {
    this.pending.shift()!(v);
    await sleep(0);
  }
}

/** A frame of the broadcaster between two rounds, under a name. */
const named = (name: string) =>
  JSON.stringify({ name, join: false, events: [], state: { lastSeq: 0, round: null } });
const nameOf = (frame: string) => (JSON.parse(frame) as { name: string }).name;
/** For frames that open nothing. */
const NO_OPENINGS: GateOpenings = {
  mayPublish: () => "not-asked",
  published: () => undefined,
  withheld: () => undefined,
};
/** `wrap` for named frames. */
const wrapNamed = (gate: PublicationGate, listener: (name: string) => void) => {
  const l = gate.wrap((f) => listener(nameOf(f)));
  return (name: string) => l(named(name));
};

function setup(opts: { now?: () => number; maxQueued?: number } = {}) {
  const lease = new ScriptedLease();
  const sent: string[] = [];
  const revokes: RevokeReason[] = [];
  const gate = new PublicationGate(lease, NO_OPENINGS, {
    ...{ ...opts, onRevoked: (r) => revokes.push(r) },
  });
  const listener = wrapNamed(gate, (f) => sent.push(f));
  return { lease, sent, revokes, gate, listener };
}

describe("publication gate (scripted lease): nothing leaves without a later proof", () => {
  it("a frame reaches its socket only after a confirmation SENT after it was queued", async () => {
    const { lease, sent, gate, listener } = setup();
    listener("f1"); // the confirmation for f1 is sent at once
    listener("f2"); // queued after that send: it needs the next one
    listener("f3");
    expect(sent).toEqual([]); // queued only
    expect(lease.pending).toHaveLength(1);
    await lease.answer(true);
    expect(sent).toEqual(["f1"]);
    expect(lease.pending).toHaveLength(1); // one confirmation covers f2 AND f3
    await lease.answer(true);
    expect(sent).toEqual(["f1", "f2", "f3"]);
    expect(gate.stats()).toMatchObject({ state: "open", confirmations: 2, delivered: 3 });
  });

  it("a frame queued while a confirmation is in flight is refused if the NEXT one fails", async () => {
    const { lease, sent, revokes, listener } = setup();
    listener("f1");
    await sleep(0);
    listener("f2"); // queued while f1's confirmation is in flight
    await lease.answer(true);
    expect(sent).toEqual(["f1"]);
    lease.state = "lost";
    await lease.answer(false); // f2's own proof: refused
    expect(sent).toEqual(["f1"]);
    expect(revokes).toEqual(["confirm-refused"]);
  });

  it("ownership lost while the confirmation is in flight: queued frames never leave", async () => {
    const { lease, sent, revokes, gate, listener } = setup();
    listener("f1");
    lease.state = "lost"; // the database refused (a standby took over)
    await lease.answer(false);
    expect(sent).toEqual([]);
    expect(revokes).toEqual(["confirm-refused"]);
    expect(gate.state).toBe("revoked");
    listener("f2");
    expect(sent).toEqual([]);
    expect(gate.stats()).toMatchObject({ dropped: 2, delivered: 0 });
  });

  it("database unavailable (error or unmatched while still held): fail closed, lease ended", async () => {
    for (const answer of [new Error("ECONNRESET"), false]) {
      const { lease, sent, revokes, listener } = setup();
      listener("f1");
      await lease.answer(answer);
      expect(sent).toEqual([]);
      expect(revokes).toEqual(["confirm-failed"]);
      expect(lease.revoked).toEqual(["publication-unconfirmed"]);
    }
  });

  it("a reply slower than fenceAfterMs (delayed callback, pause with running clocks) is refused", async () => {
    let t = 0;
    const { lease, sent, revokes, listener } = setup({ now: () => t });
    listener("f1");
    t = 2_000; // the reply is processed fenceAfterMs after the send
    await lease.answer(true);
    expect(sent).toEqual([]);
    expect(revokes).toEqual(["confirm-late"]);
  });

  it("a clock discontinuity in the middle of a delivery stops it at that frame", async () => {
    const { lease, sent, revokes, gate } = setup();
    let n = 0;
    const listener = wrapNamed(gate, (f) => {
      sent.push(f);
      if (++n === 2) lease.clocksOk = false; // canPublish() fails before frame 3
    });
    for (const f of ["a", "b", "c", "d"]) listener(f);
    await lease.answer(true); // a
    await lease.answer(true); // b, c, d — c refused
    expect(sent).toEqual(["a", "b"]);
    expect(revokes).toEqual(["lease-lost"]);
    expect(gate.stats()).toMatchObject({ delivered: 2, dropped: 2 });
  });

  it("a lost lease is seen before the confirmation is even sent", () => {
    const { lease, sent, revokes, listener } = setup();
    lease.clocksOk = false;
    listener("f1");
    expect(lease.pending).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(revokes).toEqual(["lease-lost"]);
  });

  it("a queue the database cannot keep up with is fatal (bounded)", () => {
    const { revokes, gate, listener } = setup({ maxQueued: 3 });
    for (const f of ["1", "2", "3", "4"]) listener(f);
    expect(revokes).toEqual(["queue-overflow"]);
    expect(gate.stats()).toMatchObject({ queued: 0, dropped: 4 });
  });

  it("close() (planned drain) delivers what gets confirmed, then accepts nothing; lease untouched", async () => {
    const { lease, sent, gate, listener } = setup();
    listener("f1");
    const closing = gate.close(5_000);
    await lease.answer(true);
    await closing;
    expect(sent).toEqual(["f1"]);
    expect(gate.state).toBe("closed");
    listener("f2");
    expect(sent).toEqual(["f1"]);
    expect(lease.revoked).toEqual([]);
    gate.revoke(); // after a planned close: sockets are destroyed, the lease is left to its owner
    expect(lease.revoked).toEqual([]);
  });

  it("a failing listener never blocks the others", async () => {
    const { lease, gate } = setup();
    const got: string[] = [];
    wrapNamed(gate, () => {
      throw new Error("socket gone");
    })("x");
    wrapNamed(gate, (f) => got.push(f))("y");
    await lease.answer(true);
    await lease.answer(true);
    expect(got).toEqual(["y"]);
    expect(gate.state).toBe("open");
  });
});

// ---- Openings (P8-9 D-6) ------------------------------------------------------------------------------

const ROUND_2 = "b".repeat(64);
const ended1 = { seq: 8, tick: 925, type: "round.ended", round: 1, outcome: "crash", reveal: "x" };
const betting = (round: number, seq: number, tick = 925) => ({
  ...{ seq, tick, type: "round.betting", round, roundId: ROUND_2, closesAtTick: tick + 300 },
});
const inRound = (number: number, phase = "betting") => ({ number, roundId: ROUND_2, phase });
const update = (
  events: (typeof ended1 | ReturnType<typeof betting>)[],
  round: object | null,
  lastSeq: number,
  join = false,
) =>
  JSON.stringify({
    ...{ t: "spectate.update", v: 0, join, events },
    state: {
      state: "running",
      tick: 930,
      lastSeq,
      lastRound: 2,
      round,
      halting: null,
      halted: null,
    },
  });
/** The end of round 1 and, on the same tick, the opening of round 2. */
const OPENING = update([ended1, betting(2, 9)], inRound(2), 9);
const BETWEEN = {
  ...{ state: "running", tick: 925, lastSeq: 8, lastRound: 1 },
  ...{ round: null, halting: null, halted: null },
};
const CUT = { t: "spectate.update", v: 0, join: false, events: [ended1], state: BETWEEN };

/** Round 1 has been published; `listeners` spectators and the witness, called as the broadcaster does. */
async function opened(listeners = 2) {
  const lease = new ScriptedLease();
  const log: string[] = [];
  const evidence = { answer: (): string | null => null };
  const revokes: RevokeReason[] = [];
  const withheld: [GateOpening, string][] = [];
  const gate = new PublicationGate(
    {
      ...{ fenceAfterMs: lease.fenceAfterMs, confirm: () => lease.confirm() },
      get state() {
        return lease.state;
      },
      canPublish: () => (log.push("lease"), lease.canPublish()),
      revoke: (r) => lease.revoke(r),
    },
    {
      mayPublish: () => (log.push("ask"), evidence.answer()),
      published: (r) => void log.push(`published ${r}`),
      withheld: (o, reason) => void withheld.push([o, reason]),
    },
    { onRevoked: (r) => revokes.push(r) },
  );
  const got: string[][] = Array.from({ length: listeners }, () => []);
  const spectators = got.map((frames, i) =>
    gate.wrap((f) => {
      log.push(`send ${i}`);
      frames.push(f);
    }),
  );
  const broadcast = (frame: string) => [gate.witness, ...spectators].forEach((l) => l(frame));
  broadcast(update([betting(1, 3, 240)], inRound(1), 3));
  await Promise.resolve();
  await lease.answer(true);
  await gate.idle();
  expect(gate.stats()).toMatchObject({ published: 1, withheld: null, queued: 0 });
  for (const frames of got) frames.length = 0;
  log.length = 0;
  return { lease, log, evidence, revokes, withheld, gate, got, spectators, broadcast };
}

describe("publication gate: openings", () => {
  it("a valid opening: one confirmation, then lease, evidence and every hand-over in one turn", async () => {
    const t = await opened();
    t.broadcast(OPENING);
    await sleep(5);
    expect(t.lease.pending).toHaveLength(1);
    expect(t.got).toEqual([[], []]);
    t.log.length = 0;
    t.lease.pending.shift()!(true);
    await Promise.resolve(); // microtasks only: no I/O, no timer
    await t.gate.idle();
    expect(t.log).toEqual([
      ...["lease", "ask", "published 2"], // to the witness, which sends nothing
      ...["lease", "send 0", "lease", "send 1"],
    ]);
    expect(t.got).toEqual([[OPENING], [OPENING]]); // unchanged
    expect(t.gate.stats()).toMatchObject({ confirmations: 2, published: 2, withheld: null });
    expect([t.withheld, t.revokes]).toEqual([[], []]);
  });

  it.each([
    ["privilege evidence", () => "privilege-evidence", "privilege-evidence"],
    ["the ledger verification", () => "ledger-verification", "ledger-verification"],
    [
      "a check that throws",
      () => {
        throw new Error("x");
      },
      "check-failed",
    ],
  ])("withdrawn by %s: only what came before the opening leaves", async (_by, answer, reason) => {
    // In the very turn of the hand-over, so that only the last question can see it; or before.
    for (const early of [false, true]) {
      const t = await opened();
      t.broadcast(OPENING);
      await sleep(5);
      t.evidence.answer = answer;
      if (early) await sleep(5);
      expect(t.withheld).toHaveLength(early ? 1 : 0);
      await t.lease.answer(true);
      expect(t.got.map((g) => g.map((f) => JSON.parse(f)))).toEqual([[CUT], [CUT]]);
      expect(t.withheld).toEqual([[{ chainRound: 2, seq: 9, tick: 925 }, reason]]);
      expect(t.gate.stats()).toMatchObject({ state: "open", published: 1, withheld: 2 });
    }
  });

  it("evidence that went and came back while the opening waited has withdrawn it, for good", async () => {
    const t = await opened();
    t.broadcast(OPENING);
    await sleep(5);
    t.evidence.answer = () => "privilege-evidence";
    await new Promise((r) => setImmediate(r)); // one turn of the event loop
    t.evidence.answer = () => null;
    t.lease.pending.shift()!(true);
    await t.gate.idle();
    t.broadcast(update([], inRound(2), 9));
    while (t.lease.pending.length > 0) await t.lease.answer(true);
    for (const g of t.got) {
      expect(g.map((f) => JSON.parse(f))).toEqual([CUT, { ...CUT, events: [] }]);
    }
    expect(t.withheld).toHaveLength(1);
  });

  it("no queued or later frame shows a withdrawn round, a join frame included", async () => {
    const t = await opened(1);
    t.broadcast(update([{ ...ended1, seq: 7, type: "round.crashed" }], inRound(1, "crashed"), 7));
    t.broadcast(OPENING);
    t.broadcast(update([{ ...betting(2, 10), type: "round.dive" }], inRound(2, "diving"), 10));
    t.spectators[0]!(update([], inRound(2), 10, true));
    t.evidence.answer = () => "ledger-verification";
    while (t.lease.pending.length > 0) await t.lease.answer(true);
    t.broadcast(update([betting(3, 14)], inRound(3), 14)); // whatever may come
    while (t.lease.pending.length > 0) await t.lease.answer(true);
    const frames = t.got[0]!.map((f) => JSON.parse(f));
    expect(frames).toMatchObject([
      { events: [{ seq: 7 }], state: { lastSeq: 7, round: { number: 1 } } }, // from before it
      CUT,
      { events: [], state: BETWEEN, join: false },
      { events: [], state: BETWEEN, join: true },
      { events: [], state: BETWEEN, join: false },
    ]);
    expect(t.got[0]!.slice(1).join()).not.toMatch(new RegExp(`betting|${ROUND_2}`));
    expect([t.withheld.length, t.revokes]).toEqual([1, []]);
  });

  it("a lease lost before the hand-over: nothing leaves, and it is no withdrawal", async () => {
    for (const how of ["clocks", "refused"] as const) {
      const t = await opened();
      t.broadcast(OPENING);
      await sleep(5);
      if (how === "clocks") t.lease.clocksOk = false;
      else t.lease.state = "lost";
      await t.lease.answer(how === "clocks");
      expect([t.got, t.withheld]).toEqual([[[], []], []]);
      expect(t.revokes).toEqual([how === "clocks" ? "lease-lost" : "confirm-refused"]);
      const { length } = t.log;
      await sleep(5);
      expect(t.log).toHaveLength(length); // it is asked no more
    }
  });

  it("a published round plays on, whatever the evidence says", async () => {
    const t = await opened(1);
    t.evidence.answer = () => "privilege-evidence";
    const dive = update([{ ...ended1, seq: 4, type: "round.dive" }], inRound(1, "diving"), 4);
    t.broadcast(dive);
    await t.lease.answer(true);
    expect(t.got).toEqual([[dive]]);
    expect(t.log).not.toContain("ask");
  });

  it("nobody watches: the round is decided all the same; a later spectator sees only a decided one", async () => {
    const t = await opened(0);
    t.gate.witness(update([], inRound(1), 5)); // opens nothing: not queued
    expect(t.gate.stats().queued).toBe(0);
    t.gate.witness(OPENING);
    t.evidence.answer = () => "privilege-evidence";
    await sleep(0);
    await t.lease.answer(true);
    expect(t.withheld).toHaveLength(1);
    const late: string[] = [];
    t.gate.wrap((f) => late.push(f))(update([], inRound(2), 9, true));
    await t.lease.answer(true);
    expect(late.map((f) => JSON.parse(f).state)).toEqual([BETWEEN]);
  });

  it.each([
    ["is unreadable", "{"],
    ["has no state", "{}"],
    ["opens two rounds", update([betting(2, 9), betting(3, 14)], inRound(3), 14)],
    ["shows a round whose opening never came", update([], inRound(2), 9)],
  ])("a frame that %s ends the publishing", async (_what, frame) => {
    const t = await opened();
    t.spectators[0]!(frame);
    expect(t.revokes).toEqual(["frame-unexpected"]);
    expect(t.lease.revoked).toEqual(["publication-unconfirmed"]);
    expect(t.got).toEqual([[], []]);
  });

  it("without a check no gate can be made", () => {
    for (const openings of [undefined, {}, { mayPublish: true }]) {
      expect(() => new PublicationGate(new ScriptedLease(), openings as never)).toThrow(
        "no-admission-check",
      );
    }
  });
});

// ---- Part 2: real LeaseKeeper, real PostgreSQL ----------------------------------------------------

const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;
const dbs: TestDatabase[] = [];
const keepers: LeaseKeeper[] = [];
afterAll(async () => {
  for (const k of keepers) k.close();
  await Promise.all(dbs.map((d) => d.drop()));
});

async function keeper(name: string, extra: Partial<LeaseOptions> = {}) {
  const db = await freshDatabase();
  dbs.push(db);
  const leasePool = db.rolePool("app", { max: 2 });
  const k = new LeaseKeeper(leasePool, db.rolePool("app", { max: 2 }), {
    holder: name,
    autoRenew: extra.now === undefined,
    ...(extra.now !== undefined && extra.wallNow === undefined ? { wallNow: extra.now } : {}),
    ...FAST,
    ...extra,
  });
  keepers.push(k);
  expect(await k.tryAcquire()).toBe(true);
  return { db, k, leasePool };
}

// A takeover as the database sees it: an audited acquisition (lock, epoch + 1, renewals + 1, the
// 'authority.acquired' row in the same transaction), the only epoch change migration 0008 accepts.
const takeover = (db: TestDatabase) => takeLease(db.pool({ max: 1 }), "standby-x");

describePg("publication gate on a real PostgreSQL (OD-18.10)", () => {
  it("each batch costs one matched confirmation that bumps `renewals` (resets a standby's observation)", async () => {
    const { db, k } = await keeper("gate-ok");
    const probe = db.pool({ max: 1 });
    const before = (await probe.query("SELECT renewals FROM authority_lease")).rows[0].renewals;
    const sent: string[] = [];
    const gate = new PublicationGate(k, NO_OPENINGS);
    const l = wrapNamed(gate, (f) => sent.push(f));
    l("a");
    l("b");
    await gate.idle();
    expect(sent).toEqual(["a", "b"]);
    const after = (await probe.query("SELECT renewals FROM authority_lease")).rows[0].renewals;
    expect(BigInt(after)).toBeGreaterThan(BigInt(before));
    expect(k.stats().confirm.ok).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("RACE: a takeover commits while the confirmation waits on the lease row → nothing published", async () => {
    const { db, k } = await keeper("gate-race");
    const blocker = new Client({ connectionString: db.url });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR UPDATE");
      const sent: string[] = [];
      const revokes: RevokeReason[] = [];
      const gate = new PublicationGate(k, NO_OPENINGS, { onRevoked: (r) => revokes.push(r) });
      wrapNamed(gate, (f) => sent.push(f))("queued-before-takeover");
      await sleep(300); // the confirmation UPDATE now waits for the row lock
      expect(sent).toEqual([]);
      await auditedAcquire(blocker, "standby-x"); // within the blocker's open transaction
      await blocker.query("COMMIT"); // the confirmation re-checks the row: holder/epoch differ
      await gate.idle();
      expect(sent).toEqual([]);
      expect(revokes).toEqual(["confirm-refused"]);
      expect(k.state).toBe("lost");
      expect(k.lostReason).toBe("renew-refused");
    } finally {
      await blocker.end();
    }
  }, 30_000);

  it("database unavailable: the confirmation fails → gate revoked, lease ended locally", async () => {
    const { k, leasePool } = await keeper("gate-db-down");
    await leasePool.end(); // every later lease statement fails
    const sent: string[] = [];
    const revokes: RevokeReason[] = [];
    const gate = new PublicationGate(k, NO_OPENINGS, { onRevoked: (r) => revokes.push(r) });
    wrapNamed(gate, (f) => sent.push(f))("f");
    await gate.idle();
    expect(sent).toEqual([]);
    expect(revokes).toEqual(["confirm-failed"]);
    expect(k.lostReason).toBe("publication-unconfirmed");
  }, 30_000);

  it("REAL pause (event loop blocked past fenceAfterMs, clocks running): nothing published after waking", async () => {
    const { k } = await keeper("gate-pause");
    const sent: string[] = [];
    const revokes: RevokeReason[] = [];
    const gate = new PublicationGate(k, NO_OPENINGS, { onRevoked: (r) => revokes.push(r) });
    wrapNamed(gate, (f) => sent.push(f))("built-before-pause");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FAST.fenceAfterMs + 500);
    await gate.idle();
    expect(sent).toEqual([]);
    expect(revokes.length).toBe(1);
    expect(["confirm-late", "lease-lost", "confirm-refused", "confirm-failed"]).toContain(
      revokes[0],
    );
    expect(k.state).toBe("lost");
  }, 30_000);

  it("FROZEN clocks (a pause that stopped both local clocks) + takeover: the database still refuses", async () => {
    const t = 1_000;
    const { db, k } = await keeper("gate-frozen", { now: () => t, wallNow: () => t });
    await takeover(db); // the standby took over while this holder was frozen
    expect(k.canPublish()).toBe(true); // the local clocks alone would still allow publishing
    const sent: string[] = [];
    const revokes: RevokeReason[] = [];
    const gate = new PublicationGate(k, NO_OPENINGS, {
      ...{ now: () => t, onRevoked: (r) => revokes.push(r) },
    });
    wrapNamed(gate, (f) => sent.push(f))("stale");
    await gate.idle();
    expect(sent).toEqual([]);
    expect(revokes).toEqual(["confirm-refused"]);
    expect(k.lostReason).toBe("renew-refused");
  }, 30_000);
});
