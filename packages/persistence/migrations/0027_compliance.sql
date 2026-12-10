-- Compliance, tiers and recovery (Phase 5): identity checks, one ID per account, compliance cases,
-- recovery attempts, contact changes, freezing and an append-only ops audit. Runs as the owner.
-- PII (ID numbers, addresses, contacts in recovery) is stored only sealed (FieldCipher, ADR 0009),
-- with a blind index where a lookup needs one. Names and dates of birth from a provider are never
-- stored. Times come from the application clock; column defaults are a fallback only.

-- ---- users ---------------------------------------------------------------------------------------
-- Frozen by "It wasn't me": no money leaves until ops unfreezes. The recovery checkup time is when the
-- person last confirmed their contacts are still theirs.
ALTER TABLE users ADD COLUMN frozen_at timestamptz;
ALTER TABLE users ADD COLUMN recovery_checked_at timestamptz;
-- users has column-level UPDATE only (0004): tier is already granted. The money-out lock was owner-only
-- (0016); recovery now extends it (never shortens it: the repo writes greatest(existing, until)).
GRANT UPDATE (frozen_at, recovery_checked_at, money_out_locked_until) ON users TO settle_app;

-- Only the owner (the ops CLI, D9) clears a freeze or moves the money-out lock earlier. The app role may
-- freeze and may set or extend the lock, never undo either. Binds every role but the table owner.
CREATE FUNCTION users_money_out_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user <> (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    IF OLD.frozen_at IS NOT NULL AND NEW.frozen_at IS NULL THEN
      RAISE EXCEPTION 'only ops can unfreeze a user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.money_out_locked_until IS NOT NULL
       AND (NEW.money_out_locked_until IS NULL OR NEW.money_out_locked_until < OLD.money_out_locked_until) THEN
      RAISE EXCEPTION 'only ops can shorten a money-out lock' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER users_money_out_guard
  BEFORE UPDATE OF frozen_at, money_out_locked_until ON users
  FOR EACH ROW EXECUTE FUNCTION users_money_out_guard();

-- Recovery replaces a contact and "It wasn't me" restores the old ones.
GRANT DELETE ON contacts TO settle_app;

-- ---- users_kyc -----------------------------------------------------------------------------------
-- The user's verified ID numbers and declared address, sealed (labels users_kyc.bvn, users_kyc.nin,
-- users_kyc.address). A row exists once anything is stored.
CREATE TABLE users_kyc (
  user_id        uuid PRIMARY KEY REFERENCES users (id),
  bvn_sealed     text,
  bvn_bidx       text,
  nin_sealed     text,
  nin_bidx       text,
  address_sealed text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((bvn_sealed IS NULL) = (bvn_bidx IS NULL)),
  CHECK ((nin_sealed IS NULL) = (nin_bidx IS NULL))
);

REVOKE ALL ON users_kyc FROM PUBLIC;
GRANT SELECT, INSERT ON users_kyc TO settle_app;
GRANT UPDATE (bvn_sealed, bvn_bidx, nin_sealed, nin_bidx, address_sealed, updated_at) ON users_kyc TO settle_app;

-- A verified number is set once (binds the owner too): neither its blind index nor its sealed value is
-- ever replaced or cleared.
CREATE FUNCTION users_kyc_numbers_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (OLD.bvn_bidx IS NOT NULL AND (NEW.bvn_bidx IS DISTINCT FROM OLD.bvn_bidx OR NEW.bvn_sealed IS DISTINCT FROM OLD.bvn_sealed))
     OR (OLD.nin_bidx IS NOT NULL AND (NEW.nin_bidx IS DISTINCT FROM OLD.nin_bidx OR NEW.nin_sealed IS DISTINCT FROM OLD.nin_sealed)) THEN
    RAISE EXCEPTION 'users_kyc ID numbers are set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER users_kyc_numbers_set_once
  BEFORE UPDATE OF bvn_sealed, bvn_bidx, nin_sealed, nin_bidx ON users_kyc
  FOR EACH ROW EXECUTE FUNCTION users_kyc_numbers_set_once();

