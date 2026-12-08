// OD-18.18 S-5: WindowLimiter capacity hardening (limits.ts). PLAY MONEY ONLY.
//
// The security property checked throughout ("fits its windows"): a key's admitted events split
// into consecutive periods of at most `max` events, each period beginning at least `windowMs`
// after the previous one began. The fixed-window limiter without eviction meets it with periods
// of exactly `windowMs`. Eviction may lengthen a period (more restriction); it must never let a
// period hold more than `max` events or let the next one begin early.

import { describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { AddressLimiter, SHADOW_SLOTS, WindowLimiter } from "../../src/identity/limits";
import { IDENTITY_DEFAULTS, IdentityService } from "../../src/identity/service";
import { newSecret } from "../../src/identity/tokens";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";

const W = 1000;

const takeN = (l: WindowLimiter, key: string, n: number) =>
  Array.from({ length: n }, () => l.take(key));

/** Whether non-decreasing event times fit the windows (see the header); exact, by DP. */
function fitsWindows(times: readonly number[], max: number, windowMs: number): boolean {
  const n = times.length;
  const ok: boolean[] = new Array<boolean>(n + 1).fill(false);
  ok[n] = true;
  for (let i = n - 1; i >= 0; i--) {
    if (n - i <= max) {
      ok[i] = true; // the rest fits in one last period
      continue;
    }
    for (let k = i + 1; k <= i + max; k++) {
      if (times[k]! >= times[i]! + windowMs && ok[k]) {
        ok[i] = true;
        break;
      }
    }
  }
  return ok[0]!;
}

/** What plain eviction would do (NOT the implementation): forget the oldest counter below its limit. */
class ForgettingLimiter {
  private readonly m = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly now: () => number,
    private readonly maxKeys: number,
  ) {}

  take(key: string): boolean {
    const t = this.now();
    let c = this.m.get(key);
    if (c !== undefined && c.resetAt <= t) {
      this.m.delete(key);
      c = undefined;
    }
    if (c === undefined) {
      for (const [k, v] of this.m) if (v.resetAt <= t) this.m.delete(k);
      if (this.m.size >= this.maxKeys) {
        const victim = [...this.m].find(([, v]) => v.count < this.max);
        if (victim === undefined) return false;
        this.m.delete(victim[0]);
      }
      this.m.set(key, { count: 1, resetAt: t + W });
      return true;
    }
    if (c.count >= this.max) return false;
    c.count += 1;
    return true;
  }
}

/** Key "x" tries once every 25 ms for 5 windows; 40 never-seen keys arrive after each try. */
function floodAround(take: (key: string) => boolean, clock: { t: number }): number[] {
  const admitted: number[] = [];
  let fresh = 0;
  for (clock.t = 0; clock.t < 5 * W; clock.t += 25) {
    if (take("x")) admitted.push(clock.t);
    for (let i = 0; i < 40; i++) take(`flood-${fresh++}`);
  }
  return admitted;
}

function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the window checker (test oracle)", () => {
  it("accepts exactly the sequences a non-evicting fixed-window limiter could admit, or stricter", () => {
    expect(fitsWindows([0, 0], 2, W)).toBe(true);
    expect(fitsWindows([0, 0, 0], 2, W)).toBe(false);
    expect(fitsWindows([0, 0, W], 2, W)).toBe(true);
    expect(fitsWindows([0, 0, W - 1], 2, W)).toBe(false);
    expect(fitsWindows([0, 999, 1000, 1001], 2, W)).toBe(true);
    expect(fitsWindows([0, 999, 1000, 1001, 1999], 2, W)).toBe(false);
    expect(fitsWindows([0, 999, 1500, 2600], 2, W)).toBe(true); // a period longer than W is fine
  });
});

