-- Phase 6 (Reconciliation and admin): reconciliation runs, their observations, discrepancy cases with an
-- append-only evidence trail, and two-person ledger adjustments. Runs as the owner. Amounts are micro-USD,
-- except an unsupported_asset finding's (raw token units). Times come from the application clock.
-- The worker (settle_app) writes runs, observations and cases; people decide through the admin role (0037).

-- ---- recon_runs ------------------------------------------------------------------------------------
CREATE TABLE recon_runs (
  id                uuid PRIMARY KEY,
  -- REC-MMDD-HHmm (Lagos), set when the run starts.
  label             text,
  trigger           text NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
  -- The admin who pressed "Run now".
  requested_by      uuid,
  requested_at      timestamptz,
  started_at        timestamptz,
  finished_at       timestamptz,
  status            text NOT NULL CHECK (status IN ('requested', 'running', 'completed', 'partial', 'failed')),
  block_number      numeric(38, 0) CHECK (block_number >= 0),
  wallets_checked   integer NOT NULL DEFAULT 0 CHECK (wallets_checked >= 0),
  wallets_unchecked integer NOT NULL DEFAULT 0 CHECK (wallets_unchecked >= 0),
  found             integer NOT NULL DEFAULT 0 CHECK (found >= 0),
  opened            integer NOT NULL DEFAULT 0 CHECK (opened >= 0),
  error_code        text,
  -- Sums of the holder balances and on-chain balances of the wallets this run checked ("Money held").
  ledger_total      numeric(38, 0),
  chain_total       numeric(38, 0),
  CHECK ((trigger = 'manual') = (requested_by IS NOT NULL)),
  CHECK (status <> 'requested' OR requested_at IS NOT NULL),
  CHECK ((status = 'requested') = (started_at IS NULL)),
  CHECK (status = 'requested' OR label IS NOT NULL),
  CHECK ((status IN ('requested', 'running')) = (finished_at IS NULL))
);
-- One run at a time, and one more waiting (D5).
CREATE UNIQUE INDEX recon_runs_one_running ON recon_runs ((true)) WHERE status = 'running';
CREATE UNIQUE INDEX recon_runs_one_requested ON recon_runs ((true)) WHERE status = 'requested';
CREATE INDEX recon_runs_started_idx ON recon_runs (started_at DESC, id DESC);
CREATE INDEX recon_runs_finished_idx ON recon_runs (finished_at DESC, id DESC) WHERE finished_at IS NOT NULL;

-- requested -> running -> completed | partial | failed (a requested run may also fail). A finished run is
-- final, for the owner too.
CREATE FUNCTION recon_runs_status_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status IN ('completed', 'partial', 'failed') THEN
    RAISE EXCEPTION 'recon run % is final', OLD.id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status = 'requested' AND NEW.status IN ('running', 'failed'))
     AND NOT (OLD.status = 'running' AND NEW.status IN ('completed', 'partial', 'failed')) THEN
    RAISE EXCEPTION 'recon run cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recon_runs_status_guard
  BEFORE UPDATE ON recon_runs
  FOR EACH ROW EXECUTE FUNCTION recon_runs_status_guard();

-- A run is born requested or running, with nothing of a finish on it. Binds the owner too.
CREATE FUNCTION recon_runs_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status NOT IN ('requested', 'running') OR NEW.finished_at IS NOT NULL OR NEW.error_code IS NOT NULL
     OR NEW.block_number IS NOT NULL OR NEW.ledger_total IS NOT NULL OR NEW.chain_total IS NOT NULL
     OR NEW.wallets_checked <> 0 OR NEW.wallets_unchecked <> 0 OR NEW.found <> 0 OR NEW.opened <> 0 THEN
    RAISE EXCEPTION 'a recon run is inserted requested or running, unfinished' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recon_runs_insert_guard
  BEFORE INSERT ON recon_runs
  FOR EACH ROW EXECUTE FUNCTION recon_runs_insert_guard();

