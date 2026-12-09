-- AQUADIVE P8-9 Security & Roles (Stage A; owner decisions D-1 … D-6): a separate identity role and
-- a separate ledger auditor role, by grants only. PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until
-- separately qualified (Stage B, Windows PostgreSQL 16.16).
--
-- Expand only (D-1, D-4). Nothing is revoked from any existing role: aquadive_app keeps every
-- privilege of 0003 … 0008 (its identity grants are removed only by a later, separately authorized
-- contract migration, after the identity runtime has moved to aquadive_identity). No table,
-- column, function, trigger, index, constraint or data is created, changed or written; no currency
-- is seeded; nothing is granted to PUBLIC; the 0007 key constraint and the 0008 lease guard,
-- audit trigger, functions and their EXECUTE grants are untouched (their self-checks still hold).
--
-- The two roles are created (cluster-wide, with their passwords) by the administrator bootstrap
-- BEFORE this migration runs: server/src/persistence/roles.ts `bootstrapRoles` /
-- server/dev/pg-roles-dev.cjs, as a SUPERUSER (D-6: a non-superuser CREATEROLE administrator would
-- receive an automatic membership in each role it creates, which the self-check below refuses).
-- `prepareDatabase` grants them CONNECT. The migrator cannot create roles.
--
--   aquadive_identity  the identity service's role (D-3): exactly 0005's identity grants to
--                      aquadive_app, plus the startup read of the applied migrations. No lease,
--                      round, audit or ledger privilege. NOT used by the runtime yet.
--   aquadive_auditor   the ledger reconciliation reader's role (R-A, D-2): SELECT only. Whole
--                      ledger tables; only the columns it reads elsewhere (rounds, lease, players,
--                      schema_migrations). No EXECUTE on any function, no column or table write,
--                      no row-lock (FOR KEY SHARE needs an UPDATE grant), no TEMP, no CREATE.
--                      LedgerReconciler refuses any other role (D-5: role-unverified).
--
-- NOT provided (open, separately gated): runtime adoption of aquadive_identity (D-7) and the revoke
-- of app's identity grants; per-Authority-instance roles, holder binding and holder-bound fencing;
-- PUBLIC advisory locks (any role that can connect can still take pg_advisory_lock); protection
-- against the schema owner or a superuser. Grants and catalog formats are PostgreSQL 16 behaviour
-- and must be re-qualified on every major version.

