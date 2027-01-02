// P8-6: the protocol v1 client — address, handshake, what it sends, sequence, recovery, silence,
// prohibited messages, backoff and replaced sockets.
import { beforeAll, describe, expect, it } from "vitest";
import { decodeClientFrame, type PublicSnapshotV1 } from "@/protocol";
import { CLOSE_PROTOCOL, CLOSE_STALE } from "./spectate-connection";
import { playEngineRound } from "./test/engine-rounds";
import { messagesBetween, script, serverMs, ServerPeer, type Script } from "./test/v1-rounds";
import {
  ANSWER_MS,
  isLoopbackV1Url,
  PROBE_MS,
  V1Connection,
  type V1Consumer,
} from "./v1-connection";

const URL = "ws://127.0.0.1:8791/ws";
const ROUND = "d".repeat(64);
let world: Script;
beforeAll(() => {
  world = script([playEngineRound(2.25, 3)]);
});

function harness(random = () => 1) {
  const peers: ServerPeer[] = [];
  const timers: { fn: () => void; at: number; ms: number; live: boolean }[] = [];
  const log: string[] = [];
  const state = {
    now: 0,
    tick: 420,
    script: world,
    due: null as number | null,
    refuse: null as string | null,
    refuseSnapshot: null as string | null,
    history: [] as (number | undefined)[],
  };
  let id = 0;
  const consumer: V1Consumer = {
    message: (m) => {
      if (state.refuse === null) log.push(m.t);
      return state.refuse;
    },
    snapshot: (s: PublicSnapshotV1 | null, _at, info) => {
      state.history.push(info.recentResults?.length);
      log.push(
        `snapshot:${s?.phase ?? "none"}:${info.fresh ? "fresh" : info.contiguous ? "whole" : "gap"}`,
      );
      return state.refuseSnapshot;
    },
    dueAt: () => state.due,
  };
  const conn = new V1Connection({
    url: URL,
    consumer,
    createSocket: (u) => {
      const p = new ServerPeer(u, () => ({ tick: state.tick, script: state.script }));
      peers.push(p);
      return p;
    },
    now: () => state.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, at: state.now + ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => void ((h as { live: boolean }).live = false),
    random,
    newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
  });
  const live = () => timers.filter((t) => t.live);
  /** Runs the one armed timer. */
  const fire = () => {
    expect(live()).toHaveLength(1);
    const t = live()[0]!;
    t.live = false;
    state.now = t.at;
    t.fn();
    return t.ms;
  };
  const last = () => peers[peers.length - 1]!;
  const connect = () => {
    conn.start();
    last().open();
    expect(conn.status).toBe("live");
    return last();
  };
  const sync = (tick: number) => ({
    v: 1 as const,
    t: "round.sync" as const,
    p: { roundId: ROUND, tick, multiplier: "1.5" },
  });
  const sent = (p = last()) => p.received.map((m) => m.t);
  return { conn, peers, log, state, live, fire, last, connect, sync, sent };
}

describe("address and handshake", () => {
  it("accepts ws://127.0.0.1:<port>/ws and nothing else", () => {
    expect(isLoopbackV1Url(URL)).toBe(true);
    for (const bad of [
      "ws://localhost:8791/ws",
      "ws://[::1]:8791/ws",
      "ws://192.168.1.20:8791/ws",
      "ws://0.0.0.0:8791/ws",
      "wss://127.0.0.1:8791/ws",
      "ws://127.0.0.1/ws",
      "ws://127.0.0.1:99999/ws",
      "ws://127.0.0.1:8791/ws?x=1",
      "ws://127.0.0.1:8791/ws/",
      "ws://127.0.0.1:8791/dev/spectate/ws",
      "ws://user@127.0.0.1:8791/ws",
      "ws://127.0.0.1.evil.example:8791/ws",
      "http://127.0.0.1:8791/ws",
      ` ${URL}`,
      `${URL}\n`,
    ]) {
      expect(isLoopbackV1Url(bad), bad).toBe(false);
      const consumer = {} as V1Consumer;
      expect(() => new V1Connection({ url: bad, consumer })).toThrow(/loopback/);
    }
  });

  it("says hello, takes the welcome's snapshot, then the stream", () => {
    const h = harness();
    h.conn.start();
    expect(h.conn.status).toBe("connecting");
    expect(h.sent()).toEqual([]);
    h.last().open();
    h.last().push(h.sync(126));
    h.last().push(h.sync(132));
    expect(h.sent()).toEqual(["hello"]);
    expect(h.last().received[0]!.p).toMatchObject({ protocol: { min: 1, max: 1 } });
    expect(h.log).toEqual(["snapshot:diving:fresh", "round.sync", "round.sync"]);
    expect(h.conn.status).toBe("live");
  });

  it("gives up without a welcome, or if the first frame is not the answer to its hello", () => {
    const silent = harness();
    silent.conn.start();
    silent.last().auto = false;
    silent.last().open();
    expect(silent.fire()).toBe(ANSWER_MS);
    expect(silent.last().closed?.code).toBe(CLOSE_STALE);
    for (const first of ["sync", "other-re", "seq"] as const) {
      const h = harness();
      h.conn.start();
      h.last().auto = false;
      h.last().open();
      const p = h.last();
      if (first === "sync") p.push(h.sync(1));
      if (first === "other-re") p.welcome("00000000-0000-4000-8000-00000000ffff");
      if (first === "seq") {
        p.seq = 1;
        p.welcome(p.received[0]!.id);
      }
      expect(p.closed?.code, first).toBe(CLOSE_PROTOCOL);
      expect(h.log).toEqual([]);
    }
  });
});

