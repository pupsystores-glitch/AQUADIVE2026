// Public snapshot phase rules and private state (P8-1; docs/09 §12, §34.7, §34.8).
import { describe, expect, it } from "vitest";
import {
  MAX_BOOST_TICKS,
  MAX_BOOSTS_PER_TICK,
  MAX_NESTING_DEPTH,
  MAX_RECENT_RESULTS,
  MAX_SERVER_FRAME_BYTES,
} from "./limits";
import { decodeServerFrame, encodeServerFrame } from "./codec";
import {
  PlayerPrivateStateSchema,
  PublicSnapshotSchema,
  RecentResultsSchema,
  type SnapshotPhase,
} from "./snapshot";

const ROUND = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
const BET0 = "0193f6a2-7c1e-7b20-9c3d-5e6f70819203";
const BET1 = "0193f6a2-7c1e-7c30-ad4e-6f7081920314";
const HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const base = {
  schema: "public-snapshot",
  v: 1,
  roundId: ROUND,
  roundNumber: "18446",
  commitment: { fv: 1, chainIndex: "9999812", hash: HASH },
  feed: { players: 0, totalStakeMinor: "0", currency: "AQC", recent: [] },
  serverTimeMs: "1731940000123",
};
const betting = { closesAtServerMs: "1731940005123" };
const dive = { startServerMs: "1", tick: 433, multiplier: "1.8461", boost: "0", worldY: "1532.25" };
const world = { fromTick: 433, creatures: [] };
const crash = { tick: 913, multiplier: "3.64" };
const impact = { tick: 1206, jackpotMultiplier: "142.18" };
const bonusOpen = { pickClosesAtServerMs: "1731940032000" };
const bonusRevealed = { ...bonusOpen, chests: ["2.31", "7.04", "1.12"] };

const snap = (phase: SnapshotPhase, sections: Record<string, unknown>) => ({
  ...base,
  phase,
  ...sections,
});
const valid = (s: unknown) => PublicSnapshotSchema.safeParse(s).success;

describe("public snapshot: sections by phase", () => {
  it.each([
    ["betting", { betting }],
    ["diving", { dive }],
    ["diving", { dive, world }],
    ["crashed", { crash }],
    ["crashed", { dive, world, crash }],
    ["impact", { impact }],
    ["bonus", { impact, bonus: bonusOpen }],
    ["reveal", { impact, bonus: bonusRevealed }],
  ] as const)("accepts %s with its sections", (phase, sections) => {
    expect(valid(snap(phase, sections))).toBe(true);
  });

  it.each([
    ["betting without betting", "betting", {}],
    ["world during betting (W-C, rejected)", "betting", { betting, world }],
    ["dive during betting", "betting", { betting, dive }],
    ["diving without dive", "diving", { world }],
    ["crash during the dive", "diving", { dive, crash }],
    ["impact during the dive", "diving", { dive, impact }],
    ["crashed without crash", "crashed", { dive }],
    ["crash and impact together", "crashed", { crash, impact }],
    ["bonus without impact", "bonus", { bonus: bonusOpen }],
    ["chest values while the window is open", "bonus", { impact, bonus: bonusRevealed }],
    ["reveal without chest values", "reveal", { impact, bonus: bonusOpen }],
    ["betting section after the dive", "impact", { impact, betting }],
  ] as const)("rejects %s", (_name, phase, sections) => {
    expect(valid(snap(phase, sections))).toBe(false);
  });

  it("boost and depth may be absent, never null or empty (P8-5 amendment V-3)", () => {
    const { boost: _b, worldY: _y, ...bare } = dive;
    expect(valid(snap("diving", { dive: bare }))).toBe(true);
    expect(valid(snap("diving", { dive: { ...bare, boost: null } }))).toBe(false);
    expect(valid(snap("diving", { dive: { ...bare, worldY: "" } }))).toBe(false);
  });

  it("rejects an engine snapshot and an unknown phase", () => {
    expect(valid({ ...snap("betting", { betting }), schema: "engine" })).toBe(false);
    expect(valid(snap("ended" as SnapshotPhase, {}))).toBe(false);
  });

  it("strips fields outside the allow-list (crashAt never survives a parse)", () => {
    const parsed = PublicSnapshotSchema.parse({
      ...snap("diving", { dive }),
      crashAt: 7.1,
      terminalTick: 1200,
    });
    expect(parsed).not.toHaveProperty("crashAt");
    expect(parsed).not.toHaveProperty("terminalTick");
  });
});

