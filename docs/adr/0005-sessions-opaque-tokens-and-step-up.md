# ADR 0005: Sessions: opaque tokens and step-up

Status: accepted for sessions (Phase 1, as built). Step-up is decided but not built until cash-out and send.

## Context
V1 trusted an unsigned `userId` cookie and exposed unauthenticated server actions. Identity must be proven on the server for every request, and sensitive actions need a fresh proof.

## Decision
- A session is a 32-byte random token, base64url. Only its SHA-256 is stored (`packages/application/src/identity/sessions.ts`, `packages/persistence/src/repos/identityRepo.ts`). Absolute expiry is 30 days. A session can be revoked.
- Web uses cookie `settle_session`: `HttpOnly; Secure; SameSite=Lax; Path=/`. Mobile sends `Authorization: Bearer <token>`. The Next middleware only redirects; the API decides (`apps/api/src/middleware/session.ts`).
- Sign-up uses a signup ticket issued after the code is verified; it expires after 30 minutes (`TICKET_TTL_MS` in `identity/codes.ts`) and is single use.
- No route accepts a user id from the client; the session resolves the user.
- Sign-in codes (`identity/codes.ts`): 6 digits, stored as HMAC-SHA256(`CODE_PEPPER`, code), 10-minute expiry, 5 attempts, single use, at most 3 per contact per 15 minutes and 10 requests per IP per hour. The client IP comes from ADR 0008.
- Public pages read a public projection: display name, username, verified-bank flag, member-since month, Mark seed.
- Step-up (decided, deferred): cash-out, send, bank change and contact change will require a fresh code or passkey. Recovery and admin passkeys are also later.

## Consequences
- A stolen database read yields no usable tokens or codes.
- Every request costs one indexed lookup; acceptable and simple to revoke.
- Cost: Safari does not accept `Secure` cookies on `http://localhost`; develop in Chrome or Firefox, or over https.
