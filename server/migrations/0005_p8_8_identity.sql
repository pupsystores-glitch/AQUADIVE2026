-- AQUADIVE P8-8 (OD-18.14): play-money player identity, sessions and one-time WebSocket tickets.
-- PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY. docs/09 §9.2–§9.4, §19.2 (identity tables).
--
-- No balance, currency, ledger, bet or round column lives here: identity is separate from money.
-- No IP address, user agent, e-mail or other personal data is stored (OD-21 data protection is not
-- decided; nothing is collected that it would have to govern). Rows are never deleted by the
-- runtime role: a retention / purge policy is OD-21's.
--
-- Credentials are stored ONLY as SHA-256 digests of 256-bit random values (token_hash,
-- ticket_hash); the raw values exist only in the client's cookie / the client's memory.
--
-- Database-enforced rules (defence in depth behind the application, whatever role writes):
--   I-1  a session's identity (id, player, token digest, creation, absolute expiry) never changes;
--   I-2  revocation is one-way: revoked_at, once set, never changes or clears;
--   I-3  last_seen_at never moves backwards;
--   I-4  a ticket is single-use: used_at goes NULL → value once, and nothing else changes;
--   I-5  a ticket lives at most 30 seconds (docs/09 §9.3), a session at most 7 days, both counted
--        from their creation;
--   I-6  a player's id, tenant, kind and creation never change;
--   I-7  rows are born trusted (OD-18.18 S-2): only guests are created (OD-13); created_at, and a
--        session's first last_seen_at, are the database time of the inserting transaction, so no
--        lifetime can be shifted into the future or the past; no session is born revoked and no
--        ticket is born used;
--   I-8  a moving timestamp takes the database time: a changed last_seen_at, a newly set
--        revoked_at and a newly set used_at must equal now(). An UNCHANGED value always passes, so
--        no-op updates and GREATEST(last_seen_at, now()) after a database clock step back succeed.
-- "The database time" is now(), the transaction timestamp: a column DEFAULT now() and a guard's
-- now() read the same value inside one transaction.
--
-- SQLSTATEs: the guard triggers (I-1..I-4, I-6..I-8) raise AQ020; the lifetime caps (I-5) and the
-- row-shape rules are CHECK constraints and raise 23514; a privilege the runtime role lacks raises
-- 42501. BEFORE triggers run before CHECK constraints, so a row that breaks both reports AQ020.

CREATE TABLE players (
  id           uuid        PRIMARY KEY,
  tenant_id    text        NOT NULL DEFAULT 'default' CHECK (tenant_id ~ '^[a-z][a-z0-9_-]{0,31}$'),
  kind         text        NOT NULL CHECK (kind IN ('guest', 'oauth', 'password', 'operator')),
  external_ref text        NULL CHECK (external_ref IS NULL OR length(external_ref) BETWEEN 1 AND 256),
  alias        text        NULL CHECK (alias IS NULL OR length(alias) BETWEEN 1 AND 24),
  status       text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- A guest has no external identity; every other kind must name one (OD-13: only guests exist).
  CHECK ((kind = 'guest') = (external_ref IS NULL))
);

CREATE TABLE sessions (
  id             uuid        PRIMARY KEY,
  player_id      uuid        NOT NULL REFERENCES players (id),
  token_hash     bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz NULL,
  revoked_reason text        NULL CHECK (revoked_reason IN ('logout', 'admin', 'security')),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '168 hours'),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX sessions_player_idx ON sessions (player_id);

CREATE TABLE ws_tickets (
  ticket_hash bytea       PRIMARY KEY CHECK (octet_length(ticket_hash) = 32),
  session_id  uuid        NOT NULL REFERENCES sessions (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz NULL,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 seconds')
);
CREATE INDEX ws_tickets_session_idx ON ws_tickets (session_id);

CREATE FUNCTION identity_players_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind IS DISTINCT FROM 'guest' THEN
      RAISE EXCEPTION 'only guest players may be created' USING ERRCODE = 'AQ020';
    END IF;
    IF NEW.created_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'player created_at must be the database time' USING ERRCODE = 'AQ020';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'player identity is immutable' USING ERRCODE = 'AQ020';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION identity_sessions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_at IS DISTINCT FROM now() OR NEW.last_seen_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'session timestamps must be the database time' USING ERRCODE = 'AQ020';
    END IF;
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_reason IS NOT NULL THEN
      RAISE EXCEPTION 'a session may not be created revoked' USING ERRCODE = 'AQ020';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.player_id IS DISTINCT FROM OLD.player_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'session identity is immutable' USING ERRCODE = 'AQ020';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason) THEN
    RAISE EXCEPTION 'session revocation is final' USING ERRCODE = 'AQ020';
  END IF;
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
     AND NEW.revoked_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'revoked_at must be the database time' USING ERRCODE = 'AQ020';
  END IF;
  IF NEW.last_seen_at < OLD.last_seen_at THEN
    RAISE EXCEPTION 'last_seen_at may not move backwards' USING ERRCODE = 'AQ020';
  END IF;
  IF NEW.last_seen_at IS DISTINCT FROM OLD.last_seen_at
     AND NEW.last_seen_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'last_seen_at may only move to the database time' USING ERRCODE = 'AQ020';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION identity_tickets_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'ticket created_at must be the database time' USING ERRCODE = 'AQ020';
    END IF;
    IF NEW.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'a ticket may not be created used' USING ERRCODE = 'AQ020';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.ticket_hash IS DISTINCT FROM OLD.ticket_hash OR NEW.session_id IS DISTINCT FROM OLD.session_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR OLD.used_at IS NOT NULL OR NEW.used_at IS NULL THEN
    RAISE EXCEPTION 'ticket is single-use and immutable' USING ERRCODE = 'AQ020';
  END IF;
  IF NEW.used_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'used_at must be the database time' USING ERRCODE = 'AQ020';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER players_guard BEFORE INSERT OR UPDATE ON players
  FOR EACH ROW EXECUTE FUNCTION identity_players_guard();
CREATE TRIGGER sessions_guard BEFORE INSERT OR UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION identity_sessions_guard();
CREATE TRIGGER ws_tickets_guard BEFORE INSERT OR UPDATE ON ws_tickets
  FOR EACH ROW EXECUTE FUNCTION identity_tickets_guard();

-- Privileges: PUBLIC nothing; aquadive_reader nothing (identity is private, never public history);
-- aquadive_app reads, INSERTs only the columns the application supplies (every other column takes
-- its default; naming one is refused, 42501), and may move only the columns that change. No
-- DELETE, no TRUNCATE, no DDL.
REVOKE ALL ON players, sessions, ws_tickets FROM PUBLIC;
REVOKE ALL ON FUNCTION identity_players_guard(), identity_sessions_guard(), identity_tickets_guard()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity_players_guard(), identity_sessions_guard(), identity_tickets_guard()
  TO aquadive_app;

GRANT SELECT ON players, sessions, ws_tickets TO aquadive_app;
GRANT INSERT (id, kind) ON players TO aquadive_app;
GRANT INSERT (id, player_id, token_hash, expires_at) ON sessions TO aquadive_app;
GRANT INSERT (ticket_hash, session_id, expires_at) ON ws_tickets TO aquadive_app;
GRANT UPDATE (last_seen_at, revoked_at, revoked_reason) ON sessions TO aquadive_app;
GRANT UPDATE (used_at) ON ws_tickets TO aquadive_app;
