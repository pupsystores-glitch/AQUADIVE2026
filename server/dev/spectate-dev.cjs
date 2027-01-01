#!/usr/bin/env node
// AQUADIVE development spectator server (P8-5 increment, OD-18.6). PLAY MONEY ONLY; LOOPBACK
// DEVELOPMENT ONLY. A development harness, like the Authority test probes: it is NOT the server's
// startup (main.ts / app.ts never reach the Authority; that boundary test is unchanged).
//
// It loads a compiled build (default: ../dist, from `npm run build`), launches THE offline
// Isolated Authority through its existing relay (src/authority/launcher.ts: fixed hardened launch,
// fail closed, no relaunch), starts its scheduler on the real monotonic clock, and serves the
// public round to browsers on 127.0.0.1 only:
//
//   http://127.0.0.1:<port>/dev/spectate      HUD page (open it in two browser windows)
//   ws://127.0.0.1:<port>/dev/spectate/ws     send-only public frames (gateway/spectate)
//
// Usage (from server/):
//   npm run build
//   node dev/spectate-dev.cjs [--port 8791] [--chain random|vectors-A|vectors-B]
//                             [--chain-length N] [--dist <build dir>] [--stop-on-stdin-end 1]
//                             [--allow-origin http://127.0.0.1:<vite port>]…
//                             [--protocol-v1 1]
//
// --allow-origin (OD-18.7, repeatable): also lets the Classic game page served by the Vite dev
// server open the spectator socket (spectator mode, src/network/). Loopback http origins only.
//
// --protocol-v1 1 (P8-5; off by default, any other value is refused): also serves the same rounds
// in protocol v1 on ws://127.0.0.1:<port>/ws, to the --allow-origin origins (at least one is
// required). Its frames pass the publication gate (persistence/publication-gate.ts). THIS harness
// has one Authority in memory and no database, so there is no lease to prove and no evidence to
// ask for: both are stand-ins that always agree. They show the path, not the gate's guarantees.
//
// The bind address is fixed to 127.0.0.1 (owner directive OD-18.6: no LAN or public network).
// Prints one JSON line {"ready":true,…} once listening. SIGINT / SIGTERM: stop broadcasting,
// close every spectator, close the server, shut the Authority down, exit 0. If the Authority or
// the broadcast fails: close everything and exit 3. With --stop-on-stdin-end 1, the end of stdin
// is a stop too (tests: Windows cannot deliver SIGINT to a child process). Nothing is retried or relaunched.
"use strict";

const { join, resolve } = require("node:path");

const HOST = "127.0.0.1";

