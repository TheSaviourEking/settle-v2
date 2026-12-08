-- Phase 5, Task 7c: wallet screening from our own copy of the published sanctions list (D2, R7, R8).
-- Runs as the owner. Written to be safe to run again (its test replays it on a migrated database).

-- ---- the list --------------------------------------------------------------------------------------
-- One row per listed address, in its stored form: a 40-hex-digit EVM address (with or without 0x) is `0x` plus
-- lowercase, any other 0x string is lowercase, and everything else (Tron, Solana, Bitcoin...) is kept exactly as
-- listed (R8). Every row is replaced together by the worker's hourly refresh.
CREATE TABLE IF NOT EXISTS sanctioned_addresses (
  address  text PRIMARY KEY CHECK (
    address <> ''
    AND (address !~ '^0[xX]' OR address = lower(address))
    AND (address !~* '^(0x)?[0-9a-f]{40}$' OR address ~ '^0x[0-9a-f]{40}$')
  ),
  symbols  text[] NOT NULL CHECK (cardinality(symbols) > 0),
  sdn_uids integer[] NOT NULL
);

-- The one state row: which published version is stored, how big it is, and when it was loaded and last confirmed
-- against the source. Both times are only ever written from the database's now(), never from a parameter (R7).
-- `evm_count` counts the stored addresses in the `evm` family, for the per-family guard (R8). The 1,000-address
-- floor lives in risk_settings, not here, so a real delisting below it is recovered with `config:set`.
CREATE TABLE IF NOT EXISTS sanctions_list_state (
  id            smallint PRIMARY KEY CHECK (id = 1),
  last_modified text,
  digest        text,
  publish_date  text,
  address_count integer NOT NULL CHECK (address_count >= 1),
  evm_count     integer NOT NULL CHECK (evm_count >= 0 AND evm_count <= address_count),
  loaded_at     timestamptz NOT NULL,
  checked_at    timestamptz NOT NULL CHECK (checked_at >= loaded_at)
);

REVOKE ALL ON sanctioned_addresses, sanctions_list_state FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON sanctioned_addresses TO settle_app;
GRANT SELECT, INSERT ON sanctions_list_state TO settle_app;
GRANT UPDATE (last_modified, digest, publish_date, address_count, evm_count, loaded_at, checked_at) ON sanctions_list_state TO settle_app;

-- ---- config ----------------------------------------------------------------------------------------
-- config_versions is insert-only, so risk_settings gets a NEW version: a copy of the latest one plus the new keys.
-- The new keys go first, so a value the owner already set for one of them survives as well.
INSERT INTO config_versions (kind, version, value, effective_from, actor, reason)
SELECT 'risk_settings', c.version + 1,
       '{"sanctionsMinAddresses": 1000, "sanctionsMaxDropPct": 20}'::jsonb || c.value,
       greatest(now(), c.effective_from), 'migration', 'sanctions list guards'
FROM config_versions c
WHERE c.kind = 'risk_settings'
  AND c.version = (SELECT max(version) FROM config_versions WHERE kind = 'risk_settings');
