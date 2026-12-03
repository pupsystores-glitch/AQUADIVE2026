// OD-18.10 (Decision 1): the scheduler core's planned drain. PLAY MONEY ONLY; offline only.
//
// Pure and deterministic: the core is driven tick by tick (scripts delivered at once, reveals
// answered at once), so every drain tick — in particular the exact transition between the last
// tick of a round and the opening tick of the next — can be tested exactly.
import { describe, expect, it } from "vitest";
import { REVEAL_RELEASE_TICKS, SchedulerCore, type CoreEffect } from "../../src/scheduler/core";
import { sealRoundScript } from "../../src/scheduler/sealed";
import {
  ADMISSION_DEADLINE_TICKS,
  BETTING_TICKS,
  CRASH_BANNER_TICKS,
} from "../../src/scheduler/timeline";
import { CHAIN_ID, SALT, hash, makeScript, type RoundSpec } from "./fixtures";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const crash = (diveTicks: number, crashAt: number): RoundSpec => ({
  outcome: "crash",
  diveTicks,
  crashAt,
});
// Short crash rounds, so the sweep below stays fast; round n's spec = SPECS[n − 1].
const SPECS: RoundSpec[] = [
  crash(37, 2.37),
  crash(12, 1.4),
  crash(25, 1.9),
  crash(8, 1.1),
  crash(40, 3),
];
/** Round n's opening and end tick (global), from the timeline alone. */
const OPEN: number[] = [];
const END: number[] = [];
{
  let open = ADMISSION_DEADLINE_TICKS;
  for (const s of SPECS) {
    OPEN.push(open);
    open += BETTING_TICKS + s.diveTicks + CRASH_BANNER_TICKS;
    END.push(open);
  }
}

class Drive {
  readonly core = new SchedulerCore({
    chain: { chainId: CHAIN_ID, chainLength: SPECS.length, fv: 1 },
    hash,
    eventCapacity: 65_536,
  });
  readonly effects: { tick: number; effect: CoreEffect }[] = [];
  /** Delivery withheld for these rounds (to test a late delivery after a drain). */
  readonly withhold = new Set<number>();
  readonly withheld: number[] = [];

  constructor() {
    this.#apply(this.core.start());
  }

  to(t: number): this {
    // One tick per call, so each effect is recorded at its own tick. After a halt the public tick
    // stays put; one advanceTo(t) then moves only the reveal frontier (core.ts).
    while (this.core.tick < t && this.core.state !== "halted") {
      this.#apply(this.core.advanceTo(this.core.tick + 1));
    }
    if (this.core.state === "halted") this.#apply(this.core.advanceTo(t));
    return this;
  }

  drain(): this {
    this.#apply(this.core.drain());
    return this;
  }

  deliverWithheld(): this {
    for (const n of this.withheld.splice(0)) {
      this.#apply(this.core.deliver(sealRoundScript(makeScript(n, SPECS[n - 1]!))));
    }
    return this;
  }

  events(): Any[] {
    return this.core.events(0) as Any[];
  }

  #apply(effects: readonly CoreEffect[]): void {
    for (const effect of effects) {
      this.effects.push({ tick: this.core.tick, effect });
      if (effect.type === "prepare") {
        const n = effect.roundNumber;
        if (this.withhold.has(n)) this.withheld.push(n);
        else this.#apply(this.core.deliver(sealRoundScript(makeScript(n, SPECS[n - 1]!))));
      } else if (effect.type === "reveal") {
        const n = effect.roundNumber;
        this.#apply(
          this.core.revealed({
            chainIndex: n,
            seed: n.toString(16).padStart(64, "0"),
            previousLink: CHAIN_ID,
            salt: SALT,
          }),
        );
      }
    }
  }
}

const types = (d: Drive) => d.events().map((e) => `${e.tick}:${e.type}:${e.round ?? "-"}`);
const opened = (d: Drive) =>
  d
    .events()
    .filter((e) => e.type === "round.betting")
    .map((e) => e.round as number);
const halted = (d: Drive) => d.events().find((e) => e.type === "scheduler.halted");

