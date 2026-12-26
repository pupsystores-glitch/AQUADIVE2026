-- AQUADIVE P8-9 (Migration 0010, Stage A): the revocation of the runtime role's 0005 identity
-- privileges. PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until separately qualified
-- (Stage B, Windows PostgreSQL 16.16).
--
-- The identity runtime operates ONLY on the isolated role aquadive_identity (migration 0009,
-- owner decision D-7), whose grants mirror 0005's identity grants exactly. The runtime role
-- aquadive_app therefore no longer needs its own 0005 identity privileges; 0010 revokes them:
--
--   * SELECT on players, sessions, ws_tickets                     (0005:164);
--   * INSERT on the identity columns the application supplied:
--       players (id, kind),
--       sessions (id, player_id, token_hash, expires_at),
--       ws_tickets (ticket_hash, session_id, expires_at)          (0005:165–167);
--   * UPDATE on the identity columns that move:
--       sessions (last_seen_at, revoked_at, revoked_reason),
--       ws_tickets (used_at)                                     (0005:168–169);
--   * EXECUTE on the three 0005 guards, identity_players_guard /
--     identity_sessions_guard / identity_tickets_guard            (0005:161–162).
--
-- Preserved:
--   * Every app privilege of 0003 (authority_lease, seed_chains, rounds, round_reveals,
--     audit_log, schema_migrations and their guard functions), 0004 (aquadive_assert's EXECUTE),
--     0006 (the ledger's read/write and its guard EXECUTEs) and 0008 (the lease guards' EXECUTE).
--   * aquadive_auditor keeps exactly what 0009 granted it, including SELECT (id) on players;
--     0010 touches no grant of aquadive_auditor or aquadive_identity.
--
-- Nothing else: no table, column, function, trigger, index, constraint or data is created,
-- changed or written; no currency is seeded; nothing is granted to PUBLIC. 0001–0009 are
-- unchanged and their self-checks are not re-run here. In particular 0009's self-check — which
-- requires the runtime role to KEEP its identity privileges — holds only at its own 0009
-- boundary; 0010 deliberately moves past it, so it does not re-assert it. No credential is
-- rotated. The ledger's foreign keys to players(id) need no app privilege (PostgreSQL runs
-- referential-integrity checks as the table owner), a fact the catalog cannot prove and that
-- must be qualified against a real database at Gate C.
--
-- NOT provided (open, separately gated): rollback is not a plain code revert — the old
-- inventory (EXPECTED_MIGRATIONS 0001–0009) sees the migration as "ahead", the identity runtime
-- refuses to start and Authority readiness is not-ready, and migrate() refuses a migration it
-- no longer lists. Recovery is a forward migration or a disposable database, decided separately.

REVOKE SELECT ON players, sessions, ws_tickets FROM aquadive_app;
REVOKE INSERT (id, kind) ON players FROM aquadive_app;
REVOKE INSERT (id, player_id, token_hash, expires_at) ON sessions FROM aquadive_app;
REVOKE INSERT (ticket_hash, session_id, expires_at) ON ws_tickets FROM aquadive_app;
REVOKE UPDATE (last_seen_at, revoked_at, revoked_reason) ON sessions FROM aquadive_app;
REVOKE UPDATE (used_at) ON ws_tickets FROM aquadive_app;
REVOKE EXECUTE ON FUNCTION identity_players_guard(), identity_sessions_guard(), identity_tickets_guard()
  FROM aquadive_app;

