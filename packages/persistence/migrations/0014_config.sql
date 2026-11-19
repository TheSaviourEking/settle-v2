-- Versioned operational config (fees, limits, risk settings, flags). Runs as the database owner.
-- The app role reads only: every change is a new version written by the owner CLI (`pnpm config:set`),
-- with who and why. Rows are never updated or deleted, so any past version can be re-read.

CREATE TABLE config_versions (
  kind           text NOT NULL CHECK (kind IN ('fee_schedule', 'limit_tiers', 'risk_settings', 'feature_flags')),
  version        integer NOT NULL CHECK (version >= 1),
  value          jsonb NOT NULL,
  effective_from timestamptz NOT NULL,
  actor          text NOT NULL CHECK (actor <> ''),
  reason         text NOT NULL CHECK (reason <> ''),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, version)
);
CREATE INDEX config_versions_effective_idx ON config_versions (kind, effective_from DESC, version DESC);

-- Append-only, even for the owner (privileges alone do not bind table owners). Same shape as 0001.
CREATE FUNCTION config_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER config_versions_append_only
  BEFORE UPDATE OR DELETE ON config_versions
  FOR EACH ROW EXECUTE FUNCTION config_append_only();

REVOKE ALL ON config_versions FROM PUBLIC;
GRANT SELECT ON config_versions TO settle_app;

INSERT INTO config_versions (kind, version, value, effective_from, actor, reason) VALUES
  ('fee_schedule', 1, '{"cashoutFeeBps": 80}', '1970-01-01', 'seed', 'initial default'),
  ('limit_tiers', 1, '{"tiers": {"1": {"dailyUsd": "200.00", "perTxUsd": "200.00"}, "2": {"dailyUsd": "2000.00", "perTxUsd": "2000.00"}, "3": {"dailyUsd": "10000.00", "perTxUsd": "10000.00"}}}', '1970-01-01', 'seed', 'initial default'),
  ('risk_settings', 1, '{"driftToleranceBps": 50, "quoteTtlSeconds": 60, "depositGraceSeconds": 1800, "fundingStaleSeconds": 120, "slowNoticeSeconds": 120, "minCashoutUsd": "1.00"}', '1970-01-01', 'seed', 'initial default'),
  ('feature_flags', 1, '{"payoutsPaused": false, "offrampFromAccount": false}', '1970-01-01', 'seed', 'initial default');
