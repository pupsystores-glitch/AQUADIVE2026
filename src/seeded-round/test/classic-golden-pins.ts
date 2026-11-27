// REGRESSION PINS (E0 Classic preservation baseline): golden-replay records of the Classic V1
// round on the golden development chain (classic-golden-runner.ts: GOLDEN_CHAIN_LENGTH, GOLDEN_CASES).
// PUBLIC, NON-SECRET development values.
//
// Derived at HEAD 5c972d4 from a clean `git archive` copy (engine, shared, fairness and seeded-round
// sources unchanged), and independently verified before pinning:
//   - the same records from the working tree are byte-identical;
//   - every record hash agrees between node:crypto and the pure-TS reference SHA-256;
//   - crash point, jackpot, chests, draw counts and chest totals agree with a spec-only
//     implementation that imports nothing from src/ (qa/e0-classic-visual/harness/independent-check.mjs).
// The runner produces them, so they are a regression baseline, not an oracle on their own. Never
// regenerate them to make a test pass without the owner's approval of the change that moved them.

export interface ClassicGoldenPin {
  readonly outcome: "crash" | "floor";
  readonly crashAt: number;
  readonly jackpot: number | null;
  readonly chests: readonly [number, number, number] | null;
  readonly chosenChestId: 0 | 1 | 2 | null;
  readonly finalMultiplier: number | null;
  readonly milestones: {
    readonly diveStart: number;
    readonly terminal: number;
    readonly reveal: number | null;
    readonly pick: number | null;
    readonly end: number;
  };
  readonly drawCounts: {
    readonly crash: number;
    readonly jackpot: number;
    readonly chests: number;
    readonly world: number;
  };
  readonly eventsSha256: string;
  readonly traceSha256: string;
  readonly recordSha256: string;
}

