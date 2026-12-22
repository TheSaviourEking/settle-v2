import { rejected, type NotifyTemplate, type Outcome, type RenderedNotification } from "@settle/contracts";
import type { EmailSender, Notifier, SmsSender } from "@settle/ports";

const UNCONFIGURED = "No sender is configured";

/** Used for provider `none`: always fails closed, so the caller sees a calm PROVIDER_UNAVAILABLE. */
export const unconfiguredEmail: EmailSender = { send: async () => rejected("PROVIDER_UNAVAILABLE", UNCONFIGURED) };
export const unconfiguredSms: SmsSender = { send: async () => rejected("PROVIDER_UNAVAILABLE", UNCONFIGURED) };

const shouldFallBack = (o: Outcome<void>): boolean =>
  o.kind === "unknown" || (o.kind === "rejected" && o.code === "PROVIDER_UNAVAILABLE");

export function createRoutedNotifier(o: {
  email: EmailSender;
  emailFallback?: EmailSender;
  sms: SmsSender;
  render: (template: NotifyTemplate, data: Record<string, string>) => RenderedNotification;
}): Notifier {
  return {
    async send(m) {
      const r = o.render(m.template, m.data);
      // A template with no SMS (anything but a code or a security notice) is never sent as an empty text.
      if (m.channel === "sms") return r.sms === "" ? rejected("NOTIFY_REJECTED", "This message does not go by SMS") : o.sms.send({ to: m.to, text: r.sms });
      const mail = { to: m.to, subject: r.subject, text: r.text, html: r.html };
      const first = await o.email.send(mail);
      if (!o.emailFallback || !shouldFallBack(first)) return first;
      // A statement is never sent a second time when the first may have arrived; the page has it.
      if (m.template === "monthly_statement" && first.kind === "unknown") return first;
      return o.emailFallback.send(mail);
    },
  };
}
