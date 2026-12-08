-- AQUADIVE P8-9b Stage A: the play-money double-entry ledger (contract L-1..L-10, P8-9b gate
-- G-1..G-10). PLAY MONEY ONLY (OD-2); LOCAL DEVELOPMENT ONLY. PostgreSQL is the only durable
-- source of ledger truth (FI-9); server/src/persistence/ledger-store.ts is its only writer.
--
-- NO CURRENCY ROW IS CREATED HERE (owner decision D-1, option B, 2026-12-08). OD-15a is open: a
-- currency exists only in disposable test databases (inserted by test fixtures) until the owner
-- approves the permanent currency and its own seed migration. With no currency, no account and no
-- transaction can exist, so this schema cannot move money even by accident.
--
-- Tables:
--   ledger_currencies    play-money currencies; immutable rows; written only by migrations/fixtures.
--   ledger_accounts      one player account per (player, currency), with its PROJECTED balance and
--                        ledger_seq; one house, one escrow and one issuance account per currency,
--                        created with the currency, with NO stored balance (they are derived from
--                        their entries as numeric: escrow may exceed MAX_MINOR and even 2^63).
--   ledger_transactions  one row per business fact (grant, stake, cashout, loss, jackpot, void);
--                        `seq` is an identity: gaps allowed; per player account it increases in
--                        commit order (allocated under the player's row lock); globally it is
--                        allocation order only (gate G-5).
--   ledger_entries       the legs: one per account per transaction, in posting order (`leg`).
--
-- Database-enforced rules (defence in depth behind the application, whatever role writes):
--   R-1  amounts are bigint minor units; a transaction amount is in [1, MAX_MINOR], an entry amount
--        is non-zero within ±MAX_MINOR, a player balance is in [0, MAX_MINOR] (CHECK, 23514);
--        MAX_MINOR = 10^18 − 1, the protocol's representability bound (L-1), not a policy limit;
--   R-2  every entry is in its transaction's currency AND its account's currency (composite FKs);
--   R-3  the idempotency key is unique and derived from the recorded fact (L-5, CHECK);
--   R-4  at most one terminal settlement per bet (partial unique index, FI-3), and a settlement
--        needs a stake of the same bet, player, currency, stake amount and round (AQ030);
--   R-5  a round-scoped transaction carries the CURRENT, UNEXPIRED lease epoch (P8-7 fence_epoch,
--        AQ001); grants carry no epoch and are not fenced (L-7);
--   R-6  transactions, entries and currencies are append-only; accounts are never deleted (AQ002);
--   R-7  at COMMIT every transaction has exactly `entry_count` legs numbered 1..entry_count, and
--        they sum to zero per currency (deferred, AQ031): no leg can be added to a committed
--        transaction, and no unbalanced transaction can commit;
--   R-8  a player account's balance is the sum of its entries and its ledger_seq the seq of its
--        last entry (FI-5): an entry is only appended above the account's ledger_seq; every
--        projection update applies exactly the entry at the new ledger_seq and skips none
--        (AQ030); at COMMIT every player entry is projected and no account is empty (AQ031).
--
-- SQLSTATEs: AQ030 a ledger guard (BEFORE trigger); AQ031 a check made at COMMIT (deferred
-- constraint trigger); AQ001 / AQ002 as in migration 0001; 23xxx constraints; 42501 a privilege
-- the runtime role lacks.
--
-- Every function here is SECURITY INVOKER (the writer's own privileges) with a fixed search_path,
-- so neither a session's search_path nor a temporary object can redirect a guard.

CREATE TABLE ledger_currencies (
  code           text        PRIMARY KEY CHECK (code ~ '^[A-Z][A-Z0-9]{2,7}$'),
  -- Display metadata only: no ledger arithmetic reads it.
  minor_exponent smallint    NOT NULL CHECK (minor_exponent BETWEEN 0 AND 18),
  -- OD-2 in the schema: no other kind of currency can exist.
  is_play_money  boolean     NOT NULL CHECK (is_play_money),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_accounts (
  id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_kind    text        NOT NULL DEFAULT 'player'
                            CHECK (owner_kind IN ('player', 'house', 'escrow', 'issuance')),
  player_id     uuid        NULL REFERENCES players (id),
  currency      text        NOT NULL REFERENCES ledger_currencies (code),
  balance_minor bigint      NULL DEFAULT 0 CHECK (balance_minor BETWEEN 0 AND 999999999999999999),
  ledger_seq    bigint      NULL DEFAULT 0 CHECK (ledger_seq >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((owner_kind = 'player') = (player_id IS NOT NULL)),
  CHECK ((owner_kind = 'player') = (balance_minor IS NOT NULL AND ledger_seq IS NOT NULL)),
  UNIQUE (id, currency)  -- target of the entries' composite foreign key (R-2)
);
CREATE UNIQUE INDEX ledger_accounts_player_uq ON ledger_accounts (player_id, currency)
  WHERE owner_kind = 'player';
CREATE UNIQUE INDEX ledger_accounts_system_uq ON ledger_accounts (owner_kind, currency)
  WHERE owner_kind <> 'player';

CREATE TABLE ledger_transactions (
  seq             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key text        NOT NULL UNIQUE,
  digest          text        NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  kind            text        NOT NULL
                              CHECK (kind IN ('grant', 'stake', 'cashout', 'loss', 'jackpot', 'void')),
  player_id       uuid        NOT NULL REFERENCES players (id),
  currency        text        NOT NULL REFERENCES ledger_currencies (code),
  bet_id          uuid        NULL,
  round_number    bigint      NULL REFERENCES rounds (round_number),
  authority_epoch bigint      NULL CHECK (authority_epoch > 0),
  amount_minor    bigint      NOT NULL CHECK (amount_minor BETWEEN 1 AND 999999999999999999),
  stake_minor     bigint      NULL CHECK (stake_minor BETWEEN 1 AND 999999999999999999),
  entry_count     smallint    NOT NULL CHECK (entry_count >= 2),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (seq, currency),  -- target of the entries' composite foreign key (R-2)
  -- A grant is not round state (L-7); every other kind belongs to a bet of a round.
  CHECK ((kind = 'grant') = (bet_id IS NULL)),
  CHECK ((kind = 'grant') = (round_number IS NULL)),
  CHECK ((kind = 'grant') = (authority_epoch IS NULL)),
  CHECK ((kind = 'grant') = (stake_minor IS NULL)),
  -- The business amount (posting.ts): the stake itself for stake / loss / void ...
  CHECK (kind NOT IN ('stake', 'loss', 'void') OR amount_minor = stake_minor),
  -- ... and a payout of at least the stake for a win (M1-D14).
  CHECK (kind NOT IN ('cashout', 'jackpot') OR amount_minor >= stake_minor),
  -- R-3: the key is the one keys.ts derives from the recorded fact.
  CHECK (idempotency_key = CASE WHEN kind = 'grant'
                                THEN 'grant:' || player_id::text || ':initial'
                                ELSE kind || ':' || bet_id::text END)
);
-- R-4 (FI-3): one terminal settlement per bet.
CREATE UNIQUE INDEX ledger_transactions_terminal_uq ON ledger_transactions (bet_id)
  WHERE kind IN ('cashout', 'loss', 'jackpot', 'void');

CREATE TABLE ledger_entries (
  tx_seq       bigint   NOT NULL,
  leg          smallint NOT NULL CHECK (leg >= 1),  -- posting order, 1..entry_count (R-7)
  account_id   bigint   NOT NULL,
  currency     text     NOT NULL,
  amount_minor bigint   NOT NULL CHECK (amount_minor <> 0
                 AND amount_minor BETWEEN -999999999999999999 AND 999999999999999999),
  PRIMARY KEY (tx_seq, account_id),  -- one leg per account per transaction
  UNIQUE (tx_seq, leg),
  FOREIGN KEY (tx_seq, currency) REFERENCES ledger_transactions (seq, currency),
  FOREIGN KEY (account_id, currency) REFERENCES ledger_accounts (id, currency)
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, tx_seq);

-- R-6: append-only (P8-7 append_only(), AQ002), for every role including the owner.
CREATE TRIGGER ledger_currencies_append_only BEFORE UPDATE OR DELETE ON ledger_currencies
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_currencies_no_truncate BEFORE TRUNCATE ON ledger_currencies
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_transactions_append_only BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_transactions_no_truncate BEFORE TRUNCATE ON ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_accounts_no_delete BEFORE DELETE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER ledger_accounts_no_truncate BEFORE TRUNCATE ON ledger_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- Every currency gets exactly its three system accounts, with no stored balance.
CREATE FUNCTION ledger_currency_accounts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO ledger_accounts (owner_kind, currency, balance_minor, ledger_seq)
  VALUES ('house', NEW.code, NULL, NULL),
         ('escrow', NEW.code, NULL, NULL),
         ('issuance', NEW.code, NULL, NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER ledger_currencies_accounts AFTER INSERT ON ledger_currencies
  FOR EACH ROW EXECUTE FUNCTION ledger_currency_accounts();

-- R-8 (account side): a player account is born at 0/0; identity never changes; system accounts
-- are never updated; a projection update applies exactly the entry at the new ledger_seq and skips
-- none between the old and the new ledger_seq.
CREATE FUNCTION ledger_accounts_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  applied bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.owner_kind = 'player' AND (NEW.balance_minor IS DISTINCT FROM 0
                                      OR NEW.ledger_seq IS DISTINCT FROM 0) THEN
      RAISE EXCEPTION 'a player account starts at 0/0' USING ERRCODE = 'AQ030';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_kind IS DISTINCT FROM OLD.owner_kind
     OR NEW.player_id IS DISTINCT FROM OLD.player_id OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ledger account identity is immutable' USING ERRCODE = 'AQ030';
  END IF;
  IF OLD.owner_kind <> 'player' THEN
    RAISE EXCEPTION 'a system account has no stored balance' USING ERRCODE = 'AQ030';
  END IF;
  IF NEW.ledger_seq IS NULL OR NEW.ledger_seq <= OLD.ledger_seq THEN
    RAISE EXCEPTION 'ledger_seq must increase' USING ERRCODE = 'AQ030';
  END IF;
  SELECT amount_minor INTO applied FROM ledger_entries
   WHERE tx_seq = NEW.ledger_seq AND account_id = NEW.id;
  IF NOT FOUND OR NEW.balance_minor IS DISTINCT FROM OLD.balance_minor + applied THEN
    RAISE EXCEPTION 'balance change does not match the entry at ledger_seq' USING ERRCODE = 'AQ030';
  END IF;
  IF EXISTS (SELECT 1 FROM ledger_entries
              WHERE account_id = NEW.id AND tx_seq > OLD.ledger_seq AND tx_seq < NEW.ledger_seq) THEN
    RAISE EXCEPTION 'projection skips an entry' USING ERRCODE = 'AQ030';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_accounts_guard BEFORE INSERT OR UPDATE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_accounts_guard();

-- R-4: a settlement needs a stake of the same bet with the same player, currency, stake and round.
CREATE FUNCTION ledger_transactions_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s ledger_transactions%ROWTYPE;
BEGIN
  IF NEW.kind IN ('cashout', 'loss', 'jackpot', 'void') THEN
    SELECT * INTO s FROM ledger_transactions WHERE idempotency_key = 'stake:' || NEW.bet_id::text;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'settlement without a committed stake' USING ERRCODE = 'AQ030';
    END IF;
    IF s.player_id <> NEW.player_id OR s.currency <> NEW.currency
       OR s.amount_minor <> NEW.stake_minor OR s.round_number <> NEW.round_number THEN
      RAISE EXCEPTION 'settlement differs from its stake' USING ERRCODE = 'AQ030';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_transactions_guard BEFORE INSERT ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_transactions_guard();

-- R-5: round-scoped kinds are fenced by the P8-7 trigger; grants carry no epoch.
CREATE TRIGGER ledger_transactions_fence BEFORE INSERT ON ledger_transactions
  FOR EACH ROW WHEN (NEW.authority_epoch IS NOT NULL) EXECUTE FUNCTION fence_epoch('authority_epoch');

-- R-8 (entry side): a player leg belongs to the transaction's own player and is appended only
-- above the account's ledger_seq. The account row is locked (a no-op for the store, which already
-- holds it), so no concurrent projection can overtake an unprojected entry.
CREATE FUNCTION ledger_entries_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a ledger_accounts%ROWTYPE;
  tx_player uuid;
BEGIN
  SELECT * INTO a FROM ledger_accounts WHERE id = NEW.account_id;
  IF FOUND AND a.owner_kind = 'player' THEN
    SELECT * INTO a FROM ledger_accounts WHERE id = NEW.account_id FOR UPDATE;
    SELECT player_id INTO tx_player FROM ledger_transactions WHERE seq = NEW.tx_seq;
    IF tx_player IS DISTINCT FROM a.player_id THEN
      RAISE EXCEPTION 'a player leg must be the transaction''s own player' USING ERRCODE = 'AQ030';
    END IF;
    IF NEW.tx_seq <= a.ledger_seq THEN
      RAISE EXCEPTION 'entry below the account''s ledger_seq' USING ERRCODE = 'AQ030';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_entries_guard BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_guard();

-- R-7: at COMMIT, a transaction has exactly entry_count legs numbered 1..entry_count, summing to
-- zero per currency (numeric: no 64-bit overflow is possible in the sum).
CREATE FUNCTION ledger_check_transaction(tx bigint) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  expected smallint;
  n bigint;
  top integer;
BEGIN
  SELECT entry_count INTO expected FROM ledger_transactions WHERE seq = tx;
  SELECT count(*), max(leg) INTO n, top FROM ledger_entries WHERE tx_seq = tx;
  IF expected IS NULL OR n <> expected OR top IS DISTINCT FROM expected::integer THEN
    RAISE EXCEPTION 'transaction % has % legs, expected %', tx, n, expected USING ERRCODE = 'AQ031';
  END IF;
  IF EXISTS (SELECT 1 FROM ledger_entries WHERE tx_seq = tx
              GROUP BY currency HAVING sum(amount_minor::numeric) <> 0) THEN
    RAISE EXCEPTION 'transaction % does not sum to zero', tx USING ERRCODE = 'AQ031';
  END IF;
END $$;

CREATE FUNCTION ledger_transactions_commit_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM ledger_check_transaction(NEW.seq);
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_transactions_commit_check AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_transactions_commit_check();

-- R-7 and R-8: an entry belongs to a complete, balanced transaction (a leg added to a committed
-- transaction breaks its count), and a player leg is projected by the end of its unit.
CREATE FUNCTION ledger_entries_commit_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a ledger_accounts%ROWTYPE;
BEGIN
  PERFORM ledger_check_transaction(NEW.tx_seq);
  SELECT * INTO a FROM ledger_accounts WHERE id = NEW.account_id;
  IF a.owner_kind = 'player' AND a.ledger_seq < NEW.tx_seq THEN
    RAISE EXCEPTION 'player entry of transaction % is not projected', NEW.tx_seq
      USING ERRCODE = 'AQ031';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_commit_check AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_entries_commit_check();

-- R-8: no empty player account commits (a refused or replayed unit leaves no row; gate G-4).
CREATE FUNCTION ledger_accounts_commit_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.owner_kind = 'player' AND NOT EXISTS (
       SELECT 1 FROM ledger_accounts WHERE id = NEW.id AND ledger_seq > 0) THEN
    RAISE EXCEPTION 'player account committed without a transaction' USING ERRCODE = 'AQ031';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_accounts_commit_check AFTER INSERT ON ledger_accounts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_accounts_commit_check();

-- Privileges: PUBLIC and aquadive_reader nothing (the ledger is private, like identity).
-- aquadive_app reads; INSERTs only the columns the store supplies (ids, seq and timestamps take
-- their defaults; owner_kind is always 'player'); may UPDATE only a player account's projection
-- (which also makes SELECT … FOR UPDATE legal). Currencies are read-only to it. No DELETE, no
-- TRUNCATE, no REFERENCES, no TRIGGER, no DDL.
REVOKE ALL ON ledger_currencies, ledger_accounts, ledger_transactions, ledger_entries FROM PUBLIC;
REVOKE ALL ON FUNCTION ledger_currency_accounts(), ledger_accounts_guard(),
  ledger_transactions_guard(), ledger_entries_guard(), ledger_check_transaction(bigint),
  ledger_transactions_commit_check(), ledger_entries_commit_check(),
  ledger_accounts_commit_check() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_accounts_guard(), ledger_transactions_guard(),
  ledger_entries_guard(), ledger_check_transaction(bigint), ledger_transactions_commit_check(),
  ledger_entries_commit_check(), ledger_accounts_commit_check() TO aquadive_app;

GRANT SELECT ON ledger_currencies, ledger_accounts, ledger_transactions, ledger_entries
  TO aquadive_app;
GRANT INSERT (player_id, currency) ON ledger_accounts TO aquadive_app;
GRANT UPDATE (balance_minor, ledger_seq) ON ledger_accounts TO aquadive_app;
GRANT INSERT (idempotency_key, digest, kind, player_id, currency, bet_id, round_number,
              authority_epoch, amount_minor, stake_minor, entry_count)
  ON ledger_transactions TO aquadive_app;
GRANT INSERT (tx_seq, leg, account_id, currency, amount_minor) ON ledger_entries TO aquadive_app;
