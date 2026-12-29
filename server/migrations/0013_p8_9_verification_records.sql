-- AQUADIVE P8-9 Economy, Checkpoint 2, Correction B-1 (Migration 0013; owner decisions D-1 … D-5 of
-- 2026-12-29, README §39.10): independent records of the ledger verification.
-- PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until separately qualified (Stage B, Windows PostgreSQL 16.16).
--
--   V-1  verification_runs: one row per BEGINNING of a check. verification_results: one row per END, at
--        most one per run. verification_clearances: at most one per discrepancy. All append-only.
--   V-2  Only aquadive_verifier writes runs and results, only aquadive_recovery writes clearances, and
--        neither can do the other's part. Both Authority slots only read. Nobody else has any
--        privilege here. The writer's login is stamped AND checked (…_writer), and so is the time:
--        a run counts from the START of the transaction that recorded it, a result from the moment it
--        was written, so evidence can only look older and a discrepancy only later than they were.
--   V-3  A run (AQ050) names the current authority epoch. An incremental one needs a consistent full
--        run of the same verifier instance and epoch. An instance that recorded a discrepancy begins
--        no further run: only a new instance, which starts from the first transaction, can.
--   V-4  A consistent result (AQ051) needs the epoch still to be current and no later run of its kind,
--        or of another instance. Its position is never lower than one on record, its count never
--        smaller, and at the same position count and chain are the same. A discrepancy and an
--        incomplete run are accepted from any epoch: they can only deny.
--   V-5  A clearance (AQ052) names one discrepancy by id and fingerprint, the owner's approval, and a
--        consistent FULL run that began after the discrepancy was recorded, with no later full result
--        and no later discrepancy. Lost or rewritten history can NEVER be cleared (D-3).
--   V-6  Every `reconciliation.discrepancy` in audit_log is imported once, as OPEN, also one that was
--        cleared: an Authority login could have written the clearance (D-2). One that is malformed
--        is imported as `legacy-record-malformed`, which cannot be cleared.
--
-- That a second verifier cannot write at the same time rests on aquadive_verifier's connection limit
-- of 1 (roles.ts): V-3 and V-4 read what is committed and take no lock.
--
-- NOT provided: protection against the schema owner, a superuser or the restore of an old backup
-- (B-2); a rule that keeps a round from opening (a P8-10 decision). A stolen verifier login can write
-- false runs; it cannot clear, move the position back or change the ledger.
--
-- Unchanged: every existing table, trigger, function, index and privilege. audit_log keeps its rows.
-- Rollout and rollback: only while no Authority, identity runtime or verifier runs, after the role
-- bootstrap (two new roles). Rollback needs the verified pre-migration backup or a forward migration.

-- Precondition: the two roles exist and may connect.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_roles
       WHERE rolname IN ('aquadive_verifier', 'aquadive_recovery')) <> 2 THEN
    RAISE EXCEPTION 'aquadive_verifier / aquadive_recovery missing: run the role bootstrap first (server/dev/pg-roles-dev.cjs)'
      USING ERRCODE = 'AQ010';
  END IF;
  IF NOT has_database_privilege('aquadive_verifier', current_database(), 'CONNECT')
     OR NOT has_database_privilege('aquadive_recovery', current_database(), 'CONNECT') THEN
    RAISE EXCEPTION 'aquadive_verifier / aquadive_recovery lack CONNECT: run prepareDatabase first'
      USING ERRCODE = 'AQ010';
  END IF;
END $$;

CREATE TABLE verification_runs (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  instance        uuid        NOT NULL,  -- one start of the verifier process
  kind            text        NOT NULL CHECK (kind IN ('full', 'incremental')),
  authority_epoch bigint      NOT NULL CHECK (authority_epoch > 0),
  began_at        timestamptz NOT NULL,  -- stamped
  db_login        text        NOT NULL,  -- stamped
  CONSTRAINT verification_runs_writer CHECK (db_login = 'aquadive_verifier')
);