-- Self-check (fails the whole migration, nothing is applied): the 0010 end state is exactly
-- intended — aquadive_app holds no 0005 identity privilege, keeps every 0003 / 0004 / 0006 /
-- 0008 privilege, and the two 0009 roles are untouched.
DO $$
BEGIN
  -- 1. The runtime role no longer holds ANY 0005 identity privilege: no table or column
  --    privilege on the three identity tables, no EXECUTE on the three guards; PUBLIC still
  --    holds none. DELETE, TRUNCATE and TRIGGER exist only at table level: the column function
  --    raises on them (22023), so it is asked only for the four column privileges.
  IF has_table_privilege('aquadive_app', 'public.players',
                            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_table_privilege('aquadive_app', 'public.sessions',
                            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_table_privilege('aquadive_app', 'public.ws_tickets',
                            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege('aquadive_app', 'public.players',
                                 'SELECT, INSERT, UPDATE, REFERENCES')
     OR has_any_column_privilege('aquadive_app', 'public.sessions',
                                 'SELECT, INSERT, UPDATE, REFERENCES')
     OR has_any_column_privilege('aquadive_app', 'public.ws_tickets',
                                 'SELECT, INSERT, UPDATE, REFERENCES')
     OR has_function_privilege('aquadive_app', 'identity_players_guard()', 'EXECUTE')
     OR has_function_privilege('aquadive_app', 'identity_sessions_guard()', 'EXECUTE')
     OR has_function_privilege('aquadive_app', 'identity_tickets_guard()', 'EXECUTE')
     OR has_function_privilege('public', 'identity_players_guard()', 'EXECUTE')
     OR has_function_privilege('public', 'identity_sessions_guard()', 'EXECUTE')
     OR has_function_privilege('public', 'identity_tickets_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'aquadive_app still holds a 0005 identity privilege' USING ERRCODE = 'AQ011';
  END IF;

  -- 2. Every 0003 / 0004 / 0006 / 0008 app privilege is retained (a spot check across the kept
  --    surface: the lease, the public-history reads, the ledger writes, and each guard family).
  --    0006 grants the ledger's INSERT per column, never at table level.
  IF NOT has_table_privilege('aquadive_app', 'public.authority_lease', 'SELECT')
     OR NOT has_column_privilege('aquadive_app', 'public.authority_lease', 'epoch', 'UPDATE')
     OR NOT has_table_privilege('aquadive_app', 'public.seed_chains', 'SELECT')
     OR NOT has_table_privilege('aquadive_app', 'public.rounds', 'SELECT')
     OR NOT has_table_privilege('aquadive_app', 'public.round_reveals', 'SELECT')
     OR NOT has_table_privilege('aquadive_app', 'public.audit_log', 'INSERT')
     OR NOT has_table_privilege('aquadive_app', 'public.schema_migrations', 'SELECT')
     OR NOT has_table_privilege('aquadive_app', 'public.ledger_currencies', 'SELECT')
     OR NOT has_table_privilege('aquadive_app', 'public.ledger_accounts', 'SELECT')
     OR NOT has_column_privilege('aquadive_app', 'public.ledger_accounts', 'balance_minor', 'UPDATE')
     OR NOT has_column_privilege('aquadive_app', 'public.ledger_transactions', 'idempotency_key', 'INSERT')
     OR NOT has_column_privilege('aquadive_app', 'public.ledger_entries', 'amount_minor', 'INSERT')
     OR NOT has_function_privilege('aquadive_app', 'fence_epoch()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'append_only()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'rounds_transition()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'reveal_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'aquadive_assert(boolean, text, text)', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'ledger_accounts_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'ledger_transactions_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'ledger_entries_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'lease_transition_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'lease_acquisition_audited()', 'EXECUTE') THEN
    RAISE EXCEPTION 'a 0003 / 0004 / 0006 / 0008 app privilege was not retained' USING ERRCODE = 'AQ011';
  END IF;

  -- 3. The two 0009 roles are untouched: identity keeps its 0005-mirrored grants, auditor keeps
  --    its SELECT-only surface (including the players(id) read LedgerReconciler uses).
  IF NOT has_function_privilege('aquadive_identity', 'identity_players_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_identity', 'identity_sessions_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_identity', 'identity_tickets_guard()', 'EXECUTE')
     OR NOT has_table_privilege('aquadive_identity', 'public.players', 'SELECT')
     OR NOT has_table_privilege('aquadive_identity', 'public.sessions', 'SELECT')
     OR NOT has_table_privilege('aquadive_identity', 'public.ws_tickets', 'SELECT')
     OR NOT has_column_privilege('aquadive_identity', 'public.sessions', 'last_seen_at', 'UPDATE')
     OR NOT has_column_privilege('aquadive_identity', 'public.ws_tickets', 'used_at', 'UPDATE')
     OR NOT has_column_privilege('aquadive_auditor', 'public.players', 'id', 'SELECT')
     OR NOT has_table_privilege('aquadive_auditor', 'public.ledger_transactions', 'SELECT')
     OR NOT has_table_privilege('aquadive_auditor', 'public.ledger_entries', 'SELECT')
     OR NOT has_column_privilege('aquadive_auditor', 'public.authority_lease', 'epoch', 'SELECT')
     OR NOT has_column_privilege('aquadive_auditor', 'public.rounds', 'round_number', 'SELECT') THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor were changed by 0010' USING ERRCODE = 'AQ011';
  END IF;
END $$;
