// Credential material (P8-8; docs/09 §9.3). PLAY MONEY ONLY.
//
// - Session tokens and WebSocket tickets are 256-bit values from the OS CSPRNG, written as
//   43-character base64url text. They are opaque: they encode nothing.
// - Only their SHA-256 digest is stored. A slow password hash is not needed: the input already
//   has 256 bits of entropy, so the digest cannot be inverted or brute-forced, and a database
//   leak does not yield usable credentials.
// - A presented credential is checked for exact shape BEFORE any lookup, so malformed input never
//   reaches the database.
// - Entity ids are UUIDv7 (docs/09 §19.1).

import { createHash, randomBytes } from "node:crypto";

/** Exactly 43 base64url characters (32 bytes, no padding). */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** A fresh 256-bit secret as base64url text. */
export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** True iff `value` has the exact shape of a secret this server issues. */
export function isWellFormedSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET.test(value);
}

/** The stored form of a secret: its SHA-256 digest (32 bytes). */
export function secretDigest(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

/** A UUIDv7 (RFC 9562): 48-bit Unix milliseconds, version 7, 74 random bits. */
export function uuidv7(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs >= 2 ** 48) throw new RangeError("time");
  const b = randomBytes(16);
  b.writeUIntBE(nowMs, 0, 6);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