describe("what it sends", () => {
  it("only hello and sync.request, valid frames, through every recovery", () => {
    const h = harness();
    for (let round = 0; round < 4; round++) {
      if (round === 0) h.conn.start();
      h.last().open();
      h.last().seq += 1;
      h.last().push(h.sync(126)); // gap
      h.state.due = h.state.now + 10;
      h.last().push(h.sync(132));
      h.fire(); // silence
      h.last().seq += 1;
      h.last().push(h.sync(138)); // third recovery: replaced
      expect(h.last().closed).not.toBeNull();
      h.fire();
    }
    const all = h.peers.flatMap((p) => p.received);
    expect(new Set(all.map((m) => m.t))).toEqual(new Set(["hello", "sync.request"]));
    for (const m of all) expect(decodeClientFrame(JSON.stringify(m)).ok).toBe(true);
    expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
  });
});

describe("sequence gaps and duplicates", () => {
  it("a gap: nothing more is applied, one sync.request, then on from the snapshot", () => {
    const h = harness();
    const p = h.connect();
    p.auto = false;
    p.seq += 1;
    p.push(h.sync(126));
    p.push(h.sync(132));
    p.seq += 1;
    p.push(h.sync(138)); // a second gap while waiting asks no second time
    expect(h.sent()).toEqual(["hello", "sync.request"]);
    expect(h.log).toEqual(["snapshot:diving:fresh"]);
    p.answerSync(p.received[1]!.id);
    p.push(h.sync(144));
    expect(h.log).toEqual(["snapshot:diving:fresh", "snapshot:diving:gap", "round.sync"]);
    expect(h.conn.counters).toMatchObject({ sequenceErrors: 2, resyncs: 1, refused: 0 });
  });

  it("a duplicate or a message that does not fit is recovered the same way", () => {
    const h = harness();
    const p = h.connect();
    const text = p.encode(h.sync(126));
    p.deliver(text);
    p.deliver(text);
    expect(h.log).toEqual(["snapshot:diving:fresh", "round.sync", "snapshot:diving:gap"]);
    h.state.refuse = "phase-order";
    p.push(h.sync(132));
    expect(h.log.at(-1)).toBe("snapshot:diving:gap");
    expect(h.conn.counters.lastRefusal).toBe("phase-order");
    expect(p.closed).toBeNull();
  });

  it("replaces the connection: no answer, an old snapshot, a foreign one, a third recovery", () => {
    const waiting = () => {
      const h = harness();
      const p = h.connect();
      p.auto = false;
      p.seq += 1;
      p.push(h.sync(126));
      return { h, p, id: p.received[1]!.id };
    };
    const a = waiting();
    expect(a.h.fire()).toBe(ANSWER_MS);
    expect(a.p.closed).toEqual({ code: CLOSE_STALE, reason: "no-sync-answer" });
    const b = waiting();
    b.h.state.refuseSnapshot = "stale-snapshot";
    b.p.answerSync(b.id);
    expect(b.p.closed).toEqual({ code: CLOSE_PROTOCOL, reason: "stale-snapshot" });
    const c = waiting();
    c.p.answerSync("00000000-0000-4000-8000-00000000ffff");
    expect(c.p.closed?.reason).toBe("unasked-snapshot");
    const d = waiting();
    d.p.seq -= 2;
    d.p.answerSync(d.id);
    expect(d.p.closed?.reason).toBe("stale-snapshot");
    const e = harness();
    const p = e.connect();
    for (let i = 0; i < 3; i++) {
      expect(p.closed).toBeNull();
      p.seq += 1;
      p.push(e.sync(126 + i));
    }
    expect(p.closed?.reason).toBe("repeated-resync");
    expect(e.conn.counters.resyncs).toBe(2);
  });

  it("recoveries far apart do not add up", () => {
    const h = harness();
    const p = h.connect();
    for (let i = 0; i < 6; i++) {
      h.state.now += 6000;
      p.seq += 1;
      p.push(h.sync(126 + i));
    }
    expect(p.closed).toBeNull();
  });
});

