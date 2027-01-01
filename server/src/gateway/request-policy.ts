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
// - `ping` → `server-busy`: not available on this server yet.
// - `sync.request` → `server-busy` while there is no live round to report: always without a round
//   source, and with one (P8-5, sync.ts) between rounds. Otherwise it is answered with a snapshot.
//
// Authenticated (REFUSALS_AUTHENTICATED, P8-8): the money commands answer
// `server-busy` instead of `auth-required`: the caller IS authenticated, but
// there is no wallet, ledger or bet book behind the gateway yet (P8-9 / P8-10).
// Telling an authenticated player to authenticate would be false.
//
// Both codes are registered as "transient": refused before processing, not
// stored, the same id may be resent. The registry has no dedicated "not
// available" code; adding one would be a further protocol change (owner
// decision).
//
// Privileged commands (R-10, PRIVILEGE): every request that changes a player's state (money,
// bonus; wallet operations when they exist) is "privileged". The table is exhaustive over the
// protocol's request types, so a new type does not compile until it is classified. The gateway
// (connection.ts `onPrivilegedCommand`) runs `GatewayConnection.authorizePrivileged()` before any
// privileged command, and a future handler (P8-9 / P8-10) may only run when that guard answers ok:
// an authenticated connection whose session is not freshly verified is refused (fail closed).
// Today no handler exists, so the answers above are unchanged whatever the guard decides.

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

/** R-10: which requests change a player's state and therefore need a verified session. */
export const PRIVILEGE: Readonly<Record<AuthenticatedRefusedType, "privileged" | "unprivileged">> =
  {
    "bet.place": "privileged",
    "bet.cashout": "privileged",
    "bonus.pick": "privileged",
    "sync.request": "unprivileged",
    ping: "unprivileged",
  };

/** True for a request type that must pass the R-10 guard before any handling. */
export function isPrivilegedRequest(type: ClientMessageType): boolean {
  return type !== "hello" && type !== "auth.resume" && PRIVILEGE[type] === "privileged";
}

export const REFUSALS_AUTHENTICATED: Readonly<
  Record<AuthenticatedRefusedType, ErrorCodeFor<"error">>
> = {
  "bet.place": "server-busy",
  "bet.cashout": "server-busy",
  "bonus.pick": "server-busy",
  "sync.request": "server-busy",
  ping: "server-busy",
};
