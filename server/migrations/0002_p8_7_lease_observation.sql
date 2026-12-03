-- AQUADIVE P8-7 hardening (OD-18.9): clock-independent lease takeover. PLAY MONEY ONLY.
--
-- Migration 0001 let a standby take over once the DATABASE clock said `expires_at < now()`. A
-- forward step of the database clock (an NTP step, a WSL2 / VM clock resync) therefore shortened
-- the lease in real time, while the holder's own publish gate (lease.ts) runs on its monotonic
-- clock: a standby could acquire and publish while the old holder still considered itself valid.
--
-- From this migration on (server/src/persistence/lease.ts):
--   - every acquisition and every renewal increments `renewals`, so (epoch, renewals) changes
--     whenever the holder proves it is alive;
--   - a standby takes over only after it has SEEN the same (epoch, renewals) for at least the
--     lease TTL on its OWN monotonic clock, or when the lease was released explicitly
--     (expires_at = '-infinity', set only by a release or before the first acquisition). The
--     database clock no longer decides a takeover; it still bounds renewals and fenced writes
--     (F-1), where a forward step can only make the holder fail closed.
ALTER TABLE authority_lease
  ADD COLUMN renewals bigint NOT NULL DEFAULT 0 CHECK (renewals >= 0);
