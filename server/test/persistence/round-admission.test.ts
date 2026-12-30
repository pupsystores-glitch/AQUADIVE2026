// P8-9 D-6: whether a round may open and a stake may be placed (migration 0014, README §43).
//
// First, WITHOUT PostgreSQL and NOT database evidence: the real RoundStore, FencedRoundSource and
// SpectateBroadcaster over a scripted lease that keeps what committed. They prove the order: what is
// stored, asked, shown and stopped, and when. Then PgLedgerStore on a scripted connection.
// Then, against a REAL PostgreSQL (skipped, not passed, without AQUADIVE_PG_TEST_URL): the database's
// own rules. The programs (Authority, verifier) are tested in authority-e2e and verifier-e2e.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientBase, Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SpectateBroadcaster } from "../../src/gateway/spectate/broadcaster";
import { betKey, digestOf } from "../../src/ledger/keys";
import { CHAIN_START } from "../../src/ledger/verification";
import { sqlState } from "../../src/persistence/db";
import {
  FencedRoundSource,
  type AuthorityReads,
  type OpeningRefusal,
} from "../../src/persistence/fenced-source";
import { LeaseKeeper, type FencedOptions, type FencedTx } from "../../src/persistence/lease";
import {
  PgLedgerStore,
  StakeRefusedError,
  type LedgerClient,
  type LedgerQueryResult,
} from "../../src/persistence/ledger-store";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { PublicationGate, type GateLease } from "../../src/persistence/publication-gate";
import { PrivilegeMonitor } from "../../src/persistence/privilege-monitor";
import { CATALOG_STAMP_SQL } from "../../src/persistence/privilege-policy";
import { ROLES } from "../../src/persistence/roles";
import { RoundStore } from "../../src/persistence/round-store";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { SERVER } from "../helpers/engine-build";
import { describePg, freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  asLogin,
  auditedAcquire,
  becomeLogin,
  ledgerDatabase,
  releaseLease,
  setLease,
  takeLease,
  TEST_CURRENCY,
  verified,
  verifiedIn,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";

// The policy is tested in privilege-policy.test.ts: without PostgreSQL its queries are left out.
const policy = vi.hoisted(() => ({ skip: false }));
vi.mock("../../src/persistence/privilege-policy", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/persistence/privilege-policy")>();
  const checkPrivilegePolicy: typeof real.checkPrivilegePolicy = async (...args) =>
    policy.skip ? undefined : real.checkPrivilegePolicy(...args);
  return { ...real, checkPrivilegePolicy };
});

const VERSION = "0014_p8_9_round_admission";
const hex = () => randomBytes(32).toString("hex");
const sha = (h: string) => createHash("sha256").update(Buffer.from(h, "hex")).digest("hex");
const pgError = (code: string) => Object.assign(new Error("scripted"), { code });

type Ev = Readonly<Record<string, unknown>> & { readonly seq: number; readonly type: string };

/** Rounds 1 … n in the scheduler's shapes; each opens on the end tick of the one before it. */
function rounds(n: number): Ev[] {
  const out: Ev[] = [];
  const e = (tick: number, type: string, round: number | null, f: object = {}) =>
    void out.push({ seq: out.length + 1, tick, type, round, ...f });
  const ids = Array.from({ length: n + 2 }, hex);
  e(0, "scheduler.started", null, { firstOpeningTick: 240 });
  e(240, "round.admitted", 1, { roundId: ids[1], chainIndex: 1 });
  for (let r = 1; r <= n; r += 1) {
    const t = 240 + (r - 1) * 685;
    e(t, "round.betting", r, { roundId: ids[r], closesAtTick: t + 300 });
    if (r < n) e(t + 240, "round.admitted", r + 1, { roundId: ids[r + 1], chainIndex: r + 1 });
    e(t + 300, "round.dive", r);
    e(t + 565, "round.crashed", r, { crashAt: 1.45, endsAtTick: t + 685 });
    e(t + 685, "round.ended", r, { outcome: "crash", reveal: "deferred" });
  }
  return out;
}
const seqOf = (events: readonly Ev[], type: string, round: number) =>
  events.find((ev) => ev.type === type && ev.round === round)!.seq;

