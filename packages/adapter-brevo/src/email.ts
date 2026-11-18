import type { EmailSender, Logger } from "@settle/ports";
import { DEADLINE_MS, postJson } from "./http.js";

export function createBrevoEmail(c: {
  apiKey: string;
  fromEmail: string;
  fromName: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: Logger;
}): EmailSender {
  const log = c.log.child({ adapter: "brevo", channel: "email" });
  return {
    send: (m) =>
      postJson({
        url: "https://api.brevo.com/v3/smtp/email",
        headers: { "api-key": c.apiKey },
        body: {
          sender: { name: c.fromName, email: c.fromEmail },
          to: [{ email: m.to }],
          subject: m.subject,
          textContent: m.text,
          htmlContent: m.html,
        },
        fetch: c.fetch ?? fetch,
        timeoutMs: c.timeoutMs ?? DEADLINE_MS,
        log,
        event: "notify.brevo_email",
      }),
  };
}