-- ---- verified_ids --------------------------------------------------------------------------------
-- One ID, one account (D5): a number verified for one user is refused for every other.
CREATE TABLE verified_ids (
  kind        text NOT NULL CHECK (kind IN ('bvn', 'nin')),
  number_bidx text NOT NULL,
  user_id     uuid NOT NULL REFERENCES users (id),
  verified_at timestamptz NOT NULL,
  PRIMARY KEY (kind, number_bidx),
  -- And one number of each kind per user.
  UNIQUE (user_id, kind)
);

REVOKE ALL ON verified_ids FROM PUBLIC;
GRANT SELECT, INSERT ON verified_ids TO settle_app;

-- ---- identity_checks -----------------------------------------------------------------------------
-- One row per answered lookup or submitted document. The id is generated before the provider call
-- (it is a document's `ref`, D1); an `unknown` answer writes no row, so it spends no attempt (D6).
CREATE TABLE identity_checks (
  id            uuid PRIMARY KEY,
  -- Null only for a recovery check whose attempt resolved no user (pre-flight C7).
  user_id       uuid REFERENCES users (id),
  purpose       text NOT NULL CHECK (purpose IN ('tier2', 'tier3', 'recovery')),
  kind          text NOT NULL CHECK (kind IN ('bvn', 'nin', 'document')),
  -- Label identity_checks.number. Null exactly for a document.
  number_sealed text,
  number_bidx   text,
  provider_ref  text,
  status        text NOT NULL CHECK (status IN (
    'pending', 'matched', 'mismatch', 'not_found', 'screen_review', 'approved', 'rejected', 'review')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  CHECK (user_id IS NOT NULL OR purpose = 'recovery'),
  -- decided_at is set exactly when the status is final.
  CHECK ((status IN ('pending', 'screen_review', 'review')) = (decided_at IS NULL)),
  CHECK ((kind = 'document') = (number_sealed IS NULL)),
  CHECK ((number_sealed IS NULL) = (number_bidx IS NULL))
);
-- The daily caps (D6) and a user's pending check.
CREATE INDEX identity_checks_user_idx ON identity_checks (user_id, created_at);
-- The document poll.
CREATE INDEX identity_checks_pending_documents_idx ON identity_checks (created_at, id) WHERE kind = 'document' AND status = 'pending';
CREATE UNIQUE INDEX identity_checks_provider_ref_idx ON identity_checks (provider_ref) WHERE provider_ref IS NOT NULL;

REVOKE ALL ON identity_checks FROM PUBLIC;
GRANT SELECT, INSERT ON identity_checks TO settle_app;
-- Who, what, which number and the provider's reference never change.
GRANT UPDATE (status, decided_at) ON identity_checks TO settle_app;

-- A final status is final and decided_at is set once, with it (binds the owner too). Only pending,
-- screen_review and review move.
CREATE FUNCTION identity_checks_decided_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status NOT IN ('pending', 'screen_review', 'review') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'identity_checks.status % is final', OLD.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.decided_at IS NOT NULL AND NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
    RAISE EXCEPTION 'identity_checks.decided_at is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER identity_checks_decided_once
  BEFORE UPDATE OF status, decided_at ON identity_checks
  FOR EACH ROW EXECUTE FUNCTION identity_checks_decided_once();

-- ---- compliance_cases ----------------------------------------------------------------------------
-- What a person must look at (D14). Phase 6 shows them in admin; until then the ops CLI.
CREATE TABLE compliance_cases (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  kind       text NOT NULL CHECK (kind IN ('person_screen', 'document_review', 'receive_over_threshold', 'not_me')),
  -- An identity check id, a contact change id, or a Lagos day as YYYY-MM-DD (pre-flight C10).
  subject_id text NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at  timestamptz NOT NULL,
  closed_at  timestamptz,
  closed_by  text,
  note       text,
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK (status = 'open' OR closed_by IS NOT NULL)
);
-- At most one open case per user, kind and subject.
CREATE UNIQUE INDEX compliance_cases_open_idx ON compliance_cases (user_id, kind, subject_id) WHERE status = 'open';
CREATE INDEX compliance_cases_status_idx ON compliance_cases (status, opened_at, id);

REVOKE ALL ON compliance_cases FROM PUBLIC;
GRANT SELECT, INSERT ON compliance_cases TO settle_app;
GRANT UPDATE (status, closed_at, closed_by, note) ON compliance_cases TO settle_app;

-- A closed case stays closed and its note stays as written (binds the owner too): a new case is opened instead.
CREATE FUNCTION compliance_cases_closed_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'closed' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.closed_at IS DISTINCT FROM OLD.closed_at
                                OR NEW.closed_by IS DISTINCT FROM OLD.closed_by OR NEW.note IS DISTINCT FROM OLD.note) THEN
    RAISE EXCEPTION 'compliance_cases are closed once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER compliance_cases_closed_once
  BEFORE UPDATE ON compliance_cases
  FOR EACH ROW EXECUTE FUNCTION compliance_cases_closed_once();

-- ---- ops_audit -----------------------------------------------------------------------------------
-- Every ops command writes one row (D14). The ops tool connects as the owner, which grants don't bind,
-- so triggers make it append-only for everyone (pre-flight C11).
CREATE TABLE ops_audit (
  id         uuid PRIMARY KEY,
  at         timestamptz NOT NULL,
  actor      text NOT NULL,
  action     text NOT NULL,
  -- A case, check or user id.
  subject_id text NOT NULL,
  note       text
);
CREATE INDEX ops_audit_at_idx ON ops_audit (at, id);

CREATE FUNCTION ops_audit_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER ops_audit_append_only
  BEFORE UPDATE OR DELETE ON ops_audit
  FOR EACH ROW EXECUTE FUNCTION ops_audit_append_only();
CREATE TRIGGER ops_audit_no_truncate
  BEFORE TRUNCATE ON ops_audit
  FOR EACH STATEMENT EXECUTE FUNCTION ops_audit_append_only();

REVOKE ALL ON ops_audit FROM PUBLIC;
GRANT SELECT, INSERT ON ops_audit TO settle_app;

-- ---- recovery_attempts ---------------------------------------------------------------------------
-- One account recovery, from the bank step to done or dead. The client holds only the token; the
-- resolved user is never returned to it.
CREATE TABLE recovery_attempts (
  id                       uuid PRIMARY KEY,
  token_sha256             text NOT NULL UNIQUE,
  -- Null until the bank step resolves exactly one verified owner, and possibly for ever.
  user_id                  uuid REFERENCES users (id),
  bank_account_id          uuid REFERENCES bank_accounts (id),
  -- Every step but `bank` is a RecoveryStep (@settle/contracts).
  step                     text NOT NULL CHECK (step IN ('bank', 'identity', 'contact', 'verify', 'awaiting_review', 'done', 'dead')),
  identity_tries           integer NOT NULL DEFAULT 0 CHECK (identity_tries >= 0),
  -- When the identity step passed (an ID that matched); null on the document route until it is approved.
  identity_passed_at       timestamptz,
  document_check_id        uuid REFERENCES identity_checks (id),
  new_contact_kind         text CHECK (new_contact_kind IN ('email', 'phone')),
  -- Label recovery_attempts.new_contact.
  new_contact_value_sealed text,
  code_hmac                text,
  code_expires_at          timestamptz,
  code_attempts            integer NOT NULL DEFAULT 0 CHECK (code_attempts >= 0),
  expires_at               timestamptz NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((new_contact_kind IS NULL) = (new_contact_value_sealed IS NULL))
);
-- Retention: purged 30 days after expires_at (see OpsRepo.purgeBatch for the exception).
CREATE INDEX recovery_attempts_expires_idx ON recovery_attempts (expires_at);
-- A document check belongs to at most one attempt; the poll finds the attempt from its check.
CREATE UNIQUE INDEX recovery_attempts_document_check_idx ON recovery_attempts (document_check_id) WHERE document_check_id IS NOT NULL;

REVOKE ALL ON recovery_attempts FROM PUBLIC;
GRANT SELECT, INSERT ON recovery_attempts TO settle_app;
GRANT UPDATE (user_id, bank_account_id, step, identity_tries, identity_passed_at, document_check_id, new_contact_kind,
              new_contact_value_sealed, code_hmac, code_expires_at, code_attempts) ON recovery_attempts TO settle_app;
-- Retention (the worker purges old attempts, like step_up_codes).
GRANT DELETE ON recovery_attempts TO settle_app;

-- The resolved user and account, and when identity passed, are set once (binds the owner too): an attempt
-- is never re-pointed or un-passed.
CREATE FUNCTION recovery_attempts_owner_set_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (OLD.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id)
     OR (OLD.bank_account_id IS NOT NULL AND NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id)
     OR (OLD.identity_passed_at IS NOT NULL AND NEW.identity_passed_at IS DISTINCT FROM OLD.identity_passed_at) THEN
    RAISE EXCEPTION 'recovery_attempts user, bank account and identity pass are set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER recovery_attempts_owner_set_once
  BEFORE UPDATE OF user_id, bank_account_id, identity_passed_at ON recovery_attempts
  FOR EACH ROW EXECUTE FUNCTION recovery_attempts_owner_set_once();

-- ---- contact_changes -----------------------------------------------------------------------------
-- What a completed recovery changed, kept so "It wasn't me" can put it back (D12, D13).
CREATE TABLE contact_changes (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES users (id),
  -- Not a foreign key: attempts are purged 30 days after they expire, the change outlives them.
  -- One change per attempt (completing a recovery is idempotent).
  attempt_id          uuid NOT NULL UNIQUE,
  -- JSON ContactRef[], label contact_changes.old_contacts.
  old_contacts_sealed text NOT NULL,
  new_contact_kind    text NOT NULL CHECK (new_contact_kind IN ('email', 'phone')),
  -- Label contact_changes.new_contact: the recovery_complete notice is addressed from it (pre-flight C3).
  new_contact_sealed  text NOT NULL,
  new_contact_bidx    text NOT NULL,
  -- The not-me token is derived, never stored (D13): only its hash, for lookup.
  not_me_token_sha256 text NOT NULL UNIQUE,
  not_me_expires_at   timestamptz NOT NULL,
  hold_until          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  undone_at           timestamptz
);
CREATE INDEX contact_changes_user_idx ON contact_changes (user_id, created_at DESC, id DESC);

REVOKE ALL ON contact_changes FROM PUBLIC;
GRANT SELECT, INSERT ON contact_changes TO settle_app;
GRANT UPDATE (undone_at) ON contact_changes TO settle_app;

CREATE FUNCTION contact_changes_undone_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.undone_at IS NOT NULL AND NEW.undone_at IS DISTINCT FROM OLD.undone_at THEN
    RAISE EXCEPTION 'contact_changes.undone_at is set once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER contact_changes_undone_once
  BEFORE UPDATE OF undone_at ON contact_changes
  FOR EACH ROW EXECUTE FUNCTION contact_changes_undone_once();

-- ---- notices -------------------------------------------------------------------------------------
-- Each notice is sent at most once per user per Lagos day.
CREATE TABLE limit_notices (
  user_id   uuid NOT NULL REFERENCES users (id),
  lagos_day date NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('reached')),
  PRIMARY KEY (user_id, lagos_day)
);

CREATE TABLE receive_notices (
  user_id   uuid NOT NULL REFERENCES users (id),
  lagos_day date NOT NULL,
  PRIMARY KEY (user_id, lagos_day)
);

REVOKE ALL ON limit_notices, receive_notices FROM PUBLIC;
GRANT SELECT, INSERT ON limit_notices, receive_notices TO settle_app;
