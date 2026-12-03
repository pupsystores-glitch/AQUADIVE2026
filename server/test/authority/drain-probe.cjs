// TEST ONLY (OD-18.10): drives the REAL isolated Authority of a compiled build through the relay
// and the raw pipe to exercise the IPC v4 `drain` op. Prints one JSON report on stdout.
//
//   node drain-probe.cjs <buildDir> monotonic   real clock, random chain: drain mid-round
//   node drain-probe.cjs <buildDir> replay      public vectors A on the replay clock: drain at once
//   node drain-probe.cjs <buildDir> raw         hostile-parent position: invalid / early drains
"use strict";
const path = require("node:path");
const childProcess = require("node:child_process");

const out = path.resolve(process.argv[2]);
const scenario = process.argv[3];
const load = (rel) => require(path.join(out, rel));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counters = { unhandled: 0 };
process.on("unhandledRejection", () => {
  counters.unhandled += 1;
});
const emit = (report) => process.stdout.write(JSON.stringify({ ...report, counters }));
const errorOf = (e) => ({ name: e && e.name, code: e && e.code, reason: e && e.reason });

/** Reads events and polls until halted with no release pending and the cursor caught up. */
async function untilHalted(relay, events, rounds, limitMs) {
  const t0 = Date.now();
  for (;;) {
    const b = await relay.events();
    events.push(...b.events);
    const { snapshot } = await relay.snapshot();
    if (snapshot.state === "halted" && relay.cursor === snapshot.lastSeq) {
      const lastEnded = events
        .filter((e) => e.type === "round.ended")
        .map((e) => e.round)
        .pop();
      if (lastEnded === undefined) return snapshot;
      const r = await relay.reveal(lastEnded);
      rounds.lastLookup = r.status;
      if (r.status === "revealed" || r.status === "unavailable") return snapshot;
    }
    if (Date.now() - t0 > limitMs) throw new Error("no halt");
    await sleep(100);
  }
}

async function main() {
  const { AuthorityRelay } = load("server/src/authority/launcher.js");

  if (scenario === "monotonic" || scenario === "replay") {
    const relay = await AuthorityRelay.launch();
    const replay = scenario === "replay";
    await relay.start({
      mode: replay ? "test" : "development",
      chain: replay ? "public-test-vectors" : "random",
      clock: replay ? "replay" : "monotonic",
      chainLength: replay ? null : 10,
      vectorSalt: replay ? "A" : null,
      eventCapacity: 4096,
    });
    const events = [];
    const t0 = Date.now();
    let atDrain = null;
    if (!replay) {
      // Drain once round 1 dives (its crash is still secret).
      while (!events.some((e) => e.type === "round.dive") && Date.now() - t0 < 30_000) {
        await sleep(100);
        events.push(...(await relay.events()).events);
      }
      atDrain = (await relay.snapshot()).snapshot;
    }
    const first = await relay.drain();
    const second = await relay.drain(); // idempotent
    const rounds = {};
    const snapshot = await untilHalted(relay, events, rounds, 120_000);
    const third = await relay.drain(); // after the halt: still nothing
    const tail = (await relay.events()).events;
    const ended = events.filter((e) => e.type === "round.ended").map((e) => e.round);
    const reveals = [];
    for (const n of [...ended, Math.max(0, ...ended) + 1]) {
      if (n < 1) continue;
      const r = await relay.reveal(n);
      reveals.push({ round: n, status: r.status, hasRecord: r.record !== null });
    }
    let diagnostics = null;
    try {
      diagnostics = (await relay.diagnostics("summary")).state;
    } catch (e) {
      diagnostics = errorOf(e);
    }
    const { digest } = await relay.snapshot();
    await relay.shutdown();
    return emit({
      atDrain,
      first,
      second,
      third,
      tail: tail.length,
      events,
      snapshot,
      reveals,
      lastLookup: rounds.lastLookup,
      diagnostics,
      digest,
      relayDigest: relay.digest,
      exit: relay.exit,
    });
  }

  if (scenario === "raw") {
    const { authorityLaunch } = load("server/src/authority/launcher.js");
    const protocol = load("server/src/authority/protocol.js");
    const spec = authorityLaunch();
    const child = childProcess.spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: { ...spec.env },
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const decoder = new protocol.FrameDecoder(protocol.MAX_REPLY_BYTES);
    const frames = [];
    child.stdio[4].on("data", (d) => {
      for (const b of decoder.push(d)) frames.push(JSON.parse(Buffer.from(b).toString("utf8")));
    });
    child.stdio[3].on("error", () => {});
    const exited = new Promise((r) => child.once("exit", (code) => r(code)));
    const send = (o) => {
      const b = Buffer.from(JSON.stringify(o), "utf8");
      const h = Buffer.alloc(4);
      h.writeUInt32BE(b.length);
      child.stdio[3].write(Buffer.concat([h, b]));
    };
    const next = async () => {
      const t0 = Date.now();
      while (frames.length === 0 && Date.now() - t0 < 30_000) await sleep(20);
      return frames.shift() ?? null;
    };
    const ready = await next();
    send({ v: 4, id: 1, op: "drain" }); // before start
    const early = await next();
    send({ v: 4, id: 2, op: "drain", now: true }); // an argument
    const withArg = await next();
    send({ v: 4, id: 2, op: "drain" }); // id not increasing
    const sameId = await next();
    send({ v: 3, id: 3, op: "drain" }); // IPC v3 frame: fatal
    const v3Fatal = await next();
    const code = await exited;
    return emit({ ready, early, withArg, sameId, v3Fatal, code });
  }

  throw new Error(`unknown scenario ${scenario}`);
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ fatal: String((e && e.stack) || e), counters }));
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 2_000).unref();
});
