-- AQUADIVE P8-9d-4 (OD-H2, Stage A1): authority lease transition and acquisition-audit integrity,
-- Option B. PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until separately qualified.
--
-- Finding (OD-H2, P8-9d-2 / P8-9d-4 design gate): after 0007 an epoch change waits for every open
-- fence, but nothing checks WHAT an update does once no fence is open. The runtime role may UPDATE
-- holder, epoch, expires_at, acquired_at and renewals (0003) and could set any epoch (also a lower
-- one), move the holder alone, revive a released lease, or advance the epoch without the
-- 'authority.acquired' audit row that lease.ts tryAcquire writes in the same transaction.
--
-- Provenance: the trigger, function and index statements below are byte-identical to the SQL that
-- passed the isolated feasibility qualification (evidence d4-feas, SHA256SUMS 29d3e79c…,
-- sql/x-ab-transition-guard-and-audit.sql and sql/x-c-audit-acquired-index.sql, label d4f-q1
-- 142/142 on PostgreSQL 16.16). Only this header and the catalog self-check at the end are new.
--
-- X-A  AFTER ROW UPDATE guard: values, not the SET list, are compared, NULL-safe. Allowed: a no-op,
--      an acquisition (epoch + 1, renewals + 1, a holder, an acquisition time, a finite expiry), a
--      renewal or confirmation (renewals + 1, finite expiry, held and not released lease), a release
--      (only expires_at, to '-infinity'). Anything else: AQ040. AFTER, not BEFORE: a BEFORE trigger
--      changes how the row is locked and made 0007's `SET epoch = epoch` wait (d4f-smoke3); the AFTER
--      guard left the 0007 row-lock behaviour unchanged in all 14 lock probes.
-- X-D  INSERT and DELETE of authority_lease refused (AQ040); TRUNCATE refused (append_only, AQ002):
--      the single lease row cannot be re-created at a lower epoch.
-- X-B  DEFERRABLE INITIALLY DEFERRED constraint trigger, only when the epoch changes: at commit there
--      must be exactly one 'authority.acquired' audit row written by the SAME top-level transaction
--      (audit_log.xmin = pg_current_xact_id()::xid), for the new epoch, with actor = the new holder
--      and subject = the game; otherwise AQ041 and nothing commits.
-- X-C  Partial index on audit_log (write_epoch) WHERE action = 'authority.acquired', so the X-B
--      check does not scan the whole audit log (owner: mandatory).
--
-- Clock-agnostic: no now() and no comparison with the database clock (takeover timing stays with
-- lease.ts). SECURITY INVOKER with a fixed search_path. The function EXECUTE privilege follows the
-- 0003–0006 convention (not PUBLIC; the runtime role, which fires the triggers): owner decision,
-- P8-9d-4 Stage A1. No table, column or role privilege changes. No data is written. LeaseKeeper
-- (lease.ts), LedgerStore and migrations 0001–0007 are unchanged.
--
-- NOT provided (OD-H2 limitations that stay OPEN): the database still cannot tell one Authority
-- holder from another (they share aquadive_app) — this does NOT authenticate holders; the runtime
-- role can still append a fabricated 'authority.acquired' row in its own acquiring transaction, so
-- fake audit rows are NOT excluded and the audit log is NOT complete-integrity evidence; the xmin
-- binding is a transaction-scope check, NOT a cryptographic identity (and xid wraparound is a
-- theoretical lifecycle risk); the schema owner or a superuser can disable or bypass all of it
-- (e.g. session_replication_role = replica, ALTER TABLE … DISABLE TRIGGER); a release writes no
-- required audit row.
--
-- CREATE TRIGGER locks authority_lease and CREATE INDEX locks audit_log against writes until the
-- migration commits: apply only while no Authority is running (OD-H4). The trigger, index and
-- catalog formats are PostgreSQL 16 behaviour and must be re-qualified on every major version.

