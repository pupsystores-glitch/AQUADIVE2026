-- AQUADIVE P8-9 Holder-Binding (Migration 0011, Stages A and A.1; owner decisions HB-1 … HB-11,
-- D1 … D7): the authority lease is bound to the database LOGIN that acquired it, and a ledger grant
-- to the authority EPOCH it was authorized under. PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until
-- separately qualified (Stage B, Windows PostgreSQL 16.16).
--
-- Finding: every Authority process connected as aquadive_app, so the database could not tell the
-- holder's writes from a standby's: whoever presented the current epoch passed the fence, and a
-- ledger grant (which carried no epoch, 0006 L-7) needed no lease at all.
--
-- Two fixed Authority login slots (HB-2), aquadive_app (slot a) and aquadive_app_b (slot b), with
-- separate credentials and identical direct privileges; no membership in either direction. The
-- bootstrap (server/src/persistence/roles.ts, server/dev/pg-roles-dev.cjs) creates the second one
-- BEFORE this migration runs.
--
-- The login is always session_user: the authenticated login, which SET ROLE does not change and
-- only a superuser can replace (SET SESSION AUTHORIZATION). No statement can supply another value.
--   H-1  authority_lease.holder_login: an acquisition must store its own session_user; a renewal
--        and a release need the same login as before, and must be sent by it (AQ040). It moves only
--        together with the epoch, in one statement, with its audit row (0008 X-B).
--   H-2  fence_epoch: the claimed epoch must be current and unexpired AND held by session_user
--        (AQ001). Every fenced table (chains, rounds, reveals, audit, round-scoped ledger) is covered.
--   H-3  every NEW ledger grant names the epoch it was authorized under (AQ042 without one). That
--        epoch must be current and unexpired AND held by session_user (AQ001). The check locks the
--        lease row FOR KEY SHARE: a takeover waits for the grant's transaction, as for a fenced
--        one. An epoch is one acquisition by one holder (0008: always + 1), so a stale process is
--        refused on the same slot too (a restart; A → B → A).
--   H-4  audit_log.db_login: the writing login, stamped by the database (a supplied value is
--        overwritten). The acquisition audit row must carry the new holder's login (AQ041).
--
-- Existing rows. The lease row keeps every value and gets holder_login NULL: a lease held before
-- this migration belongs to no known login, so nobody can renew it, release it or write under it,
-- and a standby takes it over after its usual observation period. Existing audit rows keep
-- db_login NULL: unattributed. Existing grants keep authority_epoch NULL: unattributed too, their
-- epoch is unknown. No row is rewritten and no clock is read.
--
-- Expiry. As for every fenced write, "unexpired" compares expires_at with now(), the START of the
-- writing transaction. It is not a commit-time rule: a transaction that began before the expiry may
-- pass the check and commit after it, and a release does not wait for one that already passed. What
-- the lock guarantees is the order against a TAKEOVER: no grant that passed the check commits after
-- the next epoch does.
--
-- NOT provided (open):
--   * a login is a database-login identity, NOT a process identity. Processes that share a slot are
--     told apart only by holder and epoch. The epoch stops a STALE process; it is not a secret:
--     whoever has the holding slot's credential can read the current one and write under it;
--   * a grant without an epoch can still be stored by the schema owner or a superuser that disables
--     the trigger; it would then look like a historical one;
--   * HB-6: a compromised standby credential can still acquire the lease by force at any time (the
--     observation period is lease.ts's rule), and can hold a lock on the lease row. Accepted for
--     offline local development only; a separate decision is required before network activation;
--   * HB-7 / HB-8 (deferred): per-lease secrets, restricted database functions, a cap on the
--     expiry, a mandatory release audit row;
--   * the schema owner and a superuser can bypass all of it.
--
-- Rollout and rollback. Apply only while no Authority runs (ALTER TABLE takes exclusive locks;
-- Authority code from before 0011 cannot acquire the lease afterwards). HB-10: rotate the
-- password of aquadive_app at rollout. HB-9: rollback needs the verified pre-migration backup or an
-- approved forward migration; reverting the code is not enough (0006's CHECK on a
-- grant's epoch cannot return once a grant carries one).

-- Precondition: the bootstrap ran (both slots exist) and prepareDatabase granted them CONNECT.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('aquadive_app', 'aquadive_app_b')) <> 2 THEN
    RAISE EXCEPTION 'aquadive_app / aquadive_app_b missing: run the role bootstrap first (server/dev/pg-roles-dev.cjs)'
      USING ERRCODE = 'AQ010';
  END IF;
  IF NOT has_database_privilege('aquadive_app', current_database(), 'CONNECT')
     OR NOT has_database_privilege('aquadive_app_b', current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'aquadive_app / aquadive_app_b lack CONNECT: run prepareDatabase first'
      USING ERRCODE = 'AQ010';
  END IF;
END $$;

ALTER TABLE authority_lease ADD COLUMN holder_login text NULL
  CONSTRAINT authority_lease_holder_login_slot
  CHECK (holder_login IS NULL OR holder_login IN ('aquadive_app', 'aquadive_app_b'));
-- No default: it would claim that the migrator wrote every existing row.
ALTER TABLE audit_log ADD COLUMN db_login text NULL;

-- H-2: 0001's fence, plus the holder's login. The search_path is now fixed.
CREATE OR REPLACE FUNCTION fence_epoch() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claimed bigint := (to_jsonb(NEW) ->> TG_ARGV[0])::bigint;
  ok boolean;
BEGIN
  SELECT l.epoch = claimed AND l.expires_at > now() AND l.holder_login = session_user::text INTO ok
    FROM public.authority_lease l WHERE l.game = 'aquadive';
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'stale authority epoch' USING ERRCODE = 'AQ001';
  END IF;
  RETURN NEW;
END $$;

-- H-1: 0008's X-A guard, plus the holder's login. An unbound (NULL) login never matches.
CREATE OR REPLACE FUNCTION lease_transition_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  moving constant text[] :=
    ARRAY['holder', 'epoch', 'expires_at', 'acquired_at', 'renewals', 'holder_login'];
  holder_same boolean;
  epoch_same  boolean;
  exp_same    boolean;
  acq_same    boolean;
  ren_same    boolean;
  login_same  boolean;
  kind        text;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'authority_lease % refused', TG_OP USING ERRCODE = 'AQ040';
  END IF;
  -- Every column other than the six moving ones (game, and any future column) is immutable.
  IF (to_jsonb(NEW) - moving) IS DISTINCT FROM (to_jsonb(OLD) - moving) THEN
    RAISE EXCEPTION 'authority_lease identity is immutable' USING ERRCODE = 'AQ040';
  END IF;
  -- Value comparisons (not the SET list): NULL-safe for the nullable columns.
  holder_same := NEW.holder IS NOT DISTINCT FROM OLD.holder;
  epoch_same  := NEW.epoch IS NOT DISTINCT FROM OLD.epoch;
  exp_same    := NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at;
  acq_same    := NEW.acquired_at IS NOT DISTINCT FROM OLD.acquired_at;
  ren_same    := NEW.renewals IS NOT DISTINCT FROM OLD.renewals;
  login_same  := NEW.holder_login IS NOT DISTINCT FROM OLD.holder_login;

  IF holder_same AND epoch_same AND exp_same AND acq_same AND ren_same AND login_same THEN
    RETURN NULL;  -- no-op: value-identical row, whatever the SET list named
  ELSIF NEW.epoch = OLD.epoch + 1 THEN
    -- Acquisition (lease.ts tryAcquire): next epoch, renewal counter +1, a holder, an acquisition
    -- time, a finite expiry, and the acquiring session's own login. The audit row is required by
    -- X-B at commit.
    kind := 'acquisition';
    IF NEW.renewals = OLD.renewals + 1 AND NEW.holder IS NOT NULL
       AND NEW.acquired_at IS NOT NULL AND isfinite(NEW.expires_at)
       AND NEW.holder_login = session_user::text THEN
      RETURN NULL;
    END IF;
  ELSIF epoch_same AND holder_same AND acq_same AND login_same
        AND NEW.renewals = OLD.renewals + 1 THEN
    -- Renewal / confirmation (lease.ts renewOnce, confirm): counter +1 and a finite expiry, only
    -- for a held lease that was not released, and only by the holder's login.
    kind := 'renewal';
    IF OLD.holder IS NOT NULL AND OLD.expires_at <> '-infinity' AND isfinite(NEW.expires_at)
       AND OLD.holder_login = session_user::text THEN
      RETURN NULL;
    END IF;
  ELSIF epoch_same AND holder_same AND acq_same AND ren_same AND login_same
        AND NEW.expires_at = '-infinity' THEN
    -- Release (lease.ts release): only the expiry moves, to '-infinity', by the holder's login.
    kind := 'release';
    IF OLD.holder IS NOT NULL AND OLD.holder_login = session_user::text THEN
      RETURN NULL;
    END IF;
  ELSE
    kind := 'unrecognized';
  END IF;
  RAISE EXCEPTION 'authority_lease transition refused (%)', kind USING ERRCODE = 'AQ040';
END $$;

-- H-4: 0008's X-B check, plus the login stamped on the audit row.
CREATE OR REPLACE FUNCTION lease_acquisition_audited() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  n_all   integer;
  n_match integer;
BEGIN
  -- Rows written by THIS top-level transaction only: a row from an earlier transaction, another
  -- session, or a subtransaction (savepoint / EXCEPTION block) has a different xmin.
  SELECT count(*), count(*) FILTER (WHERE a.actor = NEW.holder AND a.subject = NEW.game
                                      AND a.db_login = NEW.holder_login)
    INTO n_all, n_match
    FROM public.audit_log a
   WHERE a.xmin = pg_current_xact_id()::xid
     AND a.action = 'authority.acquired'
     AND a.write_epoch = NEW.epoch;
  IF n_all <> 1 OR n_match <> 1 THEN
    RAISE EXCEPTION 'authority epoch % committed without its acquisition audit (% rows, % matching)',
      NEW.epoch, n_all, n_match USING ERRCODE = 'AQ041';
  END IF;
  RETURN NULL;
END $$;

-- H-4: the database names the writer; the statement cannot.
CREATE FUNCTION audit_db_login() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.db_login := session_user::text;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_log_db_login BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_db_login();

-- H-3: 0006 allowed no epoch on a grant. Its CHECK has a generated name, so it is found by its exact
-- definition: the CHECKs on authority_epoch must be exactly the two of 0006, or nothing is applied.
DO $$
DECLARE
  old_check constant text := 'CHECK (((kind = ''grant''::text) = (authority_epoch IS NULL)))';
  got   text[];
  names name[];
BEGIN
  got := ARRAY(SELECT pg_get_constraintdef(c.oid) COLLATE "C"
                 FROM pg_constraint c JOIN pg_attribute x
                   ON x.attrelid = c.conrelid AND x.attnum = ANY (c.conkey)
                WHERE c.conrelid = 'public.ledger_transactions'::regclass AND c.contype = 'c'
                  AND x.attname = 'authority_epoch'
                ORDER BY 1);
  names := ARRAY(SELECT c.conname FROM pg_constraint c
                  WHERE c.conrelid = 'public.ledger_transactions'::regclass AND c.contype = 'c'
                    AND pg_get_constraintdef(c.oid) = old_check);
  IF got IS DISTINCT FROM ARRAY[old_check, 'CHECK ((authority_epoch > 0))']
     OR cardinality(names) <> 1 THEN
    RAISE EXCEPTION 'the authority_epoch constraints of ledger_transactions are not those of 0006'
      USING ERRCODE = 'AQ010';
  END IF;
  EXECUTE format('ALTER TABLE public.ledger_transactions DROP CONSTRAINT %I', names[1]);
END $$;
-- Every other kind still needs an epoch. A grant's may be NULL only because historical ones are: the
-- trigger below refuses a new one without it.
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_epoch_by_kind
  CHECK (kind = 'grant' OR authority_epoch IS NOT NULL);

-- H-3: 0006's ledger_transactions_fence also fires for a grant now, but it takes no lock; this one
-- does not rely on it. The store has locked the player's account row before this insert (lock order
-- account → lease, as for the other kinds).
CREATE FUNCTION grant_holder_fence() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.authority_epoch IS NULL THEN
    RAISE EXCEPTION 'ledger grant refused: no authority epoch' USING ERRCODE = 'AQ042';
  END IF;
  -- A concurrent takeover is waited for, and its new row is then compared: no match, refused.
  PERFORM 1 FROM public.authority_lease l
    WHERE l.game = 'aquadive' AND l.epoch = NEW.authority_epoch AND l.expires_at > now()
      AND l.holder_login = session_user::text
    FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stale authority epoch (ledger grant)' USING ERRCODE = 'AQ001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_transactions_grant_fence BEFORE INSERT ON ledger_transactions
  FOR EACH ROW WHEN (NEW.kind = 'grant') EXECUTE FUNCTION grant_holder_fence();

-- Slot b: aquadive_app's direct privileges (0003, 0004, 0006, 0008; not 0005's, revoked by 0010).
GRANT USAGE ON SCHEMA public TO aquadive_app_b;
GRANT EXECUTE ON FUNCTION fence_epoch(), append_only(), rounds_transition(), reveal_guard()
  TO aquadive_app_b;
