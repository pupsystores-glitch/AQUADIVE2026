-- AQUADIVE P8-7 (first increment): durable rounds, chain commitments, reveals, audit log and the
-- fenced authority lease (docs/09 §19, §21.2, §34.9 G1). PLAY MONEY ONLY: no wallet, bet, ledger
-- or settlement table exists yet.
--
-- Recovery boundaries enforced by the database itself (defence in depth behind the application's
-- fenced transactions, server/src/persistence/lease.ts):
--
--   F-1  every write to seed_chains / rounds / round_reveals / audit_log carries an authority epoch
--        that must equal the CURRENT, UNEXPIRED lease epoch (trigger fence_epoch); a stale writer's
--        statement fails even if it skipped the application's fence check;
--   F-2  round states only move forward along the scheduler's public lifecycle; `ended` and
--        `interrupted` are terminal (trigger rounds_transition): an interrupted round can never be
--        turned into a completed one;
--   F-3  a reveal can be stored only for a round that is already `ended`, for the same chain and
--        index, and only if SHA-256(seed) equals the record's previous link (trigger
--        reveal_guard); an interrupted or running round can never get a reveal;
--   F-4  round_reveals and audit_log are append-only (no UPDATE, DELETE or TRUNCATE).
--
-- Deviations from the docs/09 §19.2 sketch (recorded in server/README.md §24): rounds are keyed
-- by a database-assigned global round_number; the money states (settling, settled, voided) are
-- absent (no money; OD-11 open) and the scheduler's own public phases are used instead, plus the
-- bookkeeping state `interrupted` (docs/09 §52 SCOPE-2); seed_chains stores public facts only (no
-- secret seed material: durable encrypted secret storage needs OD-4 KMS).

CREATE TABLE authority_lease (
  game        text        PRIMARY KEY CHECK (game ~ '^[a-z][a-z0-9-]{0,31}$'),
  holder      text        NULL CHECK (holder IS NULL OR holder ~ '^[A-Za-z0-9._:-]{1,128}$'),
  epoch       bigint      NOT NULL CHECK (epoch >= 0),
  expires_at  timestamptz NOT NULL,
  acquired_at timestamptz NULL
);
-- The one lease row exists from the start, so acquisition is always an UPDATE of a locked row.
INSERT INTO authority_lease (game, holder, epoch, expires_at) VALUES ('aquadive', NULL, 0, '-infinity');

-- F-1: the statement's epoch must be the current, unexpired lease epoch of game 'aquadive'.
CREATE FUNCTION fence_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claimed bigint := (to_jsonb(NEW) ->> TG_ARGV[0])::bigint;
  ok boolean;
BEGIN
  SELECT epoch = claimed AND expires_at > now() INTO ok
    FROM authority_lease WHERE game = 'aquadive';
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'stale authority epoch' USING ERRCODE = 'AQ001';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'AQ002';
END $$;

CREATE TABLE seed_chains (
  chain_id        text        PRIMARY KEY CHECK (chain_id ~ '^[0-9a-f]{64}$'),  -- public commitment
  fv              smallint    NOT NULL CHECK (fv > 0),
  length          bigint      NOT NULL CHECK (length > 0),
  authority_epoch bigint      NOT NULL CHECK (authority_epoch > 0),
  last_seq        bigint      NOT NULL DEFAULT 0 CHECK (last_seq >= 0),  -- scheduler events applied
  committed_at    timestamptz NOT NULL DEFAULT now(),
  retired_at      timestamptz NULL,
  retired_reason  text        NULL CHECK (retired_reason IS NULL OR retired_reason ~ '^[a-z][a-z0-9-]{0,63}$'),
  write_epoch     bigint      NOT NULL CHECK (write_epoch > 0)
);
CREATE TRIGGER seed_chains_fence BEFORE INSERT OR UPDATE ON seed_chains
  FOR EACH ROW EXECUTE FUNCTION fence_epoch('write_epoch');