CREATE TABLE verification_results (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id          bigint      NULL UNIQUE REFERENCES verification_runs (id),
  legacy_record   bigint      NULL UNIQUE,  -- the audit_log id of an imported discrepancy (V-6)
  outcome         text        NOT NULL,
  ledger_position bigint      NULL,  -- the last seq examined
  transactions    bigint      NULL,
  chain           text        NULL,
  fingerprint     text        NULL,
  findings        jsonb       NULL,  -- codes, currencies, counts, seqs; no player, no amount
  reason          text        NULL,  -- a fixed word or an SQLSTATE
  recorded_at     timestamptz NOT NULL,  -- stamped
  db_login        text        NOT NULL,  -- stamped
  CONSTRAINT verification_results_origin CHECK ((run_id IS NULL) <> (legacy_record IS NULL)),
  CONSTRAINT verification_results_writer
    CHECK (legacy_record IS NOT NULL OR db_login = 'aquadive_verifier'),
  CONSTRAINT verification_results_shape CHECK (
    ((outcome = 'consistent' AND run_id IS NOT NULL
        AND ledger_position >= 0 AND transactions >= 0 AND chain ~ '^[0-9a-f]{64}$'
        AND fingerprint IS NULL AND findings IS NULL AND reason IS NULL)
     OR (outcome = 'discrepancy'
        AND fingerprint ~ '^[0-9a-f]{64}$' AND findings IS NOT NULL
        AND ledger_position IS NULL AND transactions IS NULL AND chain IS NULL AND reason IS NULL)
     OR (outcome = 'incomplete' AND run_id IS NOT NULL
        AND reason ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,63}$'
        AND ledger_position IS NULL AND transactions IS NULL AND chain IS NULL
        AND fingerprint IS NULL AND findings IS NULL)) IS TRUE)
);