-- ---- recon_observations ----------------------------------------------------------------------------
-- Unexplained readings, readings of subjects with an unresolved case, and an `unchecked` row for every wallet
-- or fee wallet a run could not read (D4: "not read" is told apart from "read and fine"). Purged after 30 days.
CREATE TABLE recon_observations (
  run_id      uuid NOT NULL REFERENCES recon_runs (id),
  kind        text NOT NULL CHECK (kind IN ('wallet_shortfall', 'wallet_surplus', 'fee_wallet', 'negative_balance', 'reserve_mismatch',
                                            'payout_mismatch', 'stuck_payout', 'stuck_transfer', 'unsupported_asset')),
  subject_key text NOT NULL,
  direction   text NOT NULL CHECK (direction IN ('shortfall', 'surplus', 'none', 'unchecked')),
  amount      numeric(78, 0) NOT NULL CHECK (amount >= 0),
  ledger      numeric(78, 0),
  chain       numeric(78, 0),
  in_flight   numeric(78, 0),
  at          timestamptz NOT NULL,
  PRIMARY KEY (run_id, kind, subject_key)
);
CREATE INDEX recon_observations_subject_idx ON recon_observations (subject_key, run_id);
CREATE INDEX recon_observations_at_idx ON recon_observations (at);

-- ---- adjustments -----------------------------------------------------------------------------------
-- A ledger correction proposed by one admin and approved by another (D9). Nothing posts without the approved row:
-- see journal_entries_adjustment_guard below.
CREATE SEQUENCE adjustment_serial START 1001;
CREATE TABLE adjustments (
  id            uuid PRIMARY KEY,
  serial        text NOT NULL UNIQUE DEFAULT ('ADJ-' || nextval('adjustment_serial')),
  template      text NOT NULL CHECK (template IN ('credit_user', 'debit_user', 'holder_loss', 'holder_surplus', 'suspense_to_user',
                                                  'fee_wallet_sweep', 'reverse')),
  -- The AdjustmentSpec, its amount a decimal string.
  spec          jsonb NOT NULL,
  amount        numeric(38, 0) NOT NULL CHECK (amount > 0),
  user_id       uuid REFERENCES users (id),
  recon_case_id uuid,
  reverses_id   uuid REFERENCES adjustments (id),
  reason        text NOT NULL,
  proposed_by   uuid NOT NULL,
  proposed_at   timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'cancelled')),
  -- Null for an expiry (status cancelled).
  decided_by    uuid,
  decided_at    timestamptz,
  decision_note text,
  entry_id      uuid REFERENCES journal_entries (id),
  -- The maker never approves or rejects; they may cancel their own proposal.
  CONSTRAINT adjustments_maker_not_checker CHECK (status NOT IN ('approved', 'rejected') OR decided_by <> proposed_by),
  CHECK (status NOT IN ('approved', 'rejected') OR decided_by IS NOT NULL),
  CHECK ((status = 'proposed') = (decided_at IS NULL)),
  CHECK (entry_id IS NULL OR status = 'approved'),
  CHECK ((template = 'reverse') = (reverses_id IS NOT NULL)),
  CHECK (spec ->> 'template' = template AND (spec ->> 'amount') ~ '^[0-9]+$' AND (spec ->> 'amount')::numeric = amount)
);
ALTER SEQUENCE adjustment_serial OWNED BY adjustments.serial;
-- One live reversal at a time.
CREATE UNIQUE INDEX adjustments_one_live_reversal ON adjustments (reverses_id) WHERE status IN ('proposed', 'approved');
CREATE INDEX adjustments_status_idx ON adjustments (status, proposed_at DESC, id DESC);

-- Status moves only from proposed; entry_id is set once, from null, on an approved row, to the adjustment's own
-- entry; what was proposed never changes. Binds the owner too.
CREATE FUNCTION adjustments_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.spec IS DISTINCT FROM OLD.spec OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.proposed_by IS DISTINCT FROM OLD.proposed_by
     OR NEW.template IS DISTINCT FROM OLD.template OR NEW.reverses_id IS DISTINCT FROM OLD.reverses_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.proposed_at IS DISTINCT FROM OLD.proposed_at OR NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'an adjustment''s proposal is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
      OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decision_note IS DISTINCT FROM OLD.decision_note)
     AND OLD.status <> 'proposed' THEN
    RAISE EXCEPTION 'an adjustment is decided only from proposed, not %', OLD.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.entry_id IS DISTINCT FROM OLD.entry_id THEN
    IF OLD.entry_id IS NOT NULL OR OLD.status <> 'approved' OR NEW.status <> 'approved' THEN
      RAISE EXCEPTION 'adjustments.entry_id is set once, on an approved adjustment' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.id = NEW.entry_id AND e.idempotency_key = 'adjustment:' || NEW.id) THEN
      RAISE EXCEPTION 'adjustments.entry_id must be the adjustment''s own entry' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER adjustments_guard
  BEFORE UPDATE ON adjustments
  FOR EACH ROW EXECUTE FUNCTION adjustments_guard();

