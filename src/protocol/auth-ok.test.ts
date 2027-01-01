// The `auth.ok` amendment (P8-8; owner directive OD-18.15 option A, 2026-12-07; README §21).
//
// `auth.ok` = `{ playerId?, player? }`, at least one present. These tests pin the amendment's
// scope: only `auth.ok` (and the new `PlayerIdSchema`) changed, the 44 frames that existed before
// it are byte-identical, the earlier `{ player }` frame stays valid, an empty acknowledgement and
// any placeholder financial field are refused, and a client still cannot name a player.
import { describe, expect, it } from "vitest";
import { decodeClientFrame, decodeServerFrame, encodeServerFrame } from "./codec";
import { PlayerIdSchema } from "./ids";
import { AuthResumePayload } from "./messages/client";
import { PUBLIC_SERVER_MESSAGES } from "./messages/server-public";
import { AuthOkPayload, SESSION_SERVER_MESSAGES } from "./messages/server-session";
import { GOLDEN_V1 } from "./test/golden-v1";
import { PROTOCOL_STATUS } from "./version";

const AMENDMENT_FRAME = "auth.ok without wallet";
const golden = (name: string) => GOLDEN_V1.find((g) => g.name === name)!.frame;

// FNV-1a 64 over [name, direction, frame] of every pre-amendment frame, in corpus order (the
// method of welcome.test.ts). Computed from commit fcdc165, where the corpus had 44 frames.
const PRE_AMENDMENT_COUNT = 44;
const PRE_AMENDMENT_FINGERPRINT = "b2d780c4b9e43a54";
// P8-5 V-1 changed the form of the round id only; the pin is taken with the old value put back.
const ROUND_ID = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
const ROUND_ID_FCDC165 = "0193f6a2-7c1e-7a10-8b2c-4d5e6f708192";

function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= BigInt(byte);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

const PLAYER_ID = "0193f6a2-7c1e-7d40-be5f-708192031425";
const REQ = "3f8e2b9a-1c4d-4e5f-9a6b-7c8d9e0f1a2c";
const authOk = (p: unknown) => ({ v: 1, t: "auth.ok", seq: 2, ts: "1731940000180", re: REQ, p });

describe("auth.ok amendment (P8-8)", () => {
  it("the protocol is still a draft", () => {
    expect(PROTOCOL_STATUS).toBe("draft");
  });

  it("auth.ok lists exactly playerId and player, both optional", () => {
    const keys = Object.keys(AuthOkPayload._def.schema.shape).sort();
    expect(keys).toEqual(["player", "playerId"]);
    expect(AuthOkPayload.safeParse({ playerId: PLAYER_ID }).success).toBe(true);
  });

  it("an acknowledgement without identity and without state is refused (decode and encode)", () => {
    expect(AuthOkPayload.safeParse({}).success).toBe(false);
    const frame = JSON.stringify(authOk({}));
    expect(decodeServerFrame(frame)).toMatchObject({ ok: false, code: "malformed" });
    expect(encodeServerFrame(authOk({}) as never)).toMatchObject({ ok: false, code: "malformed" });
  });

  it("the new frame round-trips byte for byte and decodes to the player id", () => {
    const frame = golden(AMENDMENT_FRAME);
    const decoded = decodeServerFrame(frame);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok || decoded.msg.t !== "auth.ok") throw new Error("not auth.ok");
    expect(decoded.msg.p).toEqual({ playerId: PLAYER_ID });
    expect("player" in decoded.msg.p).toBe(false);
    expect(encodeServerFrame(decoded.msg)).toEqual({ ok: true, frame });
  });

  it("the earlier { player } frame still decodes unchanged", () => {
    const decoded = decodeServerFrame(golden("auth.ok"));
    expect(decoded.ok).toBe(true);
    if (decoded.ok && decoded.msg.t === "auth.ok") {
      expect(decoded.msg.p.player?.balanceMinor).toBe("100000");
      expect(decoded.msg.p.playerId).toBeUndefined();
    }
  });

  it("the server encoder refuses placeholder financial fields beside playerId", () => {
    for (const extra of [
      { balanceMinor: "0" },
      { currency: "AQC" },
      { ledgerSeq: "0" },
      { kind: "guest" },
      { sessionId: PLAYER_ID },
    ]) {
      const r = encodeServerFrame(authOk({ playerId: PLAYER_ID, ...extra }) as never);
      expect(r).toMatchObject({ ok: false, code: "malformed" });
    }
  });

  it("a partial (placeholder) wallet state is refused: player is all or nothing", () => {
    const r = encodeServerFrame(
      authOk({ playerId: PLAYER_ID, player: { currency: "AQC", balanceMinor: "0" } }) as never,
    );
    expect(r).toMatchObject({ ok: false, code: "malformed" });
  });

  it("player ids are canonical lower-case UUIDs", () => {
    expect(PlayerIdSchema.safeParse(PLAYER_ID).success).toBe(true);
    for (const bad of [PLAYER_ID.toUpperCase(), "", "guest", `${PLAYER_ID} `, 7, null]) {
      expect(PlayerIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("auth.ok stays a session message, never broadcastable", () => {
    expect(Object.keys(SESSION_SERVER_MESSAGES)).toContain("auth.ok");
    expect(Object.keys(PUBLIC_SERVER_MESSAGES)).not.toContain("auth.ok");
    expect(SESSION_SERVER_MESSAGES["auth.ok"].re).toBe("required");
  });

  it("auth.resume is unchanged: strict, ticket only; a client cannot name a player", () => {
    expect(Object.keys(AuthResumePayload.shape)).toEqual(["ticket"]);
    const ticket = "q7Lk2V9xPz4mN8bR1cT6yW";
    const withId = JSON.stringify({
      v: 1,
      t: "auth.resume",
      id: REQ,
      p: { ticket, playerId: PLAYER_ID },
    });
    expect(decodeClientFrame(withId)).toMatchObject({ ok: false, code: "malformed" });
  });
});

describe("pre-amendment golden frames (compatibility)", () => {
  const preAmendment = GOLDEN_V1.filter((g) => g.name !== AMENDMENT_FRAME);

  it("the amendment added exactly one frame", () => {
    expect(GOLDEN_V1.length).toBe(PRE_AMENDMENT_COUNT + 1);
    expect(preAmendment.length).toBe(PRE_AMENDMENT_COUNT);
  });

  it("the 44 earlier frames differ from commit fcdc165 in the round id only, in the same order", () => {
    const fingerprint = fnv1a64(
      JSON.stringify(
        preAmendment.map((g) => [
          g.name,
          g.direction,
          g.frame.replaceAll(ROUND_ID, ROUND_ID_FCDC165),
        ]),
      ),
    );
    expect(fingerprint).toBe(PRE_AMENDMENT_FINGERPRINT);
  });

  it("every earlier frame still decodes", () => {
    for (const g of preAmendment) {
      const r = g.direction === "server" ? decodeServerFrame(g.frame) : decodeClientFrame(g.frame);
      expect(r.ok, g.name).toBe(true);
    }
  });
});
