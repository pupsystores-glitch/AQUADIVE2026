// Offline synthetic betting, cashout timing and lag guard (P8-4c-1 Stage A; owner decisions
// OD-8 = L-0, C4/F1 = ALLOW, OD-9 deferred). PLAY MONEY ONLY; offline only; no money moves.
//
// The pure modules (bet-book.ts, lag-guard.ts) on the pure core, driven by a rig that follows
// scheduler.ts exactly: one checked reading per step, the receipt read first, catch-up to g − 1,
// the decision against the snapshot at g − 1, a lag sample per catch-up with a tick due. The
// compiled driver itself (worker source, real RoundScripts) is checked by scheduler-worker.test.ts.
// Expected multipliers come from each round's RoundScript (its secret content, read by the test
// only), never from the scheduler.
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { tickInstantNs, ticksElapsed } from "../../src/scheduler/clock";
import { SchedulerCore, type CoreEffect, type SchedulerSnapshot } from "../../src/scheduler/core";
import {
  BET_REJECTIONS,
  BetBook,
  MAX_BETS_PER_ROUND,
  MAX_SYNTHETIC_STAKE,
  receiptBoundaryTick,
  type BetDecision,
} from "../../src/scheduler/bet-book";
import { SchedulerError, type SchedulerEvent } from "../../src/scheduler/events";
import {
  DEFAULT_LAG_THRESHOLD_MS,
  LAG_ALERT_CAPACITY,
  LAG_SAMPLE_CAPACITY,
  LagGuard,
  MAX_SUSPENDED_ROUNDS,
} from "../../src/scheduler/lag-guard";
import { sealRoundScript } from "../../src/scheduler/sealed";
import {
  ADMISSION_DEADLINE_TICKS,
  BETTING_TICKS,
  roundEndTick,
} from "../../src/scheduler/timeline";
import { buildRoundScript, type RoundScript } from "../../src/round/round-script";
import type { RunnerOutput } from "../../src/round/engine-types";
import {
  CHAIN_ID,
  SALT,
  hash,
  instantOf,
  makeScript,
  runnerOutput,
  specStream,
  type RoundSpec,
} from "./fixtures";

const EPOCH = 1_000_000_007n;
const T = (k: number) => instantOf(EPOCH, k);
const MS = 1_000_000n;

// ---- The rig: scheduler.ts's algorithm on the pure core -------------------------------------

interface RigOptions {
  readonly chainLength: number;
  readonly scriptOf: (n: number) => RoundScript;
  readonly lagThresholdMs?: number;
  readonly eventCapacity?: number;
}

class Rig {
  readonly core: SchedulerCore;
  readonly book = new BetBook();
  readonly lag: LagGuard;
  readonly scripts = new Map<number, RoundScript>();
  readonly decisions: BetDecision[] = [];
  readonly reads: bigint[] = [];
  prevView: SchedulerSnapshot | null = null;
  #observed = 0;
  #last = EPOCH;
  readonly #scriptOf: (n: number) => RoundScript;

  constructor(o: RigOptions) {
    this.core = new SchedulerCore({
      chain: { chainId: CHAIN_ID, chainLength: o.chainLength, fv: 1 },
      hash,
      ...(o.eventCapacity === undefined ? {} : { eventCapacity: o.eventCapacity }),
    });
    this.lag = new LagGuard(o.lagThresholdMs);
    this.#scriptOf = o.scriptOf;
    this.#apply(this.core.start());
    this.#observe();
  }

  /** A script is delivered at the tick it is requested (always held in time). */
  #apply(effects: readonly CoreEffect[]): void {
    for (const e of effects) {
      if (e.type === "prepare") {
        const script = this.#scriptOf(e.roundNumber);
        this.scripts.set(e.roundNumber, script);
        this.#apply(this.core.deliver(sealRoundScript(script)));
      } else if (e.type === "reveal") {
        this.#apply(
          this.core.revealed({
            chainIndex: e.roundNumber,
            seed: e.roundNumber.toString(16).padStart(64, "0"),
            previousLink: CHAIN_ID,
            salt: SALT,
          }),
        );
      }
    }
  }

  #observe(): void {
    if (this.core.eventTotal === this.#observed) return;
    this.book.observe(this.core.events(this.#observed));
    this.#observed = this.core.eventTotal;
  }

  #read(now: bigint): bigint {
    if (now < this.#last) throw new Error("rig clock backwards");
    this.#last = now;
    this.reads.push(now);
    return now;
  }

  /** scheduler.ts #advance. */
  #advance(now: bigint, target: number): void {
    const cursor = this.core.tick;
    const live = this.core.state === "running" || this.core.state === "halting";
    if (!live || target <= cursor) {
      this.#apply(this.core.advanceTo(target));
      return;
    }
    const breach = this.lag.sample(now - tickInstantNs(EPOCH, cursor + 1));
    const before = this.core.snapshot().lastRound;
    this.#apply(this.core.advanceTo(target - 1));
    this.prevView = this.core.snapshot();
    this.#apply(this.core.advanceTo(target));
    const after = this.core.snapshot().lastRound;
    if (breach) this.lag.suspend(before, after);
    // P8-4c-2: the diagnostic alert, after the suspension (scheduler.ts #advance).
    if (breach)
      this.lag.alert(cursor + 1, target, now - tickInstantNs(EPOCH, cursor + 1), before, after);
    this.lag.prune(after);
  }

  poll(now: bigint): void {
    this.#advance(this.#read(now), ticksElapsed(EPOCH, now));
    this.#observe();
  }

  /** scheduler.ts submit: the receipt first, catch-up to g − 1, decide. */
  submit(command: unknown, receivedNs: bigint): BetDecision {
    const now = this.#read(receivedNs);
    const g = receiptBoundaryTick(EPOCH, now);
    this.#advance(now, g - 1);
    const cursor = this.core.tick;
    const live = this.core.state === "running" || this.core.state === "halting";
    let view: SchedulerSnapshot | null = null;
    if (!live || cursor === g - 1) view = this.core.snapshot();
    else if (cursor === g && this.prevView?.tick === g - 1) view = this.prevView;
    const round = view?.round?.number;
    const d = this.book.decide(command, {
      boundaryTick: g,
      receivedNs: now,
      view,
      betsSuspended: round !== undefined && this.lag.suspends(round),
    });
    this.#observe();
    this.decisions.push(d);
    return d;
  }

  stop(): void {
    this.core.stop();
    this.#observe();
  }
}