describe("published boosts (P8-6 phase 2 amendment)", () => {
  const diving = (boostTicks: unknown, fields: object = {}) =>
    valid(snap("diving", { dive: { ...dive, ...fields, boostTicks } }));

  it("accepts none, one, one on the sample's tick and the full length, unchanged", () => {
    for (const list of [[], [1], [12, 433], [120, 347, 347], [1, 1, 1, 433, 433, 433]]) {
      const parsed = PublicSnapshotSchema.parse(
        snap("diving", { dive: { ...dive, boostTicks: list } }),
      );
      expect(parsed.dive!.boostTicks).toEqual(list);
    }
    const full = Array.from({ length: MAX_BOOST_TICKS }, (_, i) => i + 1);
    expect(diving(full)).toBe(true);
    expect(diving([...full, MAX_BOOST_TICKS + 1])).toBe(false);
  });

  it("one tick at most three times, wherever it stands in the list", () => {
    expect(MAX_BOOSTS_PER_TICK).toBe(3);
    for (const [before, after] of [
      [[], []],
      [[3, 3], [9]],
      [
        [3, 3, 3],
        [6, 6, 6],
      ],
    ]) {
      expect(diving([...before!, 5, 5, 5, ...after!])).toBe(true);
      expect(diving([...before!, 5, 5, 5, 5, ...after!])).toBe(false);
    }
    // The total keeps its limit, however the boosts are spread.
    const full = Array.from({ length: MAX_BOOST_TICKS }, (_, i) => 1 + Math.floor(i / 3));
    expect(diving(full)).toBe(true);
    expect(diving([...full, 400])).toBe(false);
  });

  it("absent is not empty: an earlier snapshot is valid and stays without the list", () => {
    const parsed = PublicSnapshotSchema.parse(snap("diving", { dive }));
    expect(parsed.dive).not.toHaveProperty("boostTicks");
    // The ordering rules below are for snapshots with the list only.
    expect(valid(snap("crashed", { dive: { ...dive, tick: 914 }, crash }))).toBe(true);
  });

  it.each([
    ["a fourth boost on one tick", [5, 5, 5, 5]],
    ["a falling order", [9, 5]],
    ["a tick that comes back later", [5, 9, 5]],
    ["tick 0 (the dive's start)", [0]],
    ["a negative tick", [-1]],
    ["a fraction", [5.5]],
    ["text", ["5"]],
    ["null inside", [null]],
    ["a boost after the sample", [434]],
    ["null", null],
    ["an object", {}],
    ["a number", 3],
  ])("rejects %s while diving", (_name, list) => {
    expect(diving(list)).toBe(false);
  });

  it.each([
    ["crashed", { crash }, crash.tick],
    ["impact", { impact }, impact.tick],
    ["bonus", { impact, bonus: bonusOpen }, impact.tick],
    ["reveal", { impact, bonus: bonusRevealed }, impact.tick],
  ] as const)("%s: up to the published ending, never past it", (phase, sections, end) => {
    const at = (boostTicks: number[], tick = 433) =>
      valid(snap(phase, { ...sections, dive: { ...dive, tick, boostTicks } }));
    expect(at([12, 433, end])).toBe(true);
    expect(at([12, end + 1])).toBe(false);
    expect(at([], end)).toBe(true);
    expect(at([], end + 1)).toBe(false);
  });

  it("has no place before the dive", () => {
    expect(valid(snap("betting", { betting, boostTicks: [] }))).toBe(true); // stripped
    expect(
      PublicSnapshotSchema.parse(snap("betting", { betting, boostTicks: [5] })),
    ).not.toHaveProperty("boostTicks");
    expect(valid(snap("betting", { betting, dive: { ...dive, boostTicks: [] } }))).toBe(false);
  });

  it("the longest list travels in a frame, and the encoder refuses an invalid one", () => {
    const frame = (boostTicks: number[]) =>
      encodeServerFrame({
        ...{
          v: 1,
          t: "sync.snapshot",
          seq: 1,
          ts: "1",
          re: "0193f6a2-8000-7000-a000-000000000001",
        },
        p: { snapshot: snap("diving", { dive: { ...dive, tick: 1290, boostTicks } }) },
      } as unknown as Parameters<typeof encodeServerFrame>[0]);
    const list = Array.from({ length: MAX_BOOST_TICKS }, (_, i) => 1290 - MAX_BOOST_TICKS + i);
    const e = frame(list);
    if (!e.ok) throw new Error(e.detail);
    expect(e.frame.length).toBeLessThan(MAX_SERVER_FRAME_BYTES / 20);
    expect(MAX_NESTING_DEPTH).toBeGreaterThanOrEqual(5);
    expect(decodeServerFrame(e.frame)).toMatchObject({
      ok: true,
      msg: { p: { snapshot: { dive: { boostTicks: list } } } },
    });
    expect(frame([1291]).ok).toBe(false);
  });
});

