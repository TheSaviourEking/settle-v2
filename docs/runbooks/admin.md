# Runbook: the admin console

Design and the reasons behind each rule: ADR 0014. The console is `https://{admin host}/admin`: `admin.settleme.cash`
for production and `v2-staging-admin.settleme.cash` for staging. It is served by `admin-api` (its own container,
database login and env file) and by the web app on that host only; the site and app hosts answer 404 for `/admin`.
Reconciliation and adjustments: [reconciliation.md](reconciliation.md). Compliance cases: [compliance.md](compliance.md).

## 1. Founder actions (outside accounts, once per environment)

1. **DNS.** A records (AAAA if the box has IPv6), TTL 300, DNS only (no proxy: Caddy gets the certificate), **before
   the Caddy reload** that adds the host, because Caddy asks Let's Encrypt on the first request:
   - `admin.settleme.cash` → the production box;
   - `v2-staging-admin.settleme.cash` → the staging box (until January, the Dallas V1 box).

   The passkeys' RP id is the host itself. Staging passkeys are bound to `v2-staging-admin.settleme.cash`, and the
   January move keeps that name, so they survive it. Changing the host later invalidates every passkey: each admin
   must be invited again.
2. **Caddy.** On V2's own box, the admin blocks are already in `deploy/Caddyfile`; set `PROD_ADMIN_HOST` and
   `STAGING_ADMIN_HOST` in `deploy/.env` and recreate Caddy ([server.md](server.md), step 8). **Until January, staging
   runs on the Dallas V1 box behind V1's Caddy**: add the blocks by hand (section 2).
3. **The Sentry alert rule** (D25), by hand in Sentry; the build has no Sentry access. The code only forwards the
   events in `ALERT_EVENTS` (`recon.case_opened`, `recon.case_escalated`, `recon.run_degraded`,
   `compliance.case_opened`, `kyc.bvn_not_found_spike`, `admin.passkey_counter_regressed` and the others in
   `packages/observability/src/alerting.ts`) as Sentry issues tagged `alert:true`. In each Sentry project the api,
   worker and admin-api report to (their `SENTRY_DSN`):
   - Alerts → Create alert → Issues. **When:** a new issue is created. **If:** the event's tag `alert` equals `true`.
     **Then:** send an email to the founder's address. Name it "Settle alert". Save.
   - Keep Sentry's default "new issue" email rule on as well: the alerts that arrive as exceptions (the six review
     alerts with a `reporter.capture`, such as `payout.needs_review`, and `outbox.on_dead`) are not tagged
     `alert:true`.
   - Test it: on staging, a `recon.case_opened` from a real case, or any event in the list, must reach the email.
4. **The first Owner** (section 3), then a second admin, so that one person is never the only way in.

## 2. Dallas: the admin host behind V1's Caddy (until January)

V2 staging runs on the Dallas V1 box, behind V1's running Caddy (container `settle-caddy-1`, joined to the
`settle-staging` network, Caddyfile at `/srv/settle/app/deploy/Caddyfile`). V2's own Caddy never runs there.
`deploy/Caddyfile`'s staging admin block goes live only when V2 moves to its own box and Caddy.

Never run anything against the server from a script or from Claude: these are the founder's hand steps.

1. Create the DNS record for `v2-staging-admin.settleme.cash` first (section 1).
2. Back up V1's Caddyfile: `cp /srv/settle/app/deploy/Caddyfile /srv/settle/Caddyfile.before-v2-staging-admin.$(date +%s)`.
3. In the existing `v2-staging.settleme.cash` block, add these two blocks **before** its other `handle` blocks:

   ```caddyfile
   	handle /admin* {
   		respond 404
   	}
   	handle /api/admin/* {
   		respond 404
   	}
   ```