describe("completed rounds (P8-6 FIX1)", () => {
  it("passes on the list of a welcome and of a sync.snapshot; absent stays absent", () => {
    const h = harness();
    h.state.script = script([playEngineRound(1.2, 3), playEngineRound(2.25, 4)]);
    h.state.tick = h.state.script.rounds[1]!.openedAt + 60;
    const p = h.connect();
    p.seq += 1;
    p.push(h.sync(1));
    p.history = false;
    p.seq += 1;
    p.push(h.sync(2));
    expect(h.state.history).toEqual([1, 1, undefined]);
  });

  it("messages missed and no live round to ask for: a new welcome brings the list", () => {
    const h = harness();
    const p = h.connect();
    h.state.tick = 1e9;
    p.seq += 1;
    p.push(h.sync(126));
    expect(p.closed).toEqual({ code: CLOSE_PROTOCOL, reason: "history-unknown" });
    expect(h.log).toEqual(["snapshot:diving:fresh"]);
    h.fire();
    h.last().open();
    expect(h.log.at(-1)).toBe("snapshot:none:fresh");
    expect(h.state.history).toEqual([0, 1]);
    // From there on it only asks now and then, on the same connection.
    for (let i = 0; i < 3; i++) expect(h.fire()).toBe(PROBE_MS);
    expect(h.peers).toHaveLength(2);
  });
});

describe("silence", () => {
  it("waits as long as the phase allows, asks once, then replaces the connection", () => {
    const h = harness();
    h.state.due = 7000;
    const p = h.connect();
    p.auto = false;
    expect(h.fire()).toBe(7000);
    expect(h.sent()).toEqual(["hello", "sync.request"]);
    expect(h.fire()).toBe(ANSWER_MS);
    expect(p.closed?.code).toBe(CLOSE_STALE);
    expect(h.conn.status).toBe("reconnecting");
  });

  it("messages that come after all are applied; the answer is then no gap", () => {
    const h = harness();
    h.state.due = 1000;
    const p = h.connect();
    p.auto = false;
    h.fire();
    p.push(h.sync(126));
    p.answerSync(p.received[1]!.id);
    expect(h.log).toEqual(["snapshot:diving:fresh", "round.sync", "snapshot:diving:whole"]);
  });

  it("without a live round it asks now and then; server-busy means the server is there", () => {
    const h = harness();
    h.state.tick = 1e9;
    const p = h.connect();
    for (let i = 0; i < 5; i++) expect(h.fire()).toBe(PROBE_MS);
    expect(h.log).toEqual(["snapshot:none:fresh", ...Array(5).fill("snapshot:none:whole")]);
    expect(p.closed).toBeNull();
    p.auto = false;
    h.fire();
    h.fire();
    expect(p.closed?.code).toBe(CLOSE_STALE);
  });
});

