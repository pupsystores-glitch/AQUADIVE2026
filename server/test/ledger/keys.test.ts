// P8-9a business keys and content digests (contract L-5).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  betKey,
  commandFieldError,
  commandOfRecord,
  digestOf,
  DIGEST_VERSION,
  grantKey,
  isAuthorityEpoch,
  isLedgerId,
  isRoundNumber,
  keyOf,
  MAX_INT64,
  parseGrantKey,
  replenishKey,
  type LedgerCommand,
} from "../../src/ledger/keys";
import { MAX_MINOR } from "../../src/ledger/money";

const PLAYER = "0190a0b0-0000-7000-8000-000000000001";
const BET = "0190a0b0-0000-7000-8000-0000000000b1";

const REQUEST = "0190a0b0-0000-4000-8000-0000000000c1";
const replenish: LedgerCommand = {
  kind: "replenish",
  playerId: PLAYER,
  requestId: REQUEST,
  currency: "AQC",
  amountMinor: 50_000n,
};

const stake: LedgerCommand = {
  kind: "stake",
  betId: BET,
  playerId: PLAYER,
  currency: "AQC",
  stakeMinor: 100n,
  roundNumber: 7n,
};

describe("idempotency keys (L-5)", () => {
  it("derives exactly the ratified key per business fact", () => {
    expect(grantKey(PLAYER)).toBe(`grant:${PLAYER}:initial`);
    expect(keyOf({ kind: "grant", playerId: PLAYER, currency: "AQC", amountMinor: 1n })).toBe(
      `grant:${PLAYER}:initial`,
    );
    expect(keyOf(stake)).toBe(`stake:${BET}`);
    expect(keyOf({ kind: "cashout", betId: BET, payoutMinor: 1n })).toBe(`cashout:${BET}`);
    expect(keyOf({ kind: "jackpot", betId: BET, payoutMinor: 1n })).toBe(`jackpot:${BET}`);
    expect(keyOf({ kind: "loss", betId: BET })).toBe(`loss:${BET}`);
    expect(keyOf({ kind: "void", betId: BET })).toBe(`void:${BET}`);
    expect(betKey("stake", BET)).toBe(`stake:${BET}`);
  });

  it("loss keys are per bet, never per round (C9 G2)", () => {
    const other = "0190a0b0-0000-7000-8000-0000000000b2";
    expect(keyOf({ kind: "loss", betId: BET })).not.toBe(keyOf({ kind: "loss", betId: other }));
  });

  it("the grant key does not name the currency or the amount: one initial grant per player", () => {
    const a = keyOf({ kind: "grant", playerId: PLAYER, currency: "AQC", amountMinor: 1n });
    const b = keyOf({ kind: "grant", playerId: PLAYER, currency: "XQA", amountMinor: 2n });
    expect(a).toBe(b);
  });
});

describe("replenishment requests (G2-3)", () => {
  const OTHER = "0190a0b0-0000-7000-8000-000000000002";

  it("the key names the player and the request: one player's request id is nothing under another", () => {
    expect(keyOf(replenish)).toBe(`grant:${PLAYER}:replenish:${REQUEST}`);
    expect(replenishKey(PLAYER, REQUEST)).toBe(keyOf(replenish));
    expect(replenishKey(OTHER, REQUEST)).not.toBe(keyOf(replenish));
    expect(replenishKey(PLAYER, PLAYER)).not.toBe(grantKey(PLAYER));
  });

  it("a request id is a canonical lowercase UUID, or the command is malformed", () => {
    expect(commandFieldError(replenish)).toBeNull();
    for (const requestId of [
      "",
      "initial",
      REQUEST.toUpperCase(),
      ` ${REQUEST}`,
      `${REQUEST}\n`,
      `${REQUEST}:x`,
      REQUEST.replaceAll("-", ""),
      null,
      undefined,
      7,
      [REQUEST],
    ]) {
      const bad = { ...replenish, requestId } as LedgerCommand;
      expect(commandFieldError(bad), String(requestId)).toBe("request-id");
    }
    expect(commandFieldError({ ...replenish, playerId: "x" })).toBe("player-id");
  });

  it("parseGrantKey reads exactly the two grant keys", () => {
    expect(parseGrantKey(grantKey(PLAYER))).toEqual({ playerId: PLAYER, requestId: null });
    expect(parseGrantKey(keyOf(replenish))).toEqual({ playerId: PLAYER, requestId: REQUEST });
    for (const bad of [
      "",
      `grant:${PLAYER}`,
      `grant:${PLAYER}:initial:`,
      `grant:${PLAYER}:initial:${REQUEST}`,
      `grant:${PLAYER}:replenish`,
      `grant:${PLAYER}:replenish:`,
      `grant:${PLAYER}:replenish:x`,
      `grant:${PLAYER}:replenish:${REQUEST}:`,
      `grant:x:replenish:${REQUEST}`,
      `stake:${BET}`,
    ]) {
      expect(parseGrantKey(bad), bad).toBeNull();
    }
  });

  it("the digest covers the request, the player and the amount, and is not an initial grant's", () => {
    const d = digestOf(replenish);
    expect(d).toBe(
      createHash("sha256")
        .update(
          JSON.stringify([DIGEST_VERSION, "replenish", PLAYER, "AQC", "50000", REQUEST]),
          "utf8",
        )
        .digest("hex"),
    );
    for (const v of [
      { ...replenish, requestId: OTHER },
      { ...replenish, playerId: OTHER },
      { ...replenish, amountMinor: 50_001n },
      { kind: "grant", playerId: PLAYER, currency: "AQC", amountMinor: 50_000n },
    ] as LedgerCommand[]) {
      expect(digestOf(v)).not.toBe(d);
    }
  });

  it("a committed grant's key decides which command it records", () => {
    const record = {
      kind: "grant" as const,
      playerId: PLAYER,
      currency: "AQC",
      betId: null,
      roundNumber: null,
      amountMinor: 50_000n,
    };
    expect(commandOfRecord({ ...record, key: keyOf(replenish) })).toEqual(replenish);
    const initial = { kind: "grant", playerId: PLAYER, currency: "AQC", amountMinor: 50_000n };
    expect(commandOfRecord({ ...record, key: grantKey(PLAYER) })).toEqual(initial);
    expect(commandOfRecord({ ...record, key: "grant:x" })).toEqual(initial);
  });
});