/** A crash-round runner output with an explicit multiplier series (dive ticks = samples). */
function crashOutput(
  chainIndex: number,
  samples: readonly number[],
  crashAt: number,
): RunnerOutput {
  const base = runnerOutput(chainIndex, { outcome: "crash", diveTicks: samples.length, crashAt });
  return {
    ...base,
    samples: { ...base.samples, multiplier: [...samples] },
    final: { ...base.final, multiplier: crashAt },
  } as RunnerOutput;
}

const scriptFrom = (n: number, out: RunnerOutput) =>
  buildRoundScript(hash, { chainId: CHAIN_ID, chainIndex: n, salt: SALT }, out);
const samplesOf = (s: RoundScript) => s.secretContent().samples.multiplier;
const exitOf = (s: RoundScript) => s.secretContent().exitDiveTick; // round-relative
const place = (
  round: SchedulerSnapshot["round"],
  player: string,
  slot: 0 | 1,
  requestId: string,
) => ({
  type: "bet.place" as const,
  requestId,
  player,
  slot,
  roundId: round!.roundId,
  stake: 100,
});
const cash = (roundId: string, player: string, slot: 0 | 1, requestId: string) => ({
  type: "bet.cashout" as const,
  requestId,
  player,
  slot,
  roundId,
});

/**
 * Opens round 1 (tick 240) with a timely poll at every tick (a single jump from tick 0 would be
 * a 4 s stall: LG-1 would suspend round 1's bets) and returns its public snapshot round.
 */
function openRound1(rig: Rig) {
  for (let k = 1; k <= ADMISSION_DEADLINE_TICKS; k++) rig.poll(T(k));
  const r = rig.core.snapshot().round!;
  expect(r.number).toBe(1);
  expect(r.openedAtTick).toBe(ADMISSION_DEADLINE_TICKS);
  return r;
}

// ---------------------------------------------------------------------------------------------

describe("receipt boundary arithmetic (§11.2: a receipt in (T_{g−1}, T_g] belongs to g)", () => {
  it("agrees with brute force around every instant", () => {
    for (let g = 0; g < 400; g++) {
      const tg = tickInstantNs(EPOCH, g);
      expect(receiptBoundaryTick(EPOCH, tg)).toBe(g);
      expect(receiptBoundaryTick(EPOCH, tg + 1n)).toBe(g + 1);
      if (g > 0) {
        expect(receiptBoundaryTick(EPOCH, tg - 1n)).toBe(
          tg - 1n > tickInstantNs(EPOCH, g - 1) ? g : g - 1,
        );
        expect(receiptBoundaryTick(EPOCH, tickInstantNs(EPOCH, g - 1) + 1n)).toBe(g);
      }
    }
    expect(receiptBoundaryTick(EPOCH, EPOCH)).toBe(0);
    expect(receiptBoundaryTick(EPOCH, 0n)).toBe(0);
    expect(() => receiptBoundaryTick(EPOCH, 5 as unknown as bigint)).toThrow(SchedulerError);
  });
});

describe("bet.place: round identity, betting phase, receipt deadline", () => {
  const spec: RoundSpec = { outcome: "crash", diveTicks: 50, crashAt: 2.5 };
  const rig0 = () => new Rig({ chainLength: 3, scriptOf: (n) => makeScript(n, spec) });

  it("accepts receipts in (T_open, T_{open+300}] only; the window is exactly 300 boundaries", () => {
    const rig = rig0();
    for (let k = 1; k < ADMISSION_DEADLINE_TICKS; k++) rig.poll(T(k)); // timely polls to 239
    // Before round 1 opens (boundary 240 = its opening tick: the snapshot at 239 has no round).
    const r = (() => {
      const probe = new Rig({ chainLength: 3, scriptOf: (n) => makeScript(n, spec) });
      return openRound1(probe);
    })();
    expect(rig.submit(place(r, "early", 0, "a"), T(240)).code).toBe("no-round");
    const open = r.openedAtTick;
    let accepted = 0;
    for (let g = open + 1; g <= open + BETTING_TICKS + 1; g++) {
      const d = rig.submit(place(r, `p${g}`, 0, "x"), T(g));
      if (d.accepted) accepted += 1;
      else expect([g, d.code]).toEqual([open + BETTING_TICKS + 1, "betting-closed"]);
    }
    expect(accepted).toBe(BETTING_TICKS);
    // The last instant of the window, T_{open+300}, is accepted; one nanosecond later is not.
    const rig2 = rig0();
    const r2 = openRound1(rig2);
    expect(rig2.submit(place(r2, "last", 0, "a"), T(open + 300)).accepted).toBe(true);
    expect(rig2.submit(place(r2, "late", 0, "a"), T(open + 300) + 1n).code).toBe("betting-closed");
  });

  it("refuses another round's id, a duplicate request, a taken slot, a full round", () => {
    const rig = rig0();
    const r = openRound1(rig);
    const g = r.openedAtTick + 10;
    const d1 = rig.submit(place(r, "alice", 0, "r1"), T(g));
    expect(d1).toMatchObject({
      accepted: true,
      round: 1,
      betId: "1-1",
      stake: 100,
      boundaryTick: g,
    });
    expect(d1.receivedNs).toBe(T(g).toString());
    expect(rig.submit(place(r, "alice", 0, "r1"), T(g + 1)).code).toBe("duplicate-request");
    expect(rig.submit(place(r, "alice", 0, "r2"), T(g + 2)).code).toBe("slot-taken");
    expect(rig.submit(place(r, "alice", 1, "r3"), T(g + 3)).accepted).toBe(true); // dual bet
    expect(
      rig.submit({ ...place(r, "bob", 0, "r4"), roundId: "ab".repeat(32) }, T(g + 4)).code,
    ).toBe("round-mismatch");
    // The same request id of another player is not a duplicate.
    expect(rig.submit(place(r, "bob", 0, "r1"), T(g + 5)).accepted).toBe(true);
    // Round 2's id is public from its admission (tick open + 240) but round 2 is not active.
    rig.poll(T(r.openedAtTick + 240));
    const admitted = rig.core.events().find((e) => e.type === "round.admitted" && e.round === 2)!;
    expect(
      rig.submit(
        { ...place(r, "carol", 0, "c"), roundId: admitted.roundId as string },
        T(r.openedAtTick + 241),
      ).code,
    ).toBe("round-mismatch");
    expect(rig.book.round(1)!.bets.map((b) => b.betId)).toEqual(["1-1", "1-2", "1-3"]);
  });

  it("caps the bets of a round at MAX_BETS_PER_ROUND (round-full), deterministically", () => {
    const rig = rig0();
    const r = openRound1(rig);
    let refused = 0;
    for (let i = 0; i < MAX_BETS_PER_ROUND + 3; i++) {
      const d = rig.submit(place(r, `p${i}`, 0, "q"), T(r.openedAtTick + 5) + BigInt(i));
      if (!d.accepted) {
        expect(d.code).toBe("round-full");
        refused += 1;
      }
    }
    expect(refused).toBe(3);
    expect(rig.book.round(1)!.bets).toHaveLength(MAX_BETS_PER_ROUND);
  });

  it("never admits a bet against an already closed or ended round", () => {
    const rig = rig0();
    const r1 = openRound1(rig);
    const end1 = r1.openedAtTick + roundEndTick("crash", 300 + spec.diveTicks);
    rig.poll(T(end1 + 5)); // round 2 is active now
    expect(rig.core.snapshot().round!.number).toBe(2);
    expect(rig.submit(place(r1, "x", 0, "a"), T(end1 + 6)).code).toBe("round-mismatch");
    // After the scheduler halts (owner stop) nothing is accepted.
    rig.stop();
    const r2 = {
      ...r1,
      roundId: rig.core.events().find((e) => e.type === "round.betting" && e.round === 2)!
        .roundId as string,
    };
    expect(rig.submit(place(r2 as never, "x", 0, "b"), T(end1 + 10)).code).toBe("no-round");
  });
});

