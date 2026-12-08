-- Phase 5, Task 7b: Tier 2 asks for a NIN and a BVN of the same person (D1, D4, D6, D14, D15).
-- Runs as the owner. Written to be safe to run again (its test replays it on a migrated database).

-- ---- config ---------------------------------------------------------------------------------------
-- config_versions is insert-only, so each kind gets a NEW version: a copy of the latest one plus the new keys.
-- The new keys go first, so a value the owner already set for one of them survives as well.

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'risk_settings', c.version + 1,
       '{"bvnMinConfidence": 90}'::jsonb || c.value,
       greatest(now(), c.effective_from), 'migration', 'tier 2 nin and bvn'
FROM config_versions c
WHERE c.kind = 'risk_settings'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'risk_settings');

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'feature_flags', c.version + 1,
       '{"tier2RequiresBvn": true}'::jsonb || c.value,
       greatest(now(), c.effective_from), 'migration', 'tier 2 nin and bvn'
FROM config_versions c
WHERE c.kind = 'feature_flags'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'feature_flags');

-- ---- identity_checks: the NIN and BVN of one try -------------------------------------------------
-- A Tier 2 try writes a NIN row (the anchor, the only row that counts as a try, D6) and, with a BVN, a BVN row
-- that points at it. Both are set at insert only: the app role's UPDATE grant (0027) stays (status, decided_at).
ALTER TABLE identity_checks ADD COLUMN IF NOT EXISTS pair_check_id uuid REFERENCES identity_checks (id);
-- Our verdict on the BVN confirmation (`confirmVerdict`), when it answered.
ALTER TABLE identity_checks ADD COLUMN IF NOT EXISTS confirm_verdict text;

ALTER TABLE identity_checks DROP CONSTRAINT IF EXISTS identity_checks_pair_check;
ALTER TABLE identity_checks ADD CONSTRAINT identity_checks_pair_check
  CHECK (pair_check_id IS NULL OR (kind = 'bvn' AND purpose = 'tier2'));
ALTER TABLE identity_checks DROP CONSTRAINT IF EXISTS identity_checks_confirm_verdict_check;
ALTER TABLE identity_checks ADD CONSTRAINT identity_checks_confirm_verdict_check
  CHECK (confirm_verdict IS NULL OR (confirm_verdict IN ('match', 'partial', 'no_match') AND pair_check_id IS NOT NULL));

-- One BVN row per NIN row, and the lookup of a try's BVN row.
CREATE UNIQUE INDEX IF NOT EXISTS identity_checks_pair_idx ON identity_checks (pair_check_id) WHERE pair_check_id IS NOT NULL;

-- A BVN row pairs only with a Tier 2 NIN row of the same user (the constraint above checks the BVN row itself).
-- Checked at insert, the only time the column is written; the anchor is always inserted first, in the same
-- transaction.
CREATE OR REPLACE FUNCTION identity_checks_pair_target() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.pair_check_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.identity_checks a
    WHERE a.id = NEW.pair_check_id AND a.kind = 'nin' AND a.purpose = 'tier2' AND a.user_id IS NOT DISTINCT FROM NEW.user_id
  ) THEN
    RAISE EXCEPTION 'identity_checks.pair_check_id must name a tier2 NIN check of the same user' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS identity_checks_pair_target ON identity_checks;
CREATE TRIGGER identity_checks_pair_target
  BEFORE INSERT ON identity_checks
  FOR EACH ROW EXECUTE FUNCTION identity_checks_pair_target();

-- ---- compliance_cases: id_review ------------------------------------------------------------------
-- A BVN that matches the NIN's person only partly (or below bvnMinConfidence) is held for a person.
ALTER TABLE compliance_cases DROP CONSTRAINT IF EXISTS compliance_cases_kind_check;
ALTER TABLE compliance_cases ADD CONSTRAINT compliance_cases_kind_check
  CHECK (kind IN ('person_screen', 'document_review', 'id_review', 'receive_over_threshold', 'not_me'));
