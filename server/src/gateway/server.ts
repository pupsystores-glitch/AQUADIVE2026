// The WebSocket gateway: upgrade admission and connection wiring (P8-2; docs/09 §8.4, §9.3, §9.5).
//
// At the HTTP upgrade, before a WebSocket exists:
//   draining                    → 503
//   Origin not allowed          → 403
//   connection limits reached   → 503
// The socket itself: `maxPayload` = the protocol's client frame limit (`ws`
// closes larger frames with 1009), permessage-deflate off (docs/09 §8.10).
// On shutdown every connection is closed with 1001. With an identity service (P8-8) a connection
// may authenticate with `auth.resume` (connection.ts).
//
// Public rounds (P8-5, protocol v1). OFF by default: no configuration variable turns them on, and
// main.ts never does; only a caller that passes `rounds` (dev/spectate-dev.cjs) does. OD-5,
// Stage 2 and SD-9 are open, so this is a loopback development exception and fails closed:
// registration is refused with NODE_ENV=production or a bind address that is not loopback, and
// every upgrade from an address that is not loopback is answered 403, whatever address the caller
// really listens on.

import { randomUUID } from "node:crypto";
import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyReply } from "fastify";
import { isLoopbackHost, type ServerConfig } from "../config";
import { errorKind } from "../http/error-handlers";
import type { IdentityService } from "../identity/service";
import type { Readiness } from "../ops/readiness";
import { MAX_CLIENT_FRAME_BYTES } from "../protocol";
import type { PublicRoundStream } from "./broadcast";
import { CLOSE } from "./close-codes";
import { GatewayConnection, type GatewayIdentity } from "./connection";
import { ConnectionRegistry } from "./connection-registry";
import { OriginPolicy } from "./origin-policy";
import type { GatewaySocket } from "./socket";

export const WS_PATH = "/ws";

export interface GatewayDeps {
  readonly config: ServerConfig;
  readonly readiness: Readiness;
  /** P8-8: serve `auth.resume` (guest sessions). Absent: refused with `server-busy` as in P8-2. */
  readonly identity?: IdentityService;
  /** P8-5: the public round stream; loopback development only. Absent: no round frame exists. */
  readonly rounds?: PublicRoundStream;
}

export interface GatewayHandle {
  /** Live connections. */
  readonly connectionCount: () => number;
  /** Remote addresses with at least one live connection. */
  readonly addressCount: () => number;
  /** Connections bound to an authenticated session (0 without identity). */
  readonly authenticatedCount: () => number;
}

const refuseUpgrade = (reply: FastifyReply, status: 403 | 503) =>
  reply.code(status).send({ error: errorKind(status) });

/** True iff a peer address belongs to this machine (IPv4-mapped IPv6 included). */
export function isLoopbackPeer(address: string): boolean {
  return isLoopbackHost(address.replace(/^::ffff:/i, ""));
}

function requireLoopbackDevelopment(host: string): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("the public round stream refuses NODE_ENV=production");
  }
  if (!isLoopbackHost(host)) {
    throw new Error("the public round stream requires a loopback bind address");
  }
}

export async function registerGateway(
  app: FastifyInstance,
  { config, readiness, identity, rounds }: GatewayDeps,
): Promise<GatewayHandle> {
  if (rounds !== undefined) requireLoopbackDevelopment(config.host);
  const gatewayIdentity: GatewayIdentity | undefined =
    identity === undefined
      ? undefined
      : {
          redeemTicket: (ticket, address) => identity.redeemTicket(ticket, address),
          stamp: () => identity.bindings.stamp(),
          bind: (sessionId, connection, verifiedAt) =>
            identity.bindings.bind(sessionId, connection, verifiedAt),
          unbind: (sessionId, connection) => identity.bindings.unbind(sessionId, connection),
          eligibility: (sessionId, connection) =>
            identity.bindings.eligibility(sessionId, connection),
        };
  const origins = new OriginPolicy(config.allowedOrigins);
  const registry = new ConnectionRegistry<GatewayConnection>(
    config.maxConnections,
    config.maxConnectionsPerIp,
  );
  const bySocket = new WeakMap<GatewaySocket, GatewayConnection>();

  // Shutdown waits until every connection has really closed. Each one is
  // bounded by its close-handshake fallback (CLOSE_HANDSHAKE_TIMEOUT_MS), the
  // whole shutdown by the grace period (ops/shutdown.ts).
  const onEmpty: Array<() => void> = [];
  const release = (address: string, connection: GatewayConnection) => {
    registry.remove(address, connection);
    if (registry.size === 0) onEmpty.splice(0).forEach((resolve) => resolve());
  };
  const allClosed = () =>
    registry.size === 0 ? Promise.resolve() : new Promise<void>((r) => onEmpty.push(r));

  await app.register(websocket, {
    options: {
      maxPayload: MAX_CLIENT_FRAME_BYTES,
      perMessageDeflate: false,
      clientTracking: true,
    },
    // Errors on an established socket. The connection decides how to close;
    // a socket without a connection (refused at capacity) is destroyed.
    errorHandler: (error: NodeJS.ErrnoException, socket: GatewaySocket) => {
      const connection = bySocket.get(socket);
      if (connection) connection.onSocketError(error.code);
      else socket.terminate();
    },
    preClose: async () => {
      rounds?.close();
      for (const connection of registry.snapshot()) connection.goAway();
      await allClosed();
      app.websocketServer.close();
    },
  });

  app.route({
    method: "GET",
    url: WS_PATH,
    websocket: true,
    preValidation: async (request, reply) => {
      if (!request.ws) return;
      if (!readiness.ready) return refuseUpgrade(reply, 503);
      if (rounds !== undefined && !isLoopbackPeer(request.ip)) {
        request.log.warn("websocket upgrade refused: not loopback");
        return refuseUpgrade(reply, 403);
      }
      if (!origins.allows(request.headers.origin)) {
        request.log.info("websocket upgrade refused: origin");
        return refuseUpgrade(reply, 403);
      }
      const admission = registry.check(request.ip);
      if (admission !== "ok") {
        request.log.warn({ admission }, "websocket upgrade refused: capacity");
        return refuseUpgrade(reply, 503);
      }
    },
    // With `websocket: true` this is the WebSocket handler; the plugin answers
    // a plain (non-upgrade) GET on this path with 404.
    handler: (socket: GatewaySocket, request) => {
      const address = request.ip;
      const connectionId = randomUUID();
      const log = request.log.child({ connectionId });
      if (!readiness.ready) {
        socket.close(CLOSE.GOING_AWAY, "server shutting down");
        return;
      }
      const connection = new GatewayConnection({
        socket,
        connectionId,
        log,
        limits: config,
        onClosed: (closed) => release(address, closed),
        identity: gatewayIdentity,
        address,
        rounds,
      });
      if (!registry.add(address, connection)) {
        log.warn("connection refused: capacity reached during upgrade");
        socket.close(CLOSE.TRY_AGAIN_LATER, "server full");
        return;
      }
      bySocket.set(socket, connection);
      connection.start();
    },
  });

  return {
    connectionCount: () => registry.size,
    addressCount: () => registry.addressCount,
    authenticatedCount: () => identity?.bindings.connectionCount ?? 0,
  };
}
