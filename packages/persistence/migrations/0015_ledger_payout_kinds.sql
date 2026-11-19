-- Phase 3 cash-out: the on-chain fee wallet is a debit-normal ledger account kind.
ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_kind_check;
ALTER TABLE ledger_accounts ADD CONSTRAINT ledger_accounts_kind_check
  CHECK (kind IN ('user_available', 'user_reserved', 'holder', 'settle_fees', 'settle_network_costs',
                  'settle_fee_wallet', 'settle_asset_conversion', 'external'));
