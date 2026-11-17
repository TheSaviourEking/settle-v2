-- Append-only double-entry ledger. Runs as the database owner, inside one transaction.

-- The application privilege group. NOLOGIN: the app connects as settle_app_login, a
-- member created by the migrator (src/migrate.ts), never as the owner. Roles are
-- cluster-wide, so tolerate a concurrent creator.
DO $$
BEGIN
  CREATE ROLE settle_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

CREATE TABLE ledger_accounts (
  key         text PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('user_available', 'user_reserved', 'holder', 'settle_fees',
                                            'settle_network_costs', 'settle_asset_conversion', 'external')),
  normal_side text NOT NULL CHECK (normal_side IN ('debit', 'credit')),
  currency    text NOT NULL DEFAULT 'USD',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE journal_entries (
  id              uuid PRIMARY KEY,
  kind            text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  cause           jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE postings (
  id          bigserial PRIMARY KEY,
  entry_id    uuid NOT NULL REFERENCES journal_entries (id),
  account_key text NOT NULL REFERENCES ledger_accounts (key),
  amount      numeric(38, 0) NOT NULL CHECK (amount <> 0)
);
CREATE INDEX postings_entry_id_idx ON postings (entry_id);
CREATE INDEX postings_account_key_idx ON postings (account_key, entry_id);

CREATE TABLE account_balances (
  account_key text PRIMARY KEY REFERENCES ledger_accounts (key),
  sum         numeric(38, 0) NOT NULL
);

-- All trigger functions pin search_path (pg_temp last) and qualify relations, so a
-- temp table cannot shadow the ones they read or write.

-- Every entry must balance by commit time.
CREATE FUNCTION ledger_check_entry_balanced() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  total numeric;
BEGIN
  SELECT sum(amount) INTO total FROM public.postings WHERE entry_id = NEW.entry_id;
  IF total IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'unbalanced journal entry %: postings sum to %', NEW.entry_id, total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER postings_entry_balanced
  AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_entry_balanced();

-- Balances are a projection of postings. SECURITY DEFINER so the app role needs no
-- write privilege on account_balances: no app code path can set a balance.
CREATE FUNCTION ledger_project_balance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.account_balances AS b (account_key, sum)
  VALUES (NEW.account_key, NEW.amount)
  ON CONFLICT (account_key) DO UPDATE SET sum = b.sum + EXCLUDED.sum;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION ledger_project_balance() FROM PUBLIC;

CREATE TRIGGER postings_project_balance
  AFTER INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION ledger_project_balance();

-- Append-only, even for the owner (privileges alone do not bind table owners).
CREATE FUNCTION ledger_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER journal_entries_append_only
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
CREATE TRIGGER postings_append_only
  BEFORE UPDATE OR DELETE ON postings
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

-- Nobody but the owner creates objects in public (also the PG15+ default).
-- TEMPORARY on the database is revoked by the migrator: database ACLs are per database.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ledger_accounts, journal_entries, postings, account_balances FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON journal_entries, postings FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO settle_app;
GRANT SELECT, INSERT ON ledger_accounts, journal_entries, postings TO settle_app;
GRANT SELECT ON account_balances TO settle_app;
GRANT USAGE ON SEQUENCE postings_id_seq TO settle_app;
