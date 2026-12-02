// P8-5 increment (OD-18.6): the spectator broadcaster against a scripted public source.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpectateBroadcaster, type SpectateSource } from "../../src/gateway/spectate/broadcaster";

const RID = "b".repeat(64);

/** A scripted source: `tick()` advances one step; snapshot/events read the current step. */
class FakeSource implements SpectateSource {
  events_: Record<string, unknown>[] = [];
  cursor = 0;
  tickNo = 0;
  phase: "betting" | "diving" | "crashed" = "betting";
  multiplier: number | null = null;
  crashAt: number | null = null;
  snapshotCalls = 0;
  failNext: "snapshot" | "events" | null = null;
  leak = false;

  emit(type: string, fields: Record<string, unknown> = {}) {
    this.events_.push({
      seq: this.events_.length + 1,
      tick: this.tickNo,
      type,
      round: 1,
      ...fields,
    });
  }

  async snapshot() {
    this.snapshotCalls += 1;
    if (this.failNext === "snapshot") throw new Error("gone");
    return {
      snapshot: {
        schema: "aquadive.scheduler.snapshot",
        version: 1,
        state: "running",
        tick: this.tickNo,
        lastSeq: this.events_.length,
        lastRound: 1,
        round: {
          number: 1,
          roundId: RID,
          chainIndex: 1,
          openedAtTick: 0,
          bettingClosesAtTick: 300,
          phase: this.phase,
          phaseStartTick: this.phase === "betting" ? 0 : 300,
          phaseEndsAtTick: this.phase === "diving" ? null : this.phase === "betting" ? 300 : 999,
          multiplier: this.multiplier,
          crashAt: this.leak ? 9.99 : this.crashAt,
          jackpot: null,
          chests: null,
          boosts: 0,
          reveal: null,
        },
        halting: null,
        halted: null,
      },
    };
  }

  async events(limit = 256) {
    if (this.failNext === "events") throw new Error("gone");
    const out = this.events_.slice(this.cursor, this.cursor + limit);
    this.cursor += out.length;
    return { events: out, more: this.cursor < this.events_.length };
  }
}

const collect = (b: SpectateBroadcaster) => {
  const frames: string[] = [];
  const off = b.subscribe((f) => frames.push(f));
  return { frames, off, parsed: () => frames.map((f) => JSON.parse(f)) };
};

afterEach(() => vi.useRealTimers());

describe("SpectateBroadcaster", () => {
  it("sends every subscriber the same bytes, events up to the snapshot's sequence", async () => {
    const src = new FakeSource();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000 });
    const a = collect(b);
    const c = collect(b);
    src.emit("round.betting", { roundId: RID, closesAtTick: 300 });
    b.start();
    await b.poll();
    src.tickNo = 300;
    src.phase = "diving";
    src.multiplier = 1;
    src.emit("round.dive");
    await b.poll();
    b.stop();
    expect(a.frames).toEqual(c.frames);
    const [f1, f2] = a.parsed();
    expect(f1.events.map((e: { type: string }) => e.type)).toEqual(["round.betting"]);
    expect(f2.events.map((e: { type: string }) => e.type)).toEqual(["round.dive"]);
    expect(f2.state).toMatchObject({ lastSeq: 2, round: { phase: "diving", multiplier: 1 } });
  });

  it("holds events read past the snapshot for the next frame (no duplicate, no loss)", async () => {
    const src = new FakeSource();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000 });
    const a = collect(b);
    b.start();
    await b.poll(); // empty
    // The snapshot sees 1 event, but by the time events are read a second one exists.
    src.emit("round.betting", { roundId: RID, closesAtTick: 300 });
    const original = src.snapshot.bind(src);
    src.snapshot = async () => {
      const s = await original();
      src.emit("round.admitted", { roundId: RID, chainIndex: 2 });
      return s;
    };
    await b.poll();
    src.snapshot = original;
    await b.poll();
    b.stop();
    const seqs = a.parsed().map((f) => f.events.map((e: { seq: number }) => e.seq));
    expect(seqs).toEqual([[], [1], [2]]);
    for (const f of a.parsed()) {
      for (const e of f.events) expect(e.seq).toBeLessThanOrEqual(f.state.lastSeq);
    }
  });

  it("a late subscriber first gets the latest state as a join frame", async () => {
    const src = new FakeSource();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000 });
    src.phase = "diving";
    src.multiplier = 1.25;
    b.start();
    await b.poll(); // joins the poll start() began
    const late = collect(b);
    expect(late.parsed()).toHaveLength(1);
    expect(late.parsed()[0]).toMatchObject({
      join: true,
      events: [],
      state: { round: { phase: "diving", multiplier: 1.25 } },
    });
    late.off();
    await b.poll();
    expect(late.frames).toHaveLength(1);
    b.stop();
  });

  it("broadcasts at a fixed cadence whatever the round does; polls never overlap", async () => {
    vi.useFakeTimers();
    const src = new FakeSource();
    const b = new SpectateBroadcaster(src, { intervalMs: 100 });
    const a = collect(b);
    b.start();
    await vi.advanceTimersByTimeAsync(1000);
    src.phase = "diving";
    src.multiplier = 1.5;
    await vi.advanceTimersByTimeAsync(1000);
    src.phase = "crashed";
    src.crashAt = 1.6;
    src.multiplier = 1.6;
    src.emit("round.crashed", { crashAt: 1.6, endsAtTick: 999 });
    await vi.advanceTimersByTimeAsync(1000);
    b.stop();
    // 1 immediate + 30 timer polls; one frame each, the crash adds none.
    expect(a.frames).toHaveLength(31);
    expect(src.snapshotCalls).toBe(31);
  });

  it("fails closed on a source error: one failure, nothing more sent", async () => {
    const src = new FakeSource();
    const onFailure = vi.fn();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000, onFailure });
    const a = collect(b);
    b.start();
    await b.poll();
    src.failNext = "events";
    src.emit("round.dive");
    await b.poll();
    src.failNext = null;
    await b.poll();
    expect(b.state).toBe("failed");
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith("source-failed");
    expect(a.frames).toHaveLength(1);
    // A failed broadcaster sends no join frame either.
    expect(collect(b).frames).toHaveLength(0);
  });

  it("fails closed when the source discloses an outcome early (defence in depth)", async () => {
    const src = new FakeSource();
    const onFailure = vi.fn();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000, onFailure });
    const a = collect(b);
    src.phase = "diving";
    src.multiplier = 1.1;
    src.leak = true;
    b.start();
    await b.poll();
    expect(onFailure).toHaveBeenCalledWith("undisclosed-outcome");
    expect(a.frames).toHaveLength(0);
  });

  it("fails closed on an event sequence gap", async () => {
    const src = new FakeSource();
    const onFailure = vi.fn();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000, onFailure });
    src.emit("round.dive");
    src.events_[0]!.seq = 2;
    b.start();
    await b.poll();
    expect(onFailure).toHaveBeenCalledWith("event-sequence");
  });

  it("a throwing listener is dropped; the others still receive", async () => {
    const src = new FakeSource();
    const b = new SpectateBroadcaster(src, { intervalMs: 1000 });
    b.subscribe(() => {
      throw new Error("broken");
    });
    const a = collect(b);
    b.start();
    await b.poll();
    await b.poll();
    expect(b.subscribers).toBe(1);
    expect(a.frames.length).toBeGreaterThanOrEqual(2);
    b.stop();
  });
});