export const CLASSIC_GOLDEN_PINS: Readonly<Record<string, ClassicGoldenPin>> = {
  "ordinary-crash": {
    outcome: "crash",
    crashAt: 3.2188396969350297,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1126, reveal: null, pick: null, end: 1270 },
    drawCounts: { crash: 2, jackpot: 0, chests: 0, world: 525 },
    eventsSha256: "c6a18aed82c683e832453d03ffc85c1632ad69014bcc1748f98cbdf1d83a9ea4",
    traceSha256: "2dc2d25f4e787a13744291b1342b45876d664f33315c493c0ee4098435bb41f3",
    recordSha256: "b6c4bcbbd0fe2ab9fa746793077a49ca6e7f29d622c8e9cb0a452ee776274453",
  },
  "instant-crash": {
    outcome: "crash",
    crashAt: 1,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 301, reveal: null, pick: null, end: 445 },
    drawCounts: { crash: 1, jackpot: 0, chests: 0, world: 0 },
    eventsSha256: "9085feb139ba417f9c64981e651c7ea96cb71545bd3ceb93d6d87befd0d7c98c",
    traceSha256: "12d0cb3647a26272e697a8d2f996bf3d5e13e5036f8d49779a1e43a170ff4654",
    recordSha256: "176439147c141a071eed093267bc78b4b7a337ca3fd6045a604b32c8c5c087fd",
  },
  "instant-crash-cashout-attempt": {
    outcome: "crash",
    crashAt: 1,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 301, reveal: null, pick: null, end: 445 },
    drawCounts: { crash: 1, jackpot: 0, chests: 0, world: 0 },
    eventsSha256: "fc1181e0c55a56b5c3ffcf6913be76d91264696feb29ac5575d9562565f4c9c6",
    traceSha256: "12d0cb3647a26272e697a8d2f996bf3d5e13e5036f8d49779a1e43a170ff4654",
    recordSha256: "f269a326d808783a95ec92157aeec2860cd9d761c34f61db834915ff625827c4",
  },
  "seafloor-pick-0": {
    outcome: "floor",
    crashAt: 9.294801024637904,
    jackpot: 144.28,
    chests: [1.72, 46.89, 3.45],
    chosenChestId: 0,
    finalMultiplier: 248.16,
    milestones: { diveStart: 300, terminal: 1590, reveal: 1674, pick: 1705, end: 1836 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 819 },
    eventsSha256: "7e01bdb18c613b208cf9cd0ecad2e92b09c7e972bc6dccd028698260f9a7fb92",
    traceSha256: "88b0db3c11a148504ccf2e2ad96168f500ec17dc76edbe8ea0c5a4bd0783b86c",
    recordSha256: "41e8f8d7db630e9a89ffe905d942c59242fa86bd304d657540b817bba858d395",
  },
  "seafloor-pick-1": {
    outcome: "floor",
    crashAt: 9.294801024637904,
    jackpot: 144.28,
    chests: [1.72, 46.89, 3.45],
    chosenChestId: 1,
    finalMultiplier: 6765.29,
    milestones: { diveStart: 300, terminal: 1590, reveal: 1674, pick: 1705, end: 1836 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 819 },
    eventsSha256: "42e3b46ce18ef956945a9141b057f87131e11c377ef8396bcb8c4d458f5df420",
    traceSha256: "62edd424b57d159850f491321c05d5c7f3f56a7696d3bab0ba2576fcbab41d5c",
    recordSha256: "4bd235bbac9cdb4beb3f05620b58cf37e10762654c7fcf409dd963fed4fff9af",
  },
  "seafloor-pick-2": {
    outcome: "floor",
    crashAt: 9.294801024637904,
    jackpot: 144.28,
    chests: [1.72, 46.89, 3.45],
    chosenChestId: 2,
    finalMultiplier: 497.77,
    milestones: { diveStart: 300, terminal: 1590, reveal: 1674, pick: 1705, end: 1836 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 819 },
    eventsSha256: "5cc41e0cee4e869c3cae8555ff5dba143de837cde24a2ebe5aff2ce3545eddd0",
    traceSha256: "78c97c2220aed7a6ccb5cbdda9c7f5990f7a2c1db01485e1a9d4465da19d097c",
    recordSha256: "57b7318f264ee6dec178610cec032aab324ac284dda696b0f9c5642254558c5f",
  },
  "seafloor-default-chest": {
    outcome: "floor",
    crashAt: 9.294801024637904,
    jackpot: 144.28,
    chests: [1.72, 46.89, 3.45],
    chosenChestId: 0,
    finalMultiplier: 248.16,
    milestones: { diveStart: 300, terminal: 1590, reveal: 1674, pick: 2034, end: 2166 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 819 },
    eventsSha256: "7565dd6c6d069a0fe29db36fdd61d29d40529ace667f2cb9bc185ee345b277b7",
    traceSha256: "f6259f0e83723d5dfd150561a927f9838d271d0f9b4c77644a2ca847c3dbce07",
    recordSha256: "e60f69869e5251663f73872ccf3e75d5ae3a7a2cbfb03cdc0ab546db296b00c3",
  },
  "seafloor-spectator": {
    outcome: "floor",
    crashAt: 9.294801024637904,
    jackpot: 144.28,
    chests: [1.72, 46.89, 3.45],
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1590, reveal: 1674, pick: null, end: 1806 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 819 },
    eventsSha256: "1044e962fcd9186d6cb5598c798dd9b1f6f16fd0c47925810712dce7d743ac89",
    traceSha256: "62da28add100ce94c3d1c4d357b9abeff2aae5f8d822d987f104bdb1c1e95993",
    recordSha256: "f1a49b490706e956b5c5f32021311725fd5a93bfa0af652ba2860b1e9c3b7e88",
  },
  "goldfish-boost": {
    outcome: "crash",
    crashAt: 3.955680895408673,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1262, reveal: null, pick: null, end: 1406 },
    drawCounts: { crash: 2, jackpot: 0, chests: 0, world: 651 },
    eventsSha256: "ddc0d47f01b094bebdad542ddf6e4f03bf9762d166b8dad3185fc0f2569e0cc1",
    traceSha256: "c398ee3db96814245fdc2965640281d206094e35b62b663d7fff0fea2b88205a",
    recordSha256: "7a2b519196dc080eddb5935842c68e2067bd35fb006f87d329337993143214ff",
  },
  "manual-cashout": {
    outcome: "crash",
    crashAt: 3.3504535671773628,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1154, reveal: null, pick: null, end: 1298 },
    drawCounts: { crash: 2, jackpot: 0, chests: 0, world: 532 },
    eventsSha256: "7f0fbdf01fa7123d09de8badb469abf1bb584d9a2a84e9d7d6f72930394e4967",
    traceSha256: "79a3208e397a7e8680033eb382c11eb572d0eece69449b5666a04bac0c064fe8",
    recordSha256: "f5d162a0227fe6833f5609aa6cc2f420668733a0d9e6f910bd09c8016cc0fd67",
  },
  "dual-bet-crash": {
    outcome: "crash",
    crashAt: 3.3504535671773628,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1154, reveal: null, pick: null, end: 1298 },
    drawCounts: { crash: 2, jackpot: 0, chests: 0, world: 532 },
    eventsSha256: "8ae87344ec17cce708c2a3e1323a802be04a3ff4115fc187b90954140f70d617",
    traceSha256: "79a3208e397a7e8680033eb382c11eb572d0eece69449b5666a04bac0c064fe8",
    recordSha256: "62087e0ec4423db9c1ae9d53622e8780801f9077214c9992cd5bba3796252ead",
  },
  "dual-bet-slot1-cashout": {
    outcome: "crash",
    crashAt: 3.3504535671773628,
    jackpot: null,
    chests: null,
    chosenChestId: null,
    finalMultiplier: null,
    milestones: { diveStart: 300, terminal: 1154, reveal: null, pick: null, end: 1298 },
    drawCounts: { crash: 2, jackpot: 0, chests: 0, world: 532 },
    eventsSha256: "22d9186030a88ebddc856b9f00c826c9f35753927365c0959da03d75ee0fd295",
    traceSha256: "79a3208e397a7e8680033eb382c11eb572d0eece69449b5666a04bac0c064fe8",
    recordSha256: "b098da72c2b87b45732d0d4134f2940ba4fc38b6ee37b4dc9cb62b6f102519f6",
  },
  "dual-bet-seafloor": {
    outcome: "floor",
    crashAt: 67.27620702735216,
    jackpot: 97.5,
    chests: [3.86, 5.28, 9.88],
    chosenChestId: 2,
    finalMultiplier: 963.3,
    milestones: { diveStart: 300, terminal: 1544, reveal: 1628, pick: 1674, end: 1805 },
    drawCounts: { crash: 2, jackpot: 2, chests: 6, world: 833 },
    eventsSha256: "3f681ec59cde51aa91c72596fb6ada7f01c1a847468b6b53a5e93de76f1bd987",
    traceSha256: "9709ec01bbbf20af8b81da75f98f15a7378339b6a8eaddcba0b1b0e292f82593",
    recordSha256: "8e340c8b792f0a8b553eeea1bd9c820775e76eb72201e7d3b2dc060d2b9d4167",
  },
};
