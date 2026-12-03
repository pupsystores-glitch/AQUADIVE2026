-- AQUADIVE P8-7 hardening (OD-18.9): least-privilege database roles. PLAY MONEY ONLY.
--
-- Three login roles, created (cluster-wide, with their passwords) by an administrator BEFORE this
-- migration runs: server/src/persistence/roles.ts `bootstrapRoles` / server/dev/pg-roles-dev.cjs.
--
--   aquadive_migrator  owns the schema and runs migrations (DDL). Never used by the Authority.
--   aquadive_app       the Authority's runtime role: reads and writes exactly what round-store.ts
--                      and lease.ts need. No DELETE, no TRUNCATE, no DDL, no ownership: it cannot
--                      drop, disable or replace the fence / lifecycle / append-only triggers
--                      (F-1 … F-4), and it may UPDATE only the columns that move.
--   aquadive_reader    read-only public history (rounds, reveals, chain commitments). No lease,
--                      audit or migration table. No secret is stored anywhere yet (OD-4): when a
--                      secret table exists, this role must not be granted it.
--
-- PUBLIC gets nothing (PostgreSQL 15+ already revokes CREATE on schema public from PUBLIC).

DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles
       WHERE rolname IN ('aquadive_migrator', 'aquadive_app', 'aquadive_reader')) <> 3 THEN
    RAISE EXCEPTION 'aquadive roles missing: run the role bootstrap first (server/dev/pg-roles-dev.cjs)'
      USING ERRCODE = 'AQ010';
  END IF;
END $$;

REVOKE ALL ON authority_lease, seed_chains, rounds, round_reveals, audit_log, schema_migrations
  FROM PUBLIC;
REVOKE ALL ON FUNCTION fence_epoch(), append_only(), rounds_transition(), reveal_guard() FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO aquadive_app, aquadive_reader;

-- Trigger functions run as the invoking role; it needs EXECUTE on them.
GRANT EXECUTE ON FUNCTION fence_epoch(), append_only(), rounds_transition(), reveal_guard()
  TO aquadive_app;

-- Lease: read; acquire / renew / release move holder, epoch, expiry and the renewal counter.
GRANT SELECT ON authority_lease TO aquadive_app;
GRANT UPDATE (holder, epoch, expires_at, acquired_at, renewals) ON authority_lease TO aquadive_app;

-- Chain commitments: insert; the event cursor and retirement move.
GRANT SELECT, INSERT ON seed_chains TO aquadive_app;
GRANT UPDATE (last_seq, retired_at, retired_reason, write_epoch) ON seed_chains TO aquadive_app;

-- Rounds: insert; the public lifecycle columns move (identity columns never: rounds_transition).
GRANT SELECT, INSERT ON rounds TO aquadive_app;
GRANT UPDATE (state, write_epoch, opened_tick, betting_closes_tick, crash_at, jackpot, chests,
              outcome, reveal_status, ended_tick, interrupted_reason, updated_at)
  ON rounds TO aquadive_app;

-- Append-only tables: insert and read only.
GRANT SELECT, INSERT ON round_reveals TO aquadive_app;
GRANT SELECT, INSERT ON audit_log TO aquadive_app;

-- Readiness: the applied migrations.
GRANT SELECT ON schema_migrations TO aquadive_app;

-- Public history.
GRANT SELECT ON rounds, round_reveals, seed_chains TO aquadive_reader;
