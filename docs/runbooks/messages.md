# Runbook: emails, SMS and link previews

What Settle sends, how to turn real sending on, and how to check it arrives. The decisions behind it are in
[ADR 0016](../adr/0016-messages-and-previews.md). Secret values are typed into the env files on the box by the founder;
they are never pasted into a chat, a ticket or this repository.

## 1. What is sent

- **Email**: codes, welcome, security notices, money in, money out, payment requests, cash-outs, limits, verification
  results, invites to the admin console, and the monthly statement (section 8).
- **SMS**: codes and security notices only. An SMS never carries an amount, a name or any text a person typed.
- **Browser push**: money, requests, new sign-ins, a limit coming close and an unfrozen account, on each device where the
  person turned it on (section 9).
- There is no marketing email, and nobody without an account is emailed about a request.

A person who signed up by phone and has no email is told about a payment only by push, on a device where they turned it
on. Without that they see it in the app.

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

**Two security notices are the exception: send them again.** Both are queued as `notify.security`, with templates an old
worker does not know. `new_sign_in` warns someone that another person may be in their account, and its link still works.
`account_unfrozen` tells someone that money can leave their account again; the worker checks that it still can before
sending. Once the new worker is running, find the ones that were due in the last day (older ones are not news any more):

```sh
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  select id, payload ->> '"'"'template'"'"' as template, attempts, available_at, last_error from outbox
  where status = '"'"'dead'"'"' and topic = '"'"'notify.security'"'"' and payload ->> '"'"'template'"'"' in ('"'"'new_sign_in'"'"', '"'"'account_unfrozen'"'"')
    and available_at > now() - interval '"'"'1 day'"'"'
  order by created_at"'
```

and queue them again (nothing else is touched; there is no tool for this, so it is one statement):

```sh
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  update outbox set status = '"'"'pending'"'"', attempts = 0, available_at = now(), last_error = null, leased_until = null, leased_by = null
  where status = '"'"'dead'"'"' and topic = '"'"'notify.security'"'"' and payload ->> '"'"'template'"'"' in ('"'"'new_sign_in'"'"', '"'"'account_unfrozen'"'"')
    and available_at > now() - interval '"'"'1 day'"'"'"'
```

It answers `UPDATE` with the number of rows. Run the first statement again a few minutes later; it should list none.

## 7. When email stops arriving

1. Look at the api's and worker's logs for the last failed send. An error about a key or a sender means a value in the
   env file or an account the provider paused.
2. Look at the provider's dashboard for bounces, blocks or an empty balance.
3. If the main sender is down and the fallback is not set, set `EMAIL_FALLBACK` (section 3) and deploy.
4. Sign-in codes go by email for most people, so they can't sign in while it is down. Say so on whatever channel you use for support.

## 8. The monthly statement

Each person has a page for every month since their account began, `{app}/statements/2026-10`: what came in, what went
out, and the balance at each end. Months run on Lagos time and every figure comes from the ledger. The page always
works, whatever the settings; printing it (or saving it as a PDF from the print window) gives black on white. The month
we are in has no statement yet.

**The email.** From 08:00 Lagos on the 1st to the end of the 7th, the worker queues one `notify.statement` notice for each person who had
money move in the month just ended, has an email address and has the statement switch on. The notice holds the person's
id and the month, nothing else; the figures are read when it is sent. Someone who turns the switch off before then gets
nothing. With "Hide amounts" on, the email says only that the statement is ready. There is no SMS.

The email has the month's movements, never an opening or closing balance, and no "Balance brought over" row: the page
has those. No email goes out for a month with nothing to tell: dust only (even where rounding shows a cent), a cash-out
sent and refunded inside it, or only a balance brought over.

- At most 200 are queued a minute, across all workers, and they are sent on their own lane so sign-in codes and money
  notices don't wait behind them. 10,000 people take about 50 minutes to queue.
- One notice per person per month: its key is `statement:{user}:{month}`. Restarting or running two workers can't
  send a second one.
- A worker that was down on the 1st catches up when it returns, up to the end of the 7th. From the 8th nothing for
  that month is queued or sent, and a notice still waiting is completed unsent (`outbox.notify_skipped`, `too_late`).
- When a month is finished the worker records `statements.done:{month}`. Someone who switches the email on, or adds an
  email address, after that gets it from the next month.
- A send that definitely failed (a refused key, a rate limit, no connection to the provider, at both senders) is tried
  again after 5 minutes, 30 minutes, 2, 4 and 8 hours, never at a time past the window. One whose outcome is unknown (no
  answer, or the worker's 30 seconds ran out once sending had started) is not sent again, so a person may miss the email;
  it is logged as `outbox.notify_unknown`, and their page has the statement.
- A statement that can't be built (the rows don't reach the ledger) or turned into an email (`render`) alerts as `statement.build_failed`, with the
  person's id, the month and the kind of fault, and is dead-lettered at once. Tell the developer; the page for that
  month fails too until it is fixed. Any other error while building one (the database, say, or
  running out of time) is retried on the same times first, and raises the same alert, once, when the tries run out.