describe("bet.cashout: the §11.3 receipt-tick rule (m_{k−1}, k ≤ D), C4/F1 = ALLOW", () => {
  /** One round, bets for players 0 … n−1, then a cashout per player at dive boundary ks[i]. */
  function cashoutRound(script: RoundScript, ks: readonly number[], receipt: "start" | "end") {
    const rig = new Rig({
      chainLength: 2,
      scriptOf: (n) =>
        n === 1 ? script : makeScript(n, { outcome: "crash", diveTicks: 5, crashAt: 1.5 }),
    });
    const r = openRound1(rig);
    ks.forEach((_, i) =>
      expect(rig.submit(place(r, `p${i}`, 0, "b"), T(r.openedAtTick + 1 + i)).accepted).toBe(true),
    );
    const dive = r.openedAtTick + BETTING_TICKS;
    const order = ks.map((k, i) => ({ k, i })).sort((a, b) => a.k - b.k);
    const out: { k: number; d: BetDecision; crashPublic: boolean }[] = [];
    for (const { k, i } of order) {
      const g = dive + k;
      const at = receipt === "end" ? T(g) : T(g - 1) + 1n;
      const d = rig.submit(cash(r.roundId, `p${i}`, 0, `c${i}`), at);
      const terminal = rig.core
        .events()
        .find((e) => (e.type === "round.crashed" || e.type === "round.impact") && e.round === 1);
      out[i] = { k, d, crashPublic: terminal !== undefined && terminal.tick <= g - 1 };
    }
    return { rig, out, samples: samplesOf(script), D: exitOf(script) - BETTING_TICKS };
  }

  it("crash round: k = 1 … D succeed at m_{k−1}; k = D + 1 is refused only after the public crash", () => {
    const script = makeScript(1, { outcome: "crash", diveTicks: 40, crashAt: 3.25 });
    for (const receipt of ["start", "end"] as const) {
      const ks = [0, 1, 2, 20, 38, 39, 40, 41, 42];
      const { out, samples, D } = cashoutRound(script, ks, receipt);
      expect(D).toBe(40);
      for (const { k, d, crashPublic } of out) {
        if (k >= 1 && k <= D) {
          expect(d, `k=${k}`).toMatchObject({
            accepted: true,
            diveBoundary: k,
            multiplier: samples[k - 1],
          });
          expect(crashPublic).toBe(false);
        } else {
          expect(d.code, `k=${k}`).toBe("not-diving");
          // k = 0 is still betting; k > D only after round.crashed is public at g − 1.
          expect(crashPublic).toBe(k > D);
        }
      }
      expect(out.find((o) => o.k === 1)!.d.multiplier).toBe(1);
    }
  });

  it("instant crash (D = 1): k = 1 succeeds at 1.00 (engine parity, C4/F1 = ALLOW); k = 2 refused", () => {
    const script = makeScript(1, { outcome: "crash", diveTicks: 1, crashAt: 1 });
    const { out, D, rig } = cashoutRound(script, [1, 2], "end");
    expect(D).toBe(1);
    expect(out[0]!.d).toMatchObject({ accepted: true, diveBoundary: 1, multiplier: 1 });
    expect(out[1]!.d.code).toBe("not-diving");
    const bets = rig.book.round(1)!.bets;
    expect(bets.map((b) => b.status)).toEqual(["cashed", "lost"]);
  });

  it("floor round: k = D cashes at m_{D−1} and is NOT bonus-eligible; open bets at impact are", () => {
    const script = makeScript(1, { outcome: "floor", diveTicks: 60, crashAt: 80, jackpot: 120.5 });
    const { out, samples, D, rig } = cashoutRound(script, [59, 60, 61, -1], "end");
    expect(out[0]!.d).toMatchObject({ accepted: true, multiplier: samples[58] });
    expect(out[1]!.d).toMatchObject({
      accepted: true,
      diveBoundary: D,
      multiplier: samples[D - 1],
    });
    expect(out[2]!.d.code).toBe("not-diving");
    expect(out[2]!.crashPublic).toBe(true); // round.impact
    const bets = rig.book.round(1)!.bets;
    expect(bets.map((b) => [b.status, b.bonusEligible])).toEqual([
      ["cashed", false],
      ["cashed", false],
      ["floor", true],
      ["floor", true],
    ]);
    expect(bets[1]!.cashout).toEqual({
      multiplier: samples[D - 1],
      boundaryTick: 240 + 300 + D,
      diveBoundary: D,
    });
  });

  it("same boundary ⇒ the identical multiplier, whatever the receipt inside the interval", () => {
    const script = makeScript(1, { outcome: "crash", diveTicks: 90, crashAt: 4 });
    const rig = new Rig({ chainLength: 1, scriptOf: () => script });
    const r = openRound1(rig);
    for (let i = 0; i < 6; i++)
      rig.submit(place(r, `p${i}`, i % 2 === 0 ? 0 : 1, "b"), T(r.openedAtTick + 1 + i));
    const g = r.openedAtTick + BETTING_TICKS + 33;
    const receipts = [T(g - 1) + 1n, T(g - 1) + 2n, T(g) - 1n, T(g), T(g), T(g)];
    const ms = receipts.map((at, i) =>
      rig.submit(cash(r.roundId, `p${i}`, i % 2 === 0 ? 0 : 1, "c"), at),
    );
    expect(new Set(ms.map((d) => d.multiplier))).toEqual(new Set([samplesOf(script)[32]]));
    expect(new Set(ms.map((d) => d.boundaryTick))).toEqual(new Set([g]));
  });

  it("refuses a cashout without a bet, a second cashout, another round's id, before the dive", () => {
    const script = makeScript(1, { outcome: "crash", diveTicks: 30, crashAt: 2 });
    const rig = new Rig({ chainLength: 1, scriptOf: () => script });
    const r = openRound1(rig);
    rig.submit(place(r, "alice", 0, "b"), T(r.openedAtTick + 2));
    expect(rig.submit(cash(r.roundId, "alice", 0, "c0"), T(r.openedAtTick + 3)).code).toBe(
      "not-diving",
    );
    const g = r.openedAtTick + BETTING_TICKS + 5;
    expect(rig.submit(cash(r.roundId, "bob", 0, "c1"), T(g)).code).toBe("no-bet");
    expect(rig.submit(cash(r.roundId, "alice", 1, "c2"), T(g)).code).toBe("no-bet");
    expect(rig.submit(cash("cd".repeat(32), "alice", 0, "c3"), T(g)).code).toBe("round-mismatch");
    expect(rig.submit(cash(r.roundId, "alice", 0, "c4"), T(g)).accepted).toBe(true);
    expect(rig.submit(cash(r.roundId, "alice", 0, "c5"), T(g + 1)).code).toBe("bet-not-open");
    expect(rig.submit(cash(r.roundId, "alice", 0, "c4"), T(g + 2)).code).toBe("duplicate-request");
  });

  it("the exact-instant tie: a poll at T_g already processed g, a receipt at T_g is still judged at g − 1", () => {
    // Terminal boundary k = D: the poll at T_g processes the crash tick; the cashout received at
    // the same instant must still succeed at m_{D−1} (and override the `lost` settlement of g).
    const script = makeScript(1, { outcome: "crash", diveTicks: 25, crashAt: 2.2 });
    const rig = new Rig({ chainLength: 1, scriptOf: () => script });
    const r = openRound1(rig);
    rig.submit(place(r, "alice", 0, "b"), T(r.openedAtTick + 2));
    rig.submit(place(r, "bob", 0, "b"), T(r.openedAtTick + 3));
    const g = r.openedAtTick + BETTING_TICKS + 25;
    rig.poll(T(g));
    expect(rig.core.tick).toBe(g);
    expect(rig.core.snapshot().round!.phase).toBe("crashed");
    expect(rig.book.round(1)!.bets.map((b) => b.status)).toEqual(["lost", "lost"]);
    const d = rig.submit(cash(r.roundId, "alice", 0, "c"), T(g));
    expect(d).toMatchObject({
      accepted: true,
      diveBoundary: 25,
      multiplier: samplesOf(script)[24],
    });
    // One nanosecond later belongs to g + 1: the public crash.
    expect(rig.submit(cash(r.roundId, "bob", 0, "c"), T(g) + 1n).code).toBe("not-diving");
    expect(rig.book.round(1)!.bets.map((b) => b.status)).toEqual(["cashed", "lost"]);
  });
});

