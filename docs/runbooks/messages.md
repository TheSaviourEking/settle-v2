# Runbook: emails, SMS and link previews

What Settle sends, how to turn real sending on, and how to check it arrives. The decisions behind it are in
[ADR 0016](../adr/0016-messages-and-previews.md). Secret values are typed into the env files on the box by the founder;
they are never pasted into a chat, a ticket or this repository.

## 1. What is sent

- **Email**: codes, welcome, security notices, money in, money out, payment requests, cash-outs, limits, verification
  results, and invites to the admin console.
- **SMS**: codes and security notices only. An SMS never carries an amount, a name or any text a person typed.
- There is no marketing email, and nobody without an account is emailed about a request.

A person who signed up by phone and has no email gets no message about a payment; they see it in the app.

The words live in `packages/contracts/src/notifications/templates.ts`. To look at every email without sending one:

```sh
pnpm turbo build --filter=@settle/contracts
node scripts/email-preview.mjs /tmp/settle-emails    # one light and one dark page per email
```

## 2. DNS for the sender

Three records decide whether a mailbox trusts our email. All are set in Cloudflare, DNS only (no proxy). **Copy each
record's name and value from the provider's own dashboard**; do not take them from this page.

| Record | What it proves | Read from public DNS on 2026-12-22 |
|---|---|---|
| Bounce address (SPF) | the provider may send for us | `bounce-zem.settleme.cash` is a CNAME to `cluster89.zeptomail.com` |
| DKIM | the email was signed for `settleme.cash` and not altered | not confirmed for ZeptoMail or Brevo: check each dashboard |
| DMARC | what a mailbox does with email that fails both | `p=none`: report only |

- `settleme.cash` itself has an SPF record for Cloudflare, which receives our mail. Keep **one** SPF record per name: a
  second one makes both invalid. If a provider asks for an `include:` on the main domain, add it to that record.
- The fallback sender needs its own DKIM too. Without it, email looks fine until the day the main sender is down.

```sh
dig +short TXT settleme.cash
dig +short TXT _dmarc.settleme.cash
dig +short CNAME bounce-zem.settleme.cash
dig +short TXT <selector>._domainkey.settleme.cash     # the selector is in the provider's dashboard
```

**Tightening DMARC.** Stay on `p=none` until the reports have shown two full weeks in which every sender we use passes,
the fallback included. Then `p=quarantine; pct=25`, a week later `p=quarantine`, and later `p=reject`. If real email
starts failing, go back one step. Tightening early sends our own sign-in codes to spam.

## 3. Turn real email on

In `env/{environment}.env`, and the email lines again in `env/{environment}.admin.env` (the console sends invites):

| Name | Value |
|---|---|
| `EMAIL_PROVIDER` | `zeptomail` |
| `EMAIL_FALLBACK` | `brevo`, or `none` until Brevo is ready. It must differ from `EMAIL_PROVIDER`. |
| `ZEPTOMAIL_TOKEN` | the send token (founder) |
| `ZEPTOMAIL_FROM_EMAIL` | `hello@settleme.cash` |
| `ZEPTOMAIL_HOST` | only for an EU account: `api.zeptomail.eu` |
| `BREVO_API_KEY` | needed when Brevo is the fallback (founder) |
| `BREVO_FROM_EMAIL` | `hello@settleme.cash`, needed with `BREVO_API_KEY` for email |
| `SMS_PROVIDER` | `brevo` to send SMS (it needs `BREVO_API_KEY`). `none` sends nothing, so a phone sign-up gets no code. |
| `BREVO_SMS_SENDER` | the sender name, `Settle` if empty. Ask Brevo whether Nigeria needs it registered first. |

A missing key stops the api, worker or admin-api at start and the log names it. Production refuses `fake` and `none` for
both `EMAIL_PROVIDER` and `SMS_PROVIDER`.

**Staging** keeps `PROVIDERS=fake` (no real money) and can still send real email: `EMAIL_PROVIDER` is separate. While
test routes are on (`ENABLE_TEST_ROUTES=true`), the smoke test's `@smoke.settle.test` addresses go to the fake store and
never to a provider. Every other address on staging
then gets real email, so use only inboxes you own.

The new values take effect when the containers are recreated: deploy again ([deploy.md](deploy.md)). A plain
`docker compose restart` keeps the old ones.

## 4. Check it in real inboxes

After turning email on, and after any change to the email layout. Use your own Gmail, Outlook and iPhone Mail, and
include **Outlook for Windows**, which draws email differently from the others.

