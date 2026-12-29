-- AQUADIVE P8-9 Economy (Migration 0012, Stage A Checkpoint 1; owner decisions OD-15a, OD-15b,
-- G2-1 … G2-3): the permanent play-money currency AQC and the rules of its two grants.
-- PLAY MONEY ONLY: no real-money value, deposit, withdrawal, conversion or transfer between players.
-- LOCAL DEVELOPMENT ONLY until separately qualified (Stage B, Windows PostgreSQL 16.16).
--
--   E-1  AQC (AquaCoin): exponent 2 (1 AQC = 100 minor units), play money, with its three system
--        accounts (0006's trigger). An existing AQC row is accepted only if it is exactly that.
--   E-2  a grant's key is `grant:{player}:initial` or `grant:{player}:replenish:{request}`, the
--        request a lowercase UUID (CHECK, 23514). Both name the row's own player, so a request id
--        is scoped to one player, and its UNIQUE key (0006) can credit at most once, for ever.
--   E-3  a new initial AQC grant is exactly 100000 minor units (1,000.00 AQC) (AQ043). Its key names
--        neither currency nor amount: once per player.
--   E-4  a replenishment is exactly 50000 minor units (500.00 AQC), in AQC only, and only when
--        (AQ043 otherwise): the player has an initial AQC grant; the balance is strictly below 1000
--        minor units (10.00 AQC); no stake of the account lacks its terminal settlement; and at
--        least 24 hours have passed since the account's latest replenishment (exactly 24 hours is
--        enough). The initial grant does NOT start that period (G2-1).
--
-- Time is the database's alone: created_at is a default no runtime role may supply, and now() is the
-- START of the writing transaction. A transaction that waited for the account is judged by the
-- earlier instant, so it can only be refused longer. If the clock steps back, replenishment is
-- refused longer; if it steps FORWARD, one may be allowed early (not prevented here).
--
-- Concurrency. The rule locks the player's account row before it reads anything: the store's own
-- lock (lock order account → lease; the store already holds it), so two replenishments, or one and
-- a stake or settlement, are decided one after the other, also when they do not come from the store.
-- Each statement after the lock sees what committed before it was granted (READ COMMITTED); under a
-- stricter isolation level the lock itself fails (40001). A transaction of the account that is not
-- projected yet (its balance is still the old one) refuses the replenishment.
--
-- Unchanged: the epoch and holder fence of every grant (0011: AQ042, AQ001) and every rule of 0006.
-- A replenishment is a `grant` (issuance → player), so all of them apply to it as they are.
--
-- Existing rows. None is rewritten. A historical initial grant keeps its key, digest, amount and
-- (NULL) epoch, and counts as the player's initial grant whatever its amount.
--
-- NOT provided: the limits are per ACCOUNT. A new guest is a new account with its own initial grant;
-- limiting guest creation is not the ledger's (http/, identity/; P8-10).
--
-- Rollout and rollback: only while no Authority runs (exclusive locks; a build from before 0012
-- refuses this schema). Rollback needs the verified pre-migration backup or a forward migration.

-- Precondition: AQC is absent or already exactly right, and 0006's key CHECK is the only one.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.ledger_currencies WHERE code = 'AQC')
     AND ((SELECT count(*) FROM public.ledger_currencies
            WHERE code = 'AQC' AND minor_exponent = 2 AND is_play_money) <> 1
          OR (SELECT count(*) FROM public.ledger_accounts
               WHERE currency = 'AQC' AND owner_kind <> 'player') <> 3) THEN
    RAISE EXCEPTION 'an existing AQC currency is not the approved one' USING ERRCODE = 'AQ010';
  END IF;
END $$;

-- E-1. The system accounts' commit check (0006, deferred) runs now: a pending one would make a later
-- migration of the same transaction unable to alter ledger_accounts.
INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('AQC', 2, true)
  ON CONFLICT (code) DO NOTHING;
SET CONSTRAINTS ledger_accounts_commit_check IMMEDIATE;
SET CONSTRAINTS ledger_accounts_commit_check DEFERRED;

-- E-2: 0006's key CHECK has a generated name, so it is found by its columns: it must be the only
-- CHECK on idempotency_key and cover exactly these four, or nothing is applied.
DO $$
DECLARE
  names name[];
  cols  text[];