describe("secrecy: no decision depends on anything after g − 1", () => {
  it("two rounds sharing the first D dive samples give identical decisions up to boundary D", () => {
    // A: crashes at dive tick 30. B: the same 30 samples, then continues to dive tick 80.
    const long = runnerOutput(1, { outcome: "crash", diveTicks: 80, crashAt: 6 });
    const prefix = long.samples.multiplier.slice(0, 30);
    const A = scriptFrom(1, crashOutput(1, prefix, 6));
    const B = scriptFrom(1, long);
    const run = (script: RoundScript) => {
      const rig = new Rig({ chainLength: 1, scriptOf: () => script });
      const r = openRound1(rig);
      const out: unknown[] = [];
      for (let i = 0; i < 40; i++) rig.submit(place(r, `p${i}`, 0, "b"), T(r.openedAtTick + 1 + i));
      for (let k = 0; k <= 31; k++) {
        const g = r.openedAtTick + BETTING_TICKS + k;
        // a duplicate, a wrong round, an unknown player and a real cashout at every boundary
        const d = [
          rig.submit(cash(r.roundId, `p${k}`, 0, `c${k}`), T(g - 1) + 1n),
          rig.submit(cash(r.roundId, `p${k}`, 0, `c${k}`), T(g - 1) + 2n),
          rig.submit(cash("ef".repeat(32), `p${k}`, 0, `w${k}`), T(g - 1) + 3n),
          rig.submit(cash(r.roundId, `nobody`, 0, `n${k}`), T(g)),
        ];
        out.push(d.map((x) => ({ ...x })));
      }
      return out;
    };
    const a = run(A);
    const b = run(B);
    // Boundaries 0 … 30 (k ≤ D = 30): identical in every field (codes, multipliers, ticks).
    expect(a.slice(0, 31)).toEqual(b.slice(0, 31));
    // Boundary 31: A's crash is public at g − 1 (tick 30 of the dive); B is still diving.
    expect((a[31] as BetDecision[])[0]!.code).toBe("not-diving");
    expect((b[31] as BetDecision[])[0]!.accepted).toBe(true);
  });

  it("decisions print no secret; the book prints no bet", () => {
    const book = new BetBook();
    expect(JSON.stringify(book)).toBe('{"betBook":"BetBook","decisions":0}');
    expect(inspect(book)).toBe("BetBook(0 decisions)");
    expect(BET_REJECTIONS.every((c) => /^[a-z][a-z-]+$/.test(c))).toBe(true);
  });
});

