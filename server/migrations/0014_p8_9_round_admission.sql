-- AQUADIVE P8-9 D-6 (Migration 0014; owner decisions D6-1 … D6-6 of 2026-12-30, README §43): the
-- database itself decides whether a round may open and whether a stake may be placed.
-- PLAY MONEY ONLY. LOCAL DEVELOPMENT ONLY until separately qualified (Stage B, Windows PostgreSQL 16.16).
--
-- Before this migration the evidence of the independent verifier (0013) was read by the Authority
-- alone: one that ignored it, or an insert that began as `betting`, was not stopped.
--
--   A-1  a round is inserted as `admitted` only, by the epoch that writes it, with nothing disclosed
--        (AQ070). So every round passes A-2 before it can take a stake.
--   A-2  `admitted` → `betting` (AQ070) and a stake (AQ071) need, at the moment they are checked:
--          the lease: its CURRENT epoch, held by session_user, unexpired by the real clock (AQ001,
--          like every fence). The row is locked FOR KEY SHARE: a takeover waits for the writer;
--          the evidence of 0013, by the rules of persistence/verification-admission.ts:
--            no discrepancy of any epoch without a clearance;
--            in this epoch, the newest finished full and incremental run consistent, both of one
--            verifier instance, and no run begun by another instance since;
--            no abandoned run after them (two in a row of a kind without a result);
--            the full run began at most 72 hours ago, the incremental one at most 180 seconds ago,
--            and neither in the future.
--   A-3  a stake (AQ071) also needs its round to be `betting`, and admitted in the stake's epoch. The
--        round's row is locked FOR NO KEY UPDATE, so the stakes of a round and the closing of its betting
--        take turns: closing waits for the stake that passed, and a stake that waited for the closing is
--        refused. Not FOR SHARE: new shared locks overtake a waiting closing, for as long as stakes come.
--
-- NOT touched: every other transition, settlement, void, reveal, interruption and grant. A round that is
-- open plays to its end, and a stake that was accepted is settled, whatever the evidence says then.
-- A replayed stake inserts nothing (its key is found first), so it is answered as before.
--
-- Order, exactly. The evidence is read in ONE statement of the writing transaction (READ COMMITTED: its
-- own snapshot, not the transaction's; any other isolation level is refused). What was committed before
-- that read counts. A discrepancy, or an expiry, that comes between that read and the COMMIT does NOT
-- undo the write: it stops the next one. This is not a commit-time rule. A lock shared with the
-- verifier would close the interval; it needs new privileges and is to be decided before deployment.
--
-- Lock order: player account → lease → round, as the store and the round writers already have it.
--
-- NOT provided: protection against the schema owner, a superuser or a stolen verifier login (B-2); the
-- Authority's own privilege evidence (O-6, A10), which no database rule can see: the Authority asks for
-- it itself, synchronously (persistence/fenced-source.ts).
--
-- Both functions run with the caller's own rights. No table, column, index or table privilege changes;
-- the only new privilege is EXECUTE on them, for the two Authority slots.
--
-- Existing rows: none is read or changed. A round that is `betting` now stays so until the next
-- Authority interrupts it (recovery). Rollout and rollback: only while no Authority, identity runtime or
-- verifier runs. An Authority from before 0014 refuses this schema. Rollback needs the verified
-- pre-migration backup or an approved forward migration.

-- A-1, A-2. On rounds: every INSERT, and the UPDATE admitted → betting. On ledger_transactions: a stake.
CREATE FUNCTION round_admission_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  opening constant boolean := TG_TABLE_NAME = 'rounds';
  code    constant text := CASE WHEN TG_TABLE_NAME = 'rounds' THEN 'AQ070' ELSE 'AQ071' END;
  claimed constant bigint := NEW.authority_epoch;
  expiry  timestamptz;
  valid   boolean;
BEGIN
  IF opening THEN
    -- fence_epoch() proves write_epoch; the round itself must belong to that epoch.
    IF NEW.write_epoch IS DISTINCT FROM claimed THEN
      RAISE EXCEPTION 'round refused: admitted by another epoch' USING ERRCODE = code;
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.state IS DISTINCT FROM 'admitted'
         OR num_nonnulls(NEW.opened_tick, NEW.betting_closes_tick, NEW.crash_at, NEW.jackpot,
                         NEW.chests, NEW.outcome, NEW.reveal_status, NEW.ended_tick,
                         NEW.interrupted_reason) <> 0 THEN
        RAISE EXCEPTION 'round refused: not a newly admitted round' USING ERRCODE = code;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  -- An older snapshot could answer with evidence that is no longer the newest.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'admission refused: isolation level' USING ERRCODE = code;
  END IF;

  -- A concurrent takeover is waited for, and its new row is then compared. The expiry is judged after
  -- that wait and by clock_timestamp(), not now(): a transaction that began before it is refused too.
  SELECT l.expires_at INTO expiry FROM public.authority_lease l
   WHERE l.game = 'aquadive' AND l.epoch = claimed AND l.holder_login = session_user::text
     FOR KEY SHARE;
  IF NOT FOUND OR (expiry > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'stale authority epoch (admission)' USING ERRCODE = 'AQ001';
  END IF;

  -- A new statement after that wait, so a snapshot that has everything committed until now.
  WITH recent AS (
    SELECT v.kind, v.instance, v.began_at,
           (SELECT s.outcome FROM public.verification_results s WHERE s.run_id = v.id) AS outcome,
           row_number() OVER (PARTITION BY v.kind ORDER BY v.id DESC) AS place
      FROM (VALUES ('full'), ('incremental')) AS k(kind)
     CROSS JOIN LATERAL (SELECT * FROM public.verification_runs r
                          WHERE r.authority_epoch = claimed AND r.kind = k.kind
                          ORDER BY r.id DESC LIMIT 2) AS v
  ), newest AS (
    SELECT DISTINCT ON (kind) kind, instance, began_at, outcome
      FROM recent WHERE outcome IS NOT NULL ORDER BY kind, place
  )
  SELECT NOT EXISTS (SELECT 1 FROM public.verification_results x
                      WHERE x.outcome = 'discrepancy'
                        AND NOT EXISTS (SELECT 1 FROM public.verification_clearances c
                                         WHERE c.result_id = x.id))
     AND (SELECT count(*) FROM newest n
           WHERE n.outcome = 'consistent' AND n.began_at <= clock_timestamp()
             AND n.began_at >= clock_timestamp()
                 - CASE n.kind WHEN 'full' THEN interval '72 hours' ELSE interval '180 seconds' END) = 2
     AND (SELECT count(DISTINCT i.instance)
            FROM (SELECT n.instance FROM newest n
                  UNION ALL SELECT r.instance FROM recent r WHERE r.place = 1) AS i) = 1
     AND NOT EXISTS (SELECT 1 FROM recent r GROUP BY r.kind
                      HAVING count(*) = 2 AND count(r.outcome) = 0)
    INTO valid;
  IF valid IS NOT TRUE THEN
    RAISE EXCEPTION 'admission refused: no valid ledger verification' USING ERRCODE = code;
  END IF;
  RETURN NEW;
END $$;

-- A-3. After round_admission_guard() (triggers fire by name), which has locked the lease.
CREATE FUNCTION stake_round_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- If the row is being changed, this waits and then compares the new version.
  PERFORM 1 FROM public.rounds r
    WHERE r.round_number = NEW.round_number AND r.state = 'betting'
      AND r.authority_epoch = NEW.authority_epoch
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stake refused: the round does not take bets' USING ERRCODE = 'AQ071';
  END IF;
  RETURN NEW;
END $$;

-- By name after rounds_fence and before rounds_transition; after the fences and rules of a transaction.
CREATE TRIGGER rounds_insert_guard BEFORE INSERT ON rounds
  FOR EACH ROW EXECUTE FUNCTION round_admission_guard();
CREATE TRIGGER rounds_opening_guard BEFORE UPDATE ON rounds
  FOR EACH ROW WHEN (OLD.state = 'admitted' AND NEW.state = 'betting')
  EXECUTE FUNCTION round_admission_guard();
CREATE TRIGGER ledger_transactions_stake_admission BEFORE INSERT ON ledger_transactions
  FOR EACH ROW WHEN (NEW.kind = 'stake') EXECUTE FUNCTION round_admission_guard();
CREATE TRIGGER ledger_transactions_stake_round BEFORE INSERT ON ledger_transactions
  FOR EACH ROW WHEN (NEW.kind = 'stake') EXECUTE FUNCTION stake_round_guard();

-- Both Authority slots alike; nobody else.
REVOKE ALL ON FUNCTION round_admission_guard(), stake_round_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION round_admission_guard(), stake_round_guard() TO aquadive_app, aquadive_app_b;

-- Self-check (fails the whole migration, nothing applied).
DO $$
DECLARE
  guards constant oid[] := ARRAY['public.round_admission_guard()'::regprocedure::oid,
                                 'public.stake_round_guard()'::regprocedure::oid];
  got  text[];
  want text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = ANY (guards) AND l.lanname = 'plpgsql' AND NOT p.prosecdef
         AND p.prorettype = 'trigger'::regtype AND p.pronargs = 0 AND p.provolatile = 'v'
         AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::text[]) <> 2 THEN
    RAISE EXCEPTION 'the admission guards are not the intended functions' USING ERRCODE = 'AQ011';
  END IF;

  got := ARRAY(SELECT (p.proname || ' ' || coalesce(r.rolname::text, 'PUBLIC')
                       || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C"
                 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
                 LEFT JOIN pg_roles r ON r.oid = a.grantee
                WHERE p.oid = ANY (guards) AND a.grantee <> p.proowner ORDER BY 1);
  IF got IS DISTINCT FROM ARRAY['round_admission_guard aquadive_app',
                                'round_admission_guard aquadive_app_b',
                                'stake_round_guard aquadive_app',
                                'stake_round_guard aquadive_app_b'] THEN
    RAISE EXCEPTION 'the grants on the admission guards are not exact' USING ERRCODE = 'AQ011';
  END IF;

  -- What they read and lock, for each slot. Row locks need UPDATE on a column.
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['aquadive_app', 'aquadive_app_b']) AS s(slot)
              WHERE NOT has_table_privilege(s.slot, 'public.authority_lease', 'SELECT')
                 OR NOT has_any_column_privilege(s.slot, 'public.authority_lease', 'UPDATE')
                 OR NOT has_table_privilege(s.slot, 'public.rounds', 'SELECT')
                 OR NOT has_any_column_privilege(s.slot, 'public.rounds', 'UPDATE')
                 OR NOT has_table_privilege(s.slot, 'public.verification_runs', 'SELECT')
                 OR NOT has_table_privilege(s.slot, 'public.verification_results', 'SELECT')
                 OR NOT has_table_privilege(s.slot, 'public.verification_clearances', 'SELECT')) THEN
    RAISE EXCEPTION 'an Authority slot cannot run the admission guards' USING ERRCODE = 'AQ011';
  END IF;

  -- Every trigger of the two tables, enabled. 7: BEFORE INSERT, 19: BEFORE UPDATE, 23: both (row);
  -- 27: BEFORE UPDATE OR DELETE (row); 34: BEFORE TRUNCATE; 5: AFTER INSERT (row).
  got := ARRAY(SELECT (t.tgname::text || ' ' || p.proname || ' ' || t.tgtype::text || ' '
                       || t.tgenabled::text) COLLATE "C"
                 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                WHERE t.tgrelid IN ('public.rounds'::regclass, 'public.ledger_transactions'::regclass)
                  AND NOT t.tgisinternal ORDER BY 1);
  want := ARRAY[
    'ledger_transactions_append_only append_only 27 O',
    'ledger_transactions_commit_check ledger_transactions_commit_check 5 O',
    'ledger_transactions_fence fence_epoch 7 O',
    'ledger_transactions_grant_fence grant_holder_fence 7 O',
    'ledger_transactions_grant_rules ledger_grant_rules 7 O',
    'ledger_transactions_guard ledger_transactions_guard 7 O',
    'ledger_transactions_no_truncate append_only 34 O',
    'ledger_transactions_stake_admission round_admission_guard 7 O',
    'ledger_transactions_stake_round stake_round_guard 7 O',
    'rounds_fence fence_epoch 23 O',
    'rounds_insert_guard round_admission_guard 7 O',
    'rounds_opening_guard round_admission_guard 19 O',
    'rounds_transition rounds_transition 19 O'];
  IF got IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'the triggers of rounds and ledger_transactions are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  got := ARRAY(SELECT (t.tgname::text || ' ' || substring(pg_get_triggerdef(t.oid) FROM ' WHEN (.*) EXECUTE ')) COLLATE "C"
                 FROM pg_trigger t
                WHERE t.tgfoid = ANY (guards) AND t.tgqual IS NOT NULL ORDER BY 1);
  IF got IS DISTINCT FROM ARRAY[
       'ledger_transactions_stake_admission ((new.kind = ''stake''::text))',
       'ledger_transactions_stake_round ((new.kind = ''stake''::text))',
       'rounds_opening_guard (((old.state = ''admitted''::text) AND (new.state = ''betting''::text)))'] THEN
    RAISE EXCEPTION 'the conditions of the admission triggers are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;
END $$;
