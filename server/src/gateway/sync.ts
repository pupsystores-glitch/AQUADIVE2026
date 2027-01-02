// Synchronization of one connection with the live round (P8-5; docs/09 §13). PLAY MONEY ONLY;
// LOOPBACK DEVELOPMENT ONLY.
//
// Joining, reconnecting and resynchronizing are the same thing: a full public snapshot, then the
// stream. There is no replay buffer, so `lastSeq` and `roundId` of a `sync.request` are not needed
// to answer it and are not trusted for anything. The answer never depends on them.
//
// - `welcome` carries the snapshot of the live round, if there is one, and the latest completed
//   rounds (P8-6), also without a live round;
// - `sync.request` is answered with `sync.snapshot` (the same two), or, without a live round, with
//   the same `server-busy` as on a server without rounds (transient: ask again).
//
// `player` is never sent: no wallet stands behind this gateway.

import type { ClientMessageOf, SessionServerMessageInput } from "../protocol";
import type { PublicRounds } from "./broadcast";
import type { WelcomeDraft } from "./handshake";

export type SyncSnapshotDraft = Omit<
  Extract<SessionServerMessageInput, { t: "sync.snapshot" }>,
  "seq" | "ts"
>;

/** The welcome with the live round's snapshot and the completed rounds; unchanged without a source. */
export function withSnapshot(
  welcome: WelcomeDraft,
  rounds: PublicRounds | undefined,
): WelcomeDraft {
  if (rounds === undefined) return welcome;
  const snapshot = rounds.snapshot();
  const recentResults = rounds.recentResults();
  const p = { ...welcome.p, ...(snapshot === null ? {} : { snapshot }), recentResults };
  return { ...welcome, p };
}

/** The answer to `sync.request`; null: there is no live round to report. */
export function answerSync(
  request: ClientMessageOf<"sync.request">,
  rounds: PublicRounds | undefined,
): SyncSnapshotDraft | null {
  const snapshot = rounds?.snapshot() ?? null;
  if (rounds === undefined || snapshot === null) return null;
  const p = { snapshot, recentResults: rounds.recentResults() };
  return { v: 1, t: "sync.snapshot", re: request.id, p };
}