describe("scheduler core drain (OD-18.10): the exact round boundary", () => {
  it("timeline of the fixture: round 2 opens exactly on round 1's end tick (zero gap)", () => {
    const d = new Drive().to(END[1]! + 1);
    expect(types(d)).toContain(`${END[0]}:round.ended:1`);
    expect(types(d)).toContain(`${OPEN[1]}:round.betting:2`);
    expect(OPEN[1]).toBe(END[0]);
  });

  it("drain on the LAST tick of round 1 (E − 1): round 1 ends, round 2 never opens, no interruption", () => {
    const E = END[0]!;
    const d = new Drive()
      .to(E - 1)
      .drain()
      .to(E + REVEAL_RELEASE_TICKS + 5);
    const tail = types(d).filter((t) => Number(t.split(":")[0]) >= E - 1);
    expect(tail).toEqual([
      `${E - 1}:scheduler.halting:-`,
      `${E}:round.ended:1`,
      `${E}:scheduler.halted:-`,
    ]);
    expect(halted(d)).toMatchObject({ reason: "owner-drained", interruptedRound: null, tick: E });
    expect(d.events().find((e) => e.type === "scheduler.halting")).toMatchObject({
      reason: "owner-drained",
    });
    expect(opened(d)).toEqual([1]);
    expect(d.events().find((e) => e.type === "round.ended")).toMatchObject({
      round: 1,
      reveal: "deferred",
    });
    // Round 2 was admitted at S_1 + 240 (inside round 1's betting) and is withdrawn unopened.
    expect(d.core.discarded).toBe(1);
    expect(d.core.snapshot()).toMatchObject({
      state: "halted",
      tick: E,
      lastRound: 1,
      round: null,
      halted: { reason: "owner-drained", tick: E, interruptedRound: null },
    });
    // The reveal of round 1 is still requested at E and RELEASED at E + 60 after the halt.
    expect(d.effects.filter((x) => x.effect.type === "reveal")).toEqual([
      { tick: E, effect: { type: "reveal", roundNumber: 1 } },
    ]);
    expect(d.core.reveal(1)).toMatchObject({ status: "revealed" });
    expect(d.core.revealOutstanding).toBe(false);
    expect(d.core.reveal(2).status).toBe("unavailable");
    // Nothing was requested after the drain.
    expect(d.effects.filter((x) => x.effect.type === "prepare" && x.tick >= E - 1)).toEqual([]);
  });

  it("drain ON round 1's end tick (E, already processed): round 2 opened at E plays fully", () => {
    const E1 = END[0]!;
    const E2 = END[1]!;
    const d = new Drive()
      .to(E1)
      .drain()
      .to(E2 + REVEAL_RELEASE_TICKS + 5);
    expect(opened(d)).toEqual([1, 2]);
    expect(halted(d)).toMatchObject({ reason: "owner-drained", interruptedRound: null, tick: E2 });
    expect(
      d
        .events()
        .filter((e) => e.type === "round.ended")
        .map((e) => e.round),
    ).toEqual([1, 2]);
    expect(d.core.reveal(1).status).toBe("revealed");
    expect(d.core.reveal(2).status).toBe("revealed");
    expect(d.core.reveal(3).status).toBe("unavailable");
  });

  it("contrast: an owner STOP on E − 1 interrupts round 1 and cancels its reveal", () => {
    const E = END[0]!;
    const d = new Drive().to(E - 1);
    d.core.stop();
    expect(halted(d)).toMatchObject({ reason: "owner-stopped", interruptedRound: 1 });
    expect(d.core.reveal(1).status).toBe("unavailable");
  });

  it("sweep: drain at every tick around every boundary never interrupts and halts at the active round's end", () => {
    const ticks = new Set<number>();
    for (let t = 0; t <= END[3]!; t += 13) ticks.add(t);
    for (const b of [...OPEN, ...END, ...OPEN.map((o) => o + ADMISSION_DEADLINE_TICKS)]) {
      for (let k = -3; k <= 3; k++) if (b + k >= 0) ticks.add(b + k);
    }
    let checked = 0;
    for (const g of [...ticks].sort((a, b) => a - b)) {
      if (g > END[3]!) continue;
      const d = new Drive()
        .to(g)
        .drain()
        .to(END[4]! + REVEAL_RELEASE_TICKS + 5);
      // The round active at g: opened at or before g, not yet ended at g.
      const active = OPEN.findIndex((o, i) => o <= g && g < END[i]!);
      const h = halted(d);
      expect(h.reason, `g=${g}`).toBe("owner-drained");
      expect(h.interruptedRound, `g=${g}`).toBeNull();
      if (active < 0) {
        expect(h.tick, `g=${g}`).toBe(g); // nothing active: halts at once
        expect(opened(d).length, `g=${g}`).toBe(OPEN.filter((o) => o <= g).length);
      } else {
        expect(h.tick, `g=${g}`).toBe(END[active]);
        expect(opened(d), `g=${g}`).toEqual(Array.from({ length: active + 1 }, (_, i) => i + 1));
        // Every round that opened ended normally and was revealed after the halt.
        for (let n = 1; n <= active + 1; n++) {
          expect(d.core.reveal(n).status, `g=${g} n=${n}`).toBe("revealed");
        }
      }
      expect(d.events().filter((e) => e.type === "scheduler.halting").length).toBe(1);
      expect(d.events().filter((e) => e.type === "scheduler.halted").length).toBe(1);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(80);
  });
});

describe("scheduler core drain (OD-18.10): idempotence and states", () => {
  it("a second drain emits nothing and changes nothing (also after the halt)", () => {
    const E = END[0]!;
    const d = new Drive().to(E - 50).drain();
    const digest = d.core.digest;
    const n = d.core.eventTotal;
    d.drain().drain();
    expect([d.core.digest, d.core.eventTotal]).toEqual([digest, n]);
    d.to(E); // halted at E; its reveal pending until E + 60
    expect(d.core.revealOutstanding).toBe(true);
    const after = [d.core.digest, d.core.eventTotal];
    d.drain();
    // Unlike `stop`, a drain after the halt never cancels the pending reveal.
    expect([d.core.digest, d.core.eventTotal]).toEqual(after);
    expect(d.core.revealOutstanding).toBe(true);
    d.to(E + REVEAL_RELEASE_TICKS);
    expect(d.core.reveal(1).status).toBe("revealed");
  });

  it("drain while already halting for another reason is a no-op (no second halting event)", () => {
    const d = new Drive();
    d.withhold.add(2); // round 2's script never arrives → its admission deadline is missed
    d.to(OPEN[0]! + ADMISSION_DEADLINE_TICKS + 1);
    expect(d.core.state).toBe("halting");
    const n = d.core.eventTotal;
    d.drain();
    expect(d.core.eventTotal).toBe(n);
    d.to(END[0]! + 5);
    expect(halted(d)).toMatchObject({
      reason: "admission-deadline-missed",
      interruptedRound: null,
    });
  });

  it("drain before the first round opens halts at once; nothing ever opens", () => {
    const d = new Drive().to(100).drain().to(1000);
    expect(opened(d)).toEqual([]);
    expect(halted(d)).toMatchObject({ reason: "owner-drained", tick: 100, interruptedRound: null });
    expect(d.core.reveal(1).status).toBe("unavailable");
  });

  it("a script delivered after the drain is discarded unopened (no contract violation)", () => {
    const d = new Drive();
    d.withhold.add(2);
    d.to(OPEN[0]! + 10).drain(); // round 2 requested, not delivered yet
    d.deliverWithheld();
    expect(d.core.state).toBe("halting");
    expect(d.core.discarded).toBe(1);
    d.to(END[0]! + REVEAL_RELEASE_TICKS);
    expect(halted(d)).toMatchObject({ reason: "owner-drained", interruptedRound: null });
    expect(d.events().some((e) => e.type === "source.failed")).toBe(false);
  });

  it("drain before start is refused (invalid-state)", () => {
    const core = new SchedulerCore({
      chain: { chainId: CHAIN_ID, chainLength: 1, fv: 1 },
      hash,
    });
    expect(() => core.drain()).toThrow("invalid-state");
  });
});
