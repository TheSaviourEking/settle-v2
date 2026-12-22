-- Phase 6 (Reconciliation and admin), D12 and D17: the admin service's own database role, the admin identities,
-- passkeys, sessions, invites, WebAuthn challenges and notes, and the wider audit. Runs as the owner.
-- Tokens are stored as sha256 only. Times come from the application clock.
-- The audit's new columns are null on the ops CLI's rows, except `category`: the unfreeze, confirm-contacts and
-- recovery-release rows the CLI writes through the application carry the category of their action (USR, PII for
-- the contact reads, CASE for recovery:release). admin_id, request_id and auth stay null on them.

-- ---- the role ------------------------------------------------------------------------------------
-- The admin privilege group. NOLOGIN: admin-api connects as settle_admin_login, a member created by the migrator
-- (src/migrate.ts); the customer api and the worker never hold its credentials. A member of settle_app, so it holds
-- everything the app may do, plus the grants below. Roles are cluster-wide, so tolerate a concurrent creator.
DO $$
BEGIN
  CREATE ROLE settle_admin NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

DO $$
BEGIN
  IF NOT pg_has_role('settle_admin', 'settle_app', 'MEMBER') THEN
    GRANT settle_app TO settle_admin;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- ---- settle_privileged ---------------------------------------------------------------------------
-- Who may do what only ops could do before Phase 6 (unfreeze, audit an unfreeze, release a held recovery): the
-- table's owner (the ops CLI) or a member of settle_admin (the console). Never settle_app: the customer api and the
-- worker stay refused.
CREATE FUNCTION settle_privileged(rel oid) RETURNS boolean LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp AS $$
  SELECT current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = rel)
      OR pg_has_role(current_user, 'settle_admin', 'MEMBER') $$;

-- The three owner-only guards (0027, 0034), otherwise unchanged.
CREATE OR REPLACE FUNCTION users_money_out_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT public.settle_privileged(TG_RELID) THEN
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

CREATE OR REPLACE FUNCTION ops_audit_unfreeze_owner_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF lower(btrim(NEW.action)) LIKE 'unfreeze%'
     AND NOT public.settle_privileged(TG_RELID) THEN
    RAISE EXCEPTION 'only ops can audit an unfreeze' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION recovery_attempts_release_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  is_owner boolean := public.settle_privileged(TG_RELID);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL AND NOT is_owner THEN
      RAISE EXCEPTION 'only ops can release a recovery attempt' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.released_at IS DISTINCT FROM OLD.released_at THEN
    IF OLD.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'recovery_attempts.released_at is set once' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT is_owner THEN
      RAISE EXCEPTION 'only ops can release a recovery attempt' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ---- admins --------------------------------------------------------------------------------------
-- A person who may sign in to the console (D16 roles). Never deleted: the audit names them by id.
CREATE TABLE admins (
  id         uuid PRIMARY KEY,
  email      text NOT NULL UNIQUE CHECK (email = lower(email) AND email <> ''),
  name       text NOT NULL CHECK (name <> ''),
  role       text NOT NULL CHECK (role IN ('owner', 'operations', 'support', 'read_only')),
  status     text NOT NULL CHECK (status IN ('invited', 'active', 'disabled')),
  invited_by uuid REFERENCES admins (id),
  created_at timestamptz NOT NULL
);
-- The "last active Owner" check.
CREATE INDEX admins_active_owner_idx ON admins (id) WHERE role = 'owner' AND status = 'active';