describe("identifiers", () => {
  it("accepts only canonical lowercase UUIDs, so no id can carry the key separator", () => {
    expect(isLedgerId(PLAYER)).toBe(true);
    for (const bad of [
      PLAYER.toUpperCase(),
      `{${PLAYER}}`,
      PLAYER.replace(/-/g, ""),
      `${PLAYER}:initial`,
      `x:${PLAYER.slice(2)}`,
      "",
      " " + PLAYER,
      42,
      null,
      undefined,
    ]) {
      expect(isLedgerId(bad), String(bad)).toBe(false);
    }
  });

  it("round numbers and epochs are bigint in [1, 2^63 − 1]", () => {
    expect(MAX_INT64).toBe(9_223_372_036_854_775_807n);
    for (const guard of [isRoundNumber, isAuthorityEpoch]) {
      expect(guard(1n)).toBe(true);
      expect(guard(MAX_INT64)).toBe(true);
      expect(guard(0n)).toBe(false);
      expect(guard(-1n)).toBe(false);
      expect(guard(MAX_INT64 + 1n)).toBe(false);
      expect(guard(1)).toBe(false);
    }
  });

  it("commandFieldError names the first malformed field", () => {
    expect(commandFieldError(stake)).toBeNull();
    expect(commandFieldError({ ...stake, betId: "nope" })).toBe("bet-id");
    expect(commandFieldError({ ...stake, playerId: "nope" })).toBe("player-id");
    expect(commandFieldError({ ...stake, currency: "aqc" })).toBe("currency");
    expect(commandFieldError({ ...stake, stakeMinor: 0n })).toBe("amount");
    expect(commandFieldError({ ...stake, stakeMinor: MAX_MINOR + 1n })).toBe("amount");
    expect(commandFieldError({ ...stake, roundNumber: 0n })).toBe("round-number");
    expect(commandFieldError({ kind: "cashout", betId: BET, payoutMinor: -1n })).toBe("amount");
    expect(commandFieldError({ kind: "void", betId: "x" })).toBe("bet-id");
    expect(
      commandFieldError({
        kind: "grant",
        playerId: PLAYER,
        currency: "AQC",
        amountMinor: 5 as never,
      }),
    ).toBe("amount");
  });
});

describe("content digests (L-5)", () => {
  it("is SHA-256 over the canonical JSON field list (known answer)", () => {
    const expected = createHash("sha256")
      .update(JSON.stringify([DIGEST_VERSION, "stake", BET, PLAYER, "AQC", "100", "7"]), "utf8")
      .digest("hex");
    expect(DIGEST_VERSION).toBe("aquadive.ledger.v1");
    expect(digestOf(stake)).toBe(expected);
    expect(digestOf(stake)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic and changes with every content field", () => {
    const d = digestOf(stake);
    expect(digestOf({ ...stake })).toBe(d);
    const variants: LedgerCommand[] = [
      { ...stake, betId: "0190a0b0-0000-7000-8000-0000000000b2" },
      { ...stake, playerId: "0190a0b0-0000-7000-8000-000000000002" },
      { ...stake, currency: "XQA" },
      { ...stake, stakeMinor: 101n },
      { ...stake, roundNumber: 8n },
    ];
    for (const v of variants) expect(digestOf(v)).not.toBe(d);
  });

  it("distinguishes kinds with the same fields", () => {
    expect(digestOf({ kind: "cashout", betId: BET, payoutMinor: 5n })).not.toBe(
      digestOf({ kind: "jackpot", betId: BET, payoutMinor: 5n }),
    );
    expect(digestOf({ kind: "loss", betId: BET })).not.toBe(digestOf({ kind: "void", betId: BET }));
  });

  it("covers the payout of a win and the amount of a grant", () => {
    expect(digestOf({ kind: "cashout", betId: BET, payoutMinor: 5n })).not.toBe(
      digestOf({ kind: "cashout", betId: BET, payoutMinor: 6n }),
    );
    const g = { kind: "grant", playerId: PLAYER, currency: "AQC" } as const;
    expect(digestOf({ ...g, amountMinor: 1n })).not.toBe(digestOf({ ...g, amountMinor: 10n }));
  });

  it("commandOfRecord rebuilds the command from a record, so key and digest can be re-derived", () => {
    const record = {
      kind: "stake" as const,
      key: `stake:${BET}`,
      playerId: PLAYER,
      currency: "AQC",
      betId: BET,
      roundNumber: 7n,
      amountMinor: 100n,
    };
    expect(commandOfRecord(record)).toEqual(stake);
    expect(commandOfRecord({ ...record, betId: null })).toBeNull();
    expect(commandOfRecord({ ...record, kind: "cashout", amountMinor: 250n })).toEqual({
      kind: "cashout",
      betId: BET,
      payoutMinor: 250n,
    });
    expect(commandOfRecord({ ...record, kind: "loss" })).toEqual({ kind: "loss", betId: BET });
  });
});