CREATE TABLE rounds (
  round_number       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,  -- global, never reused
  round_id           text        NOT NULL UNIQUE CHECK (round_id ~ '^[0-9a-f]{64}$'),
  chain_id           text        NOT NULL REFERENCES seed_chains (chain_id),
  chain_round        integer     NOT NULL CHECK (chain_round > 0),  -- scheduler round number
  chain_index        bigint      NOT NULL CHECK (chain_index > 0),
  authority_epoch    bigint      NOT NULL CHECK (authority_epoch > 0),  -- epoch that admitted it
  write_epoch        bigint      NOT NULL CHECK (write_epoch > 0),      -- epoch of the last write
  state              text        NOT NULL CHECK (state IN ('admitted', 'betting', 'diving', 'crashed',
                                   'impact', 'bonus', 'chests', 'ended', 'interrupted')),
  admitted_tick      bigint      NOT NULL CHECK (admitted_tick >= 0),
  opened_tick        bigint      NULL,
  betting_closes_tick bigint     NULL,
  crash_at           text        NULL,   -- public from round.crashed on (exact JS number text)
  jackpot            text        NULL,   -- public from round.impact on
  chests             text[]      NULL,   -- public from round.chests on
  outcome            text        NULL CHECK (outcome IS NULL OR outcome IN ('crash', 'floor')),
  reveal_status      text        NULL CHECK (reveal_status IS NULL OR reveal_status IN
                                   ('deferred', 'unavailable', 'revealed', 'lost')),
  ended_tick         bigint      NULL,
  interrupted_reason text        NULL CHECK (interrupted_reason IS NULL OR
                                   interrupted_reason ~ '^[a-z][a-z0-9-]{0,63}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain_id, chain_round),
  UNIQUE (chain_id, chain_index),
  CHECK (state <> 'ended' OR (outcome IS NOT NULL AND ended_tick IS NOT NULL AND reveal_status IS NOT NULL)),
  CHECK (state <> 'interrupted' OR interrupted_reason IS NOT NULL),
  CHECK (state IN ('ended', 'interrupted') OR (outcome IS NULL AND reveal_status IS NULL))
);
CREATE INDEX rounds_open_idx ON rounds (state) WHERE state NOT IN ('ended', 'interrupted');
CREATE TRIGGER rounds_fence BEFORE INSERT OR UPDATE ON rounds
  FOR EACH ROW EXECUTE FUNCTION fence_epoch('write_epoch');

-- F-2: the public lifecycle, forward only; ended / interrupted are terminal.
CREATE FUNCTION rounds_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF NEW.round_number <> OLD.round_number OR NEW.round_id <> OLD.round_id
     OR NEW.chain_id <> OLD.chain_id OR NEW.chain_round <> OLD.chain_round
     OR NEW.chain_index <> OLD.chain_index OR NEW.authority_epoch <> OLD.authority_epoch THEN
    RAISE EXCEPTION 'round identity is immutable' USING ERRCODE = 'AQ003';
  END IF;
  IF OLD.state = 'ended' THEN
    -- Only the reveal bookkeeping of an ended round may still change (deferred -> revealed/lost).
    allowed := NEW.state = 'ended' AND OLD.reveal_status = 'deferred'
               AND NEW.reveal_status IN ('revealed', 'lost')
               AND (to_jsonb(NEW) - 'reveal_status' - 'write_epoch' - 'updated_at')
                 = (to_jsonb(OLD) - 'reveal_status' - 'write_epoch' - 'updated_at');
  ELSIF OLD.state = 'interrupted' THEN
    allowed := false;
  ELSIF NEW.state = 'interrupted' THEN
    allowed := true;
  ELSE
    allowed := (OLD.state, NEW.state) IN (
      ('admitted', 'betting'), ('betting', 'diving'), ('diving', 'crashed'), ('diving', 'impact'),
      ('crashed', 'ended'), ('impact', 'bonus'), ('bonus', 'chests'), ('chests', 'ended'));
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'round state % -> % refused', OLD.state, NEW.state USING ERRCODE = 'AQ004';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER rounds_transition BEFORE UPDATE ON rounds
  FOR EACH ROW EXECUTE FUNCTION rounds_transition();

CREATE TABLE round_reveals (
  round_number    bigint      PRIMARY KEY REFERENCES rounds (round_number),
  chain_id        text        NOT NULL CHECK (chain_id ~ '^[0-9a-f]{64}$'),
  chain_index     bigint      NOT NULL CHECK (chain_index > 0),
  seed            text        NOT NULL CHECK (seed ~ '^[0-9a-f]{64}$'),
  previous_link   text        NOT NULL CHECK (previous_link ~ '^[0-9a-f]{64}$'),
  salt            text        NOT NULL CHECK (salt ~ '^[0-9a-f]{64}$'),
  record          jsonb       NOT NULL,  -- the released record exactly as the Authority gave it
  write_epoch     bigint      NOT NULL CHECK (write_epoch > 0),
  revealed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER round_reveals_fence BEFORE INSERT ON round_reveals
  FOR EACH ROW EXECUTE FUNCTION fence_epoch('write_epoch');

-- F-3: only after the round's end, for its own chain position, with a seed that hashes to its link.
CREATE FUNCTION reveal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r rounds%ROWTYPE;
BEGIN
  SELECT * INTO r FROM rounds WHERE round_number = NEW.round_number FOR UPDATE;
  IF NOT FOUND OR r.state <> 'ended' OR r.reveal_status <> 'deferred' THEN
    RAISE EXCEPTION 'reveal refused: round not ended' USING ERRCODE = 'AQ005';
  END IF;
  IF r.chain_id <> NEW.chain_id OR r.chain_index <> NEW.chain_index THEN
    RAISE EXCEPTION 'reveal refused: chain position' USING ERRCODE = 'AQ005';
  END IF;
  IF encode(sha256(decode(NEW.seed, 'hex')), 'hex') <> NEW.previous_link THEN
    RAISE EXCEPTION 'reveal refused: link' USING ERRCODE = 'AQ005';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER round_reveals_guard BEFORE INSERT ON round_reveals
  FOR EACH ROW EXECUTE FUNCTION reveal_guard();
CREATE TRIGGER round_reveals_append_only BEFORE UPDATE OR DELETE ON round_reveals
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER round_reveals_no_truncate BEFORE TRUNCATE ON round_reveals
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE audit_log (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       text        NOT NULL CHECK (actor ~ '^[A-Za-z0-9._:-]{1,128}$'),
  write_epoch bigint      NOT NULL CHECK (write_epoch > 0),
  action      text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9.-]{0,63}$'),
  subject     text        NULL,
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb
);
CREATE TRIGGER audit_log_fence BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION fence_epoch('write_epoch');
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION append_only();
