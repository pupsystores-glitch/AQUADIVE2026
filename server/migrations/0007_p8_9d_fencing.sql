-- AQUADIVE P8-9d-3 (Stage A): authority epoch fencing hardening, Mitigation A. PLAY MONEY ONLY.
--
-- Finding (P8-9d-1, test/ledger/pg-fence-race.test.ts T4): `authority_lease.epoch` was not a key
-- column (the only unique index was PRIMARY KEY (game)), so an UPDATE that changes the epoch took
-- the FOR NO KEY UPDATE row lock, which does NOT conflict with the FOR KEY SHARE that a fenced
-- ledger unit (ledger-store.ts G-2) or a fenced Authority write (lease.ts fenced / fencedScript)
-- holds on the lease row. A plain `UPDATE authority_lease SET epoch = epoch + 1` by the runtime
-- role therefore committed a new epoch while an old-epoch unit was still open, and that unit then
-- committed under the superseded epoch (F-1 checks the epoch only when a row is written).
--
-- Fix: a non-deferrable UNIQUE constraint on (game, epoch). Since game is already the primary key
-- the constraint can never reject a row; its only effect is that epoch becomes part of a unique,
-- non-partial, non-expression index usable by a foreign key, i.e. a KEY column. PostgreSQL then
-- takes the FOR UPDATE row lock for any UPDATE that changes the epoch's value (docs, "Row-Level
-- Locks"), and FOR UPDATE conflicts with FOR KEY SHARE: the epoch cannot advance, by any path or
-- role, while a transaction that passed its fence is still open. Holder-only, expiry and renewal
-- updates stay non-key (FOR NO KEY UPDATE) and keep not conflicting with the fence, as before.
--
-- Unchanged: PRIMARY KEY (game); the lease row and its values; every grant and role (0003); the
-- acquisition protocol (SELECT … FOR UPDATE, then UPDATE), renewal and release (lease.ts); every
-- other table. No data, currency, account or grant row is written.
--
-- NOT provided here (open obligations): epoch monotonicity or value checks (an UPDATE may still
-- set any epoch while no fenced transaction is open), authorization of holder changes, lease /
-- audit integrity, protection against the schema owner or a superuser, production privilege
-- separation. The row-lock rule is documented by PostgreSQL with "this may change in the future";
-- the behaviour must be re-qualified on every PostgreSQL major version used.
--
-- ALTER TABLE takes an ACCESS EXCLUSIVE lock on authority_lease until the migration commits:
-- apply only while no Authority is running (owner decision OD-H4).

ALTER TABLE authority_lease
  ADD CONSTRAINT authority_lease_epoch_key UNIQUE (game, epoch) NOT DEFERRABLE INITIALLY IMMEDIATE;

-- Self-check: the constraint and its index are exactly what makes epoch a key column; the primary
-- key is still PRIMARY KEY (game). Anything else fails the whole migration (nothing is applied).
DO $$
DECLARE
  rel       constant regclass := 'authority_lease'::regclass;
  game_att  smallint;
  epoch_att smallint;
  c         pg_constraint%ROWTYPE;
  i         pg_index%ROWTYPE;
BEGIN
  SELECT attnum INTO game_att FROM pg_attribute WHERE attrelid = rel AND attname = 'game';
  SELECT attnum INTO epoch_att FROM pg_attribute WHERE attrelid = rel AND attname = 'epoch';
  SELECT * INTO c FROM pg_constraint WHERE conrelid = rel AND conname = 'authority_lease_epoch_key';
  IF NOT FOUND OR c.contype IS DISTINCT FROM 'u' OR c.condeferrable IS DISTINCT FROM false
     OR c.condeferred IS DISTINCT FROM false OR c.convalidated IS DISTINCT FROM true
     OR c.conkey IS DISTINCT FROM ARRAY[game_att, epoch_att]::smallint[] THEN
    RAISE EXCEPTION 'authority_lease_epoch_key is not the intended constraint' USING ERRCODE = 'AQ011';
  END IF;
  -- indkey is an int2vector (subscripts from 0): compared element by element.
  SELECT * INTO i FROM pg_index WHERE indexrelid = c.conindid;
  IF NOT FOUND OR i.indrelid IS DISTINCT FROM rel::oid OR i.indisunique IS DISTINCT FROM true
     OR i.indimmediate IS DISTINCT FROM true OR i.indisvalid IS DISTINCT FROM true
     OR i.indisready IS DISTINCT FROM true OR i.indnatts IS DISTINCT FROM 2::smallint
     OR i.indnkeyatts IS DISTINCT FROM 2::smallint
     OR i.indkey[0] IS DISTINCT FROM game_att OR i.indkey[1] IS DISTINCT FROM epoch_att
     OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL THEN
    RAISE EXCEPTION 'authority_lease_epoch_key index is not a key index' USING ERRCODE = 'AQ011';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = rel AND contype = 'p' AND conkey = ARRAY[game_att]::smallint[]) <> 1 THEN
    RAISE EXCEPTION 'authority_lease primary key changed' USING ERRCODE = 'AQ011';
  END IF;
END $$;
