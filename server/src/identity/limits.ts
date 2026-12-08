// In-memory fixed-window rate limits for identity operations (P8-8; docs/09 §9.5). PLAY MONEY ONLY.
//
// docs/09 §9.5: "In P8 MVP (single process) limits live in memory; with multiple gateways they
// move to Redis." Counters therefore reset on restart (documented, accepted for the MVP).
//
// Limits (count per window, by key):
//   ticketsPerSession        10 / 60 s per session           docs/09 §9.5 (/ws-ticket per session)
//   guestsPerAddress          5 / 600 s per remote address   PROVISIONAL (account farming, §9.2 I-1)
//   failuresPerAddress       20 / 60 s per remote address    PROVISIONAL (brute force, P8-8 security)
//   logoutsPerAddress        10 / 60 s per remote address    PROVISIONAL (logout statements, S-3)
// The three PROVISIONAL values are not in the approved table; §9.5 says limits are tuned after
// load tests. They are options of IdentityService, not hard-coded policy.
//
// "Per remote address" means per addressKey() (OD-18.18 S-4, address-key.ts): an IPv4 address,
// an IPv4-mapped IPv6 address as its IPv4, any other IPv6 address by its /64, and every
// malformed value under one shared key. AddressLimiter applies it, so a per-address limit can
// never be keyed by the raw text.
//
// Capacity (OD-18.18 S-5). Memory is bounded: at most `maxKeys` live counters, two queues of at
// most 2 × maxKeys + 1 references, and a fixed table of `shadowSlots` slots. Deleting a live
// counter would let its key open a fresh window early (up to `max` more events inside the window
// it had already used), so a live counter is never simply forgotten. A NEW key that finds the
// limiter full is handled in this order:
//   1. Expired counters are pruned (a counter has expired once its window end is <= now).
//   2. Otherwise the OLDEST counter still below its limit is evicted, and its state is merged into
//      its shadow slot (a keyed hash of the key): the slot keeps the largest count and the latest
//      window end of everything merged into it. A key with no live counter starts from its live
//      slot, so an evicted key comes back with at least the count it had and a window that ends
//      no earlier. Sharing a slot only ever adds restriction. Because a fresh key cannot be told
//      from an evicted one, it inherits too; under a long flood of distinct keys, slot counts
//      therefore climb and new keys arrive at their limit: availability degrades back toward
//      refusing new keys, never toward forgetting a count.
//   3. A counter at its limit (an active lockout, a spent guest / logout / ticket budget) is never
//      evicted. If every live counter is at its limit, the new key is refused (fail closed):
//      take() is false, blocked() is true, and record() charges the event to the key's slot, so a
//      failure that has already happened is never dropped.
// Counters are queued in creation order, which is expiry order (every window is `windowMs` long
// on the monotonic clock), so pruning and eviction take amortized constant time. A clock that
// steps back only delays pruning; no window ever ends earlier because of it.

import { createHash, randomBytes } from "node:crypto";
import { addressKey } from "./address-key";

export type MonotonicMs = () => number;

export interface WindowLimit {
  readonly max: number;
  readonly windowMs: number;
}

/** Shadow slots per limiter (S-5): 2 MiB, allocated on the first eviction or charge. */
export const SHADOW_SLOTS = 131_072;

interface Counter {
  readonly key: string;
  count: number;
  readonly resetAt: number;
  /** False once removed from the map (expired or evicted); queues then skip it. */
  live: boolean;
}

/** What a key with no live counter starts from when its slot is not live. */
const FRESH = Object.freeze({ count: 0, resetAt: -Infinity });

/**
 * A FIFO of counters with lazy removal: entries that fail `keep` are skipped by first() and
 * dropped by compaction. If `keep` holds for at most `bound` entries, it never holds more than
 * 2 × bound + 1 entries, and every operation takes amortized constant time.
 */
class CounterQueue {
  private items: Counter[] = [];
  private head = 0;

  constructor(
    private readonly bound: number,
    private readonly keep: (c: Counter) => boolean,
  ) {}

  push(c: Counter): void {
    if (
      this.items.length >= 2 * this.bound ||
      (this.head >= 64 && 2 * this.head >= this.items.length)
    ) {
      this.items = this.items.slice(this.head).filter(this.keep);
      this.head = 0;
    }
    this.items.push(c);
  }

  /** The oldest entry still kept; the ones before it are dropped. */
  first(): Counter | undefined {
    while (this.head < this.items.length) {
      const c = this.items[this.head]!;
      if (this.keep(c)) return c;
      this.head += 1;
    }
    return undefined;
  }
}

export class WindowLimiter {
  private readonly counters = new Map<string, Counter>();
  /** Every live counter, oldest (= earliest to expire) first. */
  private readonly byAge: CounterQueue;
  /** The live counters below the limit (the only eviction candidates), oldest first. */
  private readonly belowLimit: CounterQueue;
  /** Evicted and charged state by slot; null until first needed. */
  private shadow: { readonly count: Float64Array; readonly resetAt: Float64Array } | null = null;
  /** No shadow slot is live at or after this instant. */
  private shadowUntil = -Infinity;
  /** Secret prefix of the slot hash, so nobody outside this process can aim at a key's slot. */
  private readonly slotKey = randomBytes(32);

  constructor(
    private readonly limit: WindowLimit,
    private readonly now: MonotonicMs = () => performance.now(),
    private readonly maxKeys = 100_000,
    private readonly shadowSlots = SHADOW_SLOTS,
  ) {
    if (!Number.isSafeInteger(limit.max) || limit.max < 1) throw new RangeError("max");
    if (!Number.isSafeInteger(limit.windowMs) || limit.windowMs < 1) throw new RangeError("window");
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new RangeError("maxKeys");
    if (!Number.isSafeInteger(shadowSlots) || shadowSlots < 1 || shadowSlots > 2 ** 24) {
      throw new RangeError("shadowSlots");
    }
    this.byAge = new CounterQueue(maxKeys, (c) => c.live);
    this.belowLimit = new CounterQueue(maxKeys, (c) => c.live && c.count < limit.max);
  }

