-- deposits.payout_id is set once: a deposit that funds (or refunds) a payout can never be re-pointed
-- at another payout or cleared. Writing the value it already has is allowed. Binds the owner too
-- (privileges alone do not bind table owners). Runs as the owner.

CREATE FUNCTION deposits_payout_id_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.payout_id IS NOT NULL AND NEW.payout_id IS DISTINCT FROM OLD.payout_id THEN
    RAISE EXCEPTION 'deposits.payout_id is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER deposits_payout_id_set_once
  BEFORE UPDATE OF payout_id ON deposits
  FOR EACH ROW EXECUTE FUNCTION deposits_payout_id_set_once();
