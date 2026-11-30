// Source-level host/clock integration. The fixture supplies independent public-vector scripts and
// checked chain links at the core's delivery boundary. No worker, manifest or real-time sleeps.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { AuthorityHost } from "../../src/authority/host";
import {
  encodeCommand,
  FrameDecoder,
  MAX_REPLY_BYTES,
  parseReply,
  type AuthorityCommand,
} from "../../src/authority/protocol";
import { FAIRNESS_DEV_VECTORS_V1 as vectors } from "../../src/fairness";
import { buildRoundScript } from "../../src/round/round-script";
import { ticksElapsed, type MonotonicClock } from "../../src/scheduler/clock";
import { SchedulerCore, type CoreEffect } from "../../src/scheduler/core";
import { sealRoundScript } from "../../src/scheduler/sealed";
import { hash } from "../scheduler/fixtures";

const createScheduler = vi.hoisted(() => {
  // The host binds these at module load. Each replay turn and monotonic poll is under test control.
  vi.useFakeTimers({ toFake: ["setImmediate", "setTimeout", "clearTimeout", "hrtime"] });
  return vi.fn();
});
vi.mock("../../src/scheduler/source", () => ({
  PrepWorkerRoundSource: { start: async () => ({}) },
}));
vi.mock("../../src/scheduler/scheduler", () => ({
  GlobalRoundScheduler: { create: createScheduler },
}));
afterEach(() => vi.clearAllTimers());
afterAll(() => vi.useRealTimers());

const { referenceRound } = createRequire(import.meta.url)("../independent/reference-round.mjs");
const links = vectors.linksHex.map((hex) => Buffer.from(hex, "hex"));
const pins = {
  A: "0218d4a2d6fb756bf6ed6083961e8d889b0cefa3f7f1fa0810f212c50180dc38",
  B: "816b34082f68ba57bdd5c4440961c1b9b7a996e00d1b718e2978f9c4d9d6305d",
};

async function startHost(
  saltName: keyof typeof pins,
  mode: "replay" | "monotonic",
  stallReveal = false,
) {
  const chain = { chainId: vectors.linksHex[0], chainLength: vectors.chainLength, fv: vectors.fv };
  const salt = saltName === "A" ? vectors.saltAHex : vectors.saltBHex;
  const scripts = links.slice(1).map((_, i) => {
    const chainIndex = i + 1;
    const { record } = referenceRound(links, chainIndex, Buffer.from(salt, "hex"));
    return buildRoundScript(
      hash,
      { chainId: chain.chainId, chainIndex, salt },
      {
        ...record,
        chainIndex,
        fv: chain.fv,
        profile: "aquadive-offline-round-runner",
        profileVersion: 1,
      },
    );
  });
  let finishPreparation!: () => void;
  const thirdRound = new Promise<void>((resolve) => {
    finishPreparation = resolve;
  });
  let firstRelease: number | undefined;
  let polls = 0;
  const close = vi.fn(async () => {});
  const effects: CoreEffect[] = [];
  let core: SchedulerCore;

  function dispatch(batch: readonly CoreEffect[]) {
    effects.push(...batch);
    for (const e of batch) {
      if (e.type === "prepare") {
        const ready = e.roundNumber === 3 ? thirdRound : Promise.resolve();
        void ready.then(() => core.deliver(sealRoundScript(scripts[e.roundNumber - 1]!)));
      } else if (e.type === "reveal" && !stallReveal) {
        const n = e.roundNumber;
        const seed = vectors.linksHex[n]!;
        const previousLink = createHash("sha256").update(links[n]!).digest("hex");
        expect(previousLink).toBe(vectors.linksHex[n - 1]);
        void Promise.resolve().then(() =>
          core.revealed({ chainIndex: n, seed, previousLink, salt }),
        );
      }
    }
    return batch;
  }

  createScheduler.mockImplementationOnce(({ clock }: { clock: MonotonicClock }) => {
    const epoch = clock.nowNs();
    class FixtureScheduler extends SchedulerCore {
      close() {
        return close();
      }
      override start() {
        return dispatch(super.start());
      }
      get releasePending() {
        return this.revealOutstanding;
      }
      poll() {
        polls++;
        dispatch(this.advanceTo(ticksElapsed(epoch, clock.nowNs())));
        if (firstRelease === undefined && this.reveal(1).record !== null) firstRelease = this.tick;
      }
    }
    core = new FixtureScheduler({ chain, hash });
    return core;
  });
  let receive!: (frame: Uint8Array) => void;
  const frames: Uint8Array[] = [];
  const host = new AuthorityHost(
    {
      write(frame) {
        frames.push(frame);
        receive(frame);
      },
      pending: () => 0,
      end() {},
    },
    vi.fn(),
  );
  const decoder = new FrameDecoder(MAX_REPLY_BYTES);
  async function request(command: AuthorityCommand) {
    const frame = await new Promise<Uint8Array>((resolve) => {
      receive = resolve;
      host.receive(encodeCommand(command));
    });
    const reply = parseReply(decoder.push(frame)[0]!, command.op);
    if (reply.type !== "result" || reply.re !== command.id)
      throw new Error("unexpected host reply");
    return reply.result;
  }
  await request({
    id: 1,
    op: "start",
    mode: "test",
    chain: "public-test-vectors",
    clock: mode,
    chainLength: null,
    vectorSalt: saltName,
    eventCapacity: null,
  });
  return {
    core: core!,
    effects,
    frames,
    finishPreparation,
    request,
    firstRelease: () => firstRelease,
    polls: () => polls,
    close,
  };
}