describe("WindowLimiter at its capacity (OD-18.18 S-5)", () => {
  it("defaults are unchanged; at the 100,000-key bound with nothing evictable a new key is refused", () => {
    expect(IDENTITY_DEFAULTS).toEqual({
      sessionIdleSeconds: 86_400,
      sessionAbsoluteSeconds: 604_800,
      ticketTtlSeconds: 30,
      ticketsPerSession: { max: 10, windowMs: 60_000 },
      guestsPerAddress: { max: 5, windowMs: 600_000 },
      failuresPerAddress: { max: 20, windowMs: 60_000 },
      logoutsPerAddress: { max: 10, windowMs: 60_000 },
    });
    expect(SHADOW_SLOTS).toBe(131_072);
    let t = 0;
    // max 1: every counter is at its limit as soon as it exists, so none may be evicted.
    const l = new WindowLimiter({ max: 1, windowMs: W }, () => t);
    for (let i = 0; i < 100_000; i++) if (!l.take(`k${i}`)) throw new Error(`k${i}`);
    expect(l.size).toBe(100_000);
    expect(l.blocked("new")).toBe(true); // fail closed
    expect(l.take("new")).toBe(false);
    expect(l.blocked("k0")).toBe(true);
    expect(l.blocked("k99999")).toBe(true);
    expect(l.size).toBe(100_000);
    t = W - 1;
    expect(l.take("new")).toBe(false);
    t = W; // every window ends exactly now: pruned, not evicted
    expect(l.blocked("new")).toBe(false);
    expect(l.take("new")).toBe(true);
    expect(l.size).toBe(1);
  });

  it("evicts only counters below their limit, oldest first; a counter at its limit is never evicted", () => {
    let t = 0;
    // One shadow slot: every key without a live counter shares it (the worst case).
    const l = new WindowLimiter({ max: 3, windowMs: W }, () => t, 3, 1);
    expect(takeN(l, "a", 3)).toEqual([true, true, true]); // at its limit: a lockout
    t = 1;
    l.take("b"); // 1 of 3: the oldest counter below its limit
    t = 2;
    expect(takeN(l, "c", 2)).toEqual([true, true]); // 2 of 3
    t = 3;
    expect(l.take("d")).toBe(true); // full: b is evicted, not a (older, but at its limit)
    expect(l.size).toBe(3);
    expect(l.blocked("a")).toBe(true);
    expect(takeN(l, "c", 2)).toEqual([true, false]); // c kept its count
    // b comes back from its slot (1 of 3), not from 0; d is evicted to make room.
    expect(takeN(l, "b", 3)).toEqual([true, true, false]);
    // Every live counter is at its limit now: d and any new key are refused (fail closed).
    expect(l.blocked("d")).toBe(true);
    expect(l.take("d")).toBe(false);
    expect(l.blocked("e")).toBe(true);
    expect(l.take("e")).toBe(false);
    expect([l.blocked("a"), l.blocked("b"), l.blocked("c")]).toEqual([true, true, true]);
    expect(l.size).toBe(3);
    t = W; // a's window ends exactly now: it is pruned and e gets a counter
    expect(l.take("e")).toBe(true);
    expect([l.blocked("b"), l.blocked("c")]).toEqual([true, true]);
  });

  it("an evicted key comes back with at least its count, and its window ends no earlier", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 5, windowMs: W }, () => t, 2);
    expect(takeN(l, "x", 2)).toEqual([true, true]); // 2 of 5; window [0, W)
    t = 100;
    l.take("y");
    t = 200;
    expect(l.take("z")).toBe(true); // full: x (oldest below its limit) is evicted into its slot
    expect(l.size).toBe(2);
    t = 300; // x comes back; y is evicted to make room
    expect(takeN(l, "x", 4)).toEqual([true, true, true, false]); // 3 more, not 5
    t = W; // x's first window would have ended here; it now ends at 300 + W
    expect(l.take("x")).toBe(false);
    t = 300 + W - 1;
    expect(l.blocked("x")).toBe(true);
    t = 300 + W;
    expect(l.blocked("x")).toBe(false);
    expect(l.take("x")).toBe(true);
  });

  it("a slot keeps the largest count merged into it: a later, smaller one cannot lower it", () => {
    const l = new WindowLimiter({ max: 5, windowMs: W }, () => 0, 2, 1);
    expect(takeN(l, "A", 3)).toEqual([true, true, true]); // 3 of 5
    l.take("B"); // 1 of 5
    expect(l.take("N1")).toBe(true); // full: A goes to the slot (3)
    expect(l.take("N2")).toBe(true); // full: B goes to the slot (1), which must stay at 3
    expect(takeN(l, "A", 3)).toEqual([true, true, false]); // A: 2 more, never 5 − 1
  });

  it("repeated returns of an evicted key never add up to more than its budget", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 4, windowMs: W }, () => t, 2);
    const admitted: number[] = [];
    let fresh = 0;
    for (; t < 3 * W; t += 10) {
      if (l.take("x")) admitted.push(t);
      l.take(`other-${fresh++}`); // each new key evicts x while x is below its limit
      l.take(`other-${fresh++}`);
    }
    expect(admitted.length).toBeGreaterThan(0);
    expect(fitsWindows(admitted, 4, W)).toBe(true);
  });

  it("flooding never-seen keys cannot reset a key's window (exploit attempt)", () => {
    const clock = { t: 0 };
    // Plain eviction (forgetting the counter) is exploitable: x gets far more than 5 per window.
    const forgetting = new ForgettingLimiter(5, () => clock.t, 16);
    const naive = floodAround((k) => forgetting.take(k), clock);
    expect(fitsWindows(naive, 5, W)).toBe(false);
    expect(naive.length).toBeGreaterThan(100);
    for (const slots of [1, 8, SHADOW_SLOTS]) {
      const l = new WindowLimiter({ max: 5, windowMs: W }, () => clock.t, 16, slots);
      const admitted = floodAround((k) => l.take(k), clock);
      expect(admitted.length, `slots ${slots}`).toBeGreaterThan(0);
      expect(fitsWindows(admitted, 5, W), `slots ${slots}: ${admitted.join(",")}`).toBe(true);
      expect(l.size).toBeLessThanOrEqual(16);
    }
  });

  it("with nothing evictable a new key is refused; record() charges its slot instead of dropping", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 2, windowMs: W }, () => t, 2, 1);
    expect([...takeN(l, "a", 2), ...takeN(l, "b", 2)]).toEqual([true, true, true, true]);
    t = 500;
    expect(l.blocked("c")).toBe(true);
    expect(l.take("c")).toBe(false);
    l.record("c"); // two failures that happened while the limiter was full: charged, not dropped
    l.record("c");
    expect(l.size).toBe(2);
    t = W; // a and b end: there is room again, but c's failures still count until 500 + W
    expect(l.blocked("c")).toBe(true);
    expect(l.take("c")).toBe(false);
    expect(l.blocked("d")).toBe(true); // one slot: d shares it (collateral restriction, never relief)
    t = 500 + W - 1;
    expect(l.blocked("c")).toBe(true);
    t = 500 + W;
    expect(l.blocked("c")).toBe(false);
    expect(l.take("c")).toBe(true);
  });

  it("record() with room is take(): one count on the key's counter", () => {
    const l = new WindowLimiter({ max: 2, windowMs: W }, () => 0, 4);
    l.record("k");
    expect(l.blocked("k")).toBe(false);
    l.record("k");
    expect(l.blocked("k")).toBe(true);
    l.record("k"); // at its limit: not counted further, as take()
    expect(l.take("k")).toBe(false);
    expect(l.size).toBe(1);
  });

  it("expired counters are pruned before anything is evicted; a window ends exactly at its end", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 2, windowMs: W }, () => t, 2, 1);
    l.take("a"); // window [0, W)
    t = 10;
    l.take("b"); // window [10, W + 10)
    t = W; // a ends exactly now
    // a is pruned; nothing is evicted, so c inherits nothing from the (single, shared) slot.
    expect(takeN(l, "c", 3)).toEqual([true, true, false]);
    expect(takeN(l, "b", 2)).toEqual([true, false]); // b kept its counter
    const m = new WindowLimiter({ max: 1, windowMs: W }, () => t);
    t = 7;
    m.take("k");
    t = 7 + W - 1;
    expect([m.blocked("k"), m.take("k")]).toEqual([true, false]);
    t = 7 + W;
    expect([m.blocked("k"), m.take("k")]).toEqual([false, true]);
  });

  it("a clock that steps back never ends a window early (it only delays pruning)", () => {
    let t = 5000;
    const l = new WindowLimiter({ max: 2, windowMs: W }, () => t, 2, 1);
    expect(takeN(l, "a", 3)).toEqual([true, true, false]); // window ends at 6000
    l.take("b"); // 1 of 2, window ends at 6000
    t = 100; // the clock steps back
    expect(l.blocked("a")).toBe(true);
    expect(l.take("c")).toBe(true); // full: b is evicted into the slot
    expect(takeN(l, "b", 2)).toEqual([true, false]); // b: 2 of 2 before 6000, not a fresh window
    t = 5999;
    expect([l.blocked("a"), l.blocked("b")]).toEqual([true, true]);
    t = 6000;
    expect([l.take("a"), l.take("b")]).toEqual([true, true]);
  });

  it("a clock that steps back cannot shorten a shadow slot's window either", () => {
    let t = 5000;
    const l = new WindowLimiter({ max: 3, windowMs: W }, () => t, 2, 1);
    l.take("u"); // 1 of 3, window ends at 6000
    t = 100; // the clock steps back
    l.take("v"); // 1 of 3, window ends at 1100 (no slot is live yet)
    expect(l.take("n1")).toBe(true); // full: u goes to the slot, which now ends at 6000
    expect(l.take("n2")).toBe(true); // full: v goes to the slot, which must still end at 6000
    t = 1100; // v's and n1's windows have ended; u's has not
    expect(takeN(l, "u", 3)).toEqual([true, true, false]); // u starts from its 1, not from 0
  });

  it("compaction keeps every live counter: no capacity leaks after churn", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 2, windowMs: W }, () => t, 4);
    expect(takeN(l, "L", 2)).toEqual([true, true]); // at its limit, at the head of the queues
    for (let i = 0; i < 50; i++) l.take(`churn-${i}`); // each evicts the oldest counter below its limit
    expect(l.blocked("L")).toBe(true);
    t = 10 * W; // every window has ended: all four places must be usable again
    for (let i = 0; i < 4; i++) expect(takeN(l, `fresh-${i}`, 2)).toEqual([true, true]);
    expect(l.size).toBe(4);
  });

  it("randomized: no key exceeds its windows; blocked() predicts take(); the key bound holds", () => {
    // The operations are seeded; with more than one slot the slot assignment is secret-keyed per
    // limiter, so each run also explores a different assignment (the property holds for all).
    for (let seed = 1; seed <= 60; seed++) {
      const rnd = mulberry32(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const max = pick([1, 2, 3, 5]);
      const windowMs = pick([50, 200]);
      const maxKeys = pick([1, 2, 3, 5, 8]);
      const slots = pick([1, 3, 64]);
      const keys = 1 + Math.floor(rnd() * 20);
      let t = 0;
      const l = new WindowLimiter({ max, windowMs }, () => t, maxKeys, slots);
      const events = new Map<string, number[]>();
      const admit = (k: string) => events.set(k, [...(events.get(k) ?? []), t]);
      for (let step = 0; step < 2_000; step++) {
        t += Math.floor(rnd() * 12); // monotonic; often several operations at one instant
        const k = `k${Math.floor(rnd() * keys)}`;
        const wasBlocked = l.blocked(k);
        if (rnd() < 0.6) {
          const ok = l.take(k);
          if (ok === wasBlocked) throw new Error(`seed ${seed} step ${step}: blocked() vs take()`);
          if (ok) admit(k);
        } else {
          // A failure: admitted by the blocked() check, or one that raced past it.
          l.record(k);
          if (!wasBlocked) admit(k);
        }
        if (l.size > maxKeys) throw new Error(`seed ${seed} step ${step}: ${l.size} keys`);
      }
      for (const [k, ev] of events) {
        if (!fitsWindows(ev, max, windowMs)) throw new Error(`seed ${seed}: ${k} ${ev.join(",")}`);
      }
    }
  });

  it("under a long flood of distinct keys new keys end up refused (fail closed), never relieved", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 3, windowMs: W }, () => t, 4, 1);
    const results: boolean[] = [];
    for (let i = 0; i < 40; i++) results.push(l.take(`n${i}`));
    // The single slot climbs by one per generation of evictions until new keys arrive at the limit.
    expect(results.slice(0, 4)).toEqual([true, true, true, true]);
    expect(results.slice(-10)).toEqual(Array(10).fill(false));
    expect(l.size).toBe(4);
    t = W + W; // every counter and the slot have ended
    expect(takeN(l, "late", 3)).toEqual([true, true, true]);
  });

  it("pruning and eviction stay amortized O(1) at the default bound; the queues stay bounded", () => {
    let t = 0;
    const l = new WindowLimiter({ max: 1_000, windowMs: 60_000 }, () => t);
    for (let i = 0; i < 1_000; i++) for (let j = 0; j < 1_000; j++) l.take(`L${i}`); // lockouts
    for (let i = 0; i < 99_000; i++) l.take(`O${i}`);
    expect(l.size).toBe(100_000);
    const start = performance.now();
    for (let i = 0; i < 200_000; i++) {
      t += 0.01; // 2 s in all: nothing expires
      if (!l.take(`N${i}`)) throw new Error(`N${i}`);
    }
    const elapsed = performance.now() - start;
    expect(l.size).toBe(100_000);
    for (let i = 0; i < 1_000; i += 37) expect(l.blocked(`L${i}`)).toBe(true); // never evicted
    // White-box memory bound: each queue holds at most 2 × maxKeys + 1 references.
    const queues = l as unknown as Record<"byAge" | "belowLimit", { items: unknown[] }>;
    expect(queues.byAge.items.length).toBeLessThanOrEqual(200_001);
    expect(queues.belowLimit.items.length).toBeLessThanOrEqual(200_001);
    // A scan of all 100,000 counters per new key (the pre-S-5 prune) would take minutes.
    expect(elapsed).toBeLessThan(20_000);
  }, 60_000);

  it("validates the shadow table size", () => {
    const make = (n: number) => new WindowLimiter({ max: 1, windowMs: 1 }, () => 0, 1, n);
    for (const n of [0, -1, 1.5, 2 ** 24 + 1, Number.NaN])
      expect(() => make(n)).toThrow(RangeError);
    expect(() => make(1)).not.toThrow();
    expect(() => make(2 ** 24)).not.toThrow();
  });
});