GRANT EXECUTE ON FUNCTION aquadive_assert(boolean, text, text) TO aquadive_app_b;
GRANT EXECUTE ON FUNCTION ledger_accounts_guard(), ledger_transactions_guard(),
  ledger_entries_guard(), ledger_check_transaction(bigint), ledger_transactions_commit_check(),
  ledger_entries_commit_check(), ledger_accounts_commit_check() TO aquadive_app_b;
GRANT EXECUTE ON FUNCTION lease_transition_guard(), lease_acquisition_audited() TO aquadive_app_b;
GRANT SELECT ON authority_lease TO aquadive_app_b;
GRANT UPDATE (holder, epoch, expires_at, acquired_at, renewals) ON authority_lease TO aquadive_app_b;
GRANT SELECT, INSERT ON seed_chains TO aquadive_app_b;
GRANT UPDATE (last_seq, retired_at, retired_reason, write_epoch) ON seed_chains TO aquadive_app_b;
GRANT SELECT, INSERT ON rounds TO aquadive_app_b;
GRANT UPDATE (state, write_epoch, opened_tick, betting_closes_tick, crash_at, jackpot, chests,
              outcome, reveal_status, ended_tick, interrupted_reason, updated_at)
  ON rounds TO aquadive_app_b;
GRANT SELECT, INSERT ON round_reveals TO aquadive_app_b;
GRANT SELECT, INSERT ON audit_log TO aquadive_app_b;
GRANT SELECT ON schema_migrations TO aquadive_app_b;
GRANT SELECT ON ledger_currencies, ledger_accounts, ledger_transactions, ledger_entries
  TO aquadive_app_b;