CREATE TABLE verification_clearances (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  result_id       bigint      NOT NULL UNIQUE REFERENCES verification_results (id),
  fingerprint     text        NOT NULL,
  clean_run_id    bigint      NOT NULL REFERENCES verification_runs (id),
  approval        text        NOT NULL CHECK (approval ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$'),
  cleared_at      timestamptz NOT NULL,  -- stamped
  db_login        text        NOT NULL,  -- stamped
  CONSTRAINT verification_clearances_writer CHECK (db_login = 'aquadive_recovery')
);

-- The newest runs of an epoch by kind; the trusted position; the discrepancies.
CREATE INDEX verification_runs_epoch_idx ON verification_runs (authority_epoch, kind, id);
CREATE INDEX verification_results_trusted_idx ON verification_results (ledger_position, id)
  WHERE outcome = 'consistent';
CREATE INDEX verification_results_discrepancy_idx ON verification_results (id)
  WHERE outcome = 'discrepancy';

-- V-2 … V-4, V-6: every insert into runs and results.
CREATE FUNCTION verification_record_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  own     public.verification_runs%ROWTYPE;
  trusted record;
  item    jsonb;
BEGIN
  NEW.db_login := session_user;

  IF TG_TABLE_NAME = 'verification_runs' THEN
    NEW.began_at := now();
    IF NEW.authority_epoch IS DISTINCT FROM
       (SELECT l.epoch FROM public.authority_lease l WHERE l.game = 'aquadive') THEN
      RAISE EXCEPTION 'verification run refused: not the current epoch' USING ERRCODE = 'AQ050';
    END IF;
    IF EXISTS (SELECT 1 FROM public.verification_results r
                 JOIN public.verification_runs v ON v.id = r.run_id
                WHERE r.outcome = 'discrepancy' AND v.instance = NEW.instance) THEN
      RAISE EXCEPTION 'verification run refused: this instance found a discrepancy'
        USING ERRCODE = 'AQ050';
    END IF;
    IF NEW.kind = 'incremental' AND NOT EXISTS (
         SELECT 1 FROM public.verification_runs v
           JOIN public.verification_results r ON r.run_id = v.id
          WHERE v.authority_epoch = NEW.authority_epoch AND v.kind = 'full'
            AND v.instance = NEW.instance AND r.outcome = 'consistent') THEN
      RAISE EXCEPTION 'verification run refused: no consistent full run before it'
        USING ERRCODE = 'AQ050';
    END IF;
    RETURN NEW;
  END IF;

  NEW.recorded_at := clock_timestamp();
  IF NEW.run_id IS NULL THEN
    -- V-6: only this migration's import, as the owner of the table, of a record that exists.
    IF NEW.outcome IS DISTINCT FROM 'discrepancy' OR current_user IS DISTINCT FROM
       (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
      RAISE EXCEPTION 'verification result refused: no run' USING ERRCODE = 'AQ051';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.audit_log a
                    WHERE a.id = NEW.legacy_record AND a.action = 'reconciliation.discrepancy') THEN
      RAISE EXCEPTION 'verification result refused: no such record' USING ERRCODE = 'AQ051';
    END IF;
  ELSE
    SELECT * INTO own FROM public.verification_runs v WHERE v.id = NEW.run_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'verification result refused: no such run' USING ERRCODE = 'AQ051';
    END IF;
  END IF;

  IF NEW.outcome = 'consistent' THEN
    IF own.authority_epoch IS DISTINCT FROM
       (SELECT l.epoch FROM public.authority_lease l WHERE l.game = 'aquadive') THEN
      RAISE EXCEPTION 'verification result refused: not the current epoch' USING ERRCODE = 'AQ051';
    END IF;
    IF EXISTS (SELECT 1 FROM public.verification_runs v
                WHERE v.id > own.id AND (v.kind = own.kind OR v.instance <> own.instance)) THEN
      RAISE EXCEPTION 'verification result refused: a later run began' USING ERRCODE = 'AQ051';
    END IF;
    SELECT r.ledger_position, r.transactions, r.chain INTO trusted
      FROM public.verification_results r WHERE r.outcome = 'consistent'
     ORDER BY r.ledger_position DESC, r.id DESC LIMIT 1;
    IF FOUND AND (NEW.ledger_position < trusted.ledger_position
                  OR NEW.transactions < trusted.transactions
                  OR (NEW.ledger_position = trusted.ledger_position
                      AND (NEW.transactions IS DISTINCT FROM trusted.transactions
                           OR NEW.chain IS DISTINCT FROM trusted.chain))) THEN
      RAISE EXCEPTION 'verification result refused: contradicts the trusted position'
        USING ERRCODE = 'AQ051';
    END IF;
  ELSIF NEW.outcome = 'discrepancy' THEN
    -- Types first, each in a statement of its own: the next one depends on them.
    IF jsonb_typeof(NEW.findings) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'verification result refused: findings' USING ERRCODE = 'AQ051';
    END IF;
    IF jsonb_array_length(NEW.findings) NOT BETWEEN 1 AND 10000 THEN
      RAISE EXCEPTION 'verification result refused: findings' USING ERRCODE = 'AQ051';
    END IF;
    FOR item IN SELECT e.value FROM jsonb_array_elements(NEW.findings) AS e(value) LOOP
      IF jsonb_typeof(item) IS DISTINCT FROM 'object'
         OR jsonb_typeof(item -> 'samples') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'verification result refused: findings' USING ERRCODE = 'AQ051';
      END IF;
      IF ARRAY(SELECT k.key COLLATE "C" FROM jsonb_object_keys(item) AS k(key) ORDER BY 1)
           IS DISTINCT FROM ARRAY['code', 'count', 'currency', 'samples']
         OR jsonb_typeof(item -> 'code') IS DISTINCT FROM 'string'
         OR (item ->> 'code' ~ '^[a-z][a-z0-9-]{2,63}$') IS NOT TRUE
         OR jsonb_typeof(item -> 'count') IS DISTINCT FROM 'string'
         OR (item ->> 'count' ~ '^[1-9][0-9]{0,18}$') IS NOT TRUE
         OR (jsonb_typeof(item -> 'currency') = 'null'
             OR (jsonb_typeof(item -> 'currency') = 'string'
                 AND item ->> 'currency' ~ '^[A-Z][A-Z0-9]{2,7}$')) IS NOT TRUE
         OR jsonb_array_length(item -> 'samples') > 20
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(item -> 'samples') AS s(value)
                     WHERE jsonb_typeof(s.value) IS DISTINCT FROM 'string'
                        OR (s.value #>> '{}' ~ '^(0|-?[1-9][0-9]{0,18})$') IS NOT TRUE) THEN
        RAISE EXCEPTION 'verification result refused: findings' USING ERRCODE = 'AQ051';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;

-- V-5: every insert into clearances.
CREATE FUNCTION verification_clearance_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  found_one public.verification_results%ROWTYPE;
BEGIN
  NEW.db_login := session_user;
  NEW.cleared_at := clock_timestamp();
  SELECT * INTO found_one FROM public.verification_results r WHERE r.id = NEW.result_id;
  IF NOT FOUND OR found_one.outcome <> 'discrepancy'
     OR found_one.fingerprint IS DISTINCT FROM NEW.fingerprint THEN
    RAISE EXCEPTION 'clearance refused: not that discrepancy' USING ERRCODE = 'AQ052';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(found_one.findings) AS f(value)
              WHERE f.value ->> 'code' IN ('cursor-ledger-mismatch', 'history-chain-mismatch',
                                           'legacy-record-malformed')) THEN
    RAISE EXCEPTION 'clearance refused: permanent' USING ERRCODE = 'AQ052';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.verification_runs v
                   JOIN public.verification_results r ON r.run_id = v.id
                  WHERE v.id = NEW.clean_run_id AND v.kind = 'full' AND r.outcome = 'consistent'
                    AND v.began_at > found_one.recorded_at
                    AND (found_one.run_id IS NULL OR v.id > found_one.run_id)) THEN
    RAISE EXCEPTION 'clearance refused: no consistent full run after it' USING ERRCODE = 'AQ052';
  END IF;
  IF EXISTS (SELECT 1 FROM public.verification_runs v
               JOIN public.verification_results r ON r.run_id = v.id
              WHERE v.id > NEW.clean_run_id AND (v.kind = 'full' OR r.outcome = 'discrepancy')) THEN
    RAISE EXCEPTION 'clearance refused: not the newest full result' USING ERRCODE = 'AQ052';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER verification_runs_guard BEFORE INSERT ON verification_runs
  FOR EACH ROW EXECUTE FUNCTION verification_record_guard();