describe("invalid commands are refused deterministically (read once, copied)", () => {
  const spec: RoundSpec = { outcome: "crash", diveTicks: 50, crashAt: 2 };
  it("malformed shapes, stakes, slots, ids, accessors and Proxies", () => {
    const rig = new Rig({ chainLength: 1, scriptOf: (n) => makeScript(n, spec) });
    const r = openRound1(rig);
    const ok = place(r, "alice", 0, "m");
    const bad: unknown[] = [
      null,
      undefined,
      42,
      "bet",
      [],
      [ok],
      {},
      { ...ok, extra: 1 },
      { ...ok, type: "bet.cancel" },
      { ...ok, stake: 0 },
      { ...ok, stake: 1.5 },
      { ...ok, stake: -1 },
      { ...ok, stake: MAX_SYNTHETIC_STAKE + 1 },
      { ...ok, stake: "100" },
      { ...ok, stake: 1e21 },
      { ...ok, slot: 2 },
      { ...ok, slot: "0" },
      { ...ok, roundId: r.roundId.toUpperCase() },
      { ...ok, roundId: r.roundId.slice(1) },
      { ...ok, requestId: "" },
      { ...ok, requestId: "x".repeat(65) },
      { ...ok, player: "a b" },
      { ...ok, player: "é" },
      Object.assign(Object.create({ stake: 100 }), { ...ok, stake: undefined }),
      Object.defineProperty({ ...ok }, "stake", { get: () => 100, enumerable: true }),
      { ...cash(r.roundId, "alice", 0, "m"), stake: 100 },
      { ...ok, [Symbol("s")]: 1 },
    ];
    let g = r.openedAtTick + 1;
    for (const c of bad) {
      const d = rig.submit(c, T(g++));
      expect(d.code, inspect(c)).toBe("malformed");
      expect(d.requestId).toBeNull();
    }
    // A Proxy is read once: each trap answers once; its values are copied and used.
    let reads = 0;
    const p = new Proxy(
      { ...ok, requestId: "proxied" },
      {
        getOwnPropertyDescriptor(t, k) {
          reads += 1;
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
      },
    );
    expect(rig.submit(p, T(g++)).accepted).toBe(true);
    expect(reads).toBe(6);
    // A throwing Proxy is malformed (nothing escapes).
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("boom");
        },
      },
    );
    expect(rig.submit(hostile, T(g++)).code).toBe("malformed");
    // Malformed commands consume no request id.
    expect(rig.submit({ ...ok, requestId: "m" }, T(g++)).accepted).toBe(false); // slot-taken
    expect(rig.book.stats().rejected.malformed).toBe(bad.length + 1);
  });

  it("a malformed decision context is a programming error (thrown), never a decision", () => {
    const book = new BetBook();
    for (const ctx of [
      null,
      {},
      { boundaryTick: -1, receivedNs: 1n, view: null, betsSuspended: false },
      { boundaryTick: 1, receivedNs: 1, view: null, betsSuspended: false },
      { boundaryTick: 1, receivedNs: 1n, view: undefined, betsSuspended: false },
      { boundaryTick: 1, receivedNs: 1n, view: null, betsSuspended: 0 },
    ]) {
      expect(() => book.decide({}, ctx as never)).toThrow(/invalid-context/);
    }
    expect(book.stats().decisions).toBe(0);
  });

  it("a snapshot of another tick, or none, is receipt-stale; an event gap fails the book closed", () => {
    const rig = new Rig({ chainLength: 1, scriptOf: (n) => makeScript(n, spec) });
    const r = openRound1(rig);
    const view = rig.core.snapshot();
    const cmd = place(r, "alice", 0, "s1");
    expect(
      rig.book.decide(cmd, {
        boundaryTick: view.tick + 5,
        receivedNs: 1n,
        view,
        betsSuspended: false,
      }).code,
    ).toBe("receipt-stale");
    expect(
      rig.book.decide(
        { ...cmd, requestId: "s2" },
        { boundaryTick: view.tick + 1, receivedNs: 1n, view: null, betsSuspended: false },
      ).code,
    ).toBe("receipt-stale");
    const book = new BetBook();
    const ev = (seq: number) =>
      ({ seq, tick: seq, type: "round.dive", round: 1 }) as SchedulerEvent;
    book.observe([ev(1), ev(2)]);
    expect(book.failed).toBe(false);
    book.observe([ev(2), ev(4)]); // seq 3 was dropped
    expect(book.failed).toBe(true);
    expect(
      book.decide(cmd, { boundaryTick: view.tick + 1, receivedNs: 1n, view, betsSuspended: false })
        .code,
    ).toBe("book-unavailable");
  });

  it("an interrupted round's open bets are marked interrupted (no void / refund policy)", () => {
    const rig = new Rig({ chainLength: 1, scriptOf: (n) => makeScript(n, spec) });
    const r = openRound1(rig);
    rig.submit(place(r, "alice", 0, "a"), T(r.openedAtTick + 1));
    rig.submit(place(r, "bob", 0, "a"), T(r.openedAtTick + 2));
    rig.submit(cash(r.roundId, "bob", 0, "c"), T(r.openedAtTick + 305));
    rig.stop();
    expect(rig.book.round(1)!.bets.map((b) => b.status)).toEqual(["interrupted", "cashed"]);
    expect(rig.book.round(1)!.ended).toBe(true);
  });
});