function fail(msg) {
  process.stderr.write(`${JSON.stringify({ level: "fatal", msg })}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {
    port: 8791,
    chain: "random",
    chainLength: null,
    dist: join(__dirname, "..", "dist"),
    stdinStop: false,
    extraOrigins: [],
    protocolV1: false,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) fail(`missing value for ${flag}`);
    if (flag === "--port") {
      out.port = Number(value);
      if (!Number.isSafeInteger(out.port) || out.port < 0 || out.port > 65535) fail("bad --port");
    } else if (flag === "--chain") {
      if (!["random", "vectors-A", "vectors-B"].includes(value)) fail("bad --chain");
      out.chain = value;
    } else if (flag === "--chain-length") {
      out.chainLength = Number(value);
      if (!Number.isSafeInteger(out.chainLength) || out.chainLength < 1) fail("bad --chain-length");
    } else if (flag === "--stop-on-stdin-end") {
      if (value !== "1") fail("bad --stop-on-stdin-end");
      out.stdinStop = true;
    } else if (flag === "--protocol-v1") {
      if (value !== "1") fail("bad --protocol-v1");
      out.protocolV1 = true;
    } else if (flag === "--dist") {
      out.dist = resolve(value);
    } else if (flag === "--allow-origin") {
      // OD-18.7: the Classic game page (Vite dev server) on a loopback origin, e.g.
      // http://127.0.0.1:5173. Only http loopback origins with an explicit port are accepted.
      if (!/^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/.test(value)) {
        fail("bad --allow-origin (loopback http origin with port only)");
      }
      out.extraOrigins.push(value);
    } else {
      fail(`unknown argument ${flag}`);
    }
  }
  if (out.protocolV1 && out.extraOrigins.length === 0) {
    fail("--protocol-v1 needs at least one --allow-origin");
  }
  if (out.chain !== "random" && out.chainLength !== null) fail("--chain-length is for random only");
  return out;
}

async function main() {
  if (process.env.NODE_ENV === "production") fail("refused: NODE_ENV=production");
  const args = parseArgs(process.argv.slice(2));
  const src = join(args.dist, "server", "src");
  const { parseConfig } = require(join(src, "config.js"));
  const { buildApp } = require(join(src, "app.js"));
  const { AuthorityRelay } = require(join(src, "authority", "launcher.js"));
  const { SpectateBroadcaster } = require(join(src, "gateway", "spectate", "broadcaster.js"));
  const { registerSpectateRoutes } = require(join(src, "gateway", "spectate", "route.js"));

  const parsed = parseConfig({
    AQUADIVE_SERVER_HOST: HOST,
    AQUADIVE_SERVER_PORT: String(args.port),
    AQUADIVE_LOG_LEVEL: "warn",
    ...(args.protocolV1 ? { AQUADIVE_WS_ALLOWED_ORIGINS: args.extraOrigins.join(",") } : {}),
  });
  if (!parsed.ok) fail("invalid configuration");
  const config = parsed.config;

  const relay = await AuthorityRelay.launch();
  const vectors = args.chain !== "random";
  const started = await relay.start({
    mode: process.env.NODE_ENV === "test" ? "test" : "development",
    chain: vectors ? "public-test-vectors" : "random",
    clock: "monotonic",
    chainLength: vectors ? null : args.chainLength,
    vectorSalt: vectors ? args.chain.slice(-1) : null,
    eventCapacity: null,
  });

  let rounds;
  if (args.protocolV1) {
    const { PublicRoundStream } = require(join(src, "gateway", "broadcast.js"));
    // The chain's public facts, as the Authority stated them when it started.
    const { fv, chainId } = started.chain;
    rounds = new PublicRoundStream({
      commitment: { fv, hash: chainId },
      onFailure: (why) => void end(3, `protocol v1 stream stopped: ${why}`),
    });
  }
  const { app, readiness } = await buildApp(config, { rounds });
  let origins = [];
  let spectate = null;
  let ending = false;

  const end = async (code, reason) => {
    if (ending) return;
    ending = true;
    if (reason) process.stderr.write(`${JSON.stringify({ level: "error", msg: reason })}\n`);
    readiness.markDraining();
    broadcaster.stop();
    if (code !== 0) rounds?.fail("source-gone");
    if (spectate) code === 0 ? spectate.closeAll() : spectate.failAll();
    const hardStop = setTimeout(() => process.exit(code === 0 ? 4 : code), 10_000);
    try {
      await app.close();
    } catch {
      // closing anyway
    }
    try {
      if (relay.state === "ready") await relay.shutdown();
      else await relay.terminate();
    } catch {
      await relay.terminate().catch(() => undefined);
    }
    clearTimeout(hardStop);
    process.exit(code);
  };

  const broadcaster = new SpectateBroadcaster(relay, {
    onFailure: (why) => void end(3, `broadcast stopped: ${why}`),
  });
  if (rounds) {
    const { PublicationGate } = require(join(src, "persistence", "publication-gate.js"));
    const standIn = {
      lease: {
        fenceAfterMs: 1000,
        state: "held",
        canPublish: () => true,
        confirm: async () => true,
        revoke: () => undefined,
      },
      openings: { mayPublish: () => null, published: () => undefined, withheld: () => undefined },
    };
    const gate = new PublicationGate(standIn.lease, standIn.openings, {
      onRevoked: (why) => rounds.fail(`gate revoked: ${why}`),
    });
    broadcaster.subscribe(gate.witness);
    broadcaster.subscribe(gate.wrap(rounds.accept));
  }
  spectate = await registerSpectateRoutes(app, {
    broadcaster,
    host: HOST,
    origins: () => origins,
    readiness,
    maxConnections: 64,
    maxConnectionsPerIp: 32,
  });
  relay
    .exited()
    .then(() => void end(3, "authority exited"))
    .catch(() => undefined);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void end(0, null));
  if (args.stdinStop) {
    process.stdin.once("end", () => void end(0, null));
    process.stdin.resume();
  }

  await app.listen({ host: HOST, port: config.port });
  const port = app.server.address().port;
  origins = [`http://${HOST}:${port}`, `http://localhost:${port}`, ...args.extraOrigins];
  broadcaster.start();
  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      url: `http://${HOST}:${port}/dev/spectate`,
      port,
      pid: process.pid,
      authorityPid: relay.pid,
      chain: args.chain,
      ...(rounds ? { protocolV1: `ws://${HOST}:${port}/ws` } : {}),
    })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: "startup failed", error: error?.code ?? error?.name ?? "unknown" })}\n`,
  );
  process.exit(1);
});