async function turn() {
  // Run only the queued immediate. Let the host poll and the fixture settle its deliveries
  // in microtasks before advancing the next immediate.
  vi.advanceTimersToNextTimer();
  await Promise.resolve();
}

it.each(["A", "B"] as const)(
  "vector %s releases at the same command turn with short or long preparation",
  async (salt) => {
    let delayedReplies: Buffer | undefined;
    for (const delayed of [true, false]) {
      const h = await startHost(salt, "replay");
      for (let i = 0; i < 10 && !h.core.revealOutstanding; i++) await turn();
      const ended = h.core.events().find((e) => e.type === "round.ended" && e.round === 1)!;
      expect(h.core.tick).toBe(ended.tick);
      expect(h.effects.slice(-2)).toEqual([
        { type: "reveal", roundNumber: 1 },
        { type: "prepare", roundNumber: 3 },
      ]);
      expect(h.core.revealResidency()).toBe("held");
      expect(h.core.residency().next).toBe("requested");
      expect(await h.request({ id: 2, op: "reveal", round: 1 })).toEqual({
        round: 1,
        status: "pending",
        record: null,
      });
      if (!delayed) {
        h.finishPreparation();
        await Promise.resolve();
      }
      expect(h.core.residency().next).toBe(delayed ? "requested" : "held");

      // Count one host macrotask from the held record; inspect the first opportunity to serve IPC.
      await turn();
      const { snapshot } = await h.request({ id: 3, op: "snapshot" });
      expect(snapshot).toMatchObject({
        tick: ended.tick + 60,
        round: {
          number: 2,
          phase: "betting",
          multiplier: null,
          crashAt: null,
          jackpot: null,
          chests: null,
        },
      });
      expect(h.firstRelease()).toBe(ended.tick + 60); // sampled after every replay poll
      expect(await h.request({ id: 4, op: "reveal", round: 1 })).toEqual({
        round: 1,
        status: "revealed",
        record: {
          schema: "aquadive.authority.reveal",
          version: 1,
          fv: vectors.fv,
          chainId: vectors.linksHex[0],
          chainLength: vectors.chainLength,
          round: 1,
          chainIndex: 1,
          seed: vectors.linksHex[1],
          previousLink: vectors.linksHex[0],
          salt: salt === "A" ? vectors.saltAHex : vectors.saltBHex,
        },
      });
      for (const n of [2, 3]) {
        expect(await h.request({ id: n + 3, op: "reveal", round: n })).toEqual({
          round: n,
          status: "not-ended",
          record: null,
        });
      }
      const publicEvents = await h.request({ id: 7, op: "events", after: 0, limit: 256 });
      expect(publicEvents.events).toEqual(h.core.events());
      expect(
        h.core
          .events()
          .filter((e) => e.round !== null && e.round >= 2)
          .map((e) => e.type),
      ).toEqual(["round.admitted", "round.betting"]);
      const replies = Buffer.concat(h.frames);
      for (const seed of links.slice(2)) {
        for (const form of [
          seed,
          seed.toString("hex"),
          seed.toString("hex").toUpperCase(),
          seed.toString("base64"),
          seed.toString("base64url"),
        ]) {
          expect(replies.includes(form)).toBe(false);
        }
      }
      if (delayed) {
        delayedReplies = replies;
        for (let i = 0; i < 8; i++) await turn();
        expect(h.core.tick).toBe(ended.tick + 60);
        expect(h.core.residency().next).toBe("requested");
        h.finishPreparation();
      } else {
        expect(replies).toEqual(delayedReplies);
      }
      for (let i = 0; i < 100 && (h.core.state !== "halted" || h.core.revealOutstanding); i++)
        await turn();
      expect(h.core.snapshot().halted?.reason).toBe("chain-exhausted");
      expect(h.core.reveal(8).status).toBe("revealed");
      expect((await h.request({ id: 8, op: "snapshot" })).digest).toBe(pins[salt]);
    }
  },
);