GRANT INSERT (player_id, currency) ON ledger_accounts TO aquadive_app_b;
GRANT UPDATE (balance_minor, ledger_seq) ON ledger_accounts TO aquadive_app_b;
GRANT INSERT (idempotency_key, digest, kind, player_id, currency, bet_id, round_number,
              authority_epoch, amount_minor, stake_minor, entry_count)
  ON ledger_transactions TO aquadive_app_b;
GRANT INSERT (tx_seq, leg, account_id, currency, amount_minor) ON ledger_entries TO aquadive_app_b;

-- Both slots: the new column and the new trigger functions. Nobody else.
GRANT UPDATE (holder_login) ON authority_lease TO aquadive_app, aquadive_app_b;
REVOKE ALL ON FUNCTION audit_db_login(), grant_holder_fence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_db_login(), grant_holder_fence() TO aquadive_app, aquadive_app_b;

-- Self-check (fails the whole migration, nothing applied): both slots are exactly as intended, the
-- triggers and functions are exactly these, and 0007 / 0008 are intact.
DO $$
DECLARE
  slots constant oid[] :=
    ARRAY(SELECT oid FROM pg_roles WHERE rolname IN ('aquadive_app', 'aquadive_app_b'));
  slot  oid;
  got   text[];
  want  text[];
  t     record;