-- An adjustment is born proposed: undecided and unposted. Binds the owner too.
CREATE FUNCTION adjustments_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status <> 'proposed' OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL
     OR NEW.decision_note IS NOT NULL OR NEW.entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'an adjustment is inserted proposed, undecided and unposted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER adjustments_insert_guard
  BEFORE INSERT ON adjustments
  FOR EACH ROW EXECUTE FUNCTION adjustments_insert_guard();

-- ---- recon_cases -----------------------------------------------------------------------------------
-- What a person must look at (D7): open -> escalated (optional) -> resolved. One unresolved case per kind and subject.
CREATE SEQUENCE recon_case_serial START 1001;
CREATE TABLE recon_cases (
  id              uuid PRIMARY KEY,
  serial          text NOT NULL UNIQUE DEFAULT ('D-' || nextval('recon_case_serial')),
  kind            text NOT NULL CHECK (kind IN ('wallet_shortfall', 'wallet_surplus', 'fee_wallet', 'negative_balance', 'reserve_mismatch',
                                                'payout_mismatch', 'stuck_payout', 'stuck_transfer', 'unsupported_asset')),
  subject_key     text NOT NULL,
  user_id         uuid REFERENCES users (id),
  severity        text NOT NULL CHECK (severity IN ('critical', 'warn', 'info')),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'escalated', 'resolved')),
  amount          numeric(78, 0) NOT NULL CHECK (amount >= 0),
  ledger          numeric(78, 0),
  chain           numeric(78, 0),
  opened_run_id   uuid NOT NULL REFERENCES recon_runs (id),
  last_run_id     uuid NOT NULL REFERENCES recon_runs (id),
  opened_at       timestamptz NOT NULL,
  -- "Cleared on its own": a later run found the variance gone; the case stays open until a person resolves it.
  cleared_at      timestamptz,
  escalated_by    uuid,
  escalated_at    timestamptz,
  resolved_by     uuid,
  resolved_at     timestamptz,
  resolution_note text,
  adjustment_id   uuid REFERENCES adjustments (id),
  CHECK ((escalated_by IS NULL) = (escalated_at IS NULL)),
  CHECK (status <> 'escalated' OR escalated_at IS NOT NULL),
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
  CHECK (status <> 'resolved' OR resolution_note IS NOT NULL),
  CHECK (adjustment_id IS NULL OR status = 'resolved')
);
ALTER SEQUENCE recon_case_serial OWNED BY recon_cases.serial;
CREATE UNIQUE INDEX recon_cases_unresolved_idx ON recon_cases (kind, subject_key) WHERE status <> 'resolved';
CREATE INDEX recon_cases_status_idx ON recon_cases (status, opened_at DESC, id DESC);

ALTER TABLE adjustments ADD CONSTRAINT adjustments_recon_case_fk FOREIGN KEY (recon_case_id) REFERENCES recon_cases (id);

-- A resolved case stays resolved and as written; a case never goes back to open; no case is ever deleted. Binds the
-- owner too.
CREATE FUNCTION recon_cases_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'recon_cases are kept' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'resolved' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'recon case % is resolved', OLD.serial USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status = 'open' AND OLD.status <> 'open' THEN
    RAISE EXCEPTION 'recon case % cannot go back to open', OLD.serial USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recon_cases_guard
  BEFORE UPDATE OR DELETE ON recon_cases
  FOR EACH ROW EXECUTE FUNCTION recon_cases_guard();

-- A case is born open: not cleared, escalated, resolved or tied to an adjustment. Binds the owner too.
CREATE FUNCTION recon_cases_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status <> 'open' OR NEW.cleared_at IS NOT NULL OR NEW.escalated_by IS NOT NULL OR NEW.escalated_at IS NOT NULL
     OR NEW.resolved_by IS NOT NULL OR NEW.resolved_at IS NOT NULL OR NEW.resolution_note IS NOT NULL
     OR NEW.adjustment_id IS NOT NULL THEN
    RAISE EXCEPTION 'a recon case is inserted open, with no escalation, resolution or adjustment' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recon_cases_insert_guard
  BEFORE INSERT ON recon_cases
  FOR EACH ROW EXECUTE FUNCTION recon_cases_insert_guard();

