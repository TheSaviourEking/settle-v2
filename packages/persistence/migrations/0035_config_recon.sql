-- Phase 6 (Reconciliation and admin): reconciliation and adjustment settings, and the two ledger accounts a
-- reconciliation needs. Runs as the owner. Its test replays only the config part, as for 0029.

-- ---- ledger accounts -------------------------------------------------------------------------------
-- settle_suspense (credit-normal): money that came in and is not yet matched to a cause.
-- settle_losses (debit-normal): money Settle has written off.
ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_kind_check;
ALTER TABLE ledger_accounts ADD CONSTRAINT ledger_accounts_kind_check
  CHECK (kind IN ('user_available', 'user_reserved', 'holder', 'settle_fees', 'settle_network_costs',
                  'settle_fee_wallet', 'settle_asset_conversion', 'settle_suspense', 'settle_losses', 'external'));

-- ---- config ----------------------------------------------------------------------------------------
-- config_versions is insert-only, so risk_settings gets a NEW version: a copy of the latest one plus the new keys.
-- The new keys go first, so a value the owner already set for one of them survives as well.
INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'risk_settings', c.version + 1,
       '{"reconInfoBelowUsd": "1.00", "reconStuckSeconds": 1800, "reconPayoutFeeAllowanceUsd": "0.50", "adjustmentOwnerAboveUsd": "100.00", "adjustmentMaxUsd": "10000.00"}'::jsonb || c.value,
       greatest(now(), c.effective_from), 'migration', 'phase 6 reconciliation settings'
FROM config_versions c
WHERE c.kind = 'risk_settings'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'risk_settings');
