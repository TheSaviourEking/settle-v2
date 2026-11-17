-- A journal entry is closed once its transaction commits: postings can be added to an entry only
-- by the transaction that created it. The balance check alone would accept a balanced pair added
-- later, which would rewrite a committed entry's meaning.

-- Existing rows take the migration's own transaction id: never a later transaction's.
ALTER TABLE public.journal_entries
  ADD COLUMN created_txid xid8 NOT NULL DEFAULT pg_current_xact_id();

-- The column is always the inserting transaction's id, whatever the caller sends: a forged
-- (for example future) value must not be able to reopen the entry.
CREATE FUNCTION ledger_stamp_entry_txid() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.created_txid := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END
$$;

CREATE TRIGGER journal_entries_stamp_txid
  BEFORE INSERT ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_stamp_entry_txid();

-- Rejects a posting whose entry was created by another (so already committed) transaction.
-- SECURITY DEFINER is not needed: the app role can read journal_entries.
CREATE FUNCTION ledger_entry_open() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  entry_txid xid8;
BEGIN
  SELECT e.created_txid INTO entry_txid FROM public.journal_entries e WHERE e.id = NEW.entry_id;
  -- A missing entry is left to the foreign key.
  IF FOUND AND entry_txid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
    RAISE EXCEPTION 'postings cannot be added to committed journal entry %', NEW.entry_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER postings_entry_open
  BEFORE INSERT ON public.postings
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_open();