it("monotonic polling releases a held record at E + 60 with preparation outstanding", async () => {
  const h = await startHost("A", "monotonic");
  let elapsed = 0;
  let id = 1;
  async function atTick(tick: number) {
    const ms = Math.ceil((tick * 1000) / 60);
    vi.advanceTimersByTime(ms - elapsed);
    elapsed = ms;
    // Drive the clock to this exact tick independently of the lookup, even between timer polls.
    await h.request({ id: ++id, op: "snapshot" });
    const before = h.polls();
    const reply = await h.request({ id: ++id, op: "reveal", round: 1 });
    expect(h.polls()).toBe(before);
    expect(h.core.tick).toBe(tick);
    return reply;
  }
  await atTick(240); // opening requests round 2
  const end = 240 + 565 + 144; // vector A round 1's crash tick and banner
  expect((await atTick(end)).status).toBe("pending");
  expect(h.core.revealResidency()).toBe("held");
  expect(await atTick(end + 59)).toEqual({ round: 1, status: "pending", record: null });
  expect(await atTick(end + 60)).toMatchObject({
    status: "revealed",
    record: { seed: vectors.linksHex[1] },
  });
  expect(h.core.residency().next).toBe("requested");
  await h.request({ id: ++id, op: "stop" });
});

it("monotonic lookups leave unprocessed end and release ticks to the timer", async () => {
  const h = await startHost("A", "monotonic");
  const epoch = process.hrtime.bigint();
  let id = 1;
  async function repeatedLookup(status: string) {
    const polls = h.polls();
    const effects = [...h.effects];
    const snapshot = h.core.snapshot();
    const digest = h.core.digest;
    const now = process.hrtime.bigint();
    const first = await h.request({ id: ++id, op: "reveal", round: 1 });
    expect(first.status).toBe(status);
    if (status === "revealed") expect(first.record).toMatchObject({ seed: vectors.linksHex[1] });
    else expect(first.record).toBeNull();
    expect(await h.request({ id: ++id, op: "reveal", round: 1 })).toEqual(first);
    expect(h.polls()).toBe(polls);
    expect(h.effects).toEqual(effects);
    expect(h.core.snapshot()).toEqual(snapshot);
    expect(h.core.digest).toBe(digest);
    expect(process.hrtime.bigint()).toBe(now);
  }

  // Deliver round 2 before its admission deadline. Vector A ends at tick 949.
  vi.advanceTimersByTime(4000);
  await Promise.resolve();
  const end = 240 + 565 + 144;
  const endMs = Math.ceil((end * 1000) / 60);
  vi.advanceTimersByTime(endMs - 4000);
  expect(h.core.tick).toBe(end - 1);
  await repeatedLookup("not-ended");

  const beforeEnd = h.effects.length;
  vi.advanceTimersToNextTimer();
  await Promise.resolve();
  expect(h.core.tick).toBe(end);
  expect(h.effects.slice(beforeEnd)).toEqual([
    { type: "reveal", roundNumber: 1 },
    { type: "prepare", roundNumber: 3 },
  ]);
  expect(h.core.revealResidency()).toBe("held");
  await repeatedLookup("pending");

  // E+60 falls one second after E, in the same gap between four-millisecond timer polls.
  const releaseMs = endMs + 1000;
  const elapsedMs = Number((process.hrtime.bigint() - epoch) / 1_000_000n);
  vi.advanceTimersByTime(releaseMs - elapsedMs);
  expect(h.core.tick).toBe(end + 59);
  expect(h.core.residency().next).toBe("requested");
  await repeatedLookup("pending");
  vi.advanceTimersToNextTimer();
  expect(h.firstRelease()).toBe(end + 60);
  await repeatedLookup("revealed");
  expect(h.core.residency().next).toBe("requested");
  await h.request({ id: ++id, op: "stop" });
});

