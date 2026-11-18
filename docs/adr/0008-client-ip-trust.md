# ADR 0008: where the client IP comes from

Status: accepted for Phase 1.

The API's per-IP limits (sign-in codes, intents, public reads, receipts) key on the client address. With `TRUST_PROXY=true` it uses the **right-most** `x-forwarded-for` entry. Earlier entries are client-supplied and ignored.

Deployment rules:

1. Exactly one trusted edge (CDN or load balancer) sits in front of everything. It must append the real peer address to `x-forwarded-for`, or overwrite the header. It must not pass a client-supplied value through as the last entry.
2. Next.js and the API must never be reachable except through that edge. A direct connection can set any `x-forwarded-for` and pick its own rate-limit bucket.
3. The web server forwards the visitor's `x-forwarded-for` (or `x-real-ip`) unchanged on its own server-side API calls. It appends nothing, so the edge's entry stays last.
4. With `TRUST_PROXY=true` and no header the API answers 400. That cannot happen behind the edge.

Checked on Next 15.5.29, `next dev` and `next start`: the `/api/v1/*` rewrite passes `x-forwarded-for` through exactly as received. It does not append the peer address, and it does not add the header when it is absent.

## Deployment: Caddy

Caddy is the single edge (rule 1). Browser and mobile both reach `https://{host}/api/v1/*`; Caddy strips `/api` and proxies to the api.

- **Caddy replaces the client's `x-forwarded-for` by default.** Caddy's `reverse_proxy` docs say that by default the proxy ignores incoming values of the forwarded headers, to prevent spoofing, and only honours them from sources listed in `trusted_proxies`. The docs do not say outright whether the header is then replaced or appended to. Either way (replace or append) the right-most entry is Caddy's own, so the right-most rule in this ADR holds.
- **`trusted_proxies` must never be set** (globally in `servers`, or on `reverse_proxy`). It makes Caddy pass a client-supplied value through, which breaks rule 1.
- **Only Caddy publishes ports.** The api and Next.js listen on the private network only; no `ports:` mapping on either (rule 2).
- **`TRUST_PROXY=true` is enforced** by env validation when `SETTLE_ENV` is `staging` or `production`.
- **After every Caddy change, run the staging check.** Call `GET /v1/_debug/ip` on staging (header `x-settle-test-key`, test routes enabled) with a forged `x-forwarded-for: 6.6.6.6` and confirm `bucket` is your real address, not `6.6.6.6`. The route is absent in production.