CREATE TRIGGER verification_results_guard BEFORE INSERT ON verification_results
  FOR EACH ROW EXECUTE FUNCTION verification_record_guard();
CREATE TRIGGER verification_clearances_guard BEFORE INSERT ON verification_clearances
  FOR EACH ROW EXECUTE FUNCTION verification_clearance_guard();
CREATE TRIGGER verification_runs_append_only BEFORE UPDATE OR DELETE ON verification_runs
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER verification_runs_no_truncate BEFORE TRUNCATE ON verification_runs
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER verification_results_append_only BEFORE UPDATE OR DELETE ON verification_results
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER verification_results_no_truncate BEFORE TRUNCATE ON verification_results
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER verification_clearances_append_only BEFORE UPDATE OR DELETE ON verification_clearances
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER verification_clearances_no_truncate BEFORE TRUNCATE ON verification_clearances
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- V-6. In the order of the log; no writer meanwhile. Applied once, like every migration.
LOCK TABLE audit_log IN SHARE MODE;
DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN SELECT a.id, a.detail FROM public.audit_log a
              WHERE a.action = 'reconciliation.discrepancy' ORDER BY a.id LOOP
    BEGIN
      INSERT INTO public.verification_results (legacy_record, outcome, fingerprint, findings)
      VALUES (rec.id, 'discrepancy', rec.detail ->> 'fingerprint', rec.detail -> 'findings');
    EXCEPTION WHEN SQLSTATE 'AQ051' OR check_violation THEN
      INSERT INTO public.verification_results (legacy_record, outcome, fingerprint, findings)
      VALUES (rec.id, 'discrepancy',
              encode(sha256(convert_to('legacy-record:' || rec.id::text || ':' || rec.detail::text, 'UTF8')), 'hex'),
              '[{"code": "legacy-record-malformed", "currency": null, "count": "1", "samples": []}]'::jsonb);
    END;
  END LOOP;
END $$;

REVOKE ALL ON verification_runs, verification_results, verification_clearances FROM PUBLIC;
REVOKE ALL ON FUNCTION verification_record_guard(), verification_clearance_guard() FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO aquadive_verifier, aquadive_recovery;
GRANT SELECT ON verification_runs, verification_results, verification_clearances TO aquadive_app, aquadive_app_b, aquadive_verifier, aquadive_recovery;
GRANT INSERT (instance, kind, authority_epoch) ON verification_runs TO aquadive_verifier;
GRANT INSERT (run_id, outcome, ledger_position, transactions, chain, fingerprint, findings, reason) ON verification_results TO aquadive_verifier;
GRANT INSERT (result_id, fingerprint, clean_run_id, approval) ON verification_clearances TO aquadive_recovery;
GRANT EXECUTE ON FUNCTION verification_record_guard() TO aquadive_verifier;
GRANT EXECUTE ON FUNCTION verification_clearance_guard() TO aquadive_recovery;
GRANT SELECT (game, epoch) ON authority_lease TO aquadive_verifier;
GRANT SELECT (version, sha256, applied_at) ON schema_migrations TO aquadive_verifier;
GRANT SELECT (version, sha256) ON schema_migrations TO aquadive_recovery;