**A label in a finished month can change.** Money back that reaches us before its cash-out is in the books as sent
shows as "Cash-out returned"; "From a later month" is added when that cash-out was made before the month and is booked
after it. A payment first taken as money paid to the person can later be matched to their cash-out. The balances never
move, and the label changes no total. Matching a
payment to a cash-out that left in the same month takes it out of both money in and money out.

To see how far a month has got (`dead` means it was given up on):

```sh
# on the box, in deploy/, as the deploy user; set env to staging or production
env=staging
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  select payload ->> '"'"'month'"'"' as month, status, count(*) from outbox
  where topic = '"'"'notify.statement'"'"' group by 1, 2 order by 1, 2"'
```

**Before each 1st, check both sending accounts' limits.** Statements go out from the same accounts as sign-in codes. In
the main sender's dashboard and in the fallback's, compare what is left of the plan (per hour, per day and per month, and
the paid balance) with the number of people the month will reach plus a normal day's codes and notices. If either account
is short, raise its limit before the 1st: once it is reached, codes are refused too and people can't sign in.

**After a rollback.** A worker from before statements doesn't know them, so any it picks up is dead at once
(`unknown topic notify.statement`). Once the newer release is running again, and only from the 1st to the 7th, queue
those again. Nothing was sent for them, so nobody gets two:

```sh
docker compose -f compose.yml -f compose.$env.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
  update outbox set status = '"'"'pending'"'"', attempts = 0, available_at = now(), last_error = null, leased_until = null, leased_by = null
  where status = '"'"'dead'"'"' and topic = '"'"'notify.statement'"'"' and last_error like '"'"'unknown topic%'"'"'
    and payload ->> '"'"'month'"'"' = to_char((now() at time zone '"'"'Africa/Lagos'"'"') - interval '"'"'1 month'"'"', '"'"'YYYY-MM'"'"')
    and extract(day from now() at time zone '"'"'Africa/Lagos'"'"') <= 7"'
```

It answers `UPDATE` with the number of rows. From the 8th it changes nothing, and the page has the statement. Leave dead
`notify.push` rows alone: a push that late is no longer news, and the app shows the same.

## 9. Push keys

Browser push needs a key pair and a contact address: `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY` and
`WEB_PUSH_SUBJECT`, all three or none. With none, push is off and the settings page hides it. Make **one pair for each
environment**, on the server. The private key is a secret, so the command below writes the pair straight into the env
file and prints neither key. It refuses if the file already holds one.

```sh
# on the box, in deploy/, as the deploy user; set env to staging or production
env=staging
docker run --rm -i -e FILE=/env/$env.env -v "$PWD/env:/env" node:24-alpine node - <<'JS'
const fs = require("node:fs");
const { createECDH } = require("node:crypto");
const file = process.env.FILE;
let text = fs.readFileSync(file, "utf8");
if (/^WEB_PUSH_(PUBLIC|PRIVATE)_KEY=[ \t]*[^ \t\r\n#]/m.test(text)) {
  console.error("This file already has a push key. Nothing changed.");
  process.exit(1);
}
const pair = createECDH("prime256v1");
pair.generateKeys();
const d = pair.getPrivateKey();
const set = (name, value) => {
  const line = new RegExp(`^${name}=.*$`, "m");
  text = line.test(text) ? text.replace(line, () => `${name}=${value}`) : `${text.replace(/\n*$/, "")}\n${name}=${value}\n`;
};
set("WEB_PUSH_PUBLIC_KEY", pair.getPublicKey("base64url"));
set("WEB_PUSH_PRIVATE_KEY", Buffer.concat([Buffer.alloc(32 - d.length), d]).toString("base64url"));
if (!/^WEB_PUSH_SUBJECT=[ \t]*[^ \t\r\n#]/m.test(text)) set("WEB_PUSH_SUBJECT", "mailto:hello@settleme.cash");
fs.writeFileSync(file, text);
console.log("Push keys written to " + file + ".");
JS
```

Then deploy again so the containers read them ([deploy.md](deploy.md)). Don't open the file on a shared screen, and don't
copy the private key anywhere but the password manager.

**Changing the keys stops push on every device** until that browser next opens Settle, where it subscribes again by
itself (for the person who turned it on there, while the browser still allows it). So keep the pair through deploys and
server moves. To change it on purpose (the private key leaked), empty the two key lines and run the command again.

Expect a burst of `push.credentials_refused` alerts after a change: a browser not opened since still has the old
subscription, and each push to it is refused. They need no action. If devices that have opened the app since are still
refused, the new pair or the subject is wrong.

## 10. What the mobile app will plug into

- **Push.** Every push goes through one port, `PushSender` (`packages/ports/src/providers.ts`). Phase 8 adds the phone's
  push service as another implementation and stores its device tokens next to the browser subscriptions; who is told
  what, the switches and "Hide amounts" stay as they are.
- **Statement.** `GET /v1/statements/{month}` returns the signed-in person's rows, exact in micro-dollars and, under `shown`, rounded to
  cents, so the app draws the same figures as the web page without doing its own sums.
- **Email links** point at the web app. Opening them in the installed app is Phase 8's work.
