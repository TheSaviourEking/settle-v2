import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import { neverConnected, type EmailSender, type Logger } from "@settle/ports";

const DEADLINE_MS = 10_000;

/** The one method we use, so tests inject a fake and nothing touches the network. */
export interface SesClientLike {
  send(command: SendEmailCommand, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

const ACCOUNT_DOWN = new Set(["AccountSuspendedException", "SendingPausedException"]);
const CREDENTIALS = new Set(["UnrecognizedClientException", "InvalidClientTokenId", "AccessDeniedException", "ExpiredTokenException", "SignatureDoesNotMatch"]);
const THROTTLED = new Set(["TooManyRequestsException", "ThrottlingException", "LimitExceededException", "RequestLimitExceeded"]);
const SANDBOX = /not verified|sandbox/i;

type AwsErr = { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };

/** Vendor message text only decides the mapping here; it never leaves this function. */
function classify(e: unknown): { outcome: Outcome<void>; reason: string } {
  const err = (typeof e === "object" && e !== null ? e : {}) as AwsErr;
  const name = err.name ?? "Error";
  const status = err.$metadata?.httpStatusCode ?? 0;
  if (name === "AbortError" || name === "TimeoutError") return { outcome: unknown("timeout"), reason: "timeout" };
  if (ACCOUNT_DOWN.has(name) || CREDENTIALS.has(name) || (name === "MessageRejected" && SANDBOX.test(err.message ?? ""))) {
    return { outcome: rejected("PROVIDER_UNAVAILABLE", "sender unavailable"), reason: name };
  }
  // Definitely not sent either, so the router tries the other sender and the caller may try again.
  if (THROTTLED.has(name) || status === 429) return { outcome: rejected("PROVIDER_UNAVAILABLE", "sender is rate limited"), reason: name };
  if (neverConnected(e)) return { outcome: rejected("PROVIDER_UNAVAILABLE", "sender could not be reached"), reason: "not_connected" };
  if (status >= 500) return { outcome: unknown(`status ${status}`), reason: name };
  if (status === 0) return { outcome: unknown("network error"), reason: name };
  return { outcome: rejected("NOTIFY_REJECTED", "sender rejected the message"), reason: name };
}

export function createSesEmail(c: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  fromEmail: string;
  fromName: string;
  configurationSet?: string | undefined;
  client?: SesClientLike;
  timeoutMs?: number;
  log: Logger;
}): EmailSender {
  const log = c.log.child({ adapter: "ses", channel: "email" });
  const client: SesClientLike =
    c.client ??
    new SESv2Client({ region: c.region, credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey }, maxAttempts: 1 });
  return {
    async send(m) {
      const cmd = new SendEmailCommand({
        FromEmailAddress: `${c.fromName} <${c.fromEmail}>`,
        Destination: { ToAddresses: [m.to] },
        Content: {
          Simple: {
            Subject: { Data: m.subject, Charset: "UTF-8" },
            Body: { Text: { Data: m.text, Charset: "UTF-8" }, Html: { Data: m.html, Charset: "UTF-8" } },
          },
        },
        ...(c.configurationSet ? { ConfigurationSetName: c.configurationSet } : {}),
      });
      try {
        await client.send(cmd, { abortSignal: AbortSignal.timeout(c.timeoutMs ?? DEADLINE_MS) });
        log.info("notify.ses_email", { outcome: "ok" });
        return ok(undefined);
      } catch (e) {
        const { outcome, reason } = classify(e);
        log.warn("notify.ses_email", { outcome: outcome.kind, reason });
        return outcome;
      }
    },
  };
}
