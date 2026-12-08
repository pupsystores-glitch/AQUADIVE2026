// What the gateway does with valid requests it does not serve (P8-2; P8-8).
//
// After `welcome`, every request below is refused with an `error` frame that
// repeats its request id, before any processing: nothing is looked up, stored,
// forwarded or counted towards a round, wallet or ledger. The connection stays
// open (a refused request is not a protocol fault).
//
// Not authenticated (REFUSALS):
// - `bet.place`, `bet.cashout`, `bonus.pick` → `auth-required`: money commands
//   need an authenticated session (docs/09 §9.1 step 5).
// - `auth.resume` → `server-busy` when the server has no identity service
//   (the P8-2 skeleton and the spectator mode). With one, `auth.resume` is
//   served by the connection (connection.ts, P8-8) and never reaches this table.
// - `sync.request`, `ping` → `server-busy`: not available on this server yet.
//
// Authenticated (REFUSALS_AUTHENTICATED, P8-8): the money commands answer
// `server-busy` instead of `auth-required`: the caller IS authenticated, but
// there is no wallet, ledger or bet book behind the gateway yet (P8-9 / P8-10).
// Telling an authenticated player to authenticate would be false.
//
// Both codes are registered as "transient": refused before processing, not
// stored, the same id may be resent. The registry has no dedicated "not
// available" code; adding one would be a further protocol change (owner
// decision). Resync is P8-5/P8-6.

import type { ClientMessageType, ErrorCodeFor } from "../protocol";

export type RefusedRequestType = Exclude<ClientMessageType, "hello">;
export type AuthenticatedRefusedType = Exclude<ClientMessageType, "hello" | "auth.resume">;

export const REFUSALS: Readonly<Record<RefusedRequestType, ErrorCodeFor<"error">>> = {
  "bet.place": "auth-required",
  "bet.cashout": "auth-required",
  "bonus.pick": "auth-required",
  "auth.resume": "server-busy",
  "sync.request": "server-busy",
  ping: "server-busy",
};

export const REFUSALS_AUTHENTICATED: Readonly<
  Record<AuthenticatedRefusedType, ErrorCodeFor<"error">>
> = {
  "bet.place": "server-busy",
  "bet.cashout": "server-busy",
  "bonus.pick": "server-busy",
  "sync.request": "server-busy",
  ping: "server-busy",
};
