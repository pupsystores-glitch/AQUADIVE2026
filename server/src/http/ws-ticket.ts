// POST /ws-ticket (P8-8; docs/09 §9.3, §9.5). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// Cookie-authenticated and CSRF-protected (http/auth.ts `refuseIdentityRequest`). Answers
//   200 { ticket, expiresInMs }   a one-time ticket: 256-bit, single use, 30 s, bound to the
//                                 cookie's session; only its SHA-256 digest is stored
//   401 unauthorized              no live session (same body for every reason)
//   403 forbidden                 CSRF (Origin / Sec-Fetch-Site) or query string
//   429 too-many-requests         10 / min per session (docs/09 §9.5) or the address is locked out
// The client sends the ticket in `auth.resume` over an open socket, never in a URL.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { OriginPolicy } from "../gateway/origin-policy";
import type { IdentityService } from "../identity/service";
import { refuse, refuseIdentityRequest } from "./auth";

export const WS_TICKET_PATH = "/ws-ticket";

export function registerWsTicketRoute(
  app: FastifyInstance,
  identity: IdentityService,
  allowedOrigins: readonly string[],
): void {
  const origins = new OriginPolicy(allowedOrigins);
  const guard = async (request: FastifyRequest, reply: FastifyReply) => {
    if (refuseIdentityRequest(request, reply, origins)) return reply;
  };

  app.post(WS_TICKET_PATH, { preValidation: guard }, async (request, reply) => {
    const outcome = await identity.issueTicket(request.headers.cookie, request.ip);
    if (outcome.kind === "rate-limited") return refuse(reply, 429);
    if (outcome.kind === "refused") return refuse(reply, 401);
    return { ticket: outcome.ticket, expiresInMs: outcome.expiresInMs };
  });
}