-- Self-check (fails the whole migration, nothing applied).
DO $$
DECLARE
  roles  constant oid[] :=
    ARRAY(SELECT oid FROM pg_roles WHERE rolname IN ('aquadive_verifier', 'aquadive_recovery'));
  tables constant oid[] := ARRAY['public.verification_runs'::regclass::oid,
    'public.verification_results'::regclass::oid, 'public.verification_clearances'::regclass::oid];
  guards constant oid[] := ARRAY['public.verification_record_guard()'::regprocedure::oid,
    'public.verification_clearance_guard()'::regprocedure::oid];
  got  text[];
  want text[];
BEGIN
  -- Attributes (bootstrapRoles), no membership in either direction, no ownership in the cluster.
  IF (SELECT count(*) FROM pg_roles
       WHERE oid = ANY (roles) AND rolcanlogin AND NOT rolinherit AND NOT rolsuper
         AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls) <> 2
     OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = ANY (roles) OR roleid = ANY (roles))
     OR EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
                   AND refobjid = ANY (roles) AND deptype = 'o') THEN
    RAISE EXCEPTION 'aquadive_verifier / aquadive_recovery are not the intended roles'
      USING ERRCODE = 'AQ011';
  END IF;

  -- This database: never CREATE or TEMP; no schema: CREATE; no advisory-lock function.
  IF EXISTS (SELECT 1 FROM unnest(roles) AS r(oid)
              WHERE has_database_privilege(r.oid, current_database(), 'CREATE')
                 OR has_database_privilege(r.oid, current_database(), 'TEMPORARY')
                 OR NOT has_schema_privilege(r.oid, 'public', 'USAGE')
                 OR EXISTS (SELECT 1 FROM pg_namespace n WHERE has_schema_privilege(r.oid, n.oid, 'CREATE'))
                 OR EXISTS (SELECT 1 FROM pg_proc p
                             WHERE p.pronamespace = 'pg_catalog'::regnamespace
                               AND p.proname ~ '^pg_(try_)?advisory_'
                               AND has_function_privilege(r.oid, p.oid, 'EXECUTE'))) THEN
    RAISE EXCEPTION 'aquadive_verifier / aquadive_recovery hold a database, schema or advisory-lock privilege they must not'
      USING ERRCODE = 'AQ011';
  END IF;

  -- Relations: everything the two roles hold, and everything anyone but the owner holds here.
  got := ARRAY(SELECT (coalesce(r.rolname::text, 'PUBLIC') || ' ' || a.privilege_type || ' ' || c.relname
                       || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C"
                 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                 LEFT JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee = ANY (roles) OR (c.oid = ANY (tables) AND a.grantee <> c.relowner)
                ORDER BY 1);
  want := ARRAY[
    'aquadive_app SELECT verification_clearances',
    'aquadive_app SELECT verification_results',
    'aquadive_app SELECT verification_runs',
    'aquadive_app_b SELECT verification_clearances',
    'aquadive_app_b SELECT verification_results',
    'aquadive_app_b SELECT verification_runs',
    'aquadive_recovery SELECT verification_clearances',
    'aquadive_recovery SELECT verification_results',
    'aquadive_recovery SELECT verification_runs',
    'aquadive_verifier SELECT verification_clearances',
    'aquadive_verifier SELECT verification_results',
    'aquadive_verifier SELECT verification_runs'];
  IF got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'the table grants of the verification records are not exact' USING ERRCODE = 'AQ011';
  END IF;

  -- Columns: the same.
  got := ARRAY(SELECT (coalesce(r.rolname::text, 'PUBLIC') || ' ' || a.privilege_type || ' ' || c.relname
                       || '.' || x.attname
                       || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C"
                 FROM pg_attribute x JOIN pg_class c ON c.oid = x.attrelid
                 CROSS JOIN LATERAL aclexplode(x.attacl) a
                 LEFT JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee = ANY (roles) OR (c.oid = ANY (tables) AND a.grantee <> c.relowner)
                ORDER BY 1);
  want := ARRAY[
    'aquadive_recovery INSERT verification_clearances.approval',
    'aquadive_recovery INSERT verification_clearances.clean_run_id',
    'aquadive_recovery INSERT verification_clearances.fingerprint',
    'aquadive_recovery INSERT verification_clearances.result_id',
    'aquadive_recovery SELECT schema_migrations.sha256',
    'aquadive_recovery SELECT schema_migrations.version',
    'aquadive_verifier INSERT verification_results.chain',
    'aquadive_verifier INSERT verification_results.findings',
    'aquadive_verifier INSERT verification_results.fingerprint',
    'aquadive_verifier INSERT verification_results.ledger_position',
    'aquadive_verifier INSERT verification_results.outcome',
    'aquadive_verifier INSERT verification_results.reason',
    'aquadive_verifier INSERT verification_results.run_id',
    'aquadive_verifier INSERT verification_results.transactions',
    'aquadive_verifier INSERT verification_runs.authority_epoch',
    'aquadive_verifier INSERT verification_runs.instance',
    'aquadive_verifier INSERT verification_runs.kind',
    'aquadive_verifier SELECT authority_lease.epoch',
    'aquadive_verifier SELECT authority_lease.game',
    'aquadive_verifier SELECT schema_migrations.applied_at',
    'aquadive_verifier SELECT schema_migrations.sha256',
    'aquadive_verifier SELECT schema_migrations.version'];
  IF got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'the column grants of the verification records are not exact' USING ERRCODE = 'AQ011';
  END IF;

  -- Functions: each role its own guard and nothing else; nobody else either guard.
  got := ARRAY(SELECT (coalesce(r.rolname::text, 'PUBLIC') || ' ' || p.proname
                       || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C"
                 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
                 LEFT JOIN pg_roles r ON r.oid = a.grantee
                WHERE a.grantee = ANY (roles) OR (p.oid = ANY (guards) AND a.grantee <> p.proowner)
                ORDER BY 1);
  IF got IS DISTINCT FROM ARRAY['aquadive_recovery verification_clearance_guard',
                                'aquadive_verifier verification_record_guard']
     OR (SELECT count(*) FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
          WHERE p.oid = ANY (guards) AND l.lanname = 'plpgsql' AND NOT p.prosecdef
            AND p.prorettype = 'trigger'::regtype AND p.pronargs = 0
            AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::text[]) <> 2 THEN
    RAISE EXCEPTION 'the verification guards are not the intended functions' USING ERRCODE = 'AQ011';
  END IF;

  -- Triggers: exactly these nine, enabled. 7: BEFORE INSERT, 27: BEFORE UPDATE OR DELETE (row);
  -- 34: BEFORE TRUNCATE (statement).
  got := ARRAY(SELECT (t.tgname::text || ' ' || p.proname || ' ' || t.tgtype::text || ' ' || t.tgenabled::text) COLLATE "C"
                 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                WHERE t.tgrelid = ANY (tables) AND NOT t.tgisinternal ORDER BY 1);
  want := ARRAY[
    'verification_clearances_append_only append_only 27 O',
    'verification_clearances_guard verification_clearance_guard 7 O',
    'verification_clearances_no_truncate append_only 34 O',
    'verification_results_append_only append_only 27 O',
    'verification_results_guard verification_record_guard 7 O',
    'verification_results_no_truncate append_only 34 O',
    'verification_runs_append_only append_only 27 O',
    'verification_runs_guard verification_record_guard 7 O',
    'verification_runs_no_truncate append_only 34 O'];
  IF got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'the triggers of the verification records are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  -- The import: every recorded discrepancy once, all open.
  IF ARRAY(SELECT r.legacy_record FROM public.verification_results r ORDER BY 1)
     IS DISTINCT FROM ARRAY(SELECT a.id FROM public.audit_log a
                             WHERE a.action = 'reconciliation.discrepancy' ORDER BY 1)
     OR EXISTS (SELECT 1 FROM public.verification_runs)
     OR EXISTS (SELECT 1 FROM public.verification_clearances) THEN
    RAISE EXCEPTION 'the recorded discrepancies were not imported exactly' USING ERRCODE = 'AQ011';
  END IF;
END $$;