-- X-A -----------------------------------------------------------------------------------------
CREATE FUNCTION lease_transition_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  moving constant text[] := ARRAY['holder', 'epoch', 'expires_at', 'acquired_at', 'renewals'];
  holder_same boolean;
  epoch_same  boolean;
  exp_same    boolean;
  acq_same    boolean;
  ren_same    boolean;
  kind        text;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'authority_lease % refused', TG_OP USING ERRCODE = 'AQ040';
  END IF;
  -- Every column other than the five moving ones (game, and any future column) is immutable.
  IF (to_jsonb(NEW) - moving) IS DISTINCT FROM (to_jsonb(OLD) - moving) THEN
    RAISE EXCEPTION 'authority_lease identity is immutable' USING ERRCODE = 'AQ040';
  END IF;
  -- Value comparisons (not the SET list): NULL-safe for the nullable holder / acquired_at.
  holder_same := NEW.holder IS NOT DISTINCT FROM OLD.holder;
  epoch_same  := NEW.epoch IS NOT DISTINCT FROM OLD.epoch;
  exp_same    := NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at;
  acq_same    := NEW.acquired_at IS NOT DISTINCT FROM OLD.acquired_at;
  ren_same    := NEW.renewals IS NOT DISTINCT FROM OLD.renewals;

  IF holder_same AND epoch_same AND exp_same AND acq_same AND ren_same THEN
    RETURN NULL;  -- no-op: value-identical row, whatever the SET list named
  ELSIF NEW.epoch = OLD.epoch + 1 THEN
    -- Acquisition (lease.ts tryAcquire): next epoch, renewal counter +1, a holder, an acquisition
    -- time and a finite expiry. The audit row is required by X-B at commit.
    kind := 'acquisition';
    IF NEW.renewals = OLD.renewals + 1 AND NEW.holder IS NOT NULL
       AND NEW.acquired_at IS NOT NULL AND isfinite(NEW.expires_at) THEN
      RETURN NULL;
    END IF;
  ELSIF epoch_same AND holder_same AND acq_same AND NEW.renewals = OLD.renewals + 1 THEN
    -- Renewal / confirmation (lease.ts renewOnce, confirm): counter +1 and a finite expiry, only
    -- for a held lease that was not released (no revival of a released or never-acquired lease).
    kind := 'renewal';
    IF OLD.holder IS NOT NULL AND OLD.expires_at <> '-infinity' AND isfinite(NEW.expires_at) THEN
      RETURN NULL;
    END IF;
  ELSIF epoch_same AND holder_same AND acq_same AND ren_same AND NEW.expires_at = '-infinity' THEN
    -- Release (lease.ts release): only the expiry moves, to '-infinity'.
    kind := 'release';
    IF OLD.holder IS NOT NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    kind := 'unrecognized';
  END IF;
  RAISE EXCEPTION 'authority_lease transition refused (%)', kind USING ERRCODE = 'AQ040';
END $$;

CREATE TRIGGER authority_lease_transition AFTER UPDATE ON authority_lease
  FOR EACH ROW EXECUTE FUNCTION lease_transition_guard();

-- X-D -----------------------------------------------------------------------------------------
CREATE TRIGGER authority_lease_no_insert_delete AFTER INSERT OR DELETE ON authority_lease
  FOR EACH ROW EXECUTE FUNCTION lease_transition_guard();
CREATE TRIGGER authority_lease_no_truncate BEFORE TRUNCATE ON authority_lease
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- X-B -----------------------------------------------------------------------------------------
CREATE FUNCTION lease_acquisition_audited() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  n_all   integer;
  n_match integer;
BEGIN
  -- Rows written by THIS top-level transaction only: a row from an earlier transaction, another
  -- session, or a subtransaction (savepoint / EXCEPTION block) has a different xmin.
  SELECT count(*), count(*) FILTER (WHERE a.actor = NEW.holder AND a.subject = NEW.game)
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

CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON authority_lease
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.epoch IS DISTINCT FROM NEW.epoch)
  EXECUTE FUNCTION lease_acquisition_audited();

REVOKE ALL ON FUNCTION lease_transition_guard(), lease_acquisition_audited() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lease_transition_guard(), lease_acquisition_audited() TO aquadive_app;

-- X-C -----------------------------------------------------------------------------------------
CREATE INDEX audit_log_acquired_epoch_idx ON audit_log (write_epoch)
  WHERE action = 'authority.acquired';

-- Self-check: exactly the intended triggers, functions, privileges and index exist. Anything else
-- fails the whole migration (nothing is applied). The 0007 key constraint is checked to be intact.
DO $$
DECLARE
  lease     constant regclass := 'authority_lease'::regclass;
  audit     constant regclass := 'audit_log'::regclass;
  guard_fn  constant regprocedure := 'lease_transition_guard()'::regprocedure;
  audit_fn  constant regprocedure := 'lease_acquisition_audited()'::regprocedure;
  append_fn constant regprocedure := 'append_only()'::regprocedure;
  epoch_att smallint;
  t         record;
  i         pg_index%ROWTYPE;
  idx       regclass;