-- Precondition: the bootstrap ran (both roles exist) and prepareDatabase granted them CONNECT.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles
       WHERE rolname IN ('aquadive_identity', 'aquadive_auditor')) <> 2 THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor missing: run the role bootstrap first (server/dev/pg-roles-dev.cjs)'
      USING ERRCODE = 'AQ010';
  END IF;
  IF NOT has_database_privilege('aquadive_identity', current_database(), 'CONNECT')
     OR NOT has_database_privilege('aquadive_auditor', current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor lack CONNECT: run prepareDatabase first'
      USING ERRCODE = 'AQ010';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO aquadive_identity, aquadive_auditor;

-- Identity (D-3): the 0005 grants of aquadive_app, mirrored exactly.
GRANT EXECUTE ON FUNCTION identity_players_guard(), identity_sessions_guard(), identity_tickets_guard()
  TO aquadive_identity;
GRANT SELECT ON players, sessions, ws_tickets TO aquadive_identity;
GRANT INSERT (id, kind) ON players TO aquadive_identity;
GRANT INSERT (id, player_id, token_hash, expires_at) ON sessions TO aquadive_identity;
GRANT INSERT (ticket_hash, session_id, expires_at) ON ws_tickets TO aquadive_identity;
GRANT UPDATE (last_seen_at, revoked_at, revoked_reason) ON sessions TO aquadive_identity;
GRANT UPDATE (used_at) ON ws_tickets TO aquadive_identity;
-- Startup check (identity-runtime.ts verifyIdentityDatabase): the applied migrations.
GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_identity;

-- Auditor (D-2): SELECT only, exactly what LedgerReconciler reads.
GRANT SELECT ON ledger_currencies, ledger_accounts, ledger_transactions, ledger_entries
  TO aquadive_auditor;
GRANT SELECT (round_number, authority_epoch) ON rounds TO aquadive_auditor;
GRANT SELECT (game, epoch) ON authority_lease TO aquadive_auditor;
GRANT SELECT (id) ON players TO aquadive_auditor;
GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_auditor;

-- Self-check (fails the whole migration, nothing applied): both roles are exactly as intended.
DO $$
DECLARE
  identity_oid constant oid := (SELECT oid FROM pg_roles WHERE rolname = 'aquadive_identity');
  auditor_oid  constant oid := (SELECT oid FROM pg_roles WHERE rolname = 'aquadive_auditor');
  roles        constant oid[] := ARRAY[identity_oid, auditor_oid];
  got          text[];
  want         text[];
BEGIN
  -- Attributes (bootstrapRoles): login, NOINHERIT, nothing elevated.
  IF (SELECT count(*) FROM pg_roles
       WHERE oid = ANY (roles) AND rolcanlogin AND NOT rolinherit AND NOT rolsuper
         AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls) <> 2 THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor attributes are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  -- D-6: no membership in either direction (no inherited privilege, no SET ROLE path into or out
  -- of either role, including the automatic grant a non-superuser CREATEROLE creator receives).
  IF EXISTS (SELECT 1 FROM pg_auth_members
              WHERE member = ANY (roles) OR roleid = ANY (roles)) THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor have a role membership' USING ERRCODE = 'AQ011';
  END IF;

  -- No ownership of anything, in any database of the cluster.
  IF EXISTS (SELECT 1 FROM pg_shdepend
              WHERE refclassid = 'pg_authid'::regclass AND refobjid = ANY (roles) AND deptype = 'o')
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = ANY (roles))
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = ANY (roles))
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = ANY (roles)) THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor own an object' USING ERRCODE = 'AQ011';
  END IF;

  -- This database: CONNECT; never CREATE or TEMP. Schemas: USAGE on public; CREATE on none.
  IF has_database_privilege(identity_oid, current_database(), 'CREATE')
     OR has_database_privilege(identity_oid, current_database(), 'TEMPORARY')
     OR has_database_privilege(auditor_oid, current_database(), 'CREATE')
     OR has_database_privilege(auditor_oid, current_database(), 'TEMPORARY')
     OR NOT has_schema_privilege(identity_oid, 'public', 'USAGE')
     OR NOT has_schema_privilege(auditor_oid, 'public', 'USAGE')
     OR EXISTS (SELECT 1 FROM pg_namespace n
                 WHERE has_schema_privilege(identity_oid, n.oid, 'CREATE')
                    OR has_schema_privilege(auditor_oid, n.oid, 'CREATE')) THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor database or schema privileges widened'
      USING ERRCODE = 'AQ011';
  END IF;

  -- Exact direct grants on relations (table level), none grantable.
  got := ARRAY(SELECT r.rolname || ' ' || a.privilege_type || ' ' || n.nspname || '.' || c.relname
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee = ANY (roles));
  want := ARRAY[
    'aquadive_identity SELECT public.players',
    'aquadive_identity SELECT public.sessions',
    'aquadive_identity SELECT public.ws_tickets',
    'aquadive_auditor SELECT public.ledger_currencies',
    'aquadive_auditor SELECT public.ledger_accounts',
    'aquadive_auditor SELECT public.ledger_transactions',
    'aquadive_auditor SELECT public.ledger_entries'];
  IF NOT (got @> want AND got <@ want) OR cardinality(got) <> cardinality(want) THEN
    RAISE EXCEPTION 'table grants of aquadive_identity / aquadive_auditor are not exact'
      USING ERRCODE = 'AQ011';
  END IF;

  -- Exact direct grants on columns.
  got := ARRAY(SELECT r.rolname || ' ' || a.privilege_type || ' ' || n.nspname || '.' || c.relname
                      || '.' || t.attname
                 FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 CROSS JOIN LATERAL aclexplode(t.attacl) a JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee = ANY (roles));
  want := ARRAY[
    'aquadive_identity INSERT public.players.id',
    'aquadive_identity INSERT public.players.kind',
    'aquadive_identity INSERT public.sessions.id',
    'aquadive_identity INSERT public.sessions.player_id',
    'aquadive_identity INSERT public.sessions.token_hash',
    'aquadive_identity INSERT public.sessions.expires_at',
    'aquadive_identity INSERT public.ws_tickets.ticket_hash',
    'aquadive_identity INSERT public.ws_tickets.session_id',
    'aquadive_identity INSERT public.ws_tickets.expires_at',
    'aquadive_identity UPDATE public.sessions.last_seen_at',
    'aquadive_identity UPDATE public.sessions.revoked_at',
    'aquadive_identity UPDATE public.sessions.revoked_reason',
    'aquadive_identity UPDATE public.ws_tickets.used_at',
    'aquadive_identity SELECT public.schema_migrations.version',
    'aquadive_identity SELECT public.schema_migrations.sha256',
    'aquadive_auditor SELECT public.rounds.round_number',
    'aquadive_auditor SELECT public.rounds.authority_epoch',
    'aquadive_auditor SELECT public.authority_lease.game',
    'aquadive_auditor SELECT public.authority_lease.epoch',
    'aquadive_auditor SELECT public.players.id',
    'aquadive_auditor SELECT public.schema_migrations.version',
    'aquadive_auditor SELECT public.schema_migrations.sha256'];
  IF NOT (got @> want AND got <@ want) OR cardinality(got) <> cardinality(want) THEN
    RAISE EXCEPTION 'column grants of aquadive_identity / aquadive_auditor are not exact'
      USING ERRCODE = 'AQ011';
  END IF;

  -- No grant option anywhere (neither role may pass a privilege on).
  IF EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
              WHERE a.grantee = ANY (roles) AND a.is_grantable)
     OR EXISTS (SELECT 1 FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
                 WHERE a.grantee = ANY (roles) AND a.is_grantable)
     OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
                 WHERE a.grantee = ANY (roles) AND a.is_grantable) THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor hold a grant option' USING ERRCODE = 'AQ011';
  END IF;

  -- Effective privileges (direct, PUBLIC and defaults) outside the system schemas: the auditor
  -- may only read; it executes no function. The identity role writes only its three tables' granted
  -- columns and executes only the three identity guards. Sequences: neither role.
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND n.nspname NOT LIKE 'pg\_toast%'
                AND (has_table_privilege(auditor_oid, c.oid,
                       'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     OR has_any_column_privilege(auditor_oid, c.oid, 'INSERT, UPDATE, REFERENCES')
                     OR has_table_privilege(identity_oid, c.oid,
                       'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                     -- CASE: has_sequence_privilege raises on a non-sequence (no evaluation order).
                     OR CASE WHEN c.relkind = 'S'
                             THEN has_sequence_privilege(auditor_oid, c.oid, 'USAGE, SELECT, UPDATE')
                                  OR has_sequence_privilege(identity_oid, c.oid, 'USAGE, SELECT, UPDATE')
                             ELSE false END
                     OR (has_any_column_privilege(identity_oid, c.oid, 'INSERT, UPDATE, REFERENCES')
                         AND (n.nspname, c.relname) NOT IN (('public', 'players'), ('public', 'sessions'),
                                                            ('public', 'ws_tickets'))))) THEN
    RAISE EXCEPTION 'aquadive_identity / aquadive_auditor can write a relation they must not'
      USING ERRCODE = 'AQ011';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND (has_function_privilege(auditor_oid, p.oid, 'EXECUTE')
                     OR (has_function_privilege(identity_oid, p.oid, 'EXECUTE')
                         AND p.oid NOT IN ('identity_players_guard()'::regprocedure,
                                           'identity_sessions_guard()'::regprocedure,
                                           'identity_tickets_guard()'::regprocedure))))
     OR NOT has_function_privilege(identity_oid, 'identity_players_guard()', 'EXECUTE')
     OR NOT has_function_privilege(identity_oid, 'identity_sessions_guard()', 'EXECUTE')
     OR NOT has_function_privilege(identity_oid, 'identity_tickets_guard()', 'EXECUTE') THEN
    RAISE EXCEPTION 'function EXECUTE of aquadive_identity / aquadive_auditor is not exact'
      USING ERRCODE = 'AQ011';
  END IF;

  -- D-4 and 0007 / 0008 intact: the runtime role keeps its lease, ledger and identity privileges
  -- and the lease guard functions; PUBLIC still cannot execute them; four lease triggers; the key.
  IF NOT has_column_privilege('aquadive_app', 'authority_lease', 'epoch', 'UPDATE')
     OR NOT has_column_privilege('aquadive_app', 'ledger_accounts', 'balance_minor', 'UPDATE')
     OR NOT has_column_privilege('aquadive_app', 'sessions', 'revoked_at', 'UPDATE')
     OR NOT has_function_privilege('aquadive_app', 'lease_transition_guard()', 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', 'lease_acquisition_audited()', 'EXECUTE')
     OR has_function_privilege('public', 'lease_transition_guard()', 'EXECUTE')
     OR has_function_privilege('public', 'lease_acquisition_audited()', 'EXECUTE')
     OR (SELECT count(*) FROM pg_trigger
          WHERE tgrelid = 'authority_lease'::regclass AND NOT tgisinternal) <> 4
     OR (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'authority_lease'::regclass AND conname = 'authority_lease_epoch_key'
            AND contype = 'u' AND NOT condeferrable AND NOT condeferred AND convalidated) <> 1 THEN
    RAISE EXCEPTION 'existing privileges or the 0007 / 0008 lease integrity changed'
      USING ERRCODE = 'AQ011';
  END IF;
END $$;
