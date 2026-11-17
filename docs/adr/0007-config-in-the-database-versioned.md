# ADR 0007: Config in the database, versioned

Status: accepted. Phase 1 builds only process configuration; the config tables arrive with fees and limits.

## Context
Fees, limits, flags and risk settings change without a deploy, must be auditable, and a transaction must remember which values it used. Secrets and wiring do not belong in that store.

## Decision
- Two kinds of configuration, kept apart:
  - **Process config** (secrets, URLs, ports, provider selection): environment variables, validated once at start by `loadEnv` in `packages/config/src/env.ts` (zod; it requires `NODE_ENV` and refuses unsafe combinations such as test routes in production). Phase 1 uses only this.
  - **Business config**: versioned, effective-dated tables with audit logs: `fee_schedules`, `limit_tiers`, `feature_flags`, `risk_settings`. The shapes live in `packages/contracts`. A quote or transaction stores the version it used. Clients receive resolved values from the API. These tables are deferred to the phase that needs them (spec section 10).
- Changes to business config are rows, never edits of old rows, and each carries who and when.

## Consequences
- Ops can change a limit or pause a rail without a release, with a history.
- Tests pin a version, so a rule change never silently rewrites old results.
- Cost: reads need version resolution, and the admin surface needs roles and an audit log before these tables go live.
