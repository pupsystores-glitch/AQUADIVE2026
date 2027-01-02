# src/network

Round service boundary (frontend side).

## Status — OD-18.7 development spectator (loopback only, off by default)

**PLAY MONEY ONLY. LOOPBACK DEVELOPMENT ONLY. Not protocol v1, not production.** The Classic
screen can be driven by the server's authoritative round instead of the local engine, in
spectator mode (no bets). Nothing here is reachable unless every gate in `net-flag.ts` holds: a
DEV build, `VITE_AQUADIVE_NET_DEV=1`, `?net=spectate` in the page URL, and a loopback page host.
The server address is fixed to `ws://127.0.0.1:<port>/dev/spectate/ws`.

| File                     | Responsibility                                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `spectate-wire.ts`       | Strict decoder for the `spectate.update` v0 frame; 64-hex round id preserved; secret isolation; never throws |
| `spectate-connection.ts` | Receive-only WebSocket client: loopback URL guard, sequence/tick ordering, staleness, jittered backoff       |
| `spectate-replica.ts`    | Rebuilds the engine's projections and events per authoritative tick from public facts only                   |
| `spectator-runtime.ts`   | Connection + replica + rAF loop with the EngineDriver sink contract                                          |
| `net-flag.ts`            | The disabled-by-default feature flag                                                                         |
| `test/engine-rounds.ts`  | Test only: real-engine rounds and the frames the server would send for them                                  |

The session (`src/ui/session.ts`) drives the existing SceneRenderer, stores, audio host and FX
from the runtime exactly as it does from the local engine. The protected engine is unchanged and
not run in spectator mode; the replica reuses its pure curve and descent functions (read-only)
and a test requires identical multiplier, boost and depth to the real engine on every tick.

Open decisions this does not take: OD-5 (v0 draws no creatures: no world stream is public),
protocol v1 round-id form (v1 `RoundIdSchema` is still a UUID), commitment display, reveal
display, bets (P8-10).

### Running it (two windows)

```sh
# server (from server/, after a build into <dist>):
node dev/spectate-dev.cjs --dist <dist> --chain vectors-A --allow-origin http://127.0.0.1:8095
# game page (from the repo root), loopback bind:
VITE_AQUADIVE_NET_DEV=1 node node_modules/vite/bin/vite.js dev --host 127.0.0.1 --port 8095 --strictPort
# open http://127.0.0.1:8095/?net=spectate in two browser windows
```

A URL that asks for spectator mode but does not resolve — e.g. `?net=spectate%26netport=8795`
(an encoded `%26` makes the whole tail the value of `net`), a bad `netport`, `netport` without
`net=spectate`, `VITE_AQUADIVE_NET_DEV` unset, or a non-loopback page host — no longer falls back
silently to the local engine. In DEV builds the page shows a blocking "spectator URL configuration
error" panel with a reason code (`diagnoseSpectatorConfig` in `net-flag.ts`), logs it to the
console, and never attaches the local engine. Validation is strict (owner directive 2026-12-03):
only lowercase `net` and `netport`, each at most once, separated by a literal `&`; misspelled or
differently-cased keys (`netPort`, `amp;netport`), duplicate keys (even with equal values), encoded
separators (`%26`, `%3D`, `%3F`, `%23`) and ports outside 1024–65535 are all configuration errors.
Unrelated parameters such as `audiodebug` are ignored and never block local Classic.

## Status — P8-6 protocol v1 spectator (DRAFT, loopback only, off by default)

**PLAY MONEY ONLY. LOOPBACK DEVELOPMENT ONLY. Not a release of protocol v1.** `?net=spectate-v1`
drives the same screen from the server's protocol v1 stream (`ws://127.0.0.1:<port>/ws`), behind
the same gates as v0. `?net=spectate` (v0) is unchanged and stays for comparison and rollback.

| File                     | Responsibility                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| `v1-connection.ts`       | WebSocket, `hello`, sequence, recovery, silence, backoff; refuses bet and wallet messages |
| `v1-timeline.ts`         | Turns v1 messages into the replica's frames; keeps the published state apart              |
| `cosmetic-world.ts`      | The decorative sea life and the goldfish of published boosts, from public data alone      |
| `test/v1-rounds.ts`      | Test only: real-engine rounds as v1 frames, and the server's end of a connection          |
| `v1-two-clients.test.ts` | Two complete clients with delays, losses, a cut and a server restart, in virtual time     |

- **Published and drawn are separate.** `status().server` holds copies of what the server sent.
  `status().visual` is derived for display. v1 does not publish the boost level or the depth, so
  `server` says `unavailable` for both (owner decision S-2, amended for `boostTicks` below).
- **Ticks.** v1 counts from each dive's start. Betting, impact and bonus last a fixed number of
  ticks, so the adapter can run the clock through these silent phases. It stops one tick before the
  next transition that has not been published, and at the last sample while diving.
- **Exact or approximate.** A dive received without a gap equals the engine on every tick. A join
  or a gap is exact too if the snapshot lists the published boosts; without the list the round stays
  `approx` to its end.
