/** Template ids and the exact copy for each. Vendor-neutral: adapters send what this renders. */
export type NotifyTemplate = "sign_in_code" | "step_up_code" | "payment_received" | "cashout_done" | "cashout_slow" | "cashout_returned";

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

type Row = [label: string, value: string];

/** A money email (cash-outs, money from a person): hidden pre-text, the lede lines, labelled rows, and an optional link. */
function cashoutEmail(o: { subject: string; pre: string; lines: string[]; rows?: Row[]; link?: { label: string; url: string }; small?: string }): RenderedNotification {
  const rows = o.rows ?? [];
  const text = [
    o.subject,
    o.pre,
    ...o.lines,
    ...(rows.length > 0 ? [rows.map(([k, v]) => `${k}: ${v}`).join("\n")] : []),
    ...(o.small ? [o.small] : []),
    ...(o.link ? [`${o.link.label}: ${o.link.url}`] : []),
  ].join("\n\n");
  const table =
    rows.length > 0
      ? `<table style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#555">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`).join("")}</table>`
      : "";
  const html =
    `<!doctype html><html><body style="font-family:sans-serif;color:#1a1a1a">` +
    `<span style="display:none">${esc(o.pre)}</span>` +
    `<h1 style="font-size:20px">${esc(o.subject)}</h1>` +
    `<p>${esc(o.pre)}</p>` +
    o.lines.map((l) => `<p>${esc(l)}</p>`).join("") +
    table +
    (o.small ? `<p style="font-size:13px;color:#555">${esc(o.small)}</p>` : "") +
    (o.link ? `<p><a href="${esc(o.link.url)}">${esc(o.link.label)}</a></p>` : "") +
    `</body></html>`;
  // Cash-out messages are email only: SMS is for codes and security.
  return { subject: o.subject, text, html, sms: "" };
}

function renderCashout(template: "cashout_done" | "cashout_slow" | "cashout_returned", data: Record<string, string>): RenderedNotification {
  const d = (k: string): string => data[k] ?? "";
  const where = `${d("bank")} ···${d("last4")}`;
  if (template === "cashout_done") {
    const seconds = `${d("seconds")} ${d("seconds") === "1" ? "second" : "seconds"}`;
    return cashoutEmail({
      subject: `₦${d("ngnOut")} is in your ${d("bank")} account`,
      pre: `Arrived in ${seconds} at ${where}. You sent $${d("amount")}.`,
      lines: [`It arrived in ${seconds}.`],
      rows: [
        ["You sent", `$${d("amount")}`],
        ["Rate", `$1 = ₦${d("rate")}`],
        [`Fee, ${d("feePercent")}% set by Settle`, `₦${d("fee")}`],
        ["You got", `₦${d("got")}`],
      ],
    });
  }
  if (template === "cashout_slow") {
    return cashoutEmail({
      subject: "Your cash-out is taking a little longer",
      pre: `₦${d("ngnNet")} to ${where} is on its way. Your money is safe either way.`,
      lines: ["Most cash-outs land in seconds. This one is waiting for the bank to confirm, which can take up to 25 minutes."],
      rows: [
        ["Where your money is", "Held for this transfer"],
        ["If the bank says no", "Back in your balance, in full"],
      ],
      small: "Either way nothing is lost. We'll email you the moment it lands, or the moment it's back. You don't need to do anything.",
    });
  }
  return cashoutEmail({
    subject: `$${d("amount")} is back in your balance`,
    pre: `Your cash-out to ${where} didn't go through. Nothing is lost.`,
    lines: ["Nothing left your account and nothing is lost."],
    small: "You can try again now. Most retries arrive within a minute. If this one doesn't, we'll look into it and message you. You don't need to contact us.",
    link: { label: "Try again", url: d("retryUrl") },
  });
}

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
  if (template === "cashout_done" || template === "cashout_slow" || template === "cashout_returned") return renderCashout(template, data);
  const payer = data["payer"]?.trim() || "Someone";
  const amount = data["amount"] ?? "";
  const serial = data["serial"];
  if (data["via"] === "send") {
    // The comms "Received money": money from another Settle user.
    const note = data["note"]?.trim();
    const pre = note ? `For ${note}. It's in your balance now.` : "It's in your balance now.";
    const sent = cashoutEmail({ subject: `${payer} sent you ${amount}`, pre, lines: serial ? [`Receipt ${serial}.`] : [] });
    return { ...sent, sms: `${sent.subject}. ${pre}` };
  }
  const subject = `${payer} paid you ${amount}`;
  const line = serial ? `It's in your balance now. Receipt ${serial}.` : "It's in your balance now.";
  return { subject, text: `${subject}\n\n${line}`, html: page(subject, line), sms: `${subject}. ${line}` };
}