1. Sign up with each inbox. The code arrives within a minute, in the inbox and not in spam.
2. In Gmail, open the message's menu, then **Show original**: SPF, DKIM and DMARC all say `PASS`.
3. Trigger the emails you can: welcome, a payment received, a payment sent, a cash-out, a new withdrawal address.
4. For each one, in light and in dark mode, check that:
   - the Mark shows once, not twice and not as a broken picture;
   - amounts and names fit a phone's width without scrolling sideways;
   - the links open **this environment's** address (staging's email never links to `settleme.cash`).
5. Turn pictures off and open one again: it still says who, how much and what to do.

With SMS on, sign up once with a real phone. The code should be offered above the keyboard on the app's sign-in page. That
relies on the message's last line naming the app's address, so it can't be tested on another host.

## 5. Check link previews

Paste a profile link, a payment link and a receipt link into WhatsApp, iMessage and Telegram. Each shows a picture with
the right name. Then open Share in the app on a real phone and send the picture through the phone's own share sheet.

- Chat apps keep an old preview for days. To see a new one, add `?x=1` to the link.
- Emoji and separately typed tone marks (as in some Yoruba names) are left off the **picture**. The preview's text keeps
  them.
- Pictures are drawn on our server, at most 2 at a time in each `web` process with 20 waiting; after that it answers
  `503` with `Retry-After`. There is **no per-visitor limit** on `/og/*` and `/m/*`: the Caddy image we run has no rate
  limiter. If one visitor keeps those pages busy, block their address in Caddy and plan a limiter. The server's own
  firewall (`ufw`) does **not** stop them, because Docker publishes Caddy's ports around it. Block them with these
  lines, with their address:

  ```
  @blocked remote_ip 203.0.113.7
  handle @blocked {
  	abort
  }
  ```

  Caddy reads the **production checkout's** file, `/srv/settle/production/repo/deploy/Caddyfile`, for both
  environments. To block at once:

  1. Add the lines there, as the first ones inside the `(site)` block.
  2. Check it loads: run the `caddy adapt` command in [deploy.md](deploy.md), "After every Caddy change", from
     `/srv/settle/production/repo`. It must exit 0.
  3. Recreate Caddy as in [server.md](server.md), step 8:
     `cd /srv/settle/production/repo/deploy/caddy && docker compose --env-file ../.env up -d --force-recreate`.
  4. **Before the next deploy**, either get the same change into `main` or take the lines out of the file again (and
     recreate Caddy). A hand edit left there makes a deploy that also changes that file fail at checkout.

  **On the Dallas box** (until January) Caddy is V1's and so is the file: `/srv/settle/app/deploy/Caddyfile`. Add the
  lines inside each Settle block, then back up, validate and reload as [admin.md](admin.md), section 2 describes.

## 6. After the first deploy of this release

The api and worker are replaced at slightly different moments. A message queued by the new api and picked up by the old
worker can fail for good. Once the deploy is done, look for any:

```sh
# on the box, in deploy/, as the deploy user; set env to staging or production
env=staging
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  select topic, count(*), max(created_at) from outbox
  where status = '"'"'dead'"'"' and topic like '"'"'notify.%'"'"' group by topic"'
```

No rows is the expected answer. If there are some, nobody lost money: a notice was not sent. Tell the developer the topic
and count before changing anything; sending again days late can confuse people more than the gap did.

**The new sign-in email is the exception: send it again.** It is queued as `notify.security` with the template
`new_sign_in`, an old worker does not know it, and it warns someone that another person may be in their account. Its link
still works. Once the new worker is running, find them:

```sh
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  select id, attempts, created_at, last_error from outbox
  where status = '"'"'dead'"'"' and topic = '"'"'notify.security'"'"' and payload ->> '"'"'template'"'"' = '"'"'new_sign_in'"'"'
  order by created_at"'
```

and queue them again (nothing else is touched; there is no tool for this, so it is one statement):

```sh
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  update outbox set status = '"'"'pending'"'"', attempts = 0, available_at = now(), last_error = null, leased_until = null, leased_by = null
  where status = '"'"'dead'"'"' and topic = '"'"'notify.security'"'"' and payload ->> '"'"'template'"'"' = '"'"'new_sign_in'"'"'"'
```

It answers `UPDATE` with the number of rows. Run the first statement again a few minutes later; it should list none.

## 7. When email stops arriving

1. Look at the api's and worker's logs for the last failed send. An error about a key or a sender means a value in the
   env file or an account the provider paused.
2. Look at the provider's dashboard for bounces, blocks or an empty balance.
3. If the main sender is down and the fallback is not set, set `EMAIL_FALLBACK` (section 3) and deploy.
4. Sign-in codes go by email for most people, so they can't sign in while it is down. Say so on whatever channel you use for support.
