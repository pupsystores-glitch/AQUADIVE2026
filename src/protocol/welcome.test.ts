// The optional welcome snapshot (owner-approved P8-1 Draft v1 exception for P8-2, 2026-11-18).
//
// A present `welcome.snapshot` is the public state of a real authoritative
// round; an absent one means the server has no round to report. These tests
// pin the amendment's scope: only `welcome` changed, `sync.snapshot` still
// requires a snapshot, the 43 frames that existed before the amendment are
// byte-identical (but for the round id, P8-5 V-1), and a welcome without a snapshot carries no invented round.
import { describe, expect, it } from "vitest";
import { decodeServerFrame, encodeServerFrame } from "./codec";
import { SESSION_SERVER_MESSAGES, WelcomePayload } from "./messages/server-session";
import { GOLDEN_V1 } from "./test/golden-v1";
import { PROTOCOL_STATUS } from "./version";

const AMENDMENT_FRAME = "welcome without a round";
// Frames added by LATER amendments (each pinned by its own test): not part of this pin.
const LATER_AMENDMENT_FRAMES: readonly string[] = ["auth.ok without wallet"]; // P8-8, auth-ok.test.ts
const golden = (name: string) => GOLDEN_V1.find((g) => g.name === name)!.frame;

// FNV-1a 64 over [name, direction, frame] of every pre-amendment frame, in
// corpus order. Computed from commit 402376c (P8-1), where the corpus had 43 frames.
const PRE_AMENDMENT_COUNT = 43;
const PRE_AMENDMENT_FINGERPRINT = "62db2945a29441ef";
// P8-5 amendment V-1 (2027-01-02) changed the form of the round id, and with it that one value in
// these frames. The pin is taken with the old value put back: nothing else in them changed.
const ROUND_ID = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
const ROUND_ID_402376C = "0193f6a2-7c1e-7a10-8b2c-4d5e6f708192";

function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

const BASE = {
  protocol: 1,
  sessionId: "6b1f0c2e-3d4a-4b5c-8d6e-7f8091a2b3c4",
  serverTimeMs: "1731940000123",
  tickHz: 60,
};

describe("welcome without a snapshot (P8-2 exception)", () => {
  it("the protocol is still a draft", () => {
    expect(PROTOCOL_STATUS).toBe("draft");
  });

  it("the golden frame decodes, has no snapshot and no player, and re-encodes byte for byte", () => {
    const frame = golden(AMENDMENT_FRAME);
    const decoded = decodeServerFrame(frame);
    if (!decoded.ok || decoded.msg.t !== "welcome") throw new Error("does not decode as welcome");
    expect(decoded.msg.p).not.toHaveProperty("snapshot");
    expect(decoded.msg.p).not.toHaveProperty("player");
    expect(Object.keys(decoded.msg.p)).toEqual(["protocol", "sessionId", "serverTimeMs", "tickHz"]);
    expect(encodeServerFrame(decoded.msg)).toEqual({ ok: true, frame });
  });

  it("carries no round field of any kind", () => {
    const frame = golden(AMENDMENT_FRAME);
    for (const key of ["roundId", "roundNumber", "commitment", "phase", "betting", "dive"]) {
      expect(frame).not.toContain(`"${key}"`);
    }
  });

  it("an explicit null or an empty object is not an absent snapshot", () => {
    expect(WelcomePayload.safeParse({ ...BASE, snapshot: null }).success).toBe(false);
    expect(WelcomePayload.safeParse({ ...BASE, snapshot: {} }).success).toBe(false);
    expect(WelcomePayload.safeParse({ ...BASE, snapshot: undefined }).success).toBe(true);
  });

  it("an encoder still refuses any field outside the welcome schema", () => {
    const decoded = decodeServerFrame(golden(AMENDMENT_FRAME));
    if (!decoded.ok) throw new Error("does not decode");
    const withRound = { ...decoded.msg, p: { ...decoded.msg.p, roundId: "x" } };
    expect(encodeServerFrame(withRound as never)).toMatchObject({ ok: false, code: "malformed" });
  });

  it("a present snapshot is still validated in full", () => {
    const spectator = golden("welcome spectator").replace('"phase":"betting"', '"phase":"sunk"');
    expect(decodeServerFrame(spectator)).toMatchObject({ ok: false, code: "malformed" });
  });

  it("sync.snapshot still requires its snapshot (only welcome changed)", () => {
    const payload = SESSION_SERVER_MESSAGES["sync.snapshot"].payload;
    expect(payload.safeParse({}).success).toBe(false);
  });
});