BEGIN
  -- Functions: PL/pgSQL trigger functions, SECURITY INVOKER, fixed search_path; EXECUTE for the
  -- runtime role only (never PUBLIC).
  IF (SELECT count(*) FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid IN (guard_fn, audit_fn) AND l.lanname = 'plpgsql' AND p.prosecdef = false
         AND p.prorettype = 'trigger'::regtype AND p.pronargs = 0
         AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::text[]) <> 2
     OR has_function_privilege('public', guard_fn, 'EXECUTE')
     OR has_function_privilege('public', audit_fn, 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', guard_fn, 'EXECUTE')
     OR NOT has_function_privilege('aquadive_app', audit_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'lease guard functions are not the intended functions' USING ERRCODE = 'AQ011';
  END IF;

  -- Triggers: exactly these four user triggers on authority_lease, enabled (origin), each with its
  -- function, timing, events, level, deferrability and WHEN clause; no column list (UPDATE OF).
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = lease AND NOT tgisinternal) <> 4 THEN
    RAISE EXCEPTION 'authority_lease does not have exactly the intended triggers' USING ERRCODE = 'AQ011';
  END IF;
  FOR t IN
    SELECT x.name, x.fn, x.tgtype, x.is_constraint, x.deferred, x.prefix, tr.oid AS tg_oid,
           tr.tgfoid, tr.tgtype AS actual_type, tr.tgenabled, tr.tgconstraint, tr.tgdeferrable,
           tr.tginitdeferred, tr.tgnargs, pg_get_triggerdef(tr.oid) AS def
      FROM (VALUES
        ('authority_lease_transition', guard_fn::oid, 17, false, false,
         'CREATE TRIGGER authority_lease_transition AFTER UPDATE ON public.authority_lease FOR EACH ROW EXECUTE FUNCTION '),
        ('authority_lease_no_insert_delete', guard_fn::oid, 13, false, false,
         'CREATE TRIGGER authority_lease_no_insert_delete AFTER INSERT OR DELETE ON public.authority_lease FOR EACH ROW EXECUTE FUNCTION '),
        ('authority_lease_no_truncate', append_fn::oid, 34, false, false,
         'CREATE TRIGGER authority_lease_no_truncate BEFORE TRUNCATE ON public.authority_lease FOR EACH STATEMENT EXECUTE FUNCTION '),
        ('authority_lease_acquisition_audit', audit_fn::oid, 17, true, true,
         'CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON public.authority_lease DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.epoch IS DISTINCT FROM new.epoch)) EXECUTE FUNCTION ')
      ) AS x(name, fn, tgtype, is_constraint, deferred, prefix)
      LEFT JOIN pg_trigger tr ON tr.tgrelid = lease AND tr.tgname = x.name AND NOT tr.tgisinternal
  LOOP
    IF t.tg_oid IS NULL OR t.tgfoid IS DISTINCT FROM t.fn OR t.actual_type IS DISTINCT FROM t.tgtype::smallint
       OR t.tgenabled IS DISTINCT FROM 'O' OR t.tgnargs IS DISTINCT FROM 0::smallint
       OR (t.tgconstraint <> 0) IS DISTINCT FROM t.is_constraint
       OR t.tgdeferrable IS DISTINCT FROM t.deferred OR t.tginitdeferred IS DISTINCT FROM t.deferred
       OR left(t.def, length(t.prefix)) IS DISTINCT FROM t.prefix THEN
      RAISE EXCEPTION 'trigger % is not the intended trigger', t.name USING ERRCODE = 'AQ011';
    END IF;
  END LOOP;
  -- The audit trigger's constraint is a deferred constraint trigger (not a key, check or FK).
  IF (SELECT count(*) FROM pg_constraint c JOIN pg_trigger tr ON tr.tgconstraint = c.oid
       WHERE tr.tgrelid = lease AND tr.tgname = 'authority_lease_acquisition_audit'
         AND c.contype = 't' AND c.condeferrable AND c.condeferred) <> 1 THEN
    RAISE EXCEPTION 'authority_lease_acquisition_audit is not a deferred constraint trigger'
      USING ERRCODE = 'AQ011';
  END IF;

  -- Index: a valid, non-unique btree on audit_log (write_epoch), partial on the acquisition action.
  SELECT attnum INTO epoch_att FROM pg_attribute WHERE attrelid = audit AND attname = 'write_epoch';
  idx := to_regclass('public.audit_log_acquired_epoch_idx');
  IF idx IS NULL THEN
    RAISE EXCEPTION 'audit_log_acquired_epoch_idx is missing' USING ERRCODE = 'AQ011';
  END IF;
  SELECT * INTO i FROM pg_index WHERE indexrelid = idx;
  IF NOT FOUND OR i.indrelid IS DISTINCT FROM audit::oid OR i.indisunique IS DISTINCT FROM false
     OR i.indisvalid IS DISTINCT FROM true OR i.indisready IS DISTINCT FROM true
     OR i.indislive IS DISTINCT FROM true OR i.indnatts IS DISTINCT FROM 1::smallint
     OR i.indnkeyatts IS DISTINCT FROM 1::smallint OR i.indkey[0] IS DISTINCT FROM epoch_att
     OR i.indexprs IS NOT NULL OR i.indpred IS NULL
     OR pg_get_expr(i.indpred, i.indrelid) IS DISTINCT FROM '(action = ''authority.acquired''::text)'
     OR (SELECT a.amname FROM pg_class c JOIN pg_am a ON a.oid = c.relam WHERE c.oid = idx)
        IS DISTINCT FROM 'btree' THEN
    RAISE EXCEPTION 'audit_log_acquired_epoch_idx is not the intended partial index'
      USING ERRCODE = 'AQ011';
  END IF;

  -- 0007 intact: the immediate UNIQUE (game, epoch) that makes epoch a row-lock key column.
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = lease AND conname = 'authority_lease_epoch_key' AND contype = 'u'
         AND condeferrable = false AND condeferred = false AND convalidated) <> 1 THEN
    RAISE EXCEPTION 'authority_lease_epoch_key (0007) changed' USING ERRCODE = 'AQ011';
  END IF;
END $$;