- **Joining inside a round (visual synchronization, phase 2).** The snapshot's `dive` section carries
  `boostTicks` and stays after the dive. The adapter gives the replica the round's opening and the
  boosts it does not have, and the replica integrates the dive from its start: depth, boost and
  multiplier are the engine's from the first picture. The dive's age says how far a crash or an
  impact has got. Nothing is replayed as an event: no sound, splash or shake for what is past. A list
  that contradicts received boosts is refused; one that does not fit the multiplier ends `exact`.
- **Missed endings** are `unknown`. The replica starts over instead of reporting a crash.
- **Completed rounds (FIX1).** The history strip shows the server's list, at most 12. It is replaced
  from `recentResults` in `welcome` and `sync.snapshot`, and each accepted `round.ended` adds one
  round. It does not depend on drawing, animation events, the wallet or browser storage, so a late
  join, a refresh and a hidden tab show the same. A result appears when the round is complete: about
  2.4 s after a crash, 9.6 s after an impact. The list is in the server's memory: a restart empties
  it. v0 and local play keep the wallet's history.
- **Same picture (visual synchronization, phase 1).** What the replica draws depends on the round and
  its tick, not on when the page opened. The animation clock is `visualOffset(roundId)` plus the
  ticks since the round opened; it drives the anchor, chain, ship, water, light rays, bubbles and
  marine snow. The chain breaks at the published crash tick. Betting shows 1.00× without boost on
  every client. Delay shows a client the same picture later, not another one. The clock jumps where a
  round opens, on the cut to the surface view. v0 and local play are unchanged.
- **Several boosts on one tick.** Two or three goldfish can be collected on one tick (a pair in about 1
  of 1,600 full-length dives). Each has its own `round.boost` and its own entry in `boostTicks`, and the
  replica applies each like the engine, in v0 too. A repeated message has an old sequence number and is
  not applied; a repeated snapshot states totals and adds nothing. A fourth on one tick is refused.
- **Sea life (visual synchronization, phase 3; owner decision, Option B).** The dive shows decorative
  creatures. They are **not** the server's: no world stream is public, and OD-5 stays open. The list
  comes from the `roundId` alone, through the engine's own `rollCreature` and spawn spacing, so kinds
  by depth, sizes and density are those of local play (about 118 creatures per round, made once).
  Every client has the same ones at the same round tick. The renderer draws them unchanged.
- **Goldfish are boosts.** There is no decorative goldfish; another kind of that depth takes its place.
  Each published boost shows one on its own tick, 28 px ahead of the anchor, and the renderer's
  collection flight follows. It grows to full size over 4 ticks; the boost itself is not delayed.
  Two or three on one tick appear side by side. A client that joins during a flight sees the rest of it, one
  that joins later sees nothing of it. A goldfish cannot be seen approaching: a boost is known only
  when it is published. The development badge says that the sea life is decorative.
- **Short effects (visual synchronization, phase 4).** Each runs from the tick of its published event,
  not from the first frame a client draws. A client that joins during one sees the rest of it; one that
  joins later sees nothing of it. The jackpot burst (1.4 s): its bolts and sparks are drawn from
  `burstSeed(roundId, ticks since the impact)`. The fade of a betting opening (0.4 s). The crash shake
  (0.7 s): it moves the multiplier, not the camera, and is a CSS animation, so it runs on the browser's
  clock from the crash's age when it is first shown, about a frame exact. Counts, colours, sizes,
  strength and duration are unchanged; v0 and local play are too.
- **Not the same yet.** The slow gold glow of the multiplier (2.4 s, CSS) has its own phase in each
  browser. A tab hidden in one crash that returns during the shake of another does not show that shake.
- **Recovery.** Gap, duplicate or contradiction: one `sync.request`, nothing applied until its
  snapshot. No answer in 2 s, an older snapshot or a third recovery in 10 s: reconnect, 0.5 s → 8 s
  with jitter. If messages were missed and there is no live round, it reconnects too, because only a
  `welcome` brings the completed rounds then. Silence counts after 2 s in the dive, and 2 s after the expected end of other phases.
- **Limits.** v1 has no message for an interrupted round (OD-11): the picture holds its last tick
  until the next round. No bets.

```sh
# server (from server/, after `npm run build`):
node dev/spectate-dev.cjs --protocol-v1 1 --allow-origin http://127.0.0.1:8095
# game page (from the repo root): as for v0 above, then open in two windows
# http://127.0.0.1:8095/?net=spectate-v1
```

The page's origin must equal `--allow-origin` exactly: `localhost` and `127.0.0.1` are different.

## Responsibility

Defines how the game receives authoritative round events and sends player
commands: the `RoundService` interface, a local offline implementation
(today's client-side rounds behind tomorrow's server API), and — in a later
phase — the WebSocket client that talks to the real backend.

## Boundaries

- Protocol-shaped events in, player commands out; no game logic.
- No React; consumers subscribe through the engine's event bus/stores.
- Server code never lives here — this is the client edge only.

## Planned contents (per the approved architecture blueprint)

`RoundService` interface and `LocalRoundService` (blueprint milestone M2);
`WsRoundService`, reconnect/resync, protocol validation (milestone M5).