describe("recentResults in welcome and sync.snapshot (P8-6 amendment)", () => {
  const LIVE = 18446; // the golden snapshot's round number
  const result = (n: number) => ({
    roundId: n.toString(16).padStart(64, "b"),
    roundNumber: String(n),
    outcome: "crash",
    multiplier: "1.8461234567",
  });
  /** A golden frame with `recentResults` put into its payload. */
  const withResults = (name: string, recentResults: unknown) => {
    const frame = JSON.parse(golden(name));
    return { ...frame, p: { ...frame.p, recentResults } };
  };
  const decode = (m: unknown) => decodeServerFrame(JSON.stringify(m));
  const sync = GOLDEN_V1.find((g) => g.frame.includes('"t":"sync.snapshot"'))!.name;

  it("is optional: every earlier frame decodes without it, and nothing is filled in", () => {
    for (const name of [AMENDMENT_FRAME, "welcome spectator", sync]) {
      const d = decodeServerFrame(golden(name));
      if (!d.ok) throw new Error(d.detail);
      expect(d.msg.p).not.toHaveProperty("recentResults");
    }
  });

  it("round-trips with a live round and without one", () => {
    for (const name of [AMENDMENT_FRAME, "welcome spectator", sync]) {
      for (const list of [[], [result(LIVE - 1), result(LIVE - 2)]]) {
        const message = withResults(name, list);
        const d = decode(message);
        if (!d.ok) throw new Error(`${name}: ${d.detail}`);
        expect(d.msg.p).toMatchObject({ recentResults: list });
        const encoded = encodeServerFrame(d.msg);
        expect(encoded.ok && JSON.parse(encoded.frame)).toEqual(message);
      }
    }
  });

  it("never holds the live round or a later one", () => {
    for (const name of ["welcome spectator", sync]) {
      const { roundId, roundNumber } = JSON.parse(golden(name)).p.snapshot;
      expect(roundNumber).toBe(String(LIVE));
      for (const bad of [result(LIVE), result(LIVE + 1), { ...result(LIVE - 1), roundId }]) {
        expect(decode(withResults(name, [bad]))).toMatchObject({ ok: false, code: "malformed" });
      }
    }
  });

  it("a server cannot encode more than the schema lists; 13 entries are refused", () => {
    for (const extra of [{ serverSeed: "x" }, { terminalTick: 5 }, { stake: "1" }]) {
      const leak = withResults(AMENDMENT_FRAME, [{ ...result(5), ...extra }]);
      expect(encodeServerFrame(leak as never)).toMatchObject({ ok: false, code: "malformed" });
    }
    const many = Array.from({ length: 13 }, (_, i) => result(100 - i));
    expect(decode(withResults(AMENDMENT_FRAME, many))).toMatchObject({ ok: false });
    expect(decode(withResults(AMENDMENT_FRAME, null))).toMatchObject({ ok: false });
  });
});

describe("pre-amendment golden frames (compatibility)", () => {
  const preAmendment = GOLDEN_V1.filter(
    (g) => g.name !== AMENDMENT_FRAME && !LATER_AMENDMENT_FRAMES.includes(g.name),
  );

  it("the amendment added exactly one frame", () => {
    expect(GOLDEN_V1.length).toBe(PRE_AMENDMENT_COUNT + 1 + LATER_AMENDMENT_FRAMES.length);
    expect(preAmendment.length).toBe(PRE_AMENDMENT_COUNT);
  });

  it("the 43 earlier frames differ from commit 402376c in the round id only, in the same order", () => {
    const fingerprint = fnv1a64(
      JSON.stringify(
        preAmendment.map((g) => [
          g.name,
          g.direction,
          g.frame.replaceAll(ROUND_ID, ROUND_ID_402376C),
        ]),
      ),
    );
    expect(fingerprint).toBe(PRE_AMENDMENT_FINGERPRINT);
  });

  it("both earlier welcome frames still decode with their snapshot", () => {
    for (const name of ["welcome spectator", "welcome player"]) {
      const decoded = decodeServerFrame(golden(name));
      if (!decoded.ok || decoded.msg.t !== "welcome") throw new Error(`${name} does not decode`);
      expect(decoded.msg.p.snapshot?.schema).toBe("public-snapshot");
    }
  });
});