describe("refused frames", () => {
  const env = (t: string, p: object, extra: object = {}) =>
    JSON.stringify({ v: 1, t, seq: 2, ts: serverMs(0), ...extra, p });
  const re = { re: "00000000-0000-4000-8000-000000000001" };
  const player = { currency: "AQC", balanceMinor: "1", ledgerSeq: "1", pendingRequestIds: [] };
  for (const [label, frame, reason] of [
    ["broken JSON", '{"v":1', "malformed"],
    ["a binary frame", new Uint8Array([123, 125]), "not-text"],
    ["a payload outside the schema", env("round.sync", { roundId: ROUND, tick: -1 }), "malformed"],
    ["another version", env("round.sync", {}).replace('"v":1', '"v":2'), "protocol-unsupported"],
    ["65 KiB", " ".repeat(65 * 1024), "frame-too-large"],
    ["__proto__", env("round.sync", {}).replace('"p":{', '"p":{"__proto__":{}'), "malformed"],
    [
      "a balance",
      env("wallet.balance", { balanceMinor: "1", currency: "AQC", ledgerSeq: "1" }),
      "prohibited-message",
    ],
    [
      "a lost bet",
      env("bet.lost", { betId: re.re, roundId: ROUND, slot: 0 }),
      "prohibited-message",
    ],
    ["the bet feed", env("feed.bets", { roundId: ROUND, entries: [] }), "prohibited-message"],
    ["an account", env("auth.ok", { playerId: re.re }, re), "prohibited-message"],
    ["a pick", env("bonus.pickAccepted", { roundId: ROUND, chestId: 1 }, re), "prohibited-message"],
    ["an unknown wallet message", env("wallet.bonus", {}), "prohibited-message"],
    ["an unasked error", env("error", { code: "internal", retryable: false }), "error-internal"],
    ["a pong", env("pong", { clientTs: 1, serverTimeMs: "1" }, re), "unexpected-message"],
  ] as const) {
    it(`${label}: the connection is closed and nothing is applied`, () => {
      const h = harness();
      const p = h.connect();
      p.onmessage?.({ data: frame });
      expect(p.closed).toEqual({ code: CLOSE_PROTOCOL, reason });
      expect(h.log).toEqual(["snapshot:diving:fresh"]);
      expect(h.conn.status).toBe("reconnecting");
    });
  }

  it("a player's private state in a welcome or a snapshot closes it too", () => {
    const h = harness();
    h.conn.start();
    const p = h.last();
    const deliver = p.deliver;
    p.deliver = (f) =>
      deliver(f.replace(/"tickHz":60/, `"tickHz":60,"player":${JSON.stringify(player)}`));
    p.open();
    expect(p.closed?.reason).toBe("prohibited-message");
    expect(h.log).toEqual([]);
  });

  it("unknown types, notices and creatures are skipped but counted in the sequence", () => {
    const h = harness();
    const p = h.connect();
    p.onmessage?.({ data: env("round.future", { x: 1 }) });
    p.seq += 1;
    p.push({ v: 1, t: "server.notice", p: { kind: "maintenance" } });
    p.push({ v: 1, t: "round.world", p: { roundId: ROUND, fromTick: 0, creatures: [] } });
    p.push(h.sync(126));
    expect(h.log).toEqual(["snapshot:diving:fresh", "round.sync"]);
    expect(h.conn.counters.sequenceErrors).toBe(0);
  });
});

describe("reconnecting", () => {
  it("backs off 0.5 s → 8 s with jitter; only a round message resets it", () => {
    const h = harness();
    h.conn.start();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      if (i % 2 === 1) h.last().open(); // a welcome alone is no progress
      h.last().onclose?.({ code: 1006 });
      delays.push(h.fire());
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 8000]);
    h.last().open();
    h.last().push(h.sync(126));
    h.last().onclose?.({ code: 1006 });
    expect(h.fire()).toBe(500);
    const j = harness(() => 0);
    j.conn.start();
    j.last().onclose?.({ code: 1006 });
    expect(j.fire()).toBe(250);
  });

  it("a replaced socket can change nothing, even through handlers it kept", () => {
    const h = harness();
    const old = h.connect();
    const kept = { open: old.onopen!, message: old.onmessage!, close: old.onclose! };
    const text = old.encode(h.sync(126));
    old.onmessage?.({ data: "{" });
    h.fire();
    h.last().open();
    const before = { log: [...h.log], sent: h.sent(), counters: h.conn.counters };
    kept.message({ data: text });
    kept.message({ data: "{" });
    kept.open({});
    kept.close({ code: 1006 });
    expect({ log: h.log, sent: h.sent(), counters: h.conn.counters }).toEqual(before);
    expect(h.peers).toHaveLength(2);
    expect(old.received).toHaveLength(1);
    expect(h.conn.status).toBe("live");
  });

  it("stop() closes the socket, clears every timer and never reconnects", () => {
    const h = harness();
    const p = h.connect();
    h.conn.stop();
    expect(p.closed?.code).toBe(1000);
    expect(h.live()).toHaveLength(0);
    expect(h.conn.status).toBe("stopped");
    h.conn.start();
    expect(h.peers).toHaveLength(1);
  });
});

it("the fixture's stream is what this file assumes", () => {
  expect(messagesBetween(world, 414, 420).at(-1)?.t).toBe("round.sync");
});