  /**
   * True iff an event for `key` would be refused now (does not count): its counter is at the
   * limit; or it has none and its shadow slot is at the limit; or it has none and the limiter is
   * full of counters at their limit (fail closed, S-5).
   */
  blocked(key: string): boolean {
    const t = this.now();
    const c = this.live(key, t);
    if (c !== undefined) return c.count >= this.limit.max;
    return this.inherited(key, t).count >= this.limit.max || !this.room(t, false);
  }

  /** Count one event for `key`; false (refused, not counted) exactly when blocked(key) is true. */
  take(key: string): boolean {
    return this.count(key, false);
  }

  /**
   * Count one event that has ALREADY happened (a failed credential). As take(), except that when
   * the limiter is full of counters at their limit, the event is charged to the key's shadow slot
   * instead of being dropped (S-5), so it still counts toward the key's limit.
   */
  record(key: string): void {
    this.count(key, true);
  }

  /** Live keys (for tests). */
  get size(): number {
    return this.counters.size;
  }

  private count(key: string, charge: boolean): boolean {
    const t = this.now();
    const max = this.limit.max;
    const c = this.live(key, t);
    if (c !== undefined) {
      if (c.count >= max) return false;
      c.count += 1;
      return true;
    }
    const from = this.inherited(key, t);
    if (from.count >= max) return false;
    if (!this.room(t, true)) {
      if (charge) this.charge(key, t);
      return false;
    }
    const counter: Counter = {
      key,
      count: from.count + 1,
      resetAt: Math.max(t + this.limit.windowMs, from.resetAt),
      live: true,
    };
    this.counters.set(key, counter);
    this.byAge.push(counter);
    if (counter.count < max) this.belowLimit.push(counter);
    return true;
  }

  /** The key's counter if its window has not ended; an ended one is removed. */
  private live(key: string, t: number): Counter | undefined {
    const c = this.counters.get(key);
    if (c === undefined || c.resetAt > t) return c;
    this.remove(c);
    return undefined;
  }

  private remove(c: Counter): void {
    this.counters.delete(c.key);
    c.live = false;
  }

  /**
   * Whether a new counter fits now; with `evict`, makes the room. Expired counters are removed;
   * a live counter is removed only below its limit, oldest first, and only into its slot.
   */
  private room(t: number, evict: boolean): boolean {
    if (this.counters.size < this.maxKeys) return true;
    for (let c = this.byAge.first(); c !== undefined && c.resetAt <= t; c = this.byAge.first()) {
      this.remove(c);
    }
    if (this.counters.size < this.maxKeys) return true;
    const victim = this.belowLimit.first();
    if (victim === undefined) return false;
    if (evict) {
      this.remove(victim);
      this.merge(victim, t);
    }
    return true;
  }

  /** The state a key with no live counter starts from: its slot if live, otherwise fresh. */
  private inherited(key: string, t: number): { readonly count: number; readonly resetAt: number } {
    const s = this.shadow;
    if (s === null || t >= this.shadowUntil) return FRESH;
    const i = this.slotOf(key);
    return s.resetAt[i]! > t ? { count: s.count[i]!, resetAt: s.resetAt[i]! } : FRESH;
  }

  /** Slot ⊇ evicted counter: the larger count and the later window end (an ended slot restarts). */
  private merge(c: Counter, t: number): void {
    const s = this.slots();
    const i = this.slotOf(c.key);
    const live = s.resetAt[i]! > t;
    s.count[i] = live ? Math.max(s.count[i]!, c.count) : c.count;
    s.resetAt[i] = Math.max(s.resetAt[i]!, c.resetAt);
    this.shadowUntil = Math.max(this.shadowUntil, s.resetAt[i]!);
  }

  /** One more event on the key's slot, whose window then lasts at least `windowMs` from now. */
  private charge(key: string, t: number): void {
    const s = this.slots();
    const i = this.slotOf(key);
    s.count[i] = (s.resetAt[i]! > t ? s.count[i]! : 0) + 1;
    s.resetAt[i] = Math.max(s.resetAt[i]!, t + this.limit.windowMs);
    this.shadowUntil = Math.max(this.shadowUntil, s.resetAt[i]!);
  }

  private slots(): { readonly count: Float64Array; readonly resetAt: Float64Array } {
    this.shadow ??= {
      count: new Float64Array(this.shadowSlots),
      resetAt: new Float64Array(this.shadowSlots).fill(-Infinity),
    };
    return this.shadow;
  }

  /** SHA-256(secret 32-byte prefix ‖ key): the slot is unpredictable outside this process. */
  private slotOf(key: string): number {
    const digest = createHash("sha256").update(this.slotKey).update(key).digest();
    return digest.readUInt32BE(0) % this.shadowSlots;
  }
}

/**
 * A WindowLimiter for a per-address limit (OD-18.18 S-4): the address is reduced to its
 * addressKey() before counting, so equivalent spellings, every address of one IPv6 /64, and
 * every malformed value share a counter. Limits, windows, the key bound, eviction and the
 * fail-closed rule are WindowLimiter's, unchanged.
 */
export class AddressLimiter extends WindowLimiter {
  override blocked(address: string): boolean {
    return super.blocked(addressKey(address));
  }

  override take(address: string): boolean {
    return super.take(addressKey(address));
  }

  override record(address: string): void {
    super.record(addressKey(address));
  }
}
