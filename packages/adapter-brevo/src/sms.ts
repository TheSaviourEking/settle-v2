import type { Logger, SmsSender } from "@settle/ports";
import { DEADLINE_MS, postJson } from "./http.js";

export function createBrevoSms(c: {
  apiKey: string;
  sender: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: Logger;
}): SmsSender {
  const log = c.log.child({ adapter: "brevo", channel: "sms" });
  return {
    send: (m) =>
      postJson({
        url: "https://api.brevo.com/v3/transactionalSMS/sms",
        headers: { "api-key": c.apiKey },
        body: { sender: c.sender, recipient: m.to, content: m.text, type: "transactional" },
        fetch: c.fetch ?? fetch,
        timeoutMs: c.timeoutMs ?? DEADLINE_MS,
        log,
        event: "notify.brevo_sms",
      }),
  };
}