4. Append the admin host's block (upstreams are V2 staging's network aliases). Its first lines are what V2's own
   `(site)` snippet in `deploy/Caddyfile` sets on every host, written out because V1's Caddyfile has no such snippet:
   compression, HSTS, the security headers, no `Server` header, and the 1 MB body cap (the admin api takes no
   uploads, so the snippet's 16 MB document paths are left out). Add no `trusted_proxies`: as in V2's Caddyfile,
   nothing sits in front of Caddy, so it overwrites a client's `X-Forwarded-For` with the real peer address, which
   admin-api's rate limits rely on. Also check V1's global options block (the `{ … }` at the top of its Caddyfile)
   sets no `trusted_proxies` (inside a `servers` option): if it does, Caddy keeps a client's own `X-Forwarded-For` and every
   per-IP rate limit can be dodged. Stop and ask before changing it (V1's hosts use it too).

   ```caddyfile
   v2-staging-admin.settleme.cash {
   	encode zstd gzip
   	header Strict-Transport-Security "max-age=31536000; includeSubDomains"
   	header {
   		X-Content-Type-Options "nosniff"
   		Referrer-Policy "strict-origin-when-cross-origin"
   		Content-Security-Policy "frame-ancestors 'none'"
   		-Server
   	}
   	request_body {
   		max_size 1MB
   	}
   	handle_path /api/admin/* {
   		reverse_proxy admin-api-staging:4001
   	}
   	@console path /admin* /_next/*
   	handle @console {
   		reverse_proxy web-staging:3000
   	}
   	handle {
   		redir * /admin
   	}
   }
   ```

   Keep `redir * /admin` exactly: `redir /admin` alone is read as a path matcher with no target, and Caddy refuses
   the whole file. If `deploy/Caddyfile`'s `(site)` snippet changes, change this block to match.
   Check afterwards that `curl -sI https://v2-staging-admin.settleme.cash/admin/signin` shows
   `strict-transport-security`, `x-content-type-options: nosniff` and `content-security-policy: frame-ancestors 'none'`,
   and no `server` header.
5. Edit the file in place (append or edit with an editor that writes in place): the Caddyfile is a single-file bind
   mount, which does not follow a replaced file. Then validate and reload:

   ```sh
   docker exec settle-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   docker exec settle-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
   ```

   (Use the path V1's compose mounts the Caddyfile at, if it is not `/etc/caddy/Caddyfile`.) A validation failure
   changes nothing: fix the file or restore the backup.
6. Check: `curl -sI https://v2-staging.settleme.cash/admin` answers 404; `curl -sI https://v2-staging-admin.settleme.cash/`
   answers a redirect to `/admin`; `https://v2-staging-admin.settleme.cash/admin` shows the sign-in page.

V1's next rsync deploy rewrites its Caddyfile and would drop these blocks; that deploy goes to Ohio, so on Dallas it
does not arise. If V1 is redeployed on Dallas, repeat this section.

## 3. The first Owner

The first admin has no one to invite them, so the ops CLI invites them over the owner connection (D29). It needs the
owner `DATABASE_URL` and `ADMIN_ORIGIN` (`https://{admin host}`, as in `env/{env}.admin.env`):

```sh
pnpm ops:admin:invite <email> --name <name> --role owner --note "first owner" --yes
# admin <id> invited as owner
# join link (48 hours, once): https://v2-staging-admin.settleme.cash/admin/join#t=<token>
```

- The link is a credential. Open it yourself, at once, in the browser that holds your passkey; never paste it into a
  ticket or chat. The token sits in the `#t=` fragment, which the browser never sends to a server, so no access log
  keeps it; the join page removes it from the address bar.
- Join with a passkey (the device's own, or a security key). Then add a second passkey (**Passkeys**) and invite a
  second admin (**Team**), so a lost device is not a lockout.
- The CLI refuses to re-invite an **active** admin ("Disable them first").

## 4. Roles

| Permission | Owner | Operations | Support | Read-only |
|---|---|---|---|---|
| See users, money movements and reconciliation; read the audit log; manage your own passkeys | yes | yes | yes | yes |
| Add notes; unlock code lockouts; send wallet provisioning again; escalate discrepancies; reveal personal data | yes | yes | yes | |
| Freeze and unfreeze users; resolve discrepancies; propose and approve adjustments; decide compliance cases; change fees, limits and flags; use kill switches | yes | yes | | |
| Invite admins and change roles; confirm contacts; approve adjustments of $100.00 or more; change `adjustmentOwnerAboveUsd` and `adjustmentMaxUsd` | yes | | | |

The api enforces these (`ADMIN_PERMISSIONS`); the console only hides what a role cannot use. Every write except a
note and an escalation asks for a passkey check if the last one is over 5 minutes old, and every write asks for a
reason (no ID, account or phone number, no date, no email: name things by id). The last active Owner cannot be
demoted or disabled.

## 5. Invites

- **Team › Invite an admin** (Owner): email, name, role, reason. admin-api emails the join link directly (48 hours,
  once; only the newest link for an admin works).
- **The email did not go out** ("Invite not sent"): the console shows you the one-time join link **once**. Copy it and
  pass it to the person over a channel you trust, or invite them again (which retires the old link). The link is
  not shown again and is never stored.
- On staging with `EMAIL_PROVIDER=fake` the send always fails, so the link is always shown: that is expected.

## 6. A lost passkey, a disabled admin, the last Owner lost

- **Lost one passkey, still holds another:** sign in with the other, then **Passkeys** › revoke the lost one.
- **Lost every passkey:** an Owner disables them (**Team** › Disable admin, which ends their sessions and revokes their
  passkeys), then invites the same email again; they join with a new passkey. A disabled admin is always brought back
  this way: invite them again.
- **The sole Owner is locked out** (every Owner passkey lost): there is no break-glass reset, by design (it would be a
  takeover path). On the server, with the owner `DATABASE_URL`, invite a **new** email as Owner:

  ```sh
  pnpm ops:admin:invite <new email> --name <name> --role owner --note "owner passkeys lost, new owner" --yes
  ```

  Re-inviting the old Owner's email is refused while that account is active. The new Owner joins, then disables the
  old account (**Team**); after that the old email can be invited again if wanted.
- A sign-in refused with `admin.passkey_counter_regressed` (an alert) means the passkey's counter went backwards: a
  cloned key is possible. Disable the admin, then invite them again after talking to them.

## 7. What a reveal is for

Contacts and bank accounts are masked everywhere; BVN and NIN never appear at all. **Reveal** (Support and up,
passkey check, reason) shows one email, phone or bank account number in full, for a task that needs the whole value:
reading it back to the owner on a call, or matching a bank transfer. It is audited before the value leaves the
server, and capped at 20 an hour per admin. Never copy a revealed value into a note, a ticket or chat.

## 8. Rotating `DATABASE_ADMIN_PASSWORD`

The admin login's password lives in two places that must match: `DATABASE_ADMIN_PASSWORD` in
`env/{env}.owner.env` (the migrator sets the login's password from it) and the password inside `DATABASE_ADMIN_URL`
in `env/{env}.admin.env`. It must be at least 24 characters, differ from `DATABASE_APP_PASSWORD`, and need no URL
escaping (`openssl rand -hex 24`).

1. Generate the new value; put it in both files (mode 600) and in the password manager.
2. Deploy (`scripts/deploy.sh {env}`): the migrator sets the new password, then `up -d` recreates admin-api with the
   new URL. Between the two, admin-api's open connections keep working and new ones fail for a few seconds.
3. Check the console signs in and `docker compose ... logs --tail 50 admin-api` shows no authentication errors.

Rotate it when anyone who could read `env/{env}.admin.env` leaves, and after any suspicion that admin-api leaked.

## 9. Config and flags from the console

- **Fees & limits** and **Flags** write a new config version, effective now or at a set time. `pnpm config:set
  --effective-from` accepts a time from 60 s in the past up to 90 days ahead, as the console does.
- **Each kind has at most one pending scheduled change**: while one is scheduled, any other change to that kind is
  refused ("A change is already scheduled for …"). Cancel the scheduled one first (**Cancel scheduled change** in the
  console), then make yours.
- A change to limits or risk settings is refused when it would break the other kind's current or scheduled value
  (for example, a limit below the minimum cash-out).
- **Kill switches** (`payoutsPaused`, `sendsPaused`) are changed in the console only through the kill switch control:
  a reason and a passkey check, no typed confirmation, effective at once. If a flag change was scheduled, setting a
  kill switch cancels it and the console says "A scheduled flag change was cancelled; set it again".

## 10. The audit log

**Audit** lists every admin write and CLI command, with who, what changed and why. Each admin row carries a
`request_id` that admin-api makes for that request. It is deliberately not the access log's request id (which a client
may supply), so to tie an audit row to log lines, search the logs by the admin's id and the time.