describe("recent results (P8-6 amendment)", () => {
  const entry = (n: number | string, fields: object = {}) => ({
    roundId: String(n).padStart(64, "a"),
    roundNumber: String(n),
    outcome: "crash",
    multiplier: "3.641234567890123",
    ...fields,
  });
  const ok = (list: unknown) => RecentResultsSchema.safeParse(list).success;

  it("accepts an empty list, gaps in the numbers and the full length, and keeps exact values", () => {
    expect(ok([])).toBe(true);
    const list = [entry(18446), entry(12, { outcome: "jackpot", multiplier: "142.18" }), entry(9)];
    expect(RecentResultsSchema.parse(list)).toEqual(list);
    const full = Array.from({ length: MAX_RECENT_RESULTS }, (_, i) => entry(100 - i));
    expect([MAX_RECENT_RESULTS, ok(full)]).toEqual([12, true]);
    expect(ok([...full, entry(1)])).toBe(false);
  });

  it.each([
    ["oldest first", [entry(1), entry(2)]],
    ["10 after 9 (numbers, not text)", [entry(9), entry(10)]],
    ["a repeated round", [entry(2), entry(2)]],
    ["one id under two numbers", [entry(2), entry(1, { roundId: entry(2).roundId })]],
    ["an unknown outcome", [entry(2, { outcome: "unknown" })]],
    ["an interrupted round", [entry(2, { outcome: "interrupted" })]],
    ["a number as multiplier", [entry(2, { multiplier: 3.64 })]],
    ["a multiplier below 1", [entry(2, { multiplier: "0.5" })]],
    ["no multiplier", [entry(2, { multiplier: undefined })]],
    ["a UUID round id", [entry(2, { roundId: BET0 })]],
    ["a bad round number", [entry("x"), entry("y")]],
    ["null", null],
    ["an object", {}],
  ])("rejects %s", (_name, list) => {
    expect(ok(list)).toBe(false);
  });
});

describe("player private state", () => {
  const player = {
    currency: "AQC",
    balanceMinor: "100028",
    ledgerSeq: "41",
    round: {
      roundId: ROUND,
      bets: [
        { state: "open", slot: 0, betId: BET0, amountMinor: "500" },
        {
          state: "cashedOut",
          slot: 1,
          betId: BET1,
          amountMinor: "200",
          tick: 912,
          multiplier: "3.6411",
          payoutMinor: "728",
        },
      ],
    },
    pendingRequestIds: [],
  };

  it("accepts own bets by state", () => {
    expect(PlayerPrivateStateSchema.safeParse(player).success).toBe(true);
    for (const bet of [
      { state: "lost", slot: 0, betId: BET0, amountMinor: "500" },
      { state: "voided", slot: 0, betId: BET0, amountMinor: "500" },
      {
        state: "jackpotPending",
        slot: 0,
        betId: BET0,
        amountMinor: "500",
        jackpotMultiplier: "142.18",
        bonusEligible: true,
      },
      {
        state: "jackpotSettled",
        slot: 0,
        betId: BET0,
        amountMinor: "500",
        finalMultiplier: "159.24",
        payoutMinor: "79620",
      },
    ]) {
      expect(
        PlayerPrivateStateSchema.safeParse({ ...player, round: { roundId: ROUND, bets: [bet] } })
          .success,
      ).toBe(true);
    }
  });

  it("rejects two bets on one slot, a third bet, and a cashout without its fields", () => {
    const open0 = { state: "open", slot: 0, betId: BET0, amountMinor: "500" };
    const reject = (bets: unknown[]) =>
      PlayerPrivateStateSchema.safeParse({ ...player, round: { roundId: ROUND, bets } }).success;
    expect(reject([open0, open0])).toBe(false);
    expect(reject([open0, { ...open0, slot: 1 }, { ...open0, slot: 1 }])).toBe(false);
    expect(reject([{ state: "cashedOut", slot: 0, betId: BET0, amountMinor: "500" }])).toBe(false);
  });

  it("rejects too many pending request ids", () => {
    const ids = Array.from({ length: 9 }, () => "0193f6a2-8000-7000-a000-000000000001");
    expect(PlayerPrivateStateSchema.safeParse({ ...player, pendingRequestIds: ids }).success).toBe(
      false,
    );
  });
});