BEGIN
  names := ARRAY(SELECT c.conname FROM pg_constraint c JOIN pg_attribute x
                   ON x.attrelid = c.conrelid AND x.attnum = ANY (c.conkey)
                  WHERE c.conrelid = 'public.ledger_transactions'::regclass AND c.contype = 'c'
                    AND x.attname = 'idempotency_key');
  cols := ARRAY(SELECT x.attname::text COLLATE "C" FROM pg_constraint c JOIN pg_attribute x
                  ON x.attrelid = c.conrelid AND x.attnum = ANY (c.conkey)
                 WHERE c.conrelid = 'public.ledger_transactions'::regclass
                   AND c.conname = names[1] AND c.convalidated
                 ORDER BY 1);
  IF cardinality(names) <> 1
     OR cols IS DISTINCT FROM ARRAY['bet_id', 'idempotency_key', 'kind', 'player_id'] THEN
    RAISE EXCEPTION 'the idempotency_key constraint of ledger_transactions is not that of 0006'
      USING ERRCODE = 'AQ010';
  END IF;
  EXECUTE format('ALTER TABLE public.ledger_transactions DROP CONSTRAINT %I', names[1]);
END $$;
-- The keys of keys.ts. Written without CASE: its printed form is pinned by privilege-policy.ts.
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_key_by_kind
  CHECK ((kind <> 'grant' AND idempotency_key = kind || ':' || bet_id::text)
         OR (kind = 'grant'
             AND (idempotency_key = 'grant:' || player_id::text || ':initial'
                  OR idempotency_key ~ ('^grant:' || player_id::text || ':replenish:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))));

-- An account's transactions (open bets, unprojected ones) and a player's grants (the 24 hours).
CREATE INDEX ledger_transactions_account_idx ON ledger_transactions (player_id, currency, seq);
CREATE INDEX ledger_transactions_grant_idx ON ledger_transactions (player_id, created_at)
  WHERE kind = 'grant';
-- The latest audit row of one action, without a scan of the log.
CREATE INDEX audit_log_action_idx ON audit_log (action, id);

-- E-3, E-4. The store decides the same first (ledger/economy.ts); this is the backstop for any writer.
CREATE FUNCTION ledger_grant_rules() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  initial_key constant text := 'grant:' || NEW.player_id::text || ':initial';
  account public.ledger_accounts%ROWTYPE;
  latest  timestamptz;
BEGIN
  IF NEW.idempotency_key = initial_key THEN
    IF NEW.currency = 'AQC' AND NEW.amount_minor IS DISTINCT FROM 100000 THEN
      RAISE EXCEPTION 'initial grant refused: amount' USING ERRCODE = 'AQ043';
    END IF;
    RETURN NEW;
  END IF;

  -- Anything else is a replenishment (the CHECK on the key refuses every other form).
  IF NEW.currency IS DISTINCT FROM 'AQC' OR NEW.amount_minor IS DISTINCT FROM 50000 THEN
    RAISE EXCEPTION 'replenishment refused: currency or amount' USING ERRCODE = 'AQ043';
  END IF;
  SELECT * INTO account FROM public.ledger_accounts
   WHERE owner_kind = 'player' AND player_id = NEW.player_id AND currency = NEW.currency
     FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM public.ledger_transactions t
        WHERE t.idempotency_key = initial_key AND t.currency = NEW.currency) THEN
    RAISE EXCEPTION 'replenishment refused: no initial grant' USING ERRCODE = 'AQ043';
  END IF;
  -- A loss has no player leg, so it never moves the account's ledger_seq.
  IF EXISTS (SELECT 1 FROM public.ledger_transactions t
              WHERE t.player_id = NEW.player_id AND t.currency = NEW.currency
                AND t.seq > account.ledger_seq AND t.kind <> 'loss') THEN
    RAISE EXCEPTION 'replenishment refused: unprojected transaction' USING ERRCODE = 'AQ043';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ledger_transactions s
              WHERE s.player_id = NEW.player_id AND s.currency = NEW.currency AND s.kind = 'stake'
                AND NOT EXISTS (SELECT 1 FROM public.ledger_transactions t
                                 WHERE t.bet_id = s.bet_id
                                   AND t.kind IN ('cashout', 'loss', 'jackpot', 'void'))) THEN
    RAISE EXCEPTION 'replenishment refused: unresolved bet' USING ERRCODE = 'AQ043';
  END IF;
  IF account.balance_minor >= 1000 THEN
    RAISE EXCEPTION 'replenishment refused: balance' USING ERRCODE = 'AQ043';
  END IF;
  SELECT max(t.created_at) INTO latest FROM public.ledger_transactions t
   WHERE t.player_id = NEW.player_id AND t.kind = 'grant' AND t.currency = NEW.currency
     AND t.idempotency_key <> initial_key;
  IF latest IS NOT NULL AND now() < latest + interval '24 hours' THEN
    RAISE EXCEPTION 'replenishment refused: cooldown' USING ERRCODE = 'AQ043';
  END IF;
  RETURN NEW;
END $$;
-- By name after the two fences (0006, 0011): a stale or foreign writer is refused by them first.
CREATE TRIGGER ledger_transactions_grant_rules BEFORE INSERT ON ledger_transactions
  FOR EACH ROW WHEN (NEW.kind = 'grant') EXECUTE FUNCTION ledger_grant_rules();

-- Both Authority slots alike; nobody else. No table or column privilege changes.
REVOKE ALL ON FUNCTION ledger_grant_rules() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_grant_rules() TO aquadive_app, aquadive_app_b;

-- Self-check (fails the whole migration, nothing applied).
DO $$
DECLARE
  fn constant regprocedure := 'public.ledger_grant_rules()'::regprocedure;
  tx constant regclass := 'public.ledger_transactions'::regclass;
  prefix constant text := 'CREATE TRIGGER ledger_transactions_grant_rules BEFORE INSERT ON public.ledger_transactions FOR EACH ROW WHEN ((new.kind = ''grant''::text)) EXECUTE FUNCTION ';
BEGIN
  IF (SELECT count(*) FROM public.ledger_currencies
       WHERE code = 'AQC' AND minor_exponent = 2 AND is_play_money) <> 1
     OR ARRAY(SELECT owner_kind COLLATE "C" FROM public.ledger_accounts
               WHERE currency = 'AQC' AND owner_kind <> 'player' ORDER BY 1)
        IS DISTINCT FROM ARRAY['escrow', 'house', 'issuance'] THEN
    RAISE EXCEPTION 'AQC is not the approved currency' USING ERRCODE = 'AQ011';
  END IF;

  -- The key CHECK: the only one on the column, under its name, validated.
  IF ARRAY(SELECT c.conname::text || ' ' || c.convalidated::text FROM pg_constraint c
             JOIN pg_attribute x ON x.attrelid = c.conrelid AND x.attnum = ANY (c.conkey)
            WHERE c.conrelid = tx AND c.contype = 'c' AND x.attname = 'idempotency_key')
     IS DISTINCT FROM ARRAY['ledger_transactions_key_by_kind true'] THEN
    RAISE EXCEPTION 'the idempotency_key constraint is not the intended one' USING ERRCODE = 'AQ011';
  END IF;

  IF (SELECT count(*) FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = fn AND l.lanname = 'plpgsql' AND NOT p.prosecdef
         AND p.prorettype = 'trigger'::regtype AND p.pronargs = 0
         AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']::text[]) <> 1 THEN
    RAISE EXCEPTION 'ledger_grant_rules is not the intended function' USING ERRCODE = 'AQ011';
  END IF;
  IF ARRAY(SELECT (r.rolname::text || CASE WHEN a.is_grantable THEN ' +grant' ELSE '' END) COLLATE "C"
             FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
             LEFT JOIN pg_roles r ON r.oid = a.grantee
            WHERE p.oid = fn AND a.grantee <> p.proowner ORDER BY 1)
     IS DISTINCT FROM ARRAY['aquadive_app', 'aquadive_app_b'] THEN
    RAISE EXCEPTION 'the grants on ledger_grant_rules are not exact' USING ERRCODE = 'AQ011';
  END IF;

  -- The seven triggers of ledger_transactions (five of 0006, one of 0011, this one), all enabled.
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = tx AND NOT tgisinternal) <> 7
     OR EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgrelid = tx AND NOT tgisinternal AND tgenabled <> 'O')
     OR (SELECT count(*) FROM pg_trigger t
          WHERE t.tgrelid = tx AND t.tgname = 'ledger_transactions_grant_rules'
            AND t.tgfoid = fn AND t.tgtype = 7 AND t.tgnargs = 0 AND NOT t.tgisinternal
            AND left(pg_get_triggerdef(t.oid), length(prefix)) = prefix) <> 1 THEN
    RAISE EXCEPTION 'the triggers of ledger_transactions are not the intended ones'
      USING ERRCODE = 'AQ011';
  END IF;

  IF (SELECT count(*) FROM pg_index i
       WHERE i.indexrelid IN ('public.ledger_transactions_account_idx'::regclass,
                              'public.ledger_transactions_grant_idx'::regclass,
                              'public.audit_log_action_idx'::regclass)
         AND i.indisvalid AND i.indisready AND NOT i.indisunique) <> 3 THEN
    RAISE EXCEPTION 'the economy indexes are not the intended ones' USING ERRCODE = 'AQ011';
  END IF;
END $$;
