-- Phase 4 (People): send, withdraw and screening settings, and the step-up purposes for money out.
-- Runs as the owner. config_versions is insert-only, so each kind gets a NEW version: a copy of the
-- latest one plus the new keys, so owner-set values in the latest version survive.

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'risk_settings', c.version + 1,
       c.value || '{"sendFeeBufferBps": 15000, "sendFeeMinUsd": "0.10", "minSendUsd": "1.00", "sendStaleSeconds": 120, "sendResolveSeconds": 86400, "withdrawCoolingOffSeconds": 86400}'::jsonb,
       greatest(now(), c.effective_from), 'migration', 'phase 4 settings'
FROM config_versions c
WHERE c.kind = 'risk_settings'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'risk_settings');

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'feature_flags', c.version + 1,
       c.value || '{"sendsPaused": false, "withdrawalsEnabled": false}'::jsonb,
       greatest(now(), c.effective_from), 'migration', 'phase 4 settings'
FROM config_versions c
WHERE c.kind = 'feature_flags'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'feature_flags');

ALTER TABLE step_up_codes DROP CONSTRAINT step_up_codes_purpose_check;
ALTER TABLE step_up_codes ADD CONSTRAINT step_up_codes_purpose_check
  CHECK (purpose IN ('cash_out', 'send', 'withdraw', 'add_withdraw_address'));
