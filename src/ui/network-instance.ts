// OD-18.7 (development only, off by default): the page's one spectator runtime, or null.
//
// Created only in DEV builds, in the browser, when the network flag resolves
// (src/network/net-flag.ts: VITE_AQUADIVE_NET_DEV=1, `?net=spectate` or `?net=spectate-v1`,
// loopback page host). The production session (src/ui/session.ts) then drives the Classic screen from it instead of the
// local engine; the dev badge (DevNetworkBadge) reads its status. It is a module of its own so the
// badge never imports the session. Nothing connects until the canvas attaches.
//
// When the URL asks for spectator mode but is malformed (e.g. `%26` instead of `&`), DEV builds
// expose the reason as `spectatorConfigError`: the canvas then never attaches the local engine
// (CanvasStage) and the badge shows a blocking configuration error instead of a silent fallback.

import {
  browserSpectatorConfig,
  browserSpectatorConfigError,
  type SpectatorConfigError,
} from "@/network/net-flag";
import { SpectatorRuntime } from "@/network/spectator-runtime";

const config = import.meta.env.DEV ? browserSpectatorConfig() : null;

export const spectatorRuntime: SpectatorRuntime | null =
  import.meta.env.DEV && config !== null ? new SpectatorRuntime(config) : null;

export const spectatorConfigError: SpectatorConfigError | null =
  import.meta.env.DEV && config === null ? browserSpectatorConfigError() : null;

if (import.meta.env.DEV && spectatorConfigError !== null) {
  console.error(
    `[AQUADIVE] spectator URL misconfigured (${spectatorConfigError.code}): ` +
      `${spectatorConfigError.message} The local engine was NOT started.`,
  );
}
