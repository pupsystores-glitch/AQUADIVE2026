-- AQUADIVE P8-7 hardening (OD-18.9): one-round-trip fenced batches. PLAY MONEY ONLY.
--
-- server/src/persistence/lease.ts `fencedScript` sends a whole fenced transaction in ONE message
-- (BEGIN; fence check; statements; COMMIT). Checks that the multi-round-trip path makes in the
-- application (the fence row exists; the chain cursor is where the application expects it; an
-- UPDATE matched exactly its round) are made in SQL with this function instead: a failed check
-- raises, and the whole transaction rolls back.
--
--   AQ001  stale authority epoch (the same SQLSTATE as the F-1 trigger: the holder self-fences);
--   AQ006  an assumption of the one-trip path failed (cursor moved, event did not match its row):
--          the application rolls back and repeats the batch on the authoritative multi-trip path,
--          which then applies, skips or refuses it exactly as before.
-- The fence triggers, lifecycle and append-only rules of migration 0001 apply unchanged.
CREATE FUNCTION aquadive_assert(ok boolean, code text, msg text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION '%', msg USING ERRCODE = CASE WHEN code = 'AQ001' THEN 'AQ001' ELSE 'AQ006' END;
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION aquadive_assert(boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aquadive_assert(boolean, text, text) TO aquadive_app;