BEGIN
  -- Attributes (bootstrapRoles): login, NOINHERIT, nothing elevated.
  IF (SELECT count(*) FROM pg_roles
       WHERE oid = ANY (slots) AND rolcanlogin AND NOT rolinherit AND NOT rolsuper
         AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls) <> 2 THEN
    RAISE EXCEPTION 'aquadive_app / aquadive_app_b attributes are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  -- No membership in either direction: neither slot can become the other, or anyone else.
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = ANY (slots) OR roleid = ANY (slots)) THEN
    RAISE EXCEPTION 'aquadive_app / aquadive_app_b have a role membership' USING ERRCODE = 'AQ011';
  END IF;

  -- No ownership of anything, in any database of the cluster.
  IF EXISTS (SELECT 1 FROM pg_shdepend
              WHERE refclassid = 'pg_authid'::regclass AND refobjid = ANY (slots) AND deptype = 'o')
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = ANY (slots))
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = ANY (slots))
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = ANY (slots)) THEN
    RAISE EXCEPTION 'aquadive_app / aquadive_app_b own an object' USING ERRCODE = 'AQ011';
  END IF;

  -- PUBLIC holds nothing here, so each slot's direct grants (below) are all it has.
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              CROSS JOIN LATERAL aclexplode(c.relacl) a
              WHERE a.grantee = 0::oid AND n.nspname NOT IN ('pg_catalog', 'information_schema'))
     OR EXISTS (SELECT 1 FROM pg_attribute x JOIN pg_class c ON c.oid = x.attrelid
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 CROSS JOIN LATERAL aclexplode(x.attacl) a
                 WHERE a.grantee = 0::oid AND n.nspname NOT IN ('pg_catalog', 'information_schema'))
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                   AND has_function_privilege('public', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'PUBLIC holds a privilege on an application object' USING ERRCODE = 'AQ011';
  END IF;

  FOREACH slot IN ARRAY slots LOOP
    -- This database: CONNECT; never CREATE or TEMP. Schemas: USAGE on public; CREATE on none.
    IF NOT has_database_privilege(slot, current_database(), 'CONNECT')
       OR has_database_privilege(slot, current_database(), 'CREATE')
       OR has_database_privilege(slot, current_database(), 'TEMPORARY')
       OR NOT has_schema_privilege(slot, 'public', 'USAGE')
       OR EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(slot, n.oid, 'CREATE')) THEN
      RAISE EXCEPTION '% database or schema privileges are not the intended ones', slot::regrole
        USING ERRCODE = 'AQ011';
    END IF;

    -- No advisory-lock function (O-9 Option B / C).
    IF EXISTS (SELECT 1 FROM pg_proc p
                WHERE p.pronamespace = 'pg_catalog'::regnamespace
                  AND p.proname ~ '^pg_(try_)?advisory_'
                  AND has_function_privilege(slot, p.oid, 'EXECUTE')) THEN
      RAISE EXCEPTION '% can execute an advisory-lock function: run prepareSchema first', slot::regrole
        USING ERRCODE = 'AQ011';
    END IF;

    -- Exact direct grants: relations.
    got := ARRAY(SELECT (a.privilege_type || ' ' || n.nspname || '.' || c.relname
                         || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C" AS g
                   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   CROSS JOIN LATERAL aclexplode(c.relacl) a
                  WHERE a.grantee = slot ORDER BY 1);
    want := ARRAY[
      'INSERT public.audit_log',
      'INSERT public.round_reveals',
      'INSERT public.rounds',
      'INSERT public.seed_chains',
      'SELECT public.audit_log',
      'SELECT public.authority_lease',
      'SELECT public.ledger_accounts',
      'SELECT public.ledger_currencies',
      'SELECT public.ledger_entries',
      'SELECT public.ledger_transactions',
      'SELECT public.round_reveals',
      'SELECT public.rounds',
      'SELECT public.schema_migrations',
      'SELECT public.seed_chains'];
    IF got IS DISTINCT FROM want THEN
      RAISE EXCEPTION 'table grants of % are not exact', slot::regrole USING ERRCODE = 'AQ011';
    END IF;

    -- Exact direct grants: columns.
    got := ARRAY(SELECT (a.privilege_type || ' ' || n.nspname || '.' || c.relname || '.' || x.attname
                         || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C" AS g
                   FROM pg_attribute x JOIN pg_class c ON c.oid = x.attrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                   CROSS JOIN LATERAL aclexplode(x.attacl) a
                  WHERE a.grantee = slot ORDER BY 1);
    want := ARRAY[
      'INSERT public.ledger_accounts.currency',
      'INSERT public.ledger_accounts.player_id',
      'INSERT public.ledger_entries.account_id',
      'INSERT public.ledger_entries.amount_minor',
      'INSERT public.ledger_entries.currency',
      'INSERT public.ledger_entries.leg',
      'INSERT public.ledger_entries.tx_seq',
      'INSERT public.ledger_transactions.amount_minor',
      'INSERT public.ledger_transactions.authority_epoch',
      'INSERT public.ledger_transactions.bet_id',
      'INSERT public.ledger_transactions.currency',
      'INSERT public.ledger_transactions.digest',
      'INSERT public.ledger_transactions.entry_count',
      'INSERT public.ledger_transactions.idempotency_key',
      'INSERT public.ledger_transactions.kind',
      'INSERT public.ledger_transactions.player_id',
      'INSERT public.ledger_transactions.round_number',
      'INSERT public.ledger_transactions.stake_minor',
      'UPDATE public.authority_lease.acquired_at',
      'UPDATE public.authority_lease.epoch',
      'UPDATE public.authority_lease.expires_at',
      'UPDATE public.authority_lease.holder',
      'UPDATE public.authority_lease.holder_login',
      'UPDATE public.authority_lease.renewals',
      'UPDATE public.ledger_accounts.balance_minor',
      'UPDATE public.ledger_accounts.ledger_seq',
      'UPDATE public.rounds.betting_closes_tick',
      'UPDATE public.rounds.chests',
      'UPDATE public.rounds.crash_at',
      'UPDATE public.rounds.ended_tick',
      'UPDATE public.rounds.interrupted_reason',
      'UPDATE public.rounds.jackpot',
      'UPDATE public.rounds.opened_tick',
      'UPDATE public.rounds.outcome',
      'UPDATE public.rounds.reveal_status',
      'UPDATE public.rounds.state',
      'UPDATE public.rounds.updated_at',
      'UPDATE public.rounds.write_epoch',
      'UPDATE public.seed_chains.last_seq',
      'UPDATE public.seed_chains.retired_at',
      'UPDATE public.seed_chains.retired_reason',
      'UPDATE public.seed_chains.write_epoch'];
    IF got IS DISTINCT FROM want THEN
      RAISE EXCEPTION 'column grants of % are not exact', slot::regrole USING ERRCODE = 'AQ011';
    END IF;

    -- Exact direct grants: functions (every schema, the system's included).
    got := ARRAY(SELECT (n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')'
                         || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C" AS g
                   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   CROSS JOIN LATERAL aclexplode(p.proacl) a
                  WHERE a.grantee = slot ORDER BY 1);
    want := ARRAY[
      'public.append_only()',
      'public.aquadive_assert(boolean, text, text)',
      'public.audit_db_login()',
      'public.fence_epoch()',
      'public.grant_holder_fence()',
      'public.lease_acquisition_audited()',
      'public.lease_transition_guard()',
      'public.ledger_accounts_commit_check()',
      'public.ledger_accounts_guard()',
      'public.ledger_check_transaction(bigint)',
      'public.ledger_entries_commit_check()',
      'public.ledger_entries_guard()',
      'public.ledger_transactions_commit_check()',
      'public.ledger_transactions_guard()',
      'public.reveal_guard()',
      'public.rounds_transition()'];
    IF got IS DISTINCT FROM want THEN
      RAISE EXCEPTION 'function grants of % are not exact', slot::regrole USING ERRCODE = 'AQ011';
    END IF;
  END LOOP;

  -- The new columns and functions belong to the slots alone (and the owner).
  IF EXISTS (SELECT 1 FROM pg_attribute x CROSS JOIN LATERAL aclexplode(x.attacl) a
              WHERE ((x.attrelid = 'authority_lease'::regclass AND x.attname = 'holder_login')
                     OR (x.attrelid = 'audit_log'::regclass AND x.attname = 'db_login'))
                AND a.grantee <> ALL (slots))
     OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
                 WHERE p.oid IN ('audit_db_login()'::regprocedure, 'grant_holder_fence()'::regprocedure)
                   AND a.grantee <> p.proowner AND a.grantee <> ALL (slots)) THEN
    RAISE EXCEPTION 'another role holds a privilege on a holder-binding object' USING ERRCODE = 'AQ011';
  END IF;

  -- Columns: nullable text without a default; the slot constraint is valid.
  IF (SELECT count(*) FROM pg_attribute x
       WHERE ((x.attrelid = 'authority_lease'::regclass AND x.attname = 'holder_login')
              OR (x.attrelid = 'audit_log'::regclass AND x.attname = 'db_login'))
         AND x.atttypid = 'text'::regtype AND NOT x.attnotnull AND NOT x.atthasdef
         AND NOT x.attisdropped) <> 2
     OR (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'authority_lease'::regclass AND contype = 'c' AND convalidated
            AND conname = 'authority_lease_holder_login_slot') <> 1 THEN
    RAISE EXCEPTION 'holder_login / db_login are not the intended columns' USING ERRCODE = 'AQ011';
  END IF;

  -- Functions: PL/pgSQL trigger functions, SECURITY INVOKER, with a fixed search_path.
  IF (SELECT count(*) FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid IN ('fence_epoch()'::regprocedure, 'lease_transition_guard()'::regprocedure,
                       'lease_acquisition_audited()'::regprocedure, 'audit_db_login()'::regprocedure,
                       'grant_holder_fence()'::regprocedure)
         AND l.lanname = 'plpgsql' AND NOT p.prosecdef AND p.prorettype = 'trigger'::regtype
         AND p.pronargs = 0
         AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::text[]) <> 5 THEN
    RAISE EXCEPTION 'holder-binding functions are not the intended functions' USING ERRCODE = 'AQ011';
  END IF;

  -- Triggers: exactly 0008's four on authority_lease, unchanged; the two new ones; and the epoch
  -- fence on its five tables. Enabled (origin), with these events, timing and WHEN clauses.
  IF (SELECT count(*) FROM pg_trigger
       WHERE tgrelid = 'authority_lease'::regclass AND NOT tgisinternal) <> 4 THEN
    RAISE EXCEPTION 'authority_lease does not have exactly the intended triggers' USING ERRCODE = 'AQ011';
  END IF;
  FOR t IN
    SELECT x.name, x.fn::oid AS fn, x.tgtype, x.nargs, x.deferred, x.prefix, tr.oid AS tg_oid,
           tr.tgfoid, tr.tgtype AS actual_type, tr.tgenabled, tr.tgconstraint, tr.tgdeferrable,
           tr.tginitdeferred, tr.tgnargs, pg_get_triggerdef(tr.oid) AS def
      FROM (VALUES
        ('authority_lease', 'authority_lease_transition', 'lease_transition_guard()'::regprocedure, 17, 0, false,
         'CREATE TRIGGER authority_lease_transition AFTER UPDATE ON public.authority_lease FOR EACH ROW EXECUTE FUNCTION '),
        ('authority_lease', 'authority_lease_no_insert_delete', 'lease_transition_guard()'::regprocedure, 13, 0, false,
         'CREATE TRIGGER authority_lease_no_insert_delete AFTER INSERT OR DELETE ON public.authority_lease FOR EACH ROW EXECUTE FUNCTION '),
        ('authority_lease', 'authority_lease_no_truncate', 'append_only()'::regprocedure, 34, 0, false,
         'CREATE TRIGGER authority_lease_no_truncate BEFORE TRUNCATE ON public.authority_lease FOR EACH STATEMENT EXECUTE FUNCTION '),
        ('authority_lease', 'authority_lease_acquisition_audit', 'lease_acquisition_audited()'::regprocedure, 17, 0, true,
         'CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON public.authority_lease DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.epoch IS DISTINCT FROM new.epoch)) EXECUTE FUNCTION '),
        ('audit_log', 'audit_log_db_login', 'audit_db_login()'::regprocedure, 7, 0, false,
         'CREATE TRIGGER audit_log_db_login BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION '),
        ('ledger_transactions', 'ledger_transactions_grant_fence', 'grant_holder_fence()'::regprocedure, 7, 0, false,
         'CREATE TRIGGER ledger_transactions_grant_fence BEFORE INSERT ON public.ledger_transactions FOR EACH ROW WHEN ((new.kind = ''grant''::text)) EXECUTE FUNCTION '),
        ('ledger_transactions', 'ledger_transactions_fence', 'fence_epoch()'::regprocedure, 7, 1, false,
         'CREATE TRIGGER ledger_transactions_fence BEFORE INSERT ON public.ledger_transactions FOR EACH ROW WHEN ((new.authority_epoch IS NOT NULL)) EXECUTE FUNCTION '),
        ('audit_log', 'audit_log_fence', 'fence_epoch()'::regprocedure, 7, 1, false,
         'CREATE TRIGGER audit_log_fence BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION '),
        ('round_reveals', 'round_reveals_fence', 'fence_epoch()'::regprocedure, 7, 1, false,
         'CREATE TRIGGER round_reveals_fence BEFORE INSERT ON public.round_reveals FOR EACH ROW EXECUTE FUNCTION '),
        ('rounds', 'rounds_fence', 'fence_epoch()'::regprocedure, 23, 1, false,
         'CREATE TRIGGER rounds_fence BEFORE INSERT OR UPDATE ON public.rounds FOR EACH ROW EXECUTE FUNCTION '),
        ('seed_chains', 'seed_chains_fence', 'fence_epoch()'::regprocedure, 23, 1, false,
         'CREATE TRIGGER seed_chains_fence BEFORE INSERT OR UPDATE ON public.seed_chains FOR EACH ROW EXECUTE FUNCTION ')
      ) AS x(rel, name, fn, tgtype, nargs, deferred, prefix)
      LEFT JOIN pg_trigger tr
        ON tr.tgrelid = to_regclass('public.' || x.rel) AND tr.tgname = x.name AND NOT tr.tgisinternal
  LOOP
    IF t.tg_oid IS NULL OR t.tgfoid IS DISTINCT FROM t.fn
       OR t.actual_type IS DISTINCT FROM t.tgtype::smallint OR t.tgenabled IS DISTINCT FROM 'O'
       OR t.tgnargs IS DISTINCT FROM t.nargs::smallint
       OR (t.tgconstraint <> 0) IS DISTINCT FROM t.deferred
       OR t.tgdeferrable IS DISTINCT FROM t.deferred OR t.tginitdeferred IS DISTINCT FROM t.deferred
       OR left(t.def, length(t.prefix)) IS DISTINCT FROM t.prefix THEN
      RAISE EXCEPTION 'trigger % is not the intended trigger', t.name USING ERRCODE = 'AQ011';
    END IF;
  END LOOP;

  -- Ledger: the CHECKs on authority_epoch are exactly the replaced one and 0006's range
  -- (one that is not validated is printed with NOT VALID, so it does not match).
  got := ARRAY(SELECT (c.conname || ' ' || pg_get_constraintdef(c.oid)) COLLATE "C"
                 FROM pg_constraint c JOIN pg_attribute x
                   ON x.attrelid = c.conrelid AND x.attnum = ANY (c.conkey)
                WHERE c.conrelid = 'ledger_transactions'::regclass AND c.contype = 'c'
                  AND x.attname = 'authority_epoch'
                ORDER BY 1);
  want := ARRAY[
    'ledger_transactions_authority_epoch_check CHECK ((authority_epoch > 0))',
    'ledger_transactions_epoch_by_kind CHECK (((kind = ''grant''::text) OR (authority_epoch IS NOT NULL)))'];
  IF got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'the authority_epoch constraints of ledger_transactions are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  -- 0007 intact: the immediate UNIQUE (game, epoch) that makes epoch a row-lock key column.
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'authority_lease'::regclass AND conname = 'authority_lease_epoch_key'
         AND contype = 'u' AND NOT condeferrable AND NOT condeferred AND convalidated) <> 1 THEN
    RAISE EXCEPTION 'authority_lease_epoch_key (0007) changed' USING ERRCODE = 'AQ011';
  END IF;
END $$;