-- ---- admin_passkeys ------------------------------------------------------------------------------
CREATE TABLE admin_passkeys (
  id            uuid PRIMARY KEY,
  admin_id      uuid NOT NULL REFERENCES admins (id),
  -- base64url.
  credential_id text NOT NULL UNIQUE,
  public_key    bytea NOT NULL,
  sign_count    bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports    text[] NOT NULL DEFAULT '{}',
  attachment    text CHECK (attachment IN ('platform', 'cross-platform')),
  name          text NOT NULL,
  created_at    timestamptz NOT NULL,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX admin_passkeys_admin_idx ON admin_passkeys (admin_id, created_at);

-- ---- admin_sessions ------------------------------------------------------------------------------
-- The browser holds the token; only its sha256 is stored. expires_at is the absolute limit (12 h); the idle limit is
-- the caller's (ADMIN_SESSION.idleMs), applied against last_seen_at.
CREATE TABLE admin_sessions (
  id           uuid PRIMARY KEY,
  admin_id     uuid NOT NULL REFERENCES admins (id),
  token_sha256 bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  passkey_id   uuid NOT NULL REFERENCES admin_passkeys (id),
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  sudo_at      timestamptz,
  revoked_at   timestamptz,
  user_agent   text NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX admin_sessions_admin_idx ON admin_sessions (admin_id) WHERE revoked_at IS NULL;

-- ---- admin_invites -------------------------------------------------------------------------------
-- A join link's token, as sha256 only. Used once.
CREATE TABLE admin_invites (
  token_sha256 bytea PRIMARY KEY CHECK (octet_length(token_sha256) = 32),
  admin_id     uuid NOT NULL REFERENCES admins (id),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz
);
CREATE INDEX admin_invites_admin_idx ON admin_invites (admin_id);

-- ---- webauthn_challenges -------------------------------------------------------------------------
-- One ceremony's challenge, taken once. admin_id is null for a sign-in (the passkey names the admin).
CREATE TABLE webauthn_challenges (
  id         uuid PRIMARY KEY,
  purpose    text NOT NULL CHECK (purpose IN ('signin', 'join', 'sudo', 'add_passkey')),
  challenge  text NOT NULL,
  admin_id   uuid REFERENCES admins (id),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  CHECK (purpose = 'signin' OR admin_id IS NOT NULL)
);
CREATE INDEX webauthn_challenges_expires_idx ON webauthn_challenges (expires_at);

-- ---- admin_notes ---------------------------------------------------------------------------------
-- Internal notes on a user. Append-only for everyone (the ops_audit pattern).
CREATE TABLE admin_notes (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id),
  admin_id   uuid NOT NULL REFERENCES admins (id),
  text       text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL
);
CREATE INDEX admin_notes_user_idx ON admin_notes (user_id, created_at DESC, id DESC);

CREATE TRIGGER admin_notes_append_only
  BEFORE UPDATE OR DELETE ON admin_notes
  FOR EACH ROW EXECUTE FUNCTION ops_audit_append_only();
CREATE TRIGGER admin_notes_no_truncate
  BEFORE TRUNCATE ON admin_notes
  FOR EACH STATEMENT EXECUTE FUNCTION ops_audit_append_only();

-- ---- ops_audit (D17) -----------------------------------------------------------------------------
-- One audit log. CLI rows leave admin_id, request_id and auth null (and category too, but for the rows the CLI writes
-- through the application, which carry their action's category).
ALTER TABLE ops_audit
  ADD COLUMN admin_id   uuid,
  ADD COLUMN category   text CHECK (category IN ('USR', 'REC', 'FEE', 'FLG', 'TEAM', 'CASE', 'PII')),
  ADD COLUMN target     text,
  ADD COLUMN before     text,
  ADD COLUMN after      text,
  ADD COLUMN request_id text,
  ADD COLUMN auth       text;
CREATE INDEX ops_audit_admin_idx ON ops_audit (admin_id, at) WHERE admin_id IS NOT NULL;
CREATE INDEX ops_audit_category_idx ON ops_audit (category, at) WHERE category IS NOT NULL;

-- ---- grants --------------------------------------------------------------------------------------
-- Every privilege an admin write needs; what settle_app already holds comes through membership. Nothing on the admin
-- tables to settle_app: the customer api and the worker can neither read nor write them.
REVOKE ALL ON admins, admin_passkeys, admin_sessions, admin_invites, webauthn_challenges, admin_notes FROM PUBLIC;

GRANT INSERT ON config_versions TO settle_admin;
-- No DELETE on admins: an admin is disabled, never deleted (the audit names them by id).
GRANT SELECT, INSERT, UPDATE ON admins TO settle_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_passkeys, admin_sessions, admin_invites, webauthn_challenges TO settle_admin;
GRANT SELECT, INSERT ON admin_notes TO settle_admin;
GRANT SELECT, INSERT ON adjustments TO settle_admin;
GRANT UPDATE (status, decided_by, decided_at, decision_note, entry_id) ON adjustments TO settle_admin;
GRANT USAGE ON SEQUENCE adjustment_serial TO settle_admin;
-- recon_case_serial USAGE and the case-event INSERT come from settle_app (0036).
GRANT UPDATE (status, escalated_by, escalated_at, resolved_by, resolved_at, resolution_note, adjustment_id) ON recon_cases TO settle_admin;
-- 0031 grants it to no one but the owner: settle_privileged gets past the trigger, but the column privilege is a
-- separate gate.
GRANT UPDATE (released_at) ON recovery_attempts TO settle_admin;
-- No sequence sits behind a default in the admin tables: every id is the application's uuid.

-- ops_audit: the customer api and the worker read only what `audited` and `lastAuditAt` need, the columns a CLI row
-- has; who did it in the console, from which request and what it changed are the admin role's to read. INSERT
-- (0027) stays table-wide.
REVOKE SELECT ON ops_audit FROM settle_app;
GRANT SELECT (id, at, actor, action, subject_id, note) ON ops_audit TO settle_app;
GRANT SELECT ON ops_audit TO settle_admin;
