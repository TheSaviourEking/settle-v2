-- The break-glass verify (`pnpm escrow:verify`, ADR 0006) compares each recovered key's address with
-- the wallet's recorded base address. settle_escrow_reader (NOLOGIN, granted to nobody by default)
-- may read the address columns of wallet_addresses, not user_id. Runs as the owner.

GRANT SELECT (chain, address, provider_account_id) ON wallet_addresses TO settle_escrow_reader;
