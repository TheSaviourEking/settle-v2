-- Phase 5, Task 8 fix round: every recovery limit is keyed on the step-1 bank account, the same for an attempt
-- that resolved a user and one that did not, so no limit can tell them apart. Runs as the owner.

-- The step-1 bank account as `{bank_code}:{blind index of the account number}` (the keying bank_accounts uses).
-- Set once, when the attempt leaves the `bank` step; never the account number itself.
ALTER TABLE recovery_attempts ADD COLUMN bank_key text;
GRANT UPDATE (bank_key) ON recovery_attempts TO settle_app;

-- The set-once rule now covers the bank key too (binds the owner as well).
CREATE OR REPLACE FUNCTION recovery_attempts_owner_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (OLD.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id)
     OR (OLD.bank_account_id IS NOT NULL AND NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id)
     OR (OLD.identity_passed_at IS NOT NULL AND NEW.identity_passed_at IS DISTINCT FROM OLD.identity_passed_at)
     OR (OLD.bank_key IS NOT NULL AND NEW.bank_key IS DISTINCT FROM OLD.bank_key) THEN
    RAISE EXCEPTION 'recovery_attempts user, bank account, bank key and identity pass are set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER recovery_attempts_owner_set_once ON recovery_attempts;
CREATE TRIGGER recovery_attempts_owner_set_once
  BEFORE UPDATE OF user_id, bank_account_id, identity_passed_at, bank_key ON recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION recovery_attempts_owner_set_once();

-- The worker's completion sweep (`awaitingCompletion`) reads only attempts waiting at awaiting_review, oldest first.
CREATE INDEX recovery_attempts_awaiting_idx ON recovery_attempts (created_at, id) WHERE step = 'awaiting_review';
