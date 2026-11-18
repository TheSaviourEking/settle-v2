import type { EmailSender, Logger } from "@settle/ports";
import { DEADLINE_MS, postJson } from "./http.js";

export function createZeptoMailEmail(c: {
  token: string;
  /** `api.zeptomail.com` (default) or the EU host `api.zeptomail.eu`. */
  host?: string;
  fromEmail: string;
  fromName: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: Logger;
}): EmailSender {
  const log = c.log.child({ adapter: "zeptomail", channel: "email" });
  return {
    send: (m) =>
      postJson({
        url: `https://${c.host ?? "api.zeptomail.com"}/v1.1/email`,
        headers: { authorization: `Zoho-enczapikey ${c.token}` },
        body: {
          from: { address: c.fromEmail, name: c.fromName },
          to: [{ email_address: { address: m.to } }],
          subject: m.subject,
          textbody: m.text,
          htmlbody: m.html,
        },
        fetch: c.fetch ?? fetch,
        timeoutMs: c.timeoutMs ?? DEADLINE_MS,
        log,
        event: "notify.zeptomail_email",
      }),
  };
}
