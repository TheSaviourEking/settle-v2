# ADR 0001: Modular monolith with ports and adapters

Status: accepted (Phase 1, as built).

## Context
Settle moves money through providers that will change (OnSwitch today, own wallet layer and other rails later). V1 let provider calls and SQL leak into business rules, which made it hard to test and hard to swap. We need one deployable backend, small enough for a small team, with provider and storage details kept out of the rules.

## Decision
One TypeScript pnpm + Turborepo monorepo. Dependencies point one way:

`contracts <- domain <- application <- {persistence, adapter-*, fakes} <- apps/*`

- `packages/contracts`: zod schemas, API types, error codes, `Outcome<T>`. No dependencies.
- `packages/domain`: pure rules (ledger entries, serials, usernames, confirmations).
- `packages/ports`: interfaces only (`WalletProvider`, `BankDirectory`, `ChainObserver`, `KeyVault`, `Notifier`, repositories, clock, ids). It may import only `contracts`.
- `packages/application`: use cases (identity, links, deposits, receipts, wallets), written against ports.
- `packages/persistence`, `packages/adapter-onswitch`, `packages/adapter-evm`, `packages/fakes`: implementations of the ports.
- `apps/api` (Hono), `apps/worker`, `apps/web` (Next.js): composition roots.

**Provider names** (`onswitch`). Only `packages/adapter-onswitch` and the `compose.ts` composition roots import the adapter. The name may also appear in env key names (config, such as `ONSWITCH_API_KEY`) and in the inbound webhook route path (`/v1/hooks/onswitch`), because a provider needs a stable callback URL that does not change when the code behind it does. It may not appear in UI copy or in domain or application code. `tools/providerNames.test.ts` checks that it never appears under `packages/domain`, `packages/application` or `apps/web`.

The rule is enforced by dependency-cruiser (`.dependency-cruiser.cjs`, `pnpm depcruise`, run in CI): `domain-is-pure`, `application-no-infra`, `contracts-standalone`, `ports-only-contracts`, `infra-never-imports-apps` (persistence, adapters and fakes never import an app), `no-provider-names-outside-adapter`, `no-circular`. `tools/depcruise.test.ts` proves each rule fires on a fixture. Fakes implement every port, so local development and the end-to-end test (`apps/web/e2e/slice.spec.ts`) need no provider keys.

## Consequences
- Use cases and domain rules test without a database or network.
- Replacing a provider is a new adapter and a one-line change in a composition root.
- Cost: more packages and interfaces than a single app would need; every new capability needs a port before it needs an adapter.
- The api and worker are separate processes from the same packages, so they share rules but scale and fail independently.