/** The Authority's relay, scripted: `events` up to `visible`; stop() ends it as the scheduler does. */
class Relay implements AuthorityReads {
  visible = 0;
  revealed = new Set<number>();
  readonly log: string[] = [];
  #cursor = 0;
  constructor(
    readonly events_: Ev[],
    readonly chainId = hex(),
  ) {}
  /** Everything up to and including this event may be read. */
  upTo(type: string, round: number): void {
    this.visible = seqOf(this.events_, type, round);
  }
  async snapshot() {
    const last = this.events_[this.visible - 1];
    return {
      snapshot: {
        schema: "aquadive.scheduler.snapshot",
        version: 1,
        state: "running",
        tick: last?.tick ?? 0,
        lastSeq: this.visible,
        lastRound: 0,
        round: null,
        halting: null,
        halted: null,
      },
    };
  }
  async events(limit = 256) {
    const events = this.events_.slice(this.#cursor, Math.min(this.visible, this.#cursor + limit));
    this.#cursor += events.length;
    return { events, more: this.#cursor < this.visible };
  }
  async reveal(round: number) {
    if (!this.revealed.has(round)) return { round, status: "pending", record: null };
    const seed = hex();
    const record = {
      ...{ schema: "aquadive.authority.reveal", version: 1, chainId: this.chainId, fv: 1 },
      ...{ chainLength: 100, round, chainIndex: round, seed, previousLink: sha(seed), salt: hex() },
    };
    return { round, status: "revealed", record };
  }
  async stop() {
    this.log.push("stop");
    const last = this.events_[this.visible - 1]!;
    const interruptedRound = typeof last.round === "number" ? last.round : null;
    this.events_.length = this.visible;
    const halted = { type: "scheduler.halted", round: null, reason: "owner-stopped" };
    this.events_.push({ ...halted, seq: this.visible + 1, tick: last.tick, interruptedRound });
    this.visible += 1;
  }
}

/**
 * A lease whose transactions run against a list: `committed` holds the writes of each transaction that
 * committed, `state` the rounds. It answers what the store asks; it enforces none of the rules.
 */
class ScriptedDatabase {
  readonly committed: string[][] = [];
  state = new Map<number, string>();
  readonly #ids = new Map<number, unknown>();
  lastSeq = 0;
  publishes = true;
  /** Called for each write before it is applied; may throw as the database would. */
  onWrite: (write: string) => void = () => undefined;
  /** Of a transaction with this write: its COMMIT gets no answer, and was applied or not. */
  loseCommit: { write: string; applied: boolean } | null = null;

  readonly lease = {
    epoch: 5n,
    holder: "scripted",
    canPublish: () => this.publishes,
    assertPublish: () => {
      if (!this.publishes) throw new Error("lease lost");
    },
    fenced: async (fn: (tx: FencedTx) => Promise<unknown>, options: FencedOptions = {}) => {
      this.lease.assertPublish();
      const unit = this.#unit();
      const out = await fn({
        epoch: 5n,
        holder: "scripted",
        prelude: options.prelude === undefined ? [] : [{ s: `${this.lastSeq}`, retired: false }],
        query: async (text, values = []) => {
          await Promise.resolve();
          return unit.run(text, values);
        },
        atCommit: (sql) => void unit.run(sql, []),
      });
      this.lease.assertPublish();
      unit.commit();
      return out;
    },
    fencedScript: async (statements: readonly string[]) => {
      this.lease.assertPublish();
      await Promise.resolve();
      const unit = this.#unit();
      const rows = statements.map((s) => unit.run(s, []).rows);
      unit.commit();
      return rows;
    },
  } as unknown as LeaseKeeper;

  /** All writes, in order. */
  get writes(): string[] {
    return this.committed.flat();
  }

  #unit() {
    const state = new Map(this.state);
    const writes: string[] = [];
    let { lastSeq } = this;
    const write = (w: string) => {
      this.onWrite(w);
      writes.push(w);
    };
    const run = (sql: string, values: readonly unknown[]) => {
      const one = (row: Record<string, unknown> = {}) => ({ rows: [row], rowCount: 1 });
      const cursor = /UPDATE seed_chains SET last_seq = (\d+)/.exec(sql);
      if (cursor !== null) {
        lastSeq = Number(cursor[1]);
        return one();
      }
      const round = Number(values[1] ?? /chain_round = (\d+)/.exec(sql)?.[1]);
      if (/^\s*INSERT INTO rounds /.test(sql)) {
        const r = Number(values[2] ?? /VALUES \('\w+', '\w+', (\d+),/.exec(sql)![1]);
        write(`admitted ${r}`);
        state.set(r, "admitted");
        this.#ids.set(r, values[0]);
        return one();
      }
      if (sql.includes("'opening-withdrawn'")) {
        const opened = state.get(round) === "betting";
        write(`${opened ? "withdrawn" : "refused"} ${round}`);
        state.set(round, "interrupted");
        return one({ n: `${round}`, opened });
      }
      if (sql.includes("state = 'interrupted'")) {
        const all = sql.includes("'not-opened'") ? [...state.keys()] : [round];
        for (const r of all) {
          const now = state.get(r)!;
          if (now === "ended" || now === "interrupted") continue;
          if (all.length !== 1 && now !== "admitted") continue;
          write(`interrupted ${r}`);
          state.set(r, "interrupted");
        }
        return one();
      }
      if (/INSERT INTO round_reveals/.test(sql)) write(`reveal ${String(values[0])}`);
      const phase = /SET state = (?:\$3|'(\w+)')/.exec(sql);
      if (phase !== null) {
        const to = phase[1] ?? String(values[2]);
        write(`${to} ${round}`);
        state.set(round, to);
      }
      if (/VALUES .*'?scheduler\.halted/s.test(sql) || values[2] === "scheduler.halted") {
        write("halted");
      }
      return one({
        n: `${Number.isNaN(round) ? values[1] : round}`,
        round_id: this.#ids.get(round),
      });
    };
    const commit = () => {
      const lost = this.loseCommit !== null && writes.includes(this.loseCommit.write);
      if (!lost || this.loseCommit!.applied) {
        this.state = state;
        this.lastSeq = lastSeq;
        if (writes.length > 0) this.committed.push(writes);
      }
      if (lost) throw new Error("Connection terminated unexpectedly");
    };
    return { run, commit };
  }
}

/** `lease`, whose confirmations wait while `hold` is set: a frame then stays queued in the gate. */
function heldConfirm(lease: Pick<GateLease, "canPublish"> & Partial<GateLease>) {
  const gate = { hold: null as Promise<void> | null, waiting: false };
  const held: GateLease = {
    fenceAfterMs: 2_000,
    get state() {
      return lease.state ?? "held";
    },
    canPublish: () => lease.canPublish(),
    revoke: (r) => lease.revoke?.(r),
    confirm: async () => {
      if (gate.hold !== null) {
        gate.waiting = true;
        await gate.hold;
        gate.waiting = false;
      }
      return lease.confirm === undefined ? true : lease.confirm();
    },
  };
  /** The next frames wait until the function it returns is called. */
  const block = () => {
    let release = () => undefined as void;
    gate.hold = new Promise<void>((r) => (release = r));
    return () => {
      gate.hold = null;
      release();
    };
  };
  return { held, gate, block };
}

/** Everything between the scheduler and the spectators, with `mayOpen` in the test's hands. */
function pipeline(n = 3, singleTrip = true, gated = false) {
  const database = new ScriptedDatabase();
  const relay = new Relay(rounds(n));
  const store = new RoundStore(database.lease, { singleTrip });
  const evidence = { answer: (): unknown => null };
  const refusals: (OpeningRefusal & { committed: number })[] = [];
  const source = new FencedRoundSource(relay, store, database.lease, relay.chainId, {
    mayOpen: () => evidence.answer() as string | null,
    onRefused: (r) => void refusals.push({ ...r, committed: database.committed.length }),
  });
  const frames: { events: Ev[]; state: { lastRound: number; lastSeq: number } }[] = [];
  const failures: string[] = [];
  const broadcaster = new SpectateBroadcaster(source, {
    intervalMs: 100_000,
    onFailure: (why) => void failures.push(why),
  });
  const confirm = heldConfirm(database.lease);
  const spectator = (f: string) => void frames.push(JSON.parse(f));
  let gate: PublicationGate | null = null;
  if (gated) {
    gate = new PublicationGate(confirm.held, source.publication());
    broadcaster.subscribe(gate.witness);
  }
  broadcaster.subscribe(gate === null ? spectator : gate.wrap(spectator));
  return {
    ...{ gate, confirm },
    ...{ database, relay, store, evidence, refusals, source, frames, failures, broadcaster },
    shown: () => frames.flatMap((f) => f.events),
    poll: async () => {
      if (broadcaster.state === "idle") broadcaster.start();
      await broadcaster.poll();
      await broadcaster.poll(); // the first may have joined the one of start()
      if (confirm.gate.hold === null) await gate?.idle();
    },
  };
}
const running: SpectateBroadcaster[] = [];
const started = (p: ReturnType<typeof pipeline>) => {
  running.push(p.broadcaster);
  return p;
};
afterEach(() => {
  for (const b of running.splice(0)) b.stop();
  policy.skip = false;
});
const opensOf = (events: readonly Ev[]) =>
  events.filter((ev) => ev.type === "round.betting").map((ev) => ev.round);

describe.each([true, false])("rounds and openings (scripted; one round trip: %s)", (single) => {
  it("stores each opening in a transaction of its own, before it is shown, and asks before both", async () => {
    const p = started(pipeline(2, single));
    const asked: string[] = [];
    p.evidence.answer = () => {
      asked.push(p.database.writes.at(-1) ?? "-");
      return null;
    };
    p.relay.upTo("round.betting", 2);
    p.relay.revealed.add(1);
    await p.poll();
    // The end of round 1 commits without the opening of round 2, although they share a tick.
    expect(p.database.committed.slice(0, 4)).toEqual([
      ["admitted 1"],
      ["betting 1"],
      ["admitted 2", "diving 1", "crashed 1", "ended 1"],
      ["betting 2"],
    ]);
    expect(p.failures).toEqual([]);

    const q = started(pipeline(2, single));
    q.evidence.answer = () => {
      asked.push(q.database.writes.at(-1) ?? "-");
      return null;
    };
    asked.length = 0;
    q.relay.upTo("round.dive", 1);
    await q.poll();
    q.relay.upTo("round.betting", 2);
    await q.poll();
    // Before the opening is sent; then once more after it is stored, before it is shown.
    expect(asked).toEqual(["admitted 1", "diving 1", "ended 1", "betting 2"]);
    expect(opensOf(q.shown())).toEqual([1, 2]);
    expect(q.shown().map((ev) => ev.seq)).toEqual(q.shown().map((_, i) => i + 1));
    expect([q.refusals, q.failures, q.relay.log]).toEqual([[], [], []]);
  });

  it.each([
    ["the Authority's evidence", "privilege-evidence", null],
    ["the database (AQ070)", "database", "AQ070"],
  ])(
    "refused by %s: the previous round's end stands and is shown, the next round never is",
    async (_by, reason, code) => {
      const p = started(pipeline(3, single));
      p.relay.upTo("round.crashed", 1);
      await p.poll();
      if (code === null) p.evidence.answer = () => reason;
      p.database.onWrite = (w) => {
        if (code !== null && w === "betting 2") throw pgError(code);
      };
      p.relay.upTo("round.betting", 2);
      await p.poll();
      const before = p.database.committed.findIndex((t) => t.includes("ended 1"));
      expect(before).toBeGreaterThan(0);
      // Told at once: before the round was even marked.
      expect(p.refusals).toEqual([{ chainRound: 2, reason, stored: false, committed: before + 1 }]);
      expect([p.database.state.get(1), p.database.state.get(2)]).toEqual(["ended", "interrupted"]);
      expect(p.database.writes).toContain("refused 2");
      expect(p.database.writes).not.toContain("betting 2");
      // The spectators see the state between the two rounds.
      expect(p.shown().at(-1)).toMatchObject({ type: "round.ended", round: 1 });
      expect(p.frames.at(-1)!.state).toMatchObject({
        ...{ lastRound: 1, round: null, state: "running" },
        lastSeq: seqOf(p.relay.events_, "round.ended", 1),
      });

      // Valid again, and the scheduler plays on: nothing reopens and nothing more is shown.
      p.evidence.answer = () => null;
      p.database.onWrite = () => undefined;
      p.relay.upTo("round.betting", 3);
      await p.poll();
      expect(opensOf(p.shown())).toEqual([1]);
      expect(p.refusals).toHaveLength(1);
      expect(p.relay.log).toEqual([]); // round 1's reveal is still due: no stop yet
      p.relay.revealed.add(1);
      await p.poll();
      await p.poll();
      const { writes } = p.database;
      expect(writes.indexOf("reveal 1")).toBeGreaterThan(0);
      expect(writes.slice(writes.indexOf("reveal 1") + 1)).toEqual(["halted"]);
      expect(p.relay.log).toEqual(["stop"]);
      expect(p.source.stats).toMatchObject({ revealsStored: 1, pendingReveals: 0, revealsLost: 0 });
      expect([...p.database.state]).toEqual([
        [1, "ended"],
        [2, "interrupted"],
      ]);
      // The chain's cursor covers everything, the halt included.
      expect(p.database.lastSeq).toBe(p.relay.visible);
      expect([p.failures, p.broadcaster.state]).toEqual([[], "running"]);
    },
  );

  it("evidence lost between the storage and the publication: withdrawn, never shown", async () => {
    const p = started(pipeline(3, single));
    p.relay.upTo("round.dive", 1);
    await p.poll();
    p.evidence.answer = () =>
      p.database.state.get(2) === "betting" ? "ledger-verification" : null;
    p.relay.upTo("round.betting", 2);
    await p.poll();
    expect(p.refusals).toMatchObject([
      { chainRound: 2, reason: "ledger-verification", stored: true },
    ]);
    expect(p.database.writes.slice(-2)).toEqual(["betting 2", "withdrawn 2"]);
    expect(opensOf(p.shown())).toEqual([1]);
    expect(p.shown().at(-1)).toMatchObject({ type: "round.ended", round: 1 });
    expect(p.failures).toEqual([]);
  });

  it("an opening whose COMMIT got no answer is not shown, not repeated and not taken for a refusal", async () => {
    for (const applied of [true, false]) {
      const p = started(pipeline(3, single));
      p.relay.upTo("round.dive", 1);
      await p.poll();
      p.database.loseCommit = { write: "betting 2", applied };
      p.relay.upTo("round.betting", 2);
      await p.poll();
      await p.poll();
      expect(p.failures).toEqual(["source-failed"]); // the Authority ends; recovery follows
      expect([p.refusals, p.relay.log]).toEqual([[], []]);
      expect(opensOf(p.shown())).toEqual([1]);
      expect(p.database.state.get(1)).toBe("ended");
      expect(p.database.state.get(2)).toBe(applied ? "betting" : "admitted"); // both are recovered
      expect(p.database.writes.filter((w) => w === "betting 2")).toHaveLength(applied ? 1 : 0);
    }
  });

  it("the very first round can be refused as well", async () => {
    const p = started(pipeline(2, single));
    p.evidence.answer = () => "privilege-evidence";
    p.relay.upTo("round.dive", 1);
    await p.poll();
    await p.poll();
    expect(p.refusals).toMatchObject([{ chainRound: 1, stored: false }]);
    expect(p.shown().map((ev) => ev.type)).toEqual(["scheduler.started", "round.admitted"]);
    expect(p.database.writes).toEqual(["admitted 1", "refused 1", "halted"]);
    expect(p.relay.log).toEqual(["stop"]); // no reveal is due
  });

  it("a round that is open plays to its end while no new one may open", async () => {
    const p = started(pipeline(3, single));
    p.relay.upTo("round.betting", 1);
    await p.poll();
    p.evidence.answer = () => "ledger-verification";
    for (const type of ["round.dive", "round.crashed", "round.ended"]) {
      p.relay.upTo(type, 1);
      await p.poll();
      expect(p.shown().at(-1)).toMatchObject({ type, round: 1 });
    }
    expect([p.refusals, p.failures, p.database.state.get(1)]).toEqual([[], [], "ended"]);
  });
});

describe("openings that wait in the publication gate (scripted)", () => {
  /** Round 1 is about to end, and the frame with that end and the opening of round 2 is queued. */
  async function queued() {
    const p = started(pipeline(3, true, true));
    p.relay.upTo("round.crashed", 1);
    await p.poll();
    expect(opensOf(p.shown())).toEqual([1]);
    const release = p.confirm.block();
    p.relay.upTo("round.betting", 2);
    await p.poll();
    expect(p.confirm.gate.waiting).toBe(true);
    expect([p.database.state.get(1), p.database.state.get(2)]).toEqual(["ended", "betting"]);
    return { ...p, release };
  }

  it("still valid: sent, in order, and the round plays on; nothing of it is stored before that", async () => {
    const p = await queued();
    p.relay.upTo("round.dive", 2);
    p.relay.revealed.add(1);
    await p.poll();
    // The previous round's reveal does not wait.
    expect(p.database.writes.slice(-2)).toEqual(["betting 2", "reveal 1"]);
    expect(p.shown().at(-1)).toMatchObject({ type: "round.crashed", round: 1 });
    p.release();
    await p.gate!.idle();
    expect(opensOf(p.shown())).toEqual([1, 2]);
    await p.poll();
    p.relay.upTo("round.betting", 3);
    await p.poll();
    expect(opensOf(p.shown())).toEqual([1, 2, 3]);
    expect(p.shown().map((ev) => ev.seq)).toEqual(p.shown().map((_, i) => i + 1));
    expect([p.refusals, p.failures, p.relay.log]).toEqual([[], [], []]);
  });

  it.each(["privilege-evidence", "ledger-verification"])(
    "withdrawn (%s): round 1's end and reveal stand, round 2 is interrupted and never shown",
    async (reason) => {
      const p = await queued();
      p.evidence.answer = () => reason;
      await sleep(5);
      expect(p.refusals).toMatchObject([{ chainRound: 2, reason, stored: true }]);
      p.evidence.answer = () => null; // valid again: too late
      p.relay.upTo("round.betting", 3); // and the scheduler plays on
      p.release();
      await p.gate!.idle();
      await p.poll();
      expect([p.database.state.get(1), p.database.state.get(2)]).toEqual(["ended", "interrupted"]);
      expect(p.shown().at(-1)).toMatchObject({ type: "round.ended", round: 1 });
      expect(p.relay.log).toEqual([]); // round 1's reveal is still due
      p.relay.revealed.add(1);
      await p.poll();
      await p.poll();
      const late: string[] = [];
      p.broadcaster.subscribe(p.gate!.wrap((f) => late.push(f)));
      await p.gate!.idle();
      const { writes } = p.database;
      expect(writes.slice(writes.indexOf("betting 2") + 1)).toEqual([
        ...["withdrawn 2", "reveal 1", "halted"],
      ]);
      expect(p.relay.log).toEqual(["stop"]);
      expect(p.source.stats).toMatchObject({ revealsStored: 1, pendingReveals: 0, revealsLost: 0 });
      expect(opensOf(p.shown())).toEqual([1]);
      expect(p.shown().map((ev) => ev.seq)).toEqual(p.shown().map((_, i) => i + 1));
      for (const { state } of [...p.frames.slice(-3), JSON.parse(late[0]!)]) {
        expect(state).toMatchObject({ round: null, lastRound: 1, lastSeq: p.shown().length });
      }
      expect(p.database.lastSeq).toBe(p.relay.visible);
      expect([p.failures, p.broadcaster.state, p.gate!.state]).toEqual([[], "running", "open"]);
    },
  );

  it("the withdrawal's COMMIT got no answer: not repeated, nothing shown; recovery follows", async () => {
    for (const applied of [true, false]) {
      const p = await queued();
      p.database.loseCommit = { write: "withdrawn 2", applied };
      p.evidence.answer = () => "privilege-evidence";
      await sleep(5);
      p.release();
      await p.gate!.idle();
      await p.poll();
      expect(p.failures).toEqual(["source-failed"]);
      expect(opensOf(p.shown())).toEqual([1]);
      expect(p.database.state.get(2)).toBe(applied ? "interrupted" : "betting");
      expect(p.database.writes.filter((w) => w === "withdrawn 2")).toHaveLength(applied ? 1 : 0);
    }
  });

  it("the lease is lost: nothing more is shown or stored; the round is left to recovery", async () => {
    const p = await queued();
    p.database.publishes = false;
    p.release();
    await p.gate!.idle();
    await p.poll();
    expect(p.gate!.stats()).toMatchObject({ state: "revoked", revokeReason: "lease-lost" });
    expect(opensOf(p.shown())).toEqual([1]);
    expect(p.shown().at(-1)).toMatchObject({ type: "round.crashed", round: 1 });
    expect([p.database.state.get(2), p.refusals]).toEqual(["betting", []]);
  });
});

describe("openings: what counts as an answer (scripted)", () => {
  it.each([
    ["throws", () => Promise.reject.call(null as never), "check-failed"],
    ["answers true", () => true, "check-failed"],
    ["answers undefined", () => undefined, "check-failed"],
    ["answers a sentence", () => "No round today!", "check-failed"],
    ["answers an empty word", () => "", "check-failed"],
    ["answers a fixed word", () => "ending", "ending"],
  ])("a check that %s refuses", async (_name, answer, reason) => {
    const p = started(pipeline(2));
    p.evidence.answer = answer;
    p.relay.upTo("round.betting", 1);
    await p.poll();
    expect(p.refusals).toMatchObject([{ chainRound: 1, reason, stored: false }]);
    expect(opensOf(p.shown())).toEqual([]);
  });

  it("without a check no source can be made", () => {
    const { lease } = new ScriptedDatabase();
    const make = (options: unknown) =>
      new FencedRoundSource(
        new Relay([]),
        new RoundStore(lease),
        lease,
        hex(),
        options as { mayOpen: () => null },
      );
    for (const options of [undefined, {}, { mayOpen: null }, { mayOpen: true }]) {
      expect(() => make(options)).toThrow("no-admission-check");
    }
  });

  it("openings-behind: two unshown openings end the broadcast once either may not be shown", async () => {
    const p = started(pipeline(3));
    p.evidence.answer = () => (p.database.state.get(2) === "betting" ? "privilege-evidence" : null);
    p.relay.upTo("round.betting", 2);
    await p.poll();
    expect([p.failures, p.frames, p.refusals]).toEqual([["source-failed"], [], []]);
  });

  it("another database failure of an opening is a failure, not a refusal", async () => {
    for (const code of ["AQ071", "57014", "23514"]) {
      const p = started(pipeline(2));
      p.database.onWrite = (w) => {
        if (w === "betting 1") throw pgError(code);
      };
      p.relay.upTo("round.betting", 1);
      await p.poll();
      expect([p.failures, p.refusals, p.frames]).toEqual([["source-failed"], [], []]);
    }
  });

  it("the store: a replayed opening is skipped without asking; a refused round only moves the cursor", async () => {
    const { database, store, relay } = pipeline(3);
    const events = relay.events_;
    const mayOpen = vi.fn((): string | null => null);
    const first = events.slice(0, 5);
    expect(await store.ingest(relay.chainId, first, { mayOpen })).toMatchObject({ applied: 5 });
    expect(mayOpen).toHaveBeenCalledTimes(1);
    mayOpen.mockReturnValue("ending");
    expect(await store.ingest(relay.chainId, first, { mayOpen })).toEqual({
      ...{ applied: 0, ended: [], refused: null },
    });
    expect(mayOpen).toHaveBeenCalledTimes(1);

    const opening = seqOf(events, "round.betting", 2);
    const result = await store.ingest(relay.chainId, events.slice(5), { mayOpen });
    expect(result).toMatchObject({
      applied: opening - 1 - 5,
      ended: [{ chainRound: 1 }],
      refused: { chainRound: 2, seq: opening, reason: "ending" },
    });
    expect(database.lastSeq).toBe(opening - 1);
    const before = database.writes.length;
    await store.ingest(relay.chainId, events.slice(opening - 1), { withheldFrom: 2 });
    expect(database.lastSeq).toBe(events.length);
    expect(database.writes).toHaveLength(before);
  });
});

/** Holds the first statement of the monitor's repeat until released. */
function heldRepeat(pool: Pool, change: () => Promise<unknown>) {
  const held = { armed: false, waiting: false, release: () => undefined as void };
  let gate: Promise<void> | null = null;
  const connect = async () => {
    const c = await pool.connect();
    let stamps = 0;
    const query = async (text: string) => {
      if (held.armed && text === CATALOG_STAMP_SQL) {
        stamps += 1;
        if (stamps === 2) await change(); // seen by this second stamp: the check must repeat
        if (stamps === 3) {
          gate = new Promise((r) => (held.release = r));
          held.waiting = true;
          await gate;
          held.armed = false;
        }
      }
      return c.query(text);
    };
    return new Proxy(c, {
      get: (target, key) => {
        if (key === "query") return query;
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { held, pool: { connect } as unknown as Pool };
}
const until = async (what: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await sleep(10);
  }
};

describe("A10 at the round boundary (real PrivilegeMonitor, scripted catalog)", () => {
  it("a repeat is pending when the next round is due: refused, and not reopened by the pass that follows", async () => {
    policy.skip = true;
    let digit = "0";
    const rows = () =>
      [...CATALOG_STAMP_SQL.matchAll(/SELECT '(\w+) '/g)].map(([, catalog]) => ({
        entry: `${catalog} 1 ${digit.repeat(64)}`,
      }));
    const client = {
      query: async (text: string) => ({ rows: text === CATALOG_STAMP_SQL ? rows() : [] }),
      on: () => undefined,
      off: () => undefined,
      release: () => undefined,
    };
    const { held, pool } = heldRepeat(
      { connect: async () => client } as unknown as Pool,
      async () => (digit = "1"),
    );
    const monitor = new PrivilegeMonitor(pool, { role: "app", migrations: [] });
    try {
      expect(await monitor.start()).toEqual({ status: "pass" });
      const p = started(pipeline(3));
      p.evidence.answer = () => (monitor.fresh() ? null : "privilege-evidence");
      p.relay.upTo("round.crashed", 1);
      await p.poll();
      expect(opensOf(p.shown())).toEqual([1]);
      held.armed = true;
      const asked = monitor.verifyNow();
      await until(() => held.waiting);
      expect(monitor.fresh()).toBe(false);
      p.relay.upTo("round.betting", 2);
      await p.poll(); // it does not wait for the answer
      expect(held.waiting && held.armed).toBe(true);
      expect(p.refusals).toMatchObject([{ chainRound: 2, reason: "privilege-evidence" }]);
      expect(p.database.state.get(1)).toBe("ended");
      held.release();
      expect(await asked).toEqual({ status: "pass" });
      expect(monitor.fresh()).toBe(true);
      p.relay.upTo("round.betting", 3);
      await p.poll();
      expect(opensOf(p.shown())).toEqual([1]);
      expect(p.failures).toEqual([]);
    } finally {
      monitor.stop();
    }
  });

  it("the harness wires both kinds of evidence into the source and has no switch to leave one out", () => {
    const code = readFileSync(join(SERVER, "dev", "authority-pg-dev.cjs"), "utf8")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+/g, " ");
    expect(code).toContain(
      'const mayOpen = () => { if (ending) return "ending"; ' +
        'if (!monitor.fresh()) return "privilege-evidence"; ' +
        'return admission.mayOpenRound() ? null : "ledger-verification"; };',
    );
    expect(code).toContain(
      "new FencedRoundSource(relay, store, lease, chain.chainId, { mayOpen, onRefused })",
    );
    expect(code).toContain("new PublicationGate(lease, source.publication(), {");
    expect(code).toMatch(/broadcaster\.subscribe\(gate\.witness\);.*broadcaster\.start\(\);/);
    expect(code.match(/broadcaster\.subscribe\((?!gate\.(wrap|witness)\b)/)).toBeNull();
    expect(code).not.toMatch(/reconcile["'\s:]|args\.reconcile/);
  });
});

// ── Stakes ────────────────────────────────────────────────────────────────────────────────────────
const PLAYER = "0190a0b0-0000-7000-8000-000000000001";
const BET = "0190a0b0-0000-7000-8000-0000000000b1";

describe("stakes in PgLedgerStore (scripted connection)", () => {
  const fact = {
    ...{ kind: "stake" as const, betId: BET, playerId: PLAYER, currency: "XTS" },
    ...{ stakeMinor: 300n, roundNumber: 9n },
  };
  const stored = {
    ...{ seq: "40", key: betKey("stake", BET), digest: digestOf(fact), kind: "stake" },
    ...{ player_id: PLAYER, currency: "XTS", bet_id: BET, round_number: "9", authority_epoch: "3" },
    ...{ amount_minor: "300", stake_minor: "300" },
    entries: [
      ["player", PLAYER, "XTS", "-300"],
      ["escrow", null, "XTS", "300"],
    ],
  };
  function setup(options: { found?: boolean; mayStake?: () => unknown; insert?: Error }) {
    const log: string[] = [];
    const reply = (rows: Record<string, unknown>[], command = "SELECT"): LedgerQueryResult => ({
      ...{ rows, rowCount: rows.length, command },
    });
    const client: LedgerClient = {
      query: async (text: string, values: unknown[] = []) => {
        const s = text.replace(/\s+/g, " ").trim();
        const word = /^(BEGIN|COMMIT|ROLLBACK)/.exec(s)?.[1];
        if (word !== undefined) {
          log.push(word);
          return reply([], word);
        }
        if (/FROM authority_lease/.test(s)) return reply([{ ok: 1 }]);
        if (/^SELECT t\.seq/.test(s)) {
          return reply(options.found === true && values[0] === stored.key ? [stored] : []);
        }
        if (/^SELECT id::text AS id, balance_minor/.test(s)) {
          return reply([{ id: "7", balance_minor: "500", ledger_seq: "12" }]);
        }
        if (/owner_kind <> 'player'/.test(s)) {
          const kinds = ["house", "escrow", "issuance"];
          return reply(kinds.map((owner_kind, i) => ({ owner_kind, id: `${i + 1}` })));
        }
        if (/^INSERT INTO ledger_transactions/.test(s)) {
          log.push("insert");
          if (options.insert) throw options.insert;
          return reply([{ seq: "42" }], "INSERT");
        }
        if (/^INSERT INTO ledger_entries/.test(s)) {
          return { ...reply([], "INSERT"), rowCount: (values[2] as unknown[]).length };
        }
        const balance = 500n + BigInt(/^UPDATE/.test(s) ? (values[0] as string) : 0);
        return reply([{ balance_minor: `${balance}`, ledger_seq: "42" }], "UPDATE");
      },
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    };
    const mayStake = options.mayStake as (() => boolean) | undefined;
    const store = new PgLedgerStore(
      { connect: async () => client, query: async () => reply([]) },
      mayStake === undefined ? {} : { mayStake },
    );
    return { log, wallet: new InternalLedgerWallet(store) };
  }
  const { kind: _kind, ...command } = { ...fact, authorityEpoch: 3n };
  const refused = { status: "unavailable", applied: "no", reason: "store-rejected" };

  it("asks right before a new stake is sent, and sends it only on `true`", async () => {
    const yes = setup({ mayStake: () => true });
    expect((await yes.wallet.reserveStake(command)).status).toBe("ok");
    expect(yes.log).toEqual(["BEGIN", "insert", "COMMIT"]);
    const failing = () => {
      throw new Error("check");
    };
    for (const mayStake of [() => false, () => undefined, () => "yes", () => 1, failing]) {
      const no = setup({ mayStake });
      expect(await no.wallet.reserveStake(command)).toEqual(refused);
      expect(no.log).toEqual(["BEGIN", "ROLLBACK"]);
    }
  });

  it("AQ071 is a refusal by the database: rolled back, nothing applied", async () => {
    const { log, wallet } = setup({ insert: pgError("AQ071") });
    expect(await wallet.reserveStake(command)).toEqual(refused);
    expect(log).toEqual(["BEGIN", "insert", "ROLLBACK"]);
    expect(new StakeRefusedError("database")).toMatchObject({
      by: "database",
      failure: "rejected",
    });
  });

  it("a stake accepted before is replayed, and settled, whatever the evidence says now", async () => {
    const mayStake = vi.fn(() => false);
    const { log, wallet } = setup({ found: true, mayStake });
    expect((await wallet.reserveStake(command)).status).toBe("replayed");
    expect(log).toEqual(["BEGIN", "ROLLBACK"]);
    const own = { betId: BET, playerId: PLAYER, currency: "XTS", authorityEpoch: 3n };
    expect((await wallet.settleLoss(own)).status).toBe("ok");
    expect(log.slice(2)).toEqual(["BEGIN", "insert", "COMMIT"]);
    expect(mayStake).not.toHaveBeenCalled();
  });
});

// ── PostgreSQL (Stage B) ──────────────────────────────────────────────────────────────────────────
const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;
const NO_EVIDENCE = "admission refused: no valid ledger verification";
const TRUSTED = `(SELECT ledger_position, transactions, chain FROM verification_results
                   WHERE outcome = 'consistent' ORDER BY ledger_position DESC, id DESC LIMIT 1)`;

/** The SQLSTATE and message of `sql` in the open transaction on `tx`, which goes on; or "ok". */
async function attempt(tx: ClientBase, sql: string, values: unknown[] = []): Promise<string> {
  await tx.query("SAVEPOINT attempt");
  try {
    await tx.query(sql, values);
    return "ok";
  } catch (error) {
    return `${sqlState(error)} ${(error as Error).message}`;
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT attempt");
  }
}
const rawStake = (round: bigint, epoch: bigint, player: string, bet: string = randomUUID()) =>
  `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
     round_number, authority_epoch, amount_minor, stake_minor, entry_count)
   VALUES ('stake:${bet}', '${"0".repeat(64)}', 'stake', '${player}', '${TEST_CURRENCY}', '${bet}',
     ${round}, ${epoch}, 100, 100, 2)`;
const lockWaits = async (admin: Pool) => {
  const r = await admin.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return (r.rows[0] as { n: number }).n;
};

describePg("migration 0014 on PostgreSQL: rounds and stakes", () => {
  let db: LedgerTestDatabase;
  let admin: Pool;
  let player: string;
  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    [player] = (await addPlayers(admin, 1)) as [string];
    await setLease(admin, 1n);
  }, 60_000);
  afterAll(() => db?.drop());

  /** One transaction that is always rolled back. */
  async function trial<T>(work: (tx: PoolClient) => Promise<T>, begin = "BEGIN"): Promise<T> {
    const tx = await admin.connect();
    try {
      await tx.query(begin);
      return await work(tx);
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  }
  /** An admitted round of `epoch`, as the Authority; what it takes to open it. */
  async function admit(tx: ClientBase, epoch: bigint): Promise<{ number: bigint; open: string }> {
    const chain = hex();
    await tx.query(
      "INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch) VALUES ($1, 1, 9, $2, $2)",
      [chain, epoch.toString()],
    );
    const r = await tx.query(
      `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch,
                           state, admitted_tick)
       VALUES ($1, $2, 1, 1, $3, $3, 'admitted', 0) RETURNING round_number::text AS n`,
      [hex(), chain, epoch.toString()],
    );
    const number = BigInt((r.rows[0] as { n: string }).n);
    const open = `UPDATE rounds SET state = 'betting', opened_tick = 0, betting_closes_tick = 300,
                         write_epoch = ${epoch} WHERE round_number = ${number}`;
    return { number, open };
  }

  type Step = (tx: ClientBase) => Promise<unknown>;
  const [A, B] = [randomUUID(), randomUUID()];
  const run =
    (instance: string, kind: "full" | "incremental", outcome: string | null): Step =>
    async (tx) => {
      await tx.query(`SET LOCAL SESSION AUTHORIZATION '${ROLES.verifier}'`);
      const { rows } = await tx.query(
        `INSERT INTO verification_runs (instance, kind, authority_epoch)
           SELECT $1, $2, epoch FROM authority_lease RETURNING id::text AS id`,
        [instance, kind],
      );
      const { id } = rows[0] as { id: string };
      if (outcome === "consistent") {
        const { rows: at } = await tx.query(TRUSTED.slice(1, -1));
        const t = (at[0] ?? { ledger_position: "0", transactions: "0", chain: CHAIN_START }) as {
          ledger_position: string;
          transactions: string;
          chain: string;
        };
        await tx.query(
          `INSERT INTO verification_results (run_id, outcome, ledger_position, transactions, chain)
             VALUES ($1, 'consistent', $2, $3, $4)`,
          [id, t.ledger_position, t.transactions, t.chain],
        );
      } else if (outcome === "incomplete") {
        await tx.query(
          "INSERT INTO verification_results (run_id, outcome, reason) VALUES ($1, 'incomplete', 'stopped')",
          [id],
        );
      } else if (outcome === "discrepancy") {
        await tx.query(
          `INSERT INTO verification_results (run_id, outcome, fingerprint, findings)
             VALUES ($1, 'discrepancy', $2, '[{"code": "key-mismatch", "count": "1", "currency": null, "samples": []}]')`,
          [id, "b".repeat(64)],
        );
      }
      await tx.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
    };
  /** Moves the start of the runs of a kind (a superuser with the triggers off; nobody else can). */
  const aged =
    (kind: string, age: string): Step =>
    async (tx) => {
      await tx.query("SET LOCAL session_replication_role = replica");
      await tx.query(
        "UPDATE verification_runs SET began_at = clock_timestamp() - $1::interval WHERE kind = $2",
        [age, kind],
      );
      await tx.query("SET LOCAL session_replication_role = origin");
    };
  const full = run(A, "full", "consistent");
  const incremental = run(A, "incremental", "consistent");
  const valid = [full, incremental];

  it.each<[string, Step[], boolean]>([
    ["a full and an incremental consistent run of one instance", valid, true],
    ["no run in this epoch, however good the evidence of the last one", [], false],
    ["no incremental run", [full], false],
    ["an incomplete newest full run", [...valid, run(A, "full", "incomplete")], false],
    [
      "an incomplete newest incremental run",
      [...valid, run(A, "incremental", "incomplete")],
      false,
    ],
    [
      "an incomplete run and then a consistent one",
      [full, run(A, "incremental", "incomplete"), incremental],
      true,
    ],
    ["a run of the same instance under way", [...valid, run(A, "incremental", null)], true],
    ["another instance has begun", [...valid, run(B, "full", null)], false],
    [
      "another instance has finished only its full run",
      [...valid, run(B, "full", "consistent")],
      false,
    ],
    [
      "an abandoned incremental run and one more",
      [...valid, run(A, "incremental", null), run(A, "incremental", null)],
      false,
    ],
    [
      "an abandoned full run and one more",
      [...valid, run(A, "full", null), run(A, "full", null)],
      false,
    ],
    [
      "an uncleared discrepancy, although valid evidence follows it",
      [run(B, "full", "discrepancy"), ...valid],
      false,
    ],
    ["an incremental run of 170 seconds ago", [...valid, aged("incremental", "170 seconds")], true],
    [
      "an incremental run of 181 seconds ago",
      [...valid, aged("incremental", "181 seconds")],
      false,
    ],
    ["a full run of 71 hours ago", [...valid, aged("full", "71 hours")], true],
    [
      "a full run of 72 hours and a second ago",
      [...valid, aged("full", "72 hours 1 second")],
      false,
    ],
    ["a full run from the future", [...valid, aged("full", "-1 hour")], false],
    ["an incremental run from the future", [...valid, aged("incremental", "-1 hour")], false],
  ])("evidence, each condition by itself: %s", async (_name, steps, admitted) => {
    await verified(admin); // of epoch 1: it never counts for the epoch taken below
    const got = await trial(async (tx) => {
      const epoch = await auditedAcquire(tx, "admission");
      await tx.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
      for (const step of steps) await step(tx);
      await becomeLogin(tx, ROLES.app);
      const { number, open } = await admit(tx, epoch);
      const opened = await attempt(tx, open);
      // The stake's round must be open whatever the evidence says: opened with the triggers off.
      await tx.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
      await tx.query("SET LOCAL session_replication_role = replica");
      await tx.query(open);
      await tx.query("SET LOCAL session_replication_role = origin");
      await becomeLogin(tx, ROLES.app);
      return [opened, await attempt(tx, rawStake(number, epoch, player))];
    });
    expect(got).toEqual(admitted ? ["ok", "ok"] : [`AQ070 ${NO_EVIDENCE}`, `AQ071 ${NO_EVIDENCE}`]);
  });

  it("a cleared discrepancy does not count any more", async () => {
    const own = await ledgerDatabase();
    try {
      await setLease(own.admin, 1n);
      const commit = async (...steps: Step[]) => {
        const tx = await own.admin.connect();
        try {
          await tx.query("BEGIN");
          for (const step of steps) await step(tx);
          await tx.query("COMMIT");
        } finally {
          tx.release();
        }
      };
      await commit(run(B, "full", "discrepancy"));
      await commit(full, incremental);
      const opens = async () => {
        const tx = await own.admin.connect();
        try {
          await tx.query("BEGIN");
          await becomeLogin(tx, ROLES.app);
          return await attempt(tx, (await admit(tx, 1n)).open);
        } finally {
          await tx.query("ROLLBACK");
          tx.release();
        }
      };
      expect(await opens()).toBe(`AQ070 ${NO_EVIDENCE}`);
      await own.rolePool("recovery", { max: 1 }).query(
        `INSERT INTO verification_clearances (result_id, fingerprint, clean_run_id, approval)
           SELECT r.id, r.fingerprint, (SELECT max(id) FROM verification_runs WHERE kind = 'full'), 'TEST-1'
             FROM verification_results r WHERE r.outcome = 'discrepancy'`,
      );
      expect(await opens()).toBe("ok");
    } finally {
      await own.drop();
    }
  }, 60_000);

  it("the lease: a released or expired one, another epoch and the other slot open nothing and take no stake", async () => {
    const round = await addRound(admin, 1n);
    const lapse = (at: string) => (tx: ClientBase) =>
      tx.query(`UPDATE authority_lease SET renewals = renewals + 1, expires_at = ${at}`);
    for (const [name, change, login] of [
      ["expired", lapse("now() - interval '1 second'"), ROLES.app],
      ["the other slot", async () => undefined, ROLES.appB],
      ["a later epoch", (tx: ClientBase) => auditedAcquire(tx, "later"), ROLES.app],
    ] as const) {
      const got = await trial(async (tx) => {
        await verifiedIn(tx);
        await becomeLogin(tx, ROLES.app);
        const { open } = await admit(tx, 1n);
        await change(tx);
        await tx.query("SET LOCAL SESSION AUTHORIZATION DEFAULT");
        await becomeLogin(tx, login);
        return [await attempt(tx, open), await attempt(tx, rawStake(round, 1n, player))];
      });
      expect([name, got.map((g) => g.slice(0, 5))]).toEqual([name, ["AQ001", "AQ001"]]);
    }
  });

  it("only READ COMMITTED: an older snapshot could answer with evidence that no longer holds", async () => {
    const round = await addRound(admin, 1n);
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      const got = await trial(async (tx) => {
        await becomeLogin(tx, ROLES.app);
        const { open } = await admit(tx, 1n);
        return [await attempt(tx, open), await attempt(tx, rawStake(round, 1n, player))];
      }, `BEGIN ISOLATION LEVEL ${level}`);
      const why = "admission refused: isolation level";
      expect(got).toEqual([`AQ070 ${why}`, `AQ071 ${why}`]);
    }
  });

  it("a round is inserted as `admitted` only, by its own epoch, with nothing disclosed", async () => {
    const got = await trial(async (tx) => {
      await verifiedIn(tx);
      await becomeLogin(tx, ROLES.app);
      const chain = hex();
      await tx.query(
        "INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch) VALUES ($1, 1, 9, 1, 1)",
        [chain],
      );
      const insert = (state: string, extra: Record<string, string> = {}, epoch = 1) =>
        attempt(
          tx,
          `INSERT INTO rounds (${["round_id, chain_id, chain_round, chain_index, authority_epoch", "write_epoch, state, admitted_tick", ...Object.keys(extra)].join(", ")})
           VALUES (${[`'${hex()}', '${chain}', 1, 1, ${epoch}`, `1, '${state}', 0`, ...Object.values(extra)].join(", ")})`,
        );
      const codes: Record<string, string> = { admitted: await insert("admitted") };
      for (const state of ["betting", "diving", "crashed", "impact", "bonus", "chests"]) {
        codes[state] = await insert(state);
      }
      const ended = { outcome: "'crash'", ended_tick: "1", reveal_status: "'deferred'" };
      codes.ended = await insert("ended", ended);
      codes.interrupted = await insert("interrupted", { interrupted_reason: "'x'" });
      codes["opened already"] = await insert("admitted", { opened_tick: "0" });
      codes["crash disclosed"] = await insert("admitted", { crash_at: "'1.5'" });
      codes["jackpot disclosed"] = await insert("admitted", { jackpot: "'2'" });
      codes["another epoch"] = await insert("admitted", {}, 2);
      return codes;
    });
    const { admitted, ...others } = got;
    expect(admitted).toBe("ok");
    for (const [name, code] of Object.entries(others)) {
      expect([name, code.slice(0, 5)]).toEqual([name, "AQ070"]);
    }
  });

  it("a stake: only while its round is `betting`, and only for a round of its epoch that exists", async () => {
    const got = await trial(async (tx) => {
      await verifiedIn(tx);
      await becomeLogin(tx, ROLES.app);
      const { number, open } = await admit(tx, 1n);
      const codes: string[] = [];
      const stake = async () =>
        void codes.push((await attempt(tx, rawStake(number, 1n, player))).slice(0, 5));
      await stake();
      await tx.query(open);
      await stake();
      for (const set of [
        "state = 'diving'",
        "state = 'crashed', crash_at = '1.5'",
        "state = 'ended', outcome = 'crash', ended_tick = 1, reveal_status = 'deferred'",
      ]) {
        await tx.query(`UPDATE rounds SET ${set} WHERE round_number = ${number}`);
        await stake();
      }
      codes.push((await attempt(tx, rawStake(999_999_999n, 1n, player))).slice(0, 5));
      const cut = await admit(tx, 1n);
      await tx.query(cut.open);
      await tx.query(
        `UPDATE rounds SET state = 'interrupted', interrupted_reason = 'opening-withdrawn' WHERE round_number = ${cut.number}`,
      );
      codes.push((await attempt(tx, rawStake(cut.number, 1n, player))).slice(0, 5));
      return codes;
    });
    expect(got).toEqual(["AQ071", "ok", "AQ071", "AQ071", "AQ071", "AQ071", "AQ071"]);
  });

  /** A funded player and a wallet on its own connection as slot a. */
  const funded = async () => {
    const [p] = (await addPlayers(admin, 1)) as [string];
    const wallet = new InternalLedgerWallet(new PgLedgerStore(db.rolePool("app", { max: 1 })));
    const grant = { playerId: p, currency: TEST_CURRENCY, amountMinor: 1_000n, authorityEpoch: 1n };
    expect((await wallet.grant(grant)).status).toBe("ok");
    const own = { betId: randomUUID(), playerId: p, currency: TEST_CURRENCY, authorityEpoch: 1n };
    return { wallet, own };
  };
  const refused = { status: "unavailable", applied: "no", reason: "store-rejected" };
  const close = (round: bigint) =>
    `UPDATE rounds SET state = 'diving', write_epoch = 1 WHERE round_number = ${round}`;

  it("closing the betting and a stake at once: whichever has the round first decides, and neither deadlocks", async () => {
    for (const end of ["COMMIT", "ROLLBACK"]) {
      const { wallet, own } = await funded();
      const round = await addRound(admin, 1n);
      const closing = await admin.connect();
      try {
        await closing.query("BEGIN");
        await becomeLogin(closing, ROLES.app);
        await closing.query(close(round));
        const stake = wallet.reserveStake({ ...own, stakeMinor: 100n, roundNumber: round });
        await until(async () => (await lockWaits(admin)) === 1);
        await closing.query(end);
        const result = await stake;
        if (end === "COMMIT") expect(result).toEqual(refused);
        else expect(result.status).toBe("ok");
      } finally {
        closing.release();
      }
    }
    // The other way round: the closing waits for a stake that has passed.
    const round = await addRound(admin, 1n);
    const staking = await admin.connect();
    try {
      await staking.query("BEGIN");
      await becomeLogin(staking, ROLES.app);
      await staking.query(rawStake(round, 1n, player));
      let closed = false;
      const closing = asLogin(admin, ROLES.app, (tx) => tx.query(close(round))).then(
        () => (closed = true),
      );
      await until(async () => (await lockWaits(admin)) === 1);
      expect(closed).toBe(false);
      await staking.query("ROLLBACK");
      expect(await closing).toBe(true);
    } finally {
      staking.release();
    }
  }, 60_000);

  it("a stake that comes while the closing waits does not overtake it", async () => {
    const [first, second] = [await funded(), await funded()];
    const round = await addRound(admin, 1n);
    const staking = await admin.connect();
    try {
      await staking.query("BEGIN");
      await becomeLogin(staking, ROLES.app);
      await staking.query(rawStake(round, 1n, first.own.playerId));
      const closing = asLogin(admin, ROLES.app, (tx) => tx.query(close(round)));
      await until(async () => (await lockWaits(admin)) === 1);
      const late = second.wallet.reserveStake({
        ...second.own,
        ...{ stakeMinor: 100n, roundNumber: round },
      });
      // Behind the closing. With a shared lock it would be accepted here, and so would the next one.
      await until(async () => (await lockWaits(admin)) === 2);
      await staking.query("ROLLBACK");
      expect((await closing).rowCount).toBe(1);
      expect(await late).toEqual(refused);
    } finally {
      staking.release();
    }
  }, 60_000);

  it("many stakes against one closing: each is in the round before it closed, or refused", async () => {
    const players = await Promise.all(Array.from({ length: 4 }, funded));
    const round = await addRound(admin, 1n);
    let closed = false;
    const results: string[] = [];
    const work = players.map(async ({ wallet, own }) => {
      for (let i = 0; i < 10; i += 1) {
        const after = closed;
        const bet = { ...own, betId: randomUUID(), stakeMinor: 1n, roundNumber: round };
        const r = await wallet.reserveStake(bet);
        if (r.status !== "ok") expect(r).toEqual(refused);
        if (after) expect(r.status).not.toBe("ok"); // the closing had committed before it began
        results.push(r.status);
      }
    });
    await sleep(20);
    await asLogin(admin, ROLES.app, (tx) => tx.query(close(round)));
    closed = true;
    await Promise.all(work);
    const r = await admin.query(
      "SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'stake' AND round_number = $1",
      [round.toString()],
    );
    expect(results).toHaveLength(40);
    expect((r.rows[0] as { n: number }).n).toBe(results.filter((s) => s === "ok").length);
  }, 60_000);

  it("after a stop: no stake and no round, but the open round ends and accepted stakes are replayed and settled", async () => {
    const { wallet, own } = await funded();
    const round = await addRound(admin, 1n);
    const bet = { ...own, stakeMinor: 100n, roundNumber: round };
    expect((await wallet.reserveStake(bet)).status).toBe("ok");
    const tx = await admin.connect();
    try {
      await tx.query("BEGIN");
      await run(randomUUID(), "full", null)(tx); // another verifier: the evidence is void
      await tx.query("COMMIT");
    } finally {
      tx.release();
    }
    expect(await wallet.reserveStake({ ...bet, betId: randomUUID() })).toEqual(refused);
    expect((await wallet.reserveStake(bet)).status).toBe("replayed");
    await asLogin(admin, ROLES.app, async (c) => {
      expect(await attempt(c, (await admit(c, 1n)).open)).toBe(`AQ070 ${NO_EVIDENCE}`);
      await c.query(close(round));
      for (const set of [
        "state = 'crashed', crash_at = '1.5'",
        "state = 'ended', outcome = 'crash', ended_tick = 1, reveal_status = 'deferred'",
      ]) {
        await c.query(`UPDATE rounds SET ${set} WHERE round_number = ${round}`);
      }
    });
    expect((await wallet.settleLoss(own)).status).toBe("ok");
    expect((await wallet.settleLoss(own)).status).toBe("replayed");
  });

  it("the self-check of 0014 passes on the real catalog and refuses every changed variant (AQ011)", async () => {
    const sql = readFileSync(join(MIGRATIONS, `${VERSION}.sql`), "utf8").replaceAll("\r\n", "\n");
    const check = sql.slice(sql.lastIndexOf("\nDO $$\n") + 1);
    for (const [ddl, want] of [
      ["SELECT 1", "ok"],
      ["GRANT EXECUTE ON FUNCTION stake_round_guard() TO PUBLIC", "AQ011"],
      [`GRANT EXECUTE ON FUNCTION round_admission_guard() TO ${ROLES.verifier}`, "AQ011"],
      [`REVOKE EXECUTE ON FUNCTION round_admission_guard() FROM ${ROLES.appB}`, "AQ011"],
      ["ALTER FUNCTION round_admission_guard() SECURITY DEFINER", "AQ011"],
      ["ALTER FUNCTION stake_round_guard() SET search_path = public", "AQ011"],
      ["ALTER TABLE rounds DISABLE TRIGGER rounds_opening_guard", "AQ011"],
      ["DROP TRIGGER rounds_insert_guard ON rounds", "AQ011"],
      ["DROP TRIGGER ledger_transactions_stake_round ON ledger_transactions", "AQ011"],
      [`REVOKE SELECT ON verification_clearances FROM ${ROLES.app}`, "AQ011"],
      [
        `DROP TRIGGER rounds_opening_guard ON rounds;
         CREATE TRIGGER rounds_opening_guard BEFORE UPDATE ON rounds FOR EACH ROW
           WHEN (OLD.state = 'admitted' AND NEW.state = 'diving') EXECUTE FUNCTION round_admission_guard()`,
        "AQ011",
      ],
    ] as const) {
      const got = await trial(async (tx) => {
        await tx.query(ddl);
        return (await attempt(tx, check)).slice(0, 5);
      });
      expect([ddl, got]).toEqual([ddl, want]);
    }
  });

  it("a takeover under way: the opening and the stake wait for it, and are then of a stale epoch", async () => {
    for (const end of ["COMMIT", "ROLLBACK"]) {
      const own = await ledgerDatabase();
      try {
        const epoch = await takeLease(own.admin, "first");
        const [p] = (await addPlayers(own.admin, 1)) as [string];
        const round = await addRound(own.admin, epoch);
        const next = await asLogin(own.admin, ROLES.app, (tx) => admit(tx, epoch));
        const taking = await own.admin.connect();
        const app = own.rolePool("app", { max: 2 });
        const outcome = (sql: string) =>
          (async () => {
            const c = await app.connect();
            try {
              await c.query("BEGIN");
              return (await attempt(c, sql)).slice(0, 5);
            } finally {
              await c.query("ROLLBACK");
              c.release();
            }
          })();
        try {
          await taking.query("BEGIN");
          await auditedAcquire(taking, "second", ROLES.appB);
          const both = Promise.all([outcome(next.open), outcome(rawStake(round, epoch, p))]);
          await until(async () => (await lockWaits(own.admin)) === 2);
          await taking.query(end);
          expect(await both).toEqual(end === "COMMIT" ? ["AQ001", "AQ001"] : ["ok", "ok"]);
        } finally {
          taking.release();
        }
      } finally {
        await own.drop();
      }
    }
  }, 120_000);
});

describePg("openings through the store and the source on PostgreSQL", () => {
  const dbs: TestDatabase[] = [];
  const keepers: LeaseKeeper[] = [];
  afterAll(async () => {
    for (const k of keepers) k.close();
    await Promise.all(dbs.map((d) => d.drop()));
  });

  async function setup(singleTrip: boolean, gated = false) {
    const db = await freshDatabase();
    dbs.push(db);
    const admin = db.pool({ max: 2 });
    const data = db.rolePool("app", { max: 2 });
    const lease = new LeaseKeeper(db.rolePool("app", { max: 1 }), data, {
      ...{ holder: "admission-a", ...FAST },
    });
    keepers.push(lease);
    expect(await lease.tryAcquire()).toBe(true);
    await verified(admin);
    const store = new RoundStore(lease, { singleTrip });
    const relay = new Relay(rounds(3));
    await store.registerChain({ chainId: relay.chainId, chainLength: 100, fv: 1 });
    const evidence = { answer: (): string | null => null };
    const refusals: OpeningRefusal[] = [];
    const source = new FencedRoundSource(relay, store, lease, relay.chainId, {
      mayOpen: () => evidence.answer(),
      onRefused: (r) => void refusals.push(r),
    });
    const shown: Ev[] = [];
    const failures: string[] = [];
    const broadcaster = new SpectateBroadcaster(source, {
      ...{ intervalMs: 100_000, onFailure: (why) => void failures.push(why) },
    });
    running.push(broadcaster);
    const confirm = heldConfirm(lease);
    const spectator = (f: string) => void shown.push(...(JSON.parse(f) as { events: Ev[] }).events);
    let gate: PublicationGate | null = null;
    if (gated) {
      gate = new PublicationGate(confirm.held, source.publication());
      broadcaster.subscribe(gate.witness);
    }
    broadcaster.subscribe(gate === null ? spectator : gate.wrap(spectator));
    broadcaster.start();
    const poll = async () => {
      await broadcaster.poll();
      await broadcaster.poll();
      if (confirm.gate.hold === null) await gate?.idle();
    };
    const states = async () =>
      (
        await admin.query(
          `SELECT chain_round AS r, state, interrupted_reason AS why, opened_tick IS NOT NULL AS opened
             FROM rounds ORDER BY chain_round`,
        )
      ).rows as { r: number; state: string; why: string | null; opened: boolean }[];
    return {
      db,
      admin,
      data,
      lease,
      store,
      relay,
      evidence,
      refusals,
      shown,
      failures,
      poll,
      states,
      gate: gate!,
      confirm,
    };
  }
  /** Round 1 is shown; the frame with its end and the opening of round 2 waits in the gate. */
  async function queued(t: Awaited<ReturnType<typeof setup>>) {
    const release = t.confirm.block();
    t.relay.upTo("round.betting", 2);
    await t.poll();
    expect(t.confirm.gate.waiting).toBe(true);
    expect(await t.states()).toMatchObject([ROUND_1, { r: 2, state: "betting", opened: true }]);
    return release;
  }
  const ROUND_1 = { r: 1, state: "ended", why: null, opened: true };

  it.each([true, false])(
    "refused by the database: round 1 has ended for good, round 2 is interrupted (one round trip: %s)",
    async (single) => {
      const t = await setup(single);
      t.relay.upTo("round.crashed", 1);
      await t.poll();
      await t.db
        .rolePool("verifier", { max: 1 })
        .query(
          "INSERT INTO verification_runs (instance, kind, authority_epoch) VALUES ($1, 'full', 1)",
          [randomUUID()],
        );
      t.relay.upTo("round.betting", 2);
      t.relay.revealed.add(1);
      await t.poll();
      expect(t.refusals).toEqual([{ chainRound: 2, reason: "database", stored: false }]);
      expect(await t.states()).toEqual([
        ROUND_1,
        { r: 2, state: "interrupted", why: "opening-refused", opened: false },
      ]);
      await t.poll();
      expect(opensOf(t.shown)).toEqual([1]);
      expect([t.relay.log, t.failures]).toEqual([["stop"], []]);
      const audited = await t.admin.query(
        `SELECT action, detail FROM audit_log WHERE action IN
           ('round.opening-refused', 'round.revealed', 'scheduler.halted') ORDER BY action`,
      );
      expect(audited.rows).toMatchObject([
        { action: "round.opening-refused", detail: { reason: "database", stored: false } },
        { action: "round.revealed" },
        { action: "scheduler.halted" },
      ]);
      await t.lease.release();
    },
    60_000,
  );

  it("evidence lost after the opening was stored: withdrawn in the database, never shown", async () => {
    const t = await setup(true);
    t.relay.upTo("round.dive", 1);
    await t.poll();
    let asked = 0;
    t.evidence.answer = () => ((asked += 1) === 1 ? null : "ledger-verification");
    t.relay.upTo("round.betting", 2);
    await t.poll();
    expect(t.refusals).toEqual([{ chainRound: 2, reason: "ledger-verification", stored: true }]);
    expect(await t.states()).toEqual([
      ROUND_1,
      { r: 2, state: "interrupted", why: "opening-withdrawn", opened: true },
    ]);
    expect(opensOf(t.shown)).toEqual([1]);
    await t.lease.release();
  }, 60_000);

  it("A10: a catalog repeat is pending when round 2 is due: refused; the pass that follows reopens nothing", async () => {
    const t = await setup(true);
    const { held, pool } = heldRepeat(t.db.rolePool("app", { max: 1 }), async () => {
      await t.admin.query(
        "GRANT DELETE ON rounds TO aquadive_app; REVOKE DELETE ON rounds FROM aquadive_app",
      );
    });
    const monitor = new PrivilegeMonitor(pool, {
      ...{ role: "app", migrations: readMigrations(MIGRATIONS) },
    });
    try {
      expect(await monitor.start()).toEqual({ status: "pass" });
      t.evidence.answer = () => (monitor.fresh() ? null : "privilege-evidence");
      t.relay.upTo("round.crashed", 1);
      await t.poll();
      expect(opensOf(t.shown)).toEqual([1]);
      held.armed = true;
      const asked = monitor.verifyNow();
      await until(() => held.waiting);
      t.relay.upTo("round.betting", 2);
      await t.poll();
      expect(t.refusals).toEqual([{ chainRound: 2, reason: "privilege-evidence", stored: false }]);
      held.release();
      expect(await asked).toEqual({ status: "pass" });
      await t.poll();
      expect(await t.states()).toMatchObject([ROUND_1, { r: 2, state: "interrupted" }]);
      expect(opensOf(t.shown)).toEqual([1]);
    } finally {
      monitor.stop();
    }
    await t.lease.release();
  }, 60_000);

  // Stage B saw the opening 7 ms and 39 ms after the evidence had gone (README §43.10).
  it.each([
    [7, "is still pending", false],
    [39, "is still pending", false],
    [7, "has passed", true],
    [39, "has passed", true],
  ])(
    "A10 while the opening waits in the gate, confirmed %i ms later, the repeat %s: never shown",
    async (ms, _name, passed) => {
      const t = await setup(true, true);
      const { held, pool } = heldRepeat(t.db.rolePool("app", { max: 1 }), async () => {
        await until(() => t.confirm.gate.waiting); // the opening was stored, asked for and queued
        await t.admin.query(
          "GRANT DELETE ON rounds TO aquadive_app; REVOKE DELETE ON rounds FROM aquadive_app",
        );
      });
      const monitor = new PrivilegeMonitor(pool, {
        ...{ role: "app", migrations: readMigrations(MIGRATIONS) },
      });
      try {
        expect(await monitor.start()).toEqual({ status: "pass" });
        t.evidence.answer = () => (monitor.fresh() ? null : "privilege-evidence");
        t.relay.upTo("round.crashed", 1);
        await t.poll();
        expect(opensOf(t.shown)).toEqual([1]);
        held.armed = true;
        const asked = monitor.verifyNow();
        const release = await queued(t);
        await until(() => held.waiting); // the evidence has gone
        expect(monitor.fresh()).toBe(false);
        const gone = performance.now();
        if (passed) {
          held.release();
          expect(await asked).toEqual({ status: "pass" });
          expect(monitor.fresh()).toBe(true);
        }
        while (performance.now() - gone < ms) await sleep(1);
        expect(t.confirm.gate.waiting).toBe(true);
        release();
        await t.gate.idle();
        held.release();
        expect(await asked).toEqual({ status: "pass" });
        t.relay.revealed.add(1);
        t.relay.upTo("round.betting", 3);
        await t.poll();
        await t.poll();
        expect(t.refusals).toEqual([{ chainRound: 2, reason: "privilege-evidence", stored: true }]);
        expect(t.gate.stats()).toMatchObject({ state: "open", published: 1, withheld: 2 });
        expect(opensOf(t.shown)).toEqual([1]);
        expect(t.shown.at(-1)).toMatchObject({ type: "round.ended", round: 1 });
        expect(await t.states()).toEqual([
          ROUND_1,
          { r: 2, state: "interrupted", why: "opening-withdrawn", opened: true },
        ]);
        const { rows } = await t.admin.query(
          `SELECT action FROM audit_log WHERE action IN
             ('round.opening-refused', 'round.revealed', 'scheduler.halted') ORDER BY id`,
        );
        expect(rows.map((r) => r.action)).toEqual([
          ...["round.opening-refused", "round.revealed", "scheduler.halted"],
        ]);
        expect([t.relay.log, t.failures]).toEqual([["stop"], []]);
      } finally {
        monitor.stop();
      }
      await t.lease.release();
    },
    60_000,
  );

  it("a valid opening passes the gate, and the rounds go on in order", async () => {
    const t = await setup(true, true);
    for (const [type, round] of [
      ["round.crashed", 1],
      ["round.betting", 2],
      ["round.crashed", 2],
      ["round.betting", 3],
    ] as const) {
      t.relay.upTo(type, round);
      t.relay.revealed.add(round - 1);
      await t.poll();
    }
    expect(opensOf(t.shown)).toEqual([1, 2, 3]);
    expect(t.shown.map((ev) => ev.seq)).toEqual(t.shown.map((_, i) => i + 1));
    expect(await t.states()).toMatchObject([
      ROUND_1,
      { r: 2, state: "ended" },
      { r: 3, state: "betting" },
    ]);
    expect([t.refusals, t.failures]).toEqual([[], []]);
    await t.lease.release();
  }, 60_000);

  it("the lease goes to another process while the opening waits: never shown; recovery interrupts the round", async () => {
    const t = await setup(true, true);
    t.relay.upTo("round.crashed", 1);
    await t.poll();
    const release = await queued(t);
    await releaseLease(t.admin);
    const next = new LeaseKeeper(
      t.db.rolePool("appB", { max: 1 }),
      t.db.rolePool("appB", { max: 1 }),
      { holder: "admission-b", ...FAST },
    );
    keepers.push(next);
    expect(await next.tryAcquire()).toBe(true);
    release();
    await t.gate.idle();
    expect(t.gate.state).toBe("revoked");
    expect((await new RoundStore(next).recover()).interrupted).toHaveLength(1);
    expect(opensOf(t.shown)).toEqual([1]);
    expect(t.refusals).toEqual([]);
    expect(await t.states()).toMatchObject([
      ROUND_1,
      { r: 2, state: "interrupted", why: "authority-failover" },
    ]);
    await next.release();
  }, 60_000);

  it.each([
    ["was applied", true, true],
    ["was applied", true, false],
    ["was not applied", false, true],
    ["was not applied", false, false],
  ])(
    "an opening whose COMMIT got no answer and %s: never shown; the next Authority interrupts it",
    async (_name, applied, single) => {
      const t = await setup(single);
      t.relay.upTo("round.dive", 1);
      await t.poll();
      // The answer is lost in this process, after or instead of the message that ends in COMMIT.
      const connect = t.data.connect.bind(t.data) as () => Promise<PoolClient>;
      let opening = false;
      let lost = 0;
      t.data.connect = (async () => {
        const c = await connect();
        const query = c.query.bind(c) as (q: string, v?: unknown[]) => Promise<unknown>;
        c.query = (async (text: string, values?: unknown[]) => {
          if (/'betting'/.test(text) || values?.includes("betting")) opening = true;
          if (!opening || !/COMMIT$/.test(text) || lost > 0) return query(text, values);
          lost += 1;
          if (applied) await query(text, values);
          throw new Error("Connection terminated unexpectedly");
        }) as unknown as typeof c.query;
        return c;
      }) as typeof t.data.connect;
      // Round 1 ends in a transaction before it, which commits as usual.
      t.relay.upTo("round.betting", 2);
      await t.poll();
      expect([lost, t.failures, t.refusals]).toEqual([1, ["source-failed"], []]);
      expect(opensOf(t.shown)).toEqual([1]);
      expect(await t.states()).toMatchObject([
        ROUND_1,
        { r: 2, state: applied ? "betting" : "admitted" },
      ]);

      t.lease.close();
      await releaseLease(t.admin);
      const next = new LeaseKeeper(
        t.db.rolePool("appB", { max: 1 }),
        t.db.rolePool("appB", { max: 1 }),
        { holder: "admission-b", ...FAST },
      );
      keepers.push(next);
      expect(await next.tryAcquire()).toBe(true);
      const report = await new RoundStore(next).recover();
      expect(report.interrupted).toHaveLength(1);
      expect(await t.states()).toMatchObject([
        ROUND_1,
        { r: 2, state: "interrupted", why: "authority-failover" },
      ]);
      await next.release();
    },
    60_000,
  );

  it("O-6 pins the new rules: a disabled admission trigger is drift", async () => {
    const db = await freshDatabase();
    dbs.push(db);
    const admin = db.pool({ max: 1 });
    for (const [table, trigger] of [
      ["rounds", "rounds_opening_guard"],
      ["ledger_transactions", "ledger_transactions_stake_round"],
    ]) {
      const monitor = new PrivilegeMonitor(db.rolePool("app", { max: 1 }), {
        ...{ role: "app", migrations: readMigrations(MIGRATIONS) },
      });
      try {
        expect(await monitor.start()).toEqual({ status: "pass" });
        await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
        expect((await monitor.verifyNow()).status).toBe("drift");
        expect(monitor.fresh()).toBe(false);
      } finally {
        monitor.stop();
        await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
      }
    }
  }, 60_000);
});

describePg("upgrade 0013 → 0014 on PostgreSQL", () => {
  const upgrade = (db: TestDatabase) =>
    migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS).then(
      (r) => r.applied,
      (e: unknown) => sqlState(e) ?? "no-sqlstate",
    );
  async function at0013(): Promise<TestDatabase> {
    const db = await freshDatabase({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), "aqd-d6-"));
    try {
      for (const { version } of readMigrations(MIGRATIONS)) {
        if (version < VERSION) {
          copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
        }
      }
      await migrate(db.rolePool("migrator", { max: 1 }), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return db;
  }

  it("changes no row; a round that was `betting` stays so, and takes a stake only with evidence", async () => {
    const db = await at0013();
    try {
      const admin = db.pool({ max: 2 });
      await admin.query("INSERT INTO ledger_currencies VALUES ($1, 2, true)", [TEST_CURRENCY]);
      const [p] = (await addPlayers(admin, 1)) as [string];
      const epoch = await takeLease(admin, "before-0014");
      const round = await asLogin(admin, ROLES.app, async (tx) => {
        const chain = hex();
        await tx.query(
          "INSERT INTO seed_chains (chain_id, fv, length, authority_epoch, write_epoch) VALUES ($1, 1, 9, 1, 1)",
          [chain],
        );
        const r = await tx.query(
          `INSERT INTO rounds (round_id, chain_id, chain_round, chain_index, authority_epoch, write_epoch,
                               state, admitted_tick, opened_tick, betting_closes_tick)
           VALUES ($1, $2, 1, 1, 1, 1, 'betting', 0, 0, 300) RETURNING round_number::text AS n`,
          [hex(), chain],
        );
        return BigInt((r.rows[0] as { n: string }).n);
      });
      const all = async () =>
        (
          await admin.query(
            `SELECT (SELECT jsonb_agg(to_jsonb(r)) FROM rounds r) AS rounds,
                    (SELECT to_jsonb(l) FROM authority_lease l) AS lease,
                    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM audit_log a) AS audit,
                    (SELECT count(*)::int FROM verification_runs) AS runs`,
          )
        ).rows;
      const before = await all();
      expect(await upgrade(db)).toEqual([VERSION]);
      expect(await upgrade(db)).toEqual([]);
      expect(await all()).toEqual(before);
      const stake = () => asLogin(admin, ROLES.app, (tx) => attempt(tx, rawStake(round, epoch, p)));
      expect(await stake()).toBe(`AQ071 ${NO_EVIDENCE}`);
      await verified(admin);
      expect(await stake()).toBe("ok");
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("fails as a whole on an unexpected trigger: nothing of it stays, and it applies once that is gone", async () => {
    const db = await at0013();
    try {
      const admin = db.pool({ max: 1 });
      const catalog = async () =>
        (
          await admin.query(
            `SELECT (SELECT count(*)::int FROM pg_proc WHERE proname IN ('round_admission_guard', 'stake_round_guard')) AS functions,
                    (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal) AS triggers,
                    (SELECT max(version) FROM schema_migrations) AS version`,
          )
        ).rows[0] as { functions: number; triggers: number; version: string };
      await admin.query(
        "CREATE TRIGGER stray BEFORE UPDATE ON rounds FOR EACH ROW EXECUTE FUNCTION append_only()",
      );
      const before = await catalog();
      expect(before).toMatchObject({ functions: 0, version: "0013_p8_9_verification_records" });
      expect(await upgrade(db)).toBe("AQ011");
      expect(await catalog()).toEqual(before);
      await admin.query("DROP TRIGGER stray ON rounds");
      expect(await upgrade(db)).toEqual([VERSION]);
      expect(await catalog()).toMatchObject({ functions: 2, triggers: before.triggers + 3 });
    } finally {
      await db.drop();
    }
  }, 60_000);
});