-- ---- recon_case_events -----------------------------------------------------------------------------
-- The evidence trail (D7): every step appends one row. Append-only for everyone (the ops_audit pattern).
CREATE TABLE recon_case_events (
  id      uuid PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES recon_cases (id),
  at      timestamptz NOT NULL,
  -- `recon` for the worker, else an admin id.
  actor   text NOT NULL,
  event   text NOT NULL CHECK (event IN ('opened', 'seen', 'cleared', 'escalated', 'resolved', 'adjustment_proposed',
                                         'adjustment_posted', 'adjustment_rejected', 'adjustment_cancelled')),
  detail  jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX recon_case_events_case_idx ON recon_case_events (case_id, at, id);

CREATE TRIGGER recon_case_events_append_only
  BEFORE UPDATE OR DELETE ON recon_case_events
  FOR EACH ROW EXECUTE FUNCTION ops_audit_append_only();
CREATE TRIGGER recon_case_events_no_truncate
  BEFORE TRUNCATE ON recon_case_events
  FOR EACH STATEMENT EXECUTE FUNCTION ops_audit_append_only();

-- ---- payouts ---------------------------------------------------------------------------------------
-- When the reconciliation compared a terminal payout with the provider's status (D7: checked once), and when it
-- last asked and got no usable answer (unknown, or a refusal other than not-found): a payout it could not read goes
-- behind the ones never tried, so a provider outage cannot starve the queue.
ALTER TABLE payouts ADD COLUMN recon_checked_at timestamptz;
ALTER TABLE payouts ADD COLUMN recon_tried_at timestamptz;
GRANT UPDATE (recon_checked_at, recon_tried_at) ON payouts TO settle_app;
CREATE INDEX payouts_recon_idx ON payouts ((coalesce(recon_tried_at, updated_at)), id)
  WHERE recon_checked_at IS NULL AND state IN ('completed', 'failed', 'returned');

-- ---- journal guard ---------------------------------------------------------------------------------
-- An `adjustment` entry posts only behind an approved adjustments row whose id its key names, and the key
-- `adjustment:{id}` is reserved for that kind. Binds the owner too. SECURITY DEFINER so the check reads
-- adjustments whatever the inserting role may read.
CREATE FUNCTION journal_entries_adjustment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.kind = 'adjustment' OR NEW.idempotency_key LIKE 'adjustment:%' THEN
    IF NEW.kind <> 'adjustment'
       OR NEW.idempotency_key !~ '^adjustment:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM public.adjustments a
                      WHERE a.id = substr(NEW.idempotency_key, 12)::uuid AND a.status = 'approved') THEN
      RAISE EXCEPTION 'an adjustment entry needs an approved adjustment (%)', NEW.idempotency_key
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION journal_entries_adjustment_guard() FROM PUBLIC;

CREATE TRIGGER journal_entries_adjustment_guard
  BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_adjustment_guard();

-- ---- grants ----------------------------------------------------------------------------------------
-- settle_app is the worker's reconciliation: it records runs, observations, cases and their events, and updates only
-- a run's progress and a case's run fields. Escalating, resolving and every adjustment write are the admin role's (0037).
REVOKE ALL ON recon_runs, recon_observations, recon_cases, recon_case_events, adjustments FROM PUBLIC;
REVOKE ALL ON SEQUENCE recon_case_serial, adjustment_serial FROM PUBLIC;
GRANT SELECT ON recon_runs, recon_observations, recon_cases, recon_case_events, adjustments TO settle_app;
GRANT INSERT ON recon_runs, recon_observations, recon_cases, recon_case_events TO settle_app;
GRANT USAGE ON SEQUENCE recon_case_serial TO settle_app;
GRANT UPDATE (label, started_at, status, finished_at, block_number, wallets_checked, wallets_unchecked, found, opened,
              error_code, ledger_total, chain_total) ON recon_runs TO settle_app;
GRANT UPDATE (last_run_id, amount, ledger, chain, severity, cleared_at) ON recon_cases TO settle_app;
GRANT DELETE ON recon_observations TO settle_app;