describe("lag guard (LG-1; default 250 ms)", () => {
  it("validates the threshold; samples above it are breaches; storage is bounded", () => {
    expect(new LagGuard().thresholdNs).toBe(DEFAULT_LAG_THRESHOLD_MS * 1e6);
    for (const bad of [0, -1, 1.5, 60_001, "250", null, Number.NaN]) {
      expect(() => new LagGuard(bad)).toThrow(/invalid-lag-threshold/);
    }
    const g = new LagGuard(250);
    expect(g.sample(250n * MS)).toBe(false);
    expect(g.sample(250n * MS + 1n)).toBe(true);
    expect(() => g.sample(-1n)).toThrow(/invalid-lag/);
    expect(() => g.sample(1 as never)).toThrow(/invalid-lag/);
    for (let i = 0; i < LAG_SAMPLE_CAPACITY * 2; i++) g.sample(BigInt(i % 100) * 1000n);
    const s = g.stats();
    expect(s.samples).toBe(LAG_SAMPLE_CAPACITY * 2 + 2);
    expect(s.retained).toBe(LAG_SAMPLE_CAPACITY);
    expect(s.maxNs).toBe(250 * 1e6 + 1);
    expect(s.breaches).toBe(1);
    expect(s.p50Ns).toBeLessThanOrEqual(s.p99Ns!);
    g.sample(2n ** 80n);
    expect(g.stats().maxNs).toBe(Number.MAX_SAFE_INTEGER);
    for (let n = 0; n < 200; n++) g.suspend(n, n);
    expect(g.stats().suspendedRounds).toHaveLength(MAX_SUSPENDED_ROUNDS);
    expect(g.suspends(200)).toBe(true); // the newest are kept (fail closed)
    expect(() => g.suspend(3, 2)).toThrow(/invalid-round/);
  });

  /** Three rounds with long dives; a stall of `stallMs` is injected at `atTick`. */
  function lagRun(stallMs: bigint | null, atTick: number) {
    const specs: RoundSpec[] = [
      { outcome: "crash", diveTicks: 120, crashAt: 3 },
      { outcome: "crash", diveTicks: 100, crashAt: 2.5 },
      { outcome: "crash", diveTicks: 80, crashAt: 2 },
      { outcome: "crash", diveTicks: 60, crashAt: 1.8 },
    ];
    const rig = new Rig({ chainLength: 4, scriptOf: (n) => makeScript(n, specs[n - 1]!) });
    const opens = [240];
    for (let i = 0; i < 3; i++)
      opens.push(opens[i]! + roundEndTick("crash", 300 + specs[i]!.diveTicks));
    const decisions: Record<string, BetDecision> = {};
    let tick = 0;
    const pollTo = (k: number) => {
      while (tick < k) {
        tick += 1;
        if (stallMs !== null && tick === atTick) {
          // The loop is stalled: the next reading comes `stallMs` after T(atTick).
          const now = T(atTick) + stallMs * MS;
          rig.poll(now);
          tick = ticksElapsed(EPOCH, now);
        } else rig.poll(T(tick));
      }
    };
    for (let n = 1; n <= 4; n++) {
      pollTo(opens[n - 1]!);
      const r = rig.core.snapshot().round!;
      expect(r.number).toBe(n);
      // Timely polls up to each command: its own catch-up has no tick due (no lag sample).
      pollTo(opens[n - 1]! + 100);
      decisions[`place${n}`] = rig.submit(
        place(r, "alice", 0, `p${n}`),
        T(opens[n - 1]! + 100) + 1n,
      );
      pollTo(opens[n - 1]! + 349);
      decisions[`cash${n}`] = rig.submit(
        cash(r.roundId, "alice", 0, `c${n}`),
        T(opens[n - 1]! + 350),
      );
    }
    pollTo(opens[3]! + roundEndTick("crash", 360) + 1);
    return { rig, decisions, opens };
  }

  it("a breach during round 1's dive suspends round 2's bets only; outcomes and cashouts unchanged", () => {
    const base = lagRun(null, 0);
    const opens = base.opens;
    // The stall: 300 ms (18 ticks) inside round 1's dive, after its cashout tick.
    const lagged = lagRun(300n, opens[0]! + 300 + 60);
    expect(lagged.rig.core.digest).toBe(base.rig.core.digest); // identical public event log
    expect(lagged.rig.lag.stats().breaches).toBe(1);
    expect(Object.values(base.decisions).every((d) => d.accepted)).toBe(true);
    expect(lagged.decisions.place1!.accepted).toBe(true);
    expect(lagged.decisions.cash1).toEqual(base.decisions.cash1); // the accepted bet keeps its rights
    expect(lagged.decisions.place2!.code).toBe("betting-suspended");
    expect(lagged.decisions.cash2!.code).toBe("no-bet");
    expect(lagged.decisions.place3).toEqual(base.decisions.place3);
    expect(lagged.decisions.cash3).toEqual(base.decisions.cash3);
    expect(lagged.decisions.place4).toEqual(base.decisions.place4);
  });

  it("exactly at the threshold nothing is suspended; a stall across an opening suspends both rounds", () => {
    const at = lagRun(250n, 240 + 300 + 60);
    expect(at.rig.lag.stats().breaches).toBe(0);
    expect(Object.values(at.decisions).every((d) => d.accepted)).toBe(true);
    // A 400 ms stall that crosses round 2's opening (round 2 opened during the stall).
    const base = lagRun(null, 0);
    const across = lagRun(400n, base.opens[1]! - 5);
    expect(across.rig.core.digest).toBe(base.rig.core.digest);
    expect(across.decisions.place2!.code).toBe("betting-suspended");
    expect(across.decisions.place3!.code).toBe("betting-suspended");
    expect(across.decisions.place4!.accepted).toBe(true);
    expect(across.decisions.cash1).toEqual(base.decisions.cash1);
  });

  it("each step reads the clock once; a catch-up never re-reads (bounded by one reading)", () => {
    // A 2 s stall (120 ticks) inside round 1's dive, caught up by one reading. (A catch-up that
    // also crosses a round end and its reveal release tick halts: reveal-deadline-missed, P8-4b-3.)
    const { rig } = lagRun(2_000n, 600);
    const stalled = T(600) + 2_000n * MS;
    expect(rig.reads.filter((r) => r >= T(600) && r <= stalled)).toEqual([stalled]);
    expect(rig.lag.stats().samples).toBeLessThanOrEqual(rig.reads.length);
    expect(rig.lag.stats().maxNs).toBe(2_000 * 1e6);
    expect(rig.core.snapshot().lastRound).toBe(4);
    expect(rig.lag.stats().breaches).toBe(1);
  });

  // ---- P8-4c-2 Stage A: §10.3 lag alerts (diagnostic audit records only) ----------------------

  const ALERT_KEYS = [
    "seq",
    "kind",
    "lateTick",
    "toTick",
    "lagMs",
    "thresholdMs",
    "suspendedFrom",
    "suspendedTo",
  ];

  it("P8-4c-2: one alert per breach; public numbers only; whole ms rounded up; frozen", () => {
    const g = new LagGuard(250);
    expect(g.alerts()).toEqual([]);
    expect(g.stats()).toMatchObject({ alerts: 0, alertsDropped: 0, alertFailures: 0 });
    // 250 ms + 1 ns is a breach: its alert reads 251 ms (rounded UP, never below the lag).
    expect(g.sample(250n * MS + 1n)).toBe(true);
    g.suspend(1, 1);
    expect(g.alert(560, 578, 250n * MS + 1n, 1, 1)).toBe(true);
    expect(g.alert(900, 918, 300n * MS, 1, 2)).toBe(true);
    const all = g.alerts();
    expect(all).toEqual([
      {
        seq: 1,
        kind: "lag-alert",
        lateTick: 560,
        toTick: 578,
        lagMs: 251,
        thresholdMs: 250,
        suspendedFrom: 2,
        suspendedTo: 2,
      },
      {
        seq: 2,
        kind: "lag-alert",
        lateTick: 900,
        toTick: 918,
        lagMs: 300,
        thresholdMs: 250,
        suspendedFrom: 2,
        suspendedTo: 3,
      },
    ]);
    for (const a of all) {
      expect(Object.keys(a)).toEqual(ALERT_KEYS);
      expect(Object.isFrozen(a)).toBe(true);
      for (const [k, v] of Object.entries(a)) {
        if (k !== "kind") expect(Number.isSafeInteger(v), k).toBe(true);
      }
    }
    expect(Object.isFrozen(all)).toBe(true);
    expect(g.alerts(1).map((a) => a.seq)).toEqual([2]);
    expect(g.alerts(2)).toEqual([]);
    // Reading changes nothing; the guard's renderings carry no alert content.
    expect(g.alerts()).toEqual(all);
    expect(JSON.stringify(g)).toBe('{"lagGuard":"LagGuard","samples":1,"breaches":1}');
    expect(inspect(g)).toBe("LagGuard(1 samples, 1 breaches)");
    expect(g.stats()).toMatchObject({ alerts: 2, alertsDropped: 0, alertFailures: 0 });
    // A huge lag is clamped like a sample.
    expect(g.alert(1, 1, 2n ** 80n, 0, 0)).toBe(true);
    expect(g.alerts(2)[0]!.lagMs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("P8-4c-2: an invalid alert never throws, is counted and changes nothing else", () => {
    const g = new LagGuard(250);
    g.sample(400n * MS);
    g.suspend(4, 5);
    const before = g.stats();
    const bad: unknown[][] = [
      [0, 10, 300n * MS, 1, 1], // lateTick 0 (cursor + 1 ≥ 1)
      [10, 9, 300n * MS, 1, 1], // toTick < lateTick
      [10, 10, 250n * MS, 1, 1], // exactly the threshold: not a breach
      [10, 10, 100n * MS, 1, 1], // below the threshold
      [10, 10, 300, 1, 1], // lag not a bigint
      [10, 10, 300n * MS, 2, 1], // after < before
      [10, 10, 300n * MS, -1, 1],
      [10, 10, 300n * MS, 1, Number.MAX_SAFE_INTEGER],
      [1.5, 2, 300n * MS, 1, 1],
      ["10", 10, 300n * MS, 1, 1],
      [null, undefined, undefined, undefined, undefined],
      [Number.NaN, 10, 300n * MS, 1, 1],
    ];
    for (const args of bad) {
      expect(() => (g.alert as (...a: unknown[]) => boolean)(...args)).not.toThrow();
      expect((g.alert as (...a: unknown[]) => boolean)(...args), String(args)).toBe(false);
    }
    const after = g.stats();
    expect(after.alertFailures).toBe(bad.length * 2);
    expect(after.alerts).toBe(0);
    expect(g.alerts()).toEqual([]);
    // LG-1 state is untouched by failed alerts (suspension and samples as before).
    expect({ ...after, alertFailures: 0 }).toEqual({ ...before, alertFailures: 0 });
    expect(g.suspends(5) && g.suspends(6)).toBe(true);
    // A bad read cursor is a caller error with a fixed code; it changes nothing.
    for (const v of [-1, 1.5, "0", null, Number.NaN, 2 ** 53]) {
      expect(() => g.alerts(v)).toThrow(/invalid-argument: invalid-seq/);
    }
  });

  it("P8-4c-2: storage is bounded; seq continues so a reader can see dropped alerts", () => {
    const g = new LagGuard(1);
    const n = LAG_ALERT_CAPACITY * 2 + 3;
    for (let i = 1; i <= n; i++) expect(g.alert(i, i, 2n * MS, i, i)).toBe(true);
    const kept = g.alerts();
    expect(kept).toHaveLength(LAG_ALERT_CAPACITY);
    expect(kept[0]!.seq).toBe(n - LAG_ALERT_CAPACITY + 1);
    expect(kept.at(-1)!.seq).toBe(n);
    expect(kept.every((a, i) => i === 0 || a.seq === kept[i - 1]!.seq + 1)).toBe(true);
    expect(g.stats()).toMatchObject({
      alerts: n,
      alertsDropped: n - LAG_ALERT_CAPACITY,
      alertFailures: 0,
    });
    // A reader whose cursor fell behind sees the gap: the first retained seq > cursor + 1.
    expect(g.alerts(5)[0]!.seq).toBeGreaterThan(6);
    expect(g.alerts(n - 1).map((a) => a.seq)).toEqual([n]);
  });

  it("P8-4c-2 through the rig: alerts match LG-1 exactly and never change events or decisions", () => {
    const base = lagRun(null, 0);
    const opens = base.opens;
    expect(base.rig.lag.alerts()).toEqual([]);
    // 300 ms in round 1's dive: one alert, suspending round 2 only.
    const at = opens[0]! + 300 + 60;
    const lagged = lagRun(300n, at);
    expect(lagged.rig.lag.alerts()).toEqual([
      {
        seq: 1,
        kind: "lag-alert",
        lateTick: at,
        toTick: at + 18,
        lagMs: 300,
        thresholdMs: 250,
        suspendedFrom: 2,
        suspendedTo: 2,
      },
    ]);
    expect(lagged.rig.lag.stats().suspendedRounds).toEqual([]); // pruned after round 2 ended
    expect(lagged.decisions.place2!.code).toBe("betting-suspended");
    // Exactly at the threshold: no breach, no alert.
    expect(lagRun(250n, at).rig.lag.alerts()).toEqual([]);
    // 400 ms across round 2's opening: the alert names both suspended rounds (2 and 3).
    const across = lagRun(400n, opens[1]! - 5);
    expect(across.rig.lag.alerts()).toEqual([
      {
        seq: 1,
        kind: "lag-alert",
        lateTick: opens[1]! - 5,
        toTick: opens[1]! - 5 + 24,
        lagMs: 400,
        thresholdMs: 250,
        suspendedFrom: 2,
        suspendedTo: 3,
      },
    ]);
    // Alerts change nothing public: identical event logs and the same decisions as LG-1 alone.
    for (const r of [lagged, across]) expect(r.rig.core.digest).toBe(base.rig.core.digest);
    expect(across.decisions.place2!.code).toBe("betting-suspended");
    expect(across.decisions.place3!.code).toBe("betting-suspended");
    expect(across.decisions.place4!.accepted).toBe(true);
    for (const r of [base, lagged, across]) {
      expect(r.rig.core.events().some((e) => e.type.includes("lag"))).toBe(false);
      expect(r.rig.lag.stats().alertFailures).toBe(0);
    }
  });
});

describe("1,000 rounds: the live disclosed sequence equals each RoundScript; every decision checks", () => {
  it("per-tick multipliers, terminal facts and receipt-tick cashouts (k = 1, D−1, D, D+1, ties)", () => {
    const N = 1000;
    const specOf = specStream(20261130);
    const rig = new Rig({ chainLength: N, scriptOf: (n) => makeScript(n, specOf(n)) });
    const quiet = new Rig({ chainLength: N, scriptOf: (n) => makeScript(n, specOf(n)) });
    let tick = 0;
    let open = ADMISSION_DEADLINE_TICKS;
    let checkedTicks = 0;
    let decisions = 0;
    const kinds = { instant: 0, floor: 0, crash: 0 };
    for (let n = 1; n <= N; n++) {
      const spec = specOf(n);
      const D = spec.diveTicks;
      const end = open + roundEndTick(spec.outcome, 300 + D);
      kinds[D === 1 ? "instant" : spec.outcome] += 1;
      // Commands: bets during betting; cashouts at k = 1, D − 1, D, D + 1 and a shared random k.
      const ks = [1, D - 1, D, D + 1].filter((k) => k >= 1);
      const shared = 1 + ((n * 7919) % (D + 1)); // 1 … D + 1
      type Cmd = { at: bigint; c: unknown; check: (d: BetDecision) => void };
      const cmds: Cmd[] = [];
      const roundId = () => rig.core.snapshot().round!.roundId;
      const players = ks.length + 3;
      for (let i = 0; i < players; i++) {
        cmds.push({
          at: T(open + 1 + i * 37) - BigInt(i % 3),
          c: () => place(rig.core.snapshot().round, `p${i}`, 0, `b${n}`),
          check: (d) => expect(d.accepted).toBe(true),
        });
      }
      const script = () => rig.scripts.get(n)!;
      const expectCash = (k: number) => (d: BetDecision) => {
        const samples = samplesOf(script());
        if (k <= D) expect([k, d.accepted, d.multiplier]).toEqual([k, true, samples[k - 1]]);
        else expect([k, d.code]).toEqual([k, "not-diving"]);
      };
      ks.forEach((k, i) => {
        const g = open + 300 + k;
        // Alternate receipts at the interval's start, end, and the exact-instant tie (n odd).
        cmds.push({
          at: n % 2 === 0 ? T(g - 1) + 1n : T(g),
          c: () => cash(roundId(), `p${i}`, 0, `c${n}`),
          check: expectCash(k),
        });
      });
      for (const [i, at] of [
        [ks.length, T(open + 300 + shared - 1) + 1n],
        [ks.length + 1, T(open + 300 + shared)],
      ] as const) {
        cmds.push({ at, c: () => cash(roundId(), `p${i}`, 0, `c${n}`), check: expectCash(shared) });
      }
      cmds.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      // Drive: polls at every tick instant; a command at an exact instant runs after that poll
      // for odd rounds (the tie path) and before it for even rounds.
      let ci = 0;
      while (tick < end) {
        const next = T(tick + 1);
        while (
          ci < cmds.length &&
          (cmds[ci]!.at < next || (n % 2 === 0 && cmds[ci]!.at === next))
        ) {
          const cmd = cmds[ci++]!;
          const d = rig.submit((cmd.c as () => unknown)(), cmd.at);
          cmd.check(d);
          decisions += 1;
        }
        tick += 1;
        rig.poll(next);
        quiet.poll(next);
        // The live public snapshot at this tick equals the round's RoundScript.
        const snap = rig.core.snapshot();
        if (snap.round?.number === n) {
          const s = script().secretContent();
          const rr = tick - open;
          if (snap.round.phase === "diving") {
            expect(snap.round.multiplier).toBe(s.samples.multiplier[rr - 300]);
            checkedTicks += 1;
          } else if (rr >= s.exitDiveTick) {
            expect(snap.round.crashAt).toBe(s.outcome === "crash" ? s.crashAt : null);
            expect(snap.round.jackpot).toBe(s.jackpot);
          }
          if (rr === s.exitDiveTick) {
            expect(snap.round.phase).toBe(s.outcome === "crash" ? "crashed" : "impact");
            expect(snap.round.boosts).toBe(
              s.creatures.filter((c) => c.kind === "goldfish" && c.consumedTick !== null).length,
            );
          }
        }
      }
      expect(ci).toBe(cmds.length);
      const bets = rig.book.round(n)!.bets;
      for (const b of bets) {
        if (b.status === "cashed") expect(b.bonusEligible).toBe(false);
        else
          expect([b.status, b.bonusEligible]).toEqual(
            spec.outcome === "floor" ? ["floor", true] : ["lost", false],
          );
      }
      open = end;
    }
    expect(rig.core.snapshot().lastRound).toBe(N);
    expect(kinds.instant + kinds.floor + kinds.crash).toBe(N);
    expect(Math.min(kinds.instant, kinds.floor, kinds.crash)).toBeGreaterThan(20);
    expect(checkedTicks).toBeGreaterThan(N * 50);
    expect(decisions).toBeGreaterThan(N * 8);
    // Betting never perturbs the scheduler: the same public event log as with no commands.
    expect(rig.core.digest).toBe(quiet.core.digest);
    expect(rig.core.eventTotal).toBe(quiet.core.eventTotal);
    expect(rig.book.failed).toBe(false);
    // Bounded retention: only the last rounds' bets are kept.
    expect(rig.book.stats().rounds).toBeLessThanOrEqual(65);
    expect(rig.book.round(1)).toBeNull();
    expect(rig.lag.stats().breaches).toBe(0);
  }, 300_000);
});