it.each(["A", "B"] as const)(
  "every lookup frame with vector %s hides seeds until its own release tick",
  async (salt) => {
    const h = await startHost(salt, "replay");
    h.finishPreparation();
    let id = 1;
    const released = new Set<number>();
    for (let i = 0; i < 128; i++) {
      await turn();
      const ends = h.core.events().filter((e) => e.type === "round.ended");
      // The terminal snapshot tick stays at the halt while the final release frontier advances.
      const finalReleased = h.core.state === "halted" && !h.core.revealOutstanding;
      for (let n = 1; n <= links.length - 1; n++) {
        const ended = ends.find((e) => e.round === n);
        const due = ended !== undefined && (h.core.tick >= ended.tick + 60 || finalReleased);
        const result = await h.request({ id: ++id, op: "reveal", round: n });
        expect(result.status === "revealed").toBe(due);
        if (due) {
          expect(result.record).toMatchObject({ round: n, seed: vectors.linksHex[n] });
          released.add(n);
        } else expect(result.record).toBeNull();
        const frame = Buffer.from(h.frames.at(-1)!);
        for (let j = 1; j < links.length; j++) {
          if (due && (j === n || j === n - 1)) continue;
          for (const form of [
            links[j],
            links[j].toString("hex"),
            links[j].toString("hex").toUpperCase(),
            links[j].toString("base64"),
            links[j].toString("base64url"),
          ]) {
            expect(frame.includes(form)).toBe(false);
          }
        }
      }
      if (finalReleased) break;
    }
    expect([...released]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  },
);

it("a stalled replay reveal consumes one real-time wait before missing its tick deadline", async () => {
  const h = await startHost("A", "replay", true);
  h.finishPreparation();
  for (let i = 0; i < 20 && !h.core.revealOutstanding; i++) await turn();
  expect(h.core.revealResidency()).toBe("requested");
  await turn();
  vi.advanceTimersByTime(30_001);
  for (let i = 0; i < 65 && h.core.revealOutstanding; i++) await turn();
  expect(h.core.reveal(1)).toEqual({ round: 1, status: "unavailable", record: null });
  expect(h.core.snapshot().halting?.reason).toBe("reveal-deadline-missed");
});

it("shutdown cancels a held reveal and closes the scheduler", async () => {
  const h = await startHost("A", "replay");
  for (let i = 0; i < 20 && !h.core.revealOutstanding; i++) await turn();
  expect(h.core.revealResidency()).toBe("held");
  expect(await h.request({ id: 2, op: "shutdown" })).toEqual({ state: "closed" });
  expect(h.close).toHaveBeenCalledTimes(1);
  expect(h.core.revealOutstanding).toBe(false);
  expect(h.core.reveal(1)).toEqual({ round: 1, status: "unavailable", record: null });
});
