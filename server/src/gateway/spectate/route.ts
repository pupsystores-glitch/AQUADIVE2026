// Development spectator routes (P8-5 increment, OD-18.6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT
// ONLY. Nothing in the server's startup (main.ts / app.ts) registers these routes; only the
// development harness server/dev/spectate-dev.cjs does.
//
//   GET /dev/spectate         the HUD page (strict CSP; its script is the next route)
//   GET /dev/spectate/app.js  the HUD script
//   GET /dev/spectate/ws      WebSocket, send-only: SpectateBroadcaster frames (frames.ts)
//
// Refused outright unless the server is bound to a loopback address and NODE_ENV is not
// "production" (owner directive OD-18.6: loopback-only development; no LAN or public network).
// At the upgrade: draining → 503, Origin not in the allowed list → 403, over the connection limits
// → 503. Any frame from a client closes its socket (1008): the channel accepts no command. A
// connection whose unsent data exceeds MAX_BUFFERED_BYTES is closed (1013): a slow reader never
// holds memory. Socket errors end in the plugin error handler (gateway/server.ts: terminate). When the broadcaster fails, every spectator is closed (1011).

import type { FastifyInstance, FastifyReply } from "fastify";
import { isLoopbackHost } from "../../config";
import { errorKind } from "../../http/error-handlers";
import type { Readiness } from "../../ops/readiness";
import { CLOSE } from "../close-codes";
import { ConnectionRegistry } from "../connection-registry";
import { SOCKET_OPEN, type GatewaySocket } from "../socket";
import type { SpectateBroadcaster } from "./broadcaster";
import { SPECTATE_PAGE_HTML, SPECTATE_PAGE_SCRIPT } from "./page";

export const SPECTATE_PAGE_PATH = "/dev/spectate";
export const SPECTATE_SCRIPT_PATH = "/dev/spectate/app.js";
export const SPECTATE_WS_PATH = "/dev/spectate/ws";
export const MAX_BUFFERED_BYTES = 1_048_576;

export interface SpectateRouteOptions {
  readonly broadcaster: SpectateBroadcaster;
  /** The address the server binds; must be loopback. */
  readonly host: string;
  /** Exact browser origins allowed to open the socket (read at each upgrade). */
  readonly origins: () => readonly string[];
  readonly readiness: Readiness;
  readonly maxConnections: number;
  readonly maxConnectionsPerIp: number;
}

export interface SpectateHandle {
  readonly connectionCount: () => number;
  /** Closes every spectator (1001) — part of shutdown. */
  readonly closeAll: () => void;
  /** Closes every spectator (1011) — the round source is gone. */
  readonly failAll: () => void;
}

/** The gateway socket plus the unsent-byte count (`ws` WebSocket#bufferedAmount). */
type SpectateSocket = GatewaySocket & { readonly bufferedAmount: number };

const refuse = (reply: FastifyReply, status: 403 | 503) =>
  reply.code(status).send({ error: errorKind(status) });

const wsOrigin = (origin: string) => origin.replace(/^http:/, "ws:").replace(/^https:/, "wss:");

export async function registerSpectateRoutes(
  app: FastifyInstance,
  options: SpectateRouteOptions,
): Promise<SpectateHandle> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("development spectator routes refuse NODE_ENV=production");
  }
  if (!isLoopbackHost(options.host)) {
    throw new Error("development spectator routes require a loopback bind address");
  }
  const { broadcaster, readiness } = options;
  const registry = new ConnectionRegistry<SpectateSocket>(
    options.maxConnections,
    options.maxConnectionsPerIp,
  );
  const closeEach = (code: number, reason: string) => {
    for (const socket of registry.snapshot()) {
      try {
        socket.close(code, reason);
      } catch {
        socket.terminate();
      }
    }
  };

  app.get(SPECTATE_PAGE_PATH, async (_request, reply) => {
    const connect = options.origins().map(wsOrigin).join(" ");
    reply.header(
      "content-security-policy",
      `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' ${connect}; ` +
        "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    reply.header("referrer-policy", "no-referrer");
    return reply.type("text/html; charset=utf-8").send(SPECTATE_PAGE_HTML);
  });

  app.get(SPECTATE_SCRIPT_PATH, async (_request, reply) =>
    reply.type("text/javascript; charset=utf-8").send(SPECTATE_PAGE_SCRIPT),
  );

  app.route({
    method: "GET",
    url: SPECTATE_WS_PATH,
    websocket: true,
    preValidation: async (request, reply) => {
      if (!request.ws) return;
      if (!readiness.ready || broadcaster.state !== "running") return refuse(reply, 503);
      const origin = request.headers.origin;
      if (typeof origin !== "string" || !options.origins().includes(origin)) {
        request.log.info("spectate upgrade refused: origin");
        return refuse(reply, 403);
      }
      if (registry.check(request.ip) !== "ok") return refuse(reply, 503);
    },
    handler: (socket: SpectateSocket, request) => {
      const address = request.ip;
      if (!readiness.ready || !registry.add(address, socket)) {
        socket.close(CLOSE.TRY_AGAIN_LATER, "unavailable");
        return;
      }
      let unsubscribe: (() => void) | null = null;
      const release = () => {
        unsubscribe?.();
        unsubscribe = null;
        registry.remove(address, socket);
      };
      socket.on("close", release);
      socket.on("message", () => socket.close(CLOSE.POLICY, "send-only channel"));
      unsubscribe = broadcaster.subscribe((frame) => {
        if (socket.readyState !== SOCKET_OPEN) return;
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(CLOSE.TRY_AGAIN_LATER, "too slow");
          return;
        }
        socket.send(frame);
      });
    },
  });

  app.addHook("preClose", async () => {
    broadcaster.stop();
    closeEach(CLOSE.GOING_AWAY, "server shutting down");
  });

  return {
    connectionCount: () => registry.size,
    closeAll: () => closeEach(CLOSE.GOING_AWAY, "server shutting down"),
    failAll: () => closeEach(CLOSE.INTERNAL, "round source unavailable"),
  };
}
