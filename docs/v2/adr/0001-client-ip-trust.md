# ADR 0001 (stub): where the client IP comes from

Status: accepted for Phase 1.

The API's per-IP limits (sign-in codes, intents, public reads, receipts) key on the client address. With `TRUST_PROXY=true` it uses the **right-most** `x-forwarded-for` entry. Earlier entries are client-supplied and ignored.

Deployment rules:

1. Exactly one trusted edge (CDN or load balancer) sits in front of everything. It must append the real peer address to `x-forwarded-for`, or overwrite the header. It must not pass a client-supplied value through as the last entry.
2. Next.js and the API must never be reachable except through that edge. A direct connection can set any `x-forwarded-for` and pick its own rate-limit bucket.
3. The web server forwards the visitor's `x-forwarded-for` (or `x-real-ip`) unchanged on its own server-side API calls. It appends nothing, so the edge's entry stays last.
4. With `TRUST_PROXY=true` and no header the API answers 400. That cannot happen behind the edge.

Checked on Next 15.5.29, `next dev` and `next start`: the `/api/v1/*` rewrite passes `x-forwarded-for` through exactly as received. It does not append the peer address, and it does not add the header when it is absent.
