-- Bank account numbers are encrypted at rest by the application (ADR 0009): the database holds
-- the sealed value, a blind index for equality and uniqueness, and the last four digits for
-- display. There is no backfill: the plaintext column is dropped, so existing rows must not exist.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.bank_accounts) THEN
    RAISE EXCEPTION 'bank_accounts must be empty: recreate dev databases with pnpm db:up';
  END IF;
END
$$;

ALTER TABLE public.bank_accounts
  -- v1.{keyId}.{iv}.{ciphertext}.{tag}, all base64url.
  ADD COLUMN account_number_sealed text NOT NULL
    CHECK (account_number_sealed ~ '^v1\.[^.]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  -- HMAC-SHA256, hex.
  ADD COLUMN account_number_bidx text NOT NULL CHECK (account_number_bidx ~ '^[0-9a-f]{64}$'),
  ADD COLUMN account_number_last4 char(4) NOT NULL CHECK (account_number_last4 ~ '^[0-9]{4}$');

ALTER TABLE public.bank_accounts DROP CONSTRAINT bank_accounts_user_id_bank_code_account_number_key;
ALTER TABLE public.bank_accounts DROP COLUMN account_number;

ALTER TABLE public.bank_accounts
  ADD CONSTRAINT bank_accounts_user_id_bank_code_account_number_bidx_key UNIQUE (user_id, bank_code, account_number_bidx);
-- Finds every user holding a given account (fraud review, payout checks) without decrypting.
CREATE INDEX bank_accounts_bank_code_bidx_idx ON public.bank_accounts (bank_code, account_number_bidx);

-- Grants are unchanged from 0004: settle_app has table-level SELECT and INSERT on bank_accounts
-- (which covers the new columns) and no UPDATE or DELETE; public_profiles reads only user_id and
-- verified.
