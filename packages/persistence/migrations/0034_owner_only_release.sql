-- Phase 5 final fix wave (M5, deferred item 220): only ops (the owner) unfreezes, releases a held recovery, or
-- writes the audit rows that say so. Runs as the owner. Both guards compare current_user with the table owner, as
-- users_money_out_guard (0027) does.

-- ops_audit: the app role may append its own rows, never one that claims an unfreeze or a release. A forged
-- "unfreeze" row could make a frozen account look cleared to the next operator who reads the history.
CREATE FUNCTION ops_audit_unfreeze_owner_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF lower(btrim(NEW.action)) LIKE 'unfreeze%'
     AND current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'only ops can audit an unfreeze' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER ops_audit_unfreeze_owner_only
  BEFORE INSERT ON ops_audit
  FOR EACH ROW EXECUTE FUNCTION ops_audit_unfreeze_owner_only();

-- recovery_attempts.released_at: set once, by the owner only. The app has no UPDATE grant on the column (0031), but
-- it may INSERT whole rows, so an insert that carries a release is refused as well. Once set, the release binds the
-- owner too: it is never moved or cleared.
CREATE FUNCTION recovery_attempts_release_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  is_owner boolean := current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL AND NOT is_owner THEN
      RAISE EXCEPTION 'only ops can release a recovery attempt' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.released_at IS DISTINCT FROM OLD.released_at THEN
    IF OLD.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'recovery_attempts.released_at is set once' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT is_owner THEN
      RAISE EXCEPTION 'only ops can release a recovery attempt' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recovery_attempts_release_guard
  BEFORE INSERT OR UPDATE OF released_at ON recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION recovery_attempts_release_guard();
