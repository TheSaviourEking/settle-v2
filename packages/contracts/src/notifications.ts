/** Template ids and the exact copy for each. Vendor-neutral: adapters send what this renders. */
export type NotifyTemplate = "sign_in_code" | "step_up_code" | "payment_received";

export interface RenderedNotification {
  subject: string;
  text: string;
  html: string;
  sms: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const page = (heading: string, line: string): string =>
  `<!doctype html><html><body style="font-family:sans-serif;color:#1a1a1a"><h1 style="font-size:20px">${esc(heading)}</h1><p>${esc(line)}</p></body></html>`;

export function renderNotification(template: NotifyTemplate, data: Record<string, string>): RenderedNotification {
  // A step-up code reads exactly like a sign-in code: it is the same kind of message to the person.
  if (template === "sign_in_code" || template === "step_up_code") {
    const code = data["code"] ?? "";
    const spaced = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
    const subject = `Your Settle code is ${spaced}`;
    const line = "It expires in 10 minutes. If you didn't ask for it, you can ignore this email.";
    return {
      subject,
      text: `${subject}\n\n${line}`,
      html: page(subject, line),
      sms: `Your Settle code is ${code}. It expires in 10 minutes.`,
    };
  }
  const payer = data["payer"]?.trim() || "Someone";
  const amount = data["amount"] ?? "";
  const serial = data["serial"];
  const subject = `${payer} paid you ${amount}`;
  const line = serial ? `It's in your balance now. Receipt ${serial}.` : "It's in your balance now.";
  return { subject, text: `${subject}\n\n${line}`, html: page(subject, line), sms: `${subject}. ${line}` };
}
