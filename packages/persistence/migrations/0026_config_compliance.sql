-- Phase 5 (Compliance, tiers and recovery): recovery and tier settings, and the money-in review threshold.
-- Runs as the owner. config_versions is insert-only, so each kind gets a NEW version: a copy of the
-- latest one plus the new keys, so owner-set values in the latest version survive.

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'risk_settings', c.version + 1,
       c.value || '{"recoveryHoldSeconds": 86400, "recoveryAttemptSeconds": 1800, "notMeTokenTtlSeconds": 2592000}'::jsonb,
       greatest(now(), c.effective_from), 'migration', 'phase 5 settings'
FROM config_versions c
WHERE c.kind = 'risk_settings'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'risk_settings');

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'feature_flags', c.version + 1,
       c.value || '{"tier2Enabled": true, "tier3Enabled": false, "recoveryEnabled": true}'::jsonb,
       greatest(now(), c.effective_from), 'migration', 'phase 5 settings'
FROM config_versions c
WHERE c.kind = 'feature_flags'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'feature_flags');

-- The tiers are nested, so each gets its own jsonb_set. The money-out values are copied unchanged.
INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'limit_tiers', c.version + 1,
       jsonb_set(
         jsonb_set(
           jsonb_set(c.value, '{tiers,1,inDailyUsd}', '"1000.00"'::jsonb),
           '{tiers,2,inDailyUsd}', '"10000.00"'::jsonb),
         '{tiers,3,inDailyUsd}', '"50000.00"'::jsonb),
       greatest(now(), c.effective_from), 'migration', 'phase 5 settings'
FROM config_versions c
WHERE c.kind = 'limit_tiers'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'limit_tiers');