describe("AddressLimiter at its capacity (S-4 keys under S-5)", () => {
  it("record() normalizes like take() and blocked(): one /64, IPv4 and its mapped form", () => {
    const l = new AddressLimiter({ max: 2, windowMs: W }, () => 0);
    l.record("2001:db8:0:1::1");
    l.record("2001:DB8:0:1:ffff::2");
    expect(l.blocked("2001:db8:0:1:abcd::")).toBe(true);
    expect(l.blocked("2001:db8:0:2::1")).toBe(false);
    l.record("::ffff:192.0.2.9");
    l.record("192.0.2.9");
    expect(l.blocked("::ffff:c000:209")).toBe(true);
    expect(l.blocked("192.0.2.10")).toBe(false);
    expect(l.size).toBe(2);
  });

  it("a /64 and an IPv4 address keep their counts through eviction, whatever the spelling", () => {
    const l = new AddressLimiter({ max: 3, windowMs: W }, () => 0, 2);
    expect([l.take("2001:db8:0:1::1"), l.take("2001:db8:0:1::2")]).toEqual([true, true]); // 2 of 3
    expect(l.take("192.0.2.9")).toBe(true); // 1 of 3
    expect(l.take("198.51.100.1")).toBe(true); // full: the /64 (oldest below its limit) is evicted
    // Another host of the evicted /64 comes back with its 2: one more, then refused.
    expect([l.take("2001:db8:0:1:ffff::9"), l.take("2001:db8:0:1::1")]).toEqual([true, false]);
    // The evicted IPv4 address, in its mapped spelling, comes back with at least its 1.
    const back = takeN(l, "::ffff:192.0.2.9", 4).filter(Boolean).length;
    expect(back).toBeGreaterThanOrEqual(1);
    expect(back).toBeLessThanOrEqual(2);
    expect(l.blocked("192.0.2.9")).toBe(true);
    expect(l.size).toBe(2);
  });

  it("fail closed at capacity applies to the normalized key", () => {
    const l = new AddressLimiter({ max: 1, windowMs: W }, () => 0, 2);
    expect([l.take("192.0.2.1"), l.take("2001:db8:0:1::1")]).toEqual([true, true]);
    expect(l.blocked("::ffff:192.0.2.1")).toBe(true); // its own counter
    expect(l.blocked("2001:db8:0:1::2")).toBe(true); // its /64's counter
    expect(l.blocked("192.0.2.2")).toBe(true); // a new key, nothing evictable
    expect(l.take("2001:db8:0:2::1")).toBe(false);
    expect(l.size).toBe(2);
  });
});

describe("IdentityService limits are unchanged by S-5 (defaults, injected monotonic clock)", () => {
  const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;

  async function guest(svc: IdentityService, address: string) {
    const g = await svc.createGuest(undefined, address);
    if (g.kind !== "created") throw new Error(g.kind);
    return g;
  }

  it("every failed credential goes through record(), so it is never dropped at capacity", async () => {
    const record = vi.spyOn(AddressLimiter.prototype, "record");
    const take = vi.spyOn(AddressLimiter.prototype, "take");
    try {
      const svc = new IdentityService(new MemoryIdentityStore());
      const a = "192.0.2.50";
      await svc.authenticateSession(newSecret(), a); // unknown session
      await svc.redeemTicket("not-a-ticket", a); // malformed ticket
      await svc.logout(`${SESSION_COOKIE}=bad`, a); // unreadable cookie
      await svc.logout(cookie(newSecret()), a); // unknown token
      expect(record.mock.calls).toEqual([[a], [a], [a], [a]]);
      expect(take.mock.calls).toEqual([[a]]); // the logout budget only
    } finally {
      record.mockRestore();
      take.mockRestore();
    }
  });

  it("guest creation: 5 per address per 10 min; /64 rotation and mapped IPv4 share the budget", async () => {
    let t = 0;
    const svc = new IdentityService(new MemoryIdentityStore(), { monotonic: () => t });
    const net = (i: number) => `2001:db8:0:1::${i + 1}`;
    const kinds: string[] = [];
    for (let i = 0; i < 6; i++) kinds.push((await svc.createGuest(undefined, net(i))).kind);
    expect(kinds).toEqual(["created", "created", "created", "created", "created", "rate-limited"]);
    const v4: string[] = [];
    for (let i = 0; i < 6; i++) {
      v4.push((await svc.createGuest(undefined, i % 2 ? "::ffff:192.0.2.1" : "192.0.2.1")).kind);
    }
    expect(v4).toEqual(["created", "created", "created", "created", "created", "rate-limited"]);
    expect((await svc.createGuest(undefined, "2001:db8:0:2::1")).kind).toBe("created");
    t = 600_000 - 1;
    expect((await svc.createGuest(undefined, net(9))).kind).toBe("rate-limited");
    t = 600_000;
    expect((await svc.createGuest(undefined, net(9))).kind).toBe("created");
  });

  it("failures: 20 per address per minute, then every credential from it is refused", async () => {
    let t = 0;
    const svc = new IdentityService(new MemoryIdentityStore(), { monotonic: () => t });
    const g = await guest(svc, "203.0.113.5");
    for (let i = 0; i < 20; i++) {
      const host = `2001:db8:0:1::${(i + 1).toString(16)}`; // rotating inside one /64
      expect(await svc.authenticateSession(newSecret(), host)).toEqual({ kind: "refused" });
    }
    const locked = "2001:db8:0:1:ffff::1";
    expect(await svc.sessionFromCookie(cookie(g.token), locked)).toEqual({ kind: "rate-limited" });
    expect((await svc.sessionFromCookie(cookie(g.token), "2001:db8:0:2::1")).kind).toBe("ok");
    t = 60_000 - 1;
    expect(await svc.sessionFromCookie(cookie(g.token), locked)).toEqual({ kind: "rate-limited" });
    t = 60_000;
    expect((await svc.sessionFromCookie(cookie(g.token), locked)).kind).toBe("ok");
  });

  it("logout: 10 per address per minute, lockout-exempt; unknown tokens count as failures", async () => {
    let t = 0;
    const svc = new IdentityService(new MemoryIdentityStore(), { monotonic: () => t });
    for (let i = 0; i < 10; i++) {
      expect(await svc.logout(cookie(newSecret()), "192.0.2.7")).toEqual({
        kind: "ended",
        revoked: false,
      });
    }
    expect(await svc.logout(cookie(newSecret()), "::ffff:192.0.2.7")).toEqual({
      kind: "rate-limited",
    });
    // The ten unknown tokens were ten failures: ten more lock the address out.
    for (let i = 0; i < 10; i++) await svc.authenticateSession(newSecret(), "192.0.2.7");
    expect(await svc.authenticateSession(newSecret(), "192.0.2.7")).toEqual({
      kind: "rate-limited",
    });
    // A locked-out address can still end its own session.
    const g = await guest(svc, "192.0.2.8");
    for (let i = 0; i < 20; i++) await svc.authenticateSession(newSecret(), "192.0.2.8");
    expect((await svc.sessionFromCookie(cookie(g.token), "192.0.2.8")).kind).toBe("rate-limited");
    expect(await svc.logout(cookie(g.token), "192.0.2.8")).toEqual({
      kind: "ended",
      revoked: true,
    });
    t = 60_000;
    expect((await svc.logout(cookie(newSecret()), "192.0.2.7")).kind).toBe("ended");
  });
});
