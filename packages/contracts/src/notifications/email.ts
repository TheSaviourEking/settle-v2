/**
 * The one HTML email shell, from the comms design (`docs/v2/design/settle-comms.html`): nested presentation tables with
 * inline styles for the light palette, and one style block that swaps to the dark palette. Every block renders both its
 * HTML and its plain text, so the two cannot drift. All text is escaped here: callers pass it as it is.
 */

/** Where links go (ADR 0015): app pages on `app`, images, receipts and the public site on `site`. Origins, no trailing slash. */
export type MessageOrigins = { app: string; site: string };

/**
 * A labelled line. "strong" marks the one the message is about. "whole" is for a value we wrote or formatted ourselves
 * (an amount, a serial, a date, a rate): it wraps between words only. Without it a value may break anywhere, which is
 * what anything a person typed needs.
 */
export type Row = [label: string, value: string, emphasis?: "strong" | undefined, fit?: "whole"];

/** Sizes in CSS pixels; the image is asked for at twice that. */
export type MarkSize = 20 | 44 | 52 | 64 | 72 | 88;

export type Block =
  /** "warn" is for the one line that says something didn't go through. */
  | { kind: "eyebrow"; text: string; tone?: "warn" }
  | { kind: "heading" | "lede" | "small" | "panel"; text: string }
  /** A payment link as live text to copy, never a link: the username stands out. */
  | { kind: "address"; host: string; path: string }
  /** `value` is formatted already ("1,648.50"); the symbol and the cents are set small. */
  | { kind: "figure"; symbol: string; value: string; size: 56 | 64 }
  | { kind: "code"; code: string }
  | { kind: "rows"; rows: Row[] }
  /** The label is when ("18:02", "now"), the value what happened. */
  | { kind: "steps"; rows: Row[] }
  /** `label` names the serial, "Receipt" unless said; `why` is a line under it. */
  | { kind: "seal"; serial: string; size: 64 | 88; label?: "Receipt" | "Reference"; why?: string }
  /** A person's Mark; `seed` is their username. `beside` sets who they are next to it. */
  | { kind: "mark"; seed: string; size: MarkSize; beside?: { name: string; line: string } }
  | { kind: "button" | "link"; label: string; url: string };

/** Why the person got the email, in the footer. */
const REASONS = {
  money: "You get emails about money in and out so nothing moves without you knowing. They can't be turned off.",
  security: "Security emails can't be turned off.",
  previousContact: "We sent this to the email that was on your account before the change. Security emails can't be turned off.",
  created: "You created a Settle account with this email address.",
  limits: "You get limit emails so a payment is never turned away without you knowing.",
  requests: "You get these emails when someone on Settle asks you for money.",
  account: "Someone asked for a Settle code for this email address.",
  statement: "You get this on the 1st of each month.",
} as const;

/** The reasons for email a person can switch off, and how its footer says so before linking to the switches. */
const SWITCHABLE: Partial<Record<keyof typeof REASONS, string>> = { limits: "Turn them off", requests: "Turn them off", statement: "Turn statements off" };
const SWITCHES = "Settings, Notifications";

const NEVER_ASK = "Settle will never ask for your sign-in code.";

/** The two palettes. The web draws the Mark images these emails ask for on the same card grounds, so it reads them too. */
export const LIGHT = { bg: "#E3E1DC", card: "#EAE8E3", raised: "#F1EFEA", ink: "#1C1B18", ink2: "#55524B", ink3: "#66625A", line: "#C9C5BC", soft: "#D8D4CC", warn: "#A3342B", btn: "#1C1B18", btnInk: "#FFFFFF" };
export const DARK: typeof LIGHT = { bg: "#0F1214", card: "#15191C", raised: "#1C2125", ink: "#E9ECED", ink2: "#A9B0B5", ink3: "#858D93", line: "#2E3439", soft: "#22282C", warn: "#F08A80", btn: "#E9ECED", btnInk: "#0F1214" };

/** Classes here match the ones on the elements. `ml` and `md` are a Mark's light and dark images. */
const DARK_STYLE =
  `@media (prefers-color-scheme:dark){` +
  `.bg{background:${DARK.bg}!important}` +
  `.card{background:${DARK.card}!important;border-color:${DARK.soft}!important}` +
  `.panel{background:${DARK.raised}!important;border-color:${DARK.soft}!important}` +
  `.ink{color:${DARK.ink}!important}` +
  `.ink2{color:${DARK.ink2}!important}` +
  `.ink3{color:${DARK.ink3}!important}` +
  `.warn{color:${DARK.warn}!important}` +
  `.hair{border-color:${DARK.soft}!important}` +
  `.ring{border-color:${DARK.line}!important}` +
  `.btn{background:${DARK.btn}!important}` +
  `.btnink{color:${DARK.btnInk}!important}` +
  `.ml{display:none!important}` +
  `.md{display:block!important}` +
  `}`;

const FONT = "font-family:Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const table = (inner: string, attrs = ' width="100%"'): string => `<table role="presentation"${attrs} cellpadding="0" cellspacing="0" border="0">${inner}</table>`;

const space = (px: number): string => `<div style="height:${px}px;line-height:${px}px;font-size:1px">&nbsp;</div>`;

const p = (ink: "ink" | "ink2" | "ink3", style: string, inner: string): string => `<p class="${ink}" style="${FONT};color:${LIGHT[ink]};${style}">${inner}</p>`;

/** A Mark as two images, one per palette. A client that strips the style block shows the light one only. */
function mark(site: string, seed: string, size: number, alt: string, ring: boolean): string {
  const img = (theme: "l" | "d"): string => {
    const hidden = theme === "d";
    const circle = ring ? `;border-radius:50%;border:1px solid ${hidden ? DARK.line : LIGHT.line}` : "";
    return (
      `<img class="${hidden ? "md" : "ml"}${ring ? " ring" : ""}" src="${esc(`${site}/m/${encodeURIComponent(seed)}.png?s=${size * 2}&t=${theme}`)}" ` +
      `alt="${esc(alt)}" width="${size}" height="${size}" style="display:${hidden ? "none;mso-hide:all" : "block"};width:${size}px;height:${size}px${circle}">`
    );
  };
  return img("l") + img("d");
}

/** The width of a line in the card on a 320px screen, and how much of its size one full character takes, on the generous side. */
const FIGURE_WIDTH = 198;
const FIGURE_EM = 0.6;
/** A code is set with .06em between its characters. */
const CODE_EM = FIGURE_EM + 0.06;

/**
 * A figure cannot wrap, and there is no narrow-screen rule to shrink it: a long one is set smaller here, by its character
 * count. The symbol and the cents count at their own .36em.
 */
function figureSize(size: number, whole: string, small: string): number {
  return Math.min(size, Math.floor(FIGURE_WIDTH / ((whole.length + 0.36 * small.length) * FIGURE_EM)));
}

/** A code cannot wrap either: it is fitted the same way. */
const codeSize = (code: string): number => Math.min(56, Math.floor(FIGURE_WIDTH / (code.length * CODE_EM)));

type Part = { html: string; text: string };

const lines = (rows: Row[]): string => rows.map(([k, v]) => `${k}: ${v}`).join("\n");

/** A block at the top of the card takes no space above; `after` is the kind of the block before. */
function renderBlock(b: Block, site: string, after: Block["kind"] | undefined): Part {
  const first = after === undefined;
  const gap = (px: number): string => (first ? "" : space(px));
  switch (b.kind) {
    case "eyebrow":
      return {
        text: b.text,
        html:
          b.tone === "warn"
            ? `<p class="warn" style="${FONT};color:${LIGHT.warn};margin:0 0 14px;font-size:15px;line-height:1.5">${esc(b.text)}</p>`
            : p("ink2", "margin:0 0 14px;font-size:15px;line-height:1.5", esc(b.text)),
      };
    case "heading":
      return { text: b.text, html: `<h1 class="ink" style="margin:${after === "figure" ? 12 : 0}px 0 0;${FONT};font-size:26px;font-weight:500;letter-spacing:-.02em;line-height:1.25;color:${LIGHT.ink}">${esc(b.text)}</h1>` };
    case "lede":
      return { text: b.text, html: p("ink2", `margin:${first ? 0 : 14}px 0 0;font-size:16px;line-height:1.55`, esc(b.text)) };
    case "small":
      return { text: b.text, html: p("ink3", `margin:${first ? 0 : 16}px 0 0;font-size:13.5px;line-height:1.55`, esc(b.text)) };
    case "panel":
      return {
        text: b.text,
        html: gap(22) + table(`<tr><td class="panel ink" bgcolor="${LIGHT.raised}" style="padding:14px 16px;border-radius:12px;background:${LIGHT.raised};border:1px solid ${LIGHT.soft};${FONT};font-size:14.5px;line-height:1.5;color:${LIGHT.ink}">${esc(b.text)}</td></tr>`),
      };
    case "figure": {
      const dot = b.value.lastIndexOf(".");
      const [whole, cents] = dot < 0 ? [b.value, ""] : [b.value.slice(0, dot), b.value.slice(dot)];
      const fitted = figureSize(b.size, whole, b.symbol + cents);
      const small = (s: string, margin: string): string =>
        `<span class="ink2" style="font-size:.36em;font-weight:300;color:${LIGHT.ink2};vertical-align:1.2em;letter-spacing:0;${margin}">${esc(s)}</span>`;
      return {
        text: `${b.symbol}${b.value}`,
        html: `<div class="ink" style="${FONT};font-size:${fitted}px;font-weight:200;letter-spacing:-.04em;line-height:1.05;color:${LIGHT.ink};white-space:nowrap">${small(b.symbol, "margin-right:.06em")}${esc(whole)}${cents ? small(cents, "margin-left:.04em") : ""}</div>`,
      };
    }
    case "address":
      return {
        text: `${b.host}/${b.path}`,
        html: p("ink", "margin:22px 0 0;font-size:30px;font-weight:300;letter-spacing:-.02em;line-height:1.2", `${esc(b.host)}/<wbr><span style="font-weight:500">${esc(b.path)}</span>`),
      };
    case "code":
      return { text: b.code, html: `<div class="ink" style="${FONT};font-size:${codeSize(b.code)}px;font-weight:200;letter-spacing:.06em;line-height:1.05;color:${LIGHT.ink};white-space:nowrap">${esc(b.code)}</div>` };
    case "rows": {
      const cell = `padding:12px 0;border-top:1px solid ${LIGHT.soft};${FONT};font-size:14.5px`;
      // The card breaks inside words so that a long one cannot widen it, which would also split "$10,000" or "From" when
      // the other column is long. Labels (our own, short) and values marked "whole" wrap between words only.
      const html = b.rows.map(([k, v, em, fit]) => {
        const weight = em ? ";font-weight:500" : "";
        return (
          `<tr><td class="hair ${em ? "ink" : "ink2"}" style="${cell};word-break:normal;color:${em ? LIGHT.ink : LIGHT.ink2}${weight}">${esc(k)}</td>` +
          `<td class="hair ink" align="right" style="${cell};padding-left:16px;text-align:right${fit === "whole" ? ";word-break:normal" : ""};color:${LIGHT.ink}${weight}">${em ? `<strong>${esc(v)}</strong>` : esc(v)}</td></tr>`
        );
      });
      const end = `<tr><td class="hair" colspan="2" style="border-top:1px solid ${LIGHT.soft};font-size:1px;line-height:1px">&nbsp;</td></tr>`;
      return { text: lines(b.rows), html: gap(28) + table(html.join("") + end) };
    }
    case "steps": {
      const html = b.rows.map(([when, what, em]) => {
        const ink = em ? "ink" : "ink2";
        return (
          `<tr><td class="ink3" width="64" valign="top" style="width:64px;padding:7px 0;${FONT};font-size:13.5px;color:${LIGHT.ink3}">${esc(when)}</td>` +
          `<td class="${ink}" valign="top" style="padding:7px 0;${FONT};font-size:14.5px;color:${LIGHT[ink]}${em ? ";font-weight:500" : ""}">${esc(what)}</td></tr>`
        );
      });
      return { text: lines(b.rows), html: gap(26) + table(html.join("")) };
    }
    case "seal": {
      const column = b.size + 20;
      const label = b.label ?? "Receipt";
      return {
        text: [`${label} ${b.serial}`, b.why].filter(Boolean).join("\n"),
        html:
          gap(28) +
          table(
            `<tr><td width="${column}" valign="middle" style="width:${column}px">${mark(site, b.serial, b.size, `Payment mark for ${b.serial}`, false)}</td><td valign="middle">` +
              p("ink3", "margin:0;font-size:12px", label) +
              p("ink", "margin:2px 0 0;font-size:14px;font-weight:500;letter-spacing:.04em", esc(b.serial)) +
              (b.why ? p("ink2", "margin:6px 0 0;font-size:13px;line-height:1.45", esc(b.why)) : "") +
              `</td></tr>`,
          ),
      };
    }
    case "mark": {
      const image = mark(site, b.seed, b.size, `${b.seed}'s Mark`, true);
      if (!b.beside) return { text: "", html: image + space(24) };
      const column = b.size + 14;
      const who = `<span class="ink" style="color:${LIGHT.ink};font-weight:500">${esc(b.beside.name)}</span><br>${esc(b.beside.line)}`;
      return {
        text: `${b.beside.name}\n${b.beside.line}`,
        html:
          table(`<tr><td width="${column}" valign="middle" style="width:${column}px">${image}</td><td valign="middle">${p("ink2", "margin:0;font-size:15px;line-height:1.35", who)}</td></tr>`) +
          space(18),
      };
    }
    case "button":
      return {
        text: `${b.label}: ${b.url}`,
        html:
          gap(30) +
          table(
            `<tr><td class="btn" bgcolor="${LIGHT.btn}" style="border-radius:12px;background:${LIGHT.btn}"><a href="${esc(b.url)}" class="btnink" style="display:inline-block;padding:15px 26px;${FONT};font-size:16px;font-weight:500;line-height:1.2;color:${LIGHT.btnInk};text-decoration:none;border-radius:12px">${esc(b.label)}</a></td></tr>`,
            "",
          ),
      };
    case "link":
      return {
        text: `${b.label}: ${b.url}`,
        html: gap(28) + `<a href="${esc(b.url)}" class="ink" style="${FONT};font-size:15px;color:${LIGHT.ink};text-decoration:underline">${esc(b.label)}</a>`,
      };
  }
}

/** `pre` is the inbox preview line. Without `foot` the footer gives no reason for the email, only the line every email has. */
export function emailShell(o: {
  origins: MessageOrigins;
  subject: string;
  pre: string;
  blocks: Block[];
  foot?: keyof typeof REASONS | undefined;
}): { html: string; text: string } {
  const { site, app } = o.origins;
  const parts = o.blocks.map((b, i) => renderBlock(b, site, o.blocks[i - 1]?.kind));
  const reason = o.foot ? REASONS[o.foot] : "";
  const turnOff = o.foot ? SWITCHABLE[o.foot] : undefined;
  const switches = `${app}/settings/notifications`;
  const why = turnOff ? `${reason} ${turnOff} in ${SWITCHES}: ${switches}` : reason;
  const text = [...parts.map((x) => x.text), why, `${NEVER_ASK} ${site}`].filter(Boolean).join("\n\n");

  const logo = table(
    `<tr><td width="28" style="width:28px">${mark(site, "settle", 20, "Settle", false)}</td><td class="ink" style="${FONT};font-size:15px;font-weight:500;letter-spacing:-.01em;color:${LIGHT.ink}">Settle</td></tr>`,
    "",
  );
  const card = table(`<tr><td style="padding:28px 44px 0">${logo}</td></tr><tr><td style="padding:44px;word-break:break-word">${parts.map((x) => x.html).join("")}</td></tr>`);
  const siteLink = `<a href="${esc(site)}" class="ink3" style="color:${LIGHT.ink3};text-decoration:underline">${esc(site.replace(/^https?:\/\//, ""))}</a>`;
  const off = turnOff ? ` ${turnOff} in <a href="${esc(switches)}" class="ink3" style="color:${LIGHT.ink3};text-decoration:underline">${SWITCHES}</a>.` : "";
  const footer =
    `<tr><td class="ink3" style="padding:22px 44px 0;${FONT};font-size:12.5px;line-height:1.6;color:${LIGHT.ink3}">${esc(reason)}${off}` +
    `<p style="margin:${reason ? 10 : 0}px 0 0">${esc(NEVER_ASK)} ${siteLink}</p></td></tr>`;
  const column = table(
    `<tr><td class="card" bgcolor="${LIGHT.card}" style="background:${LIGHT.card};border:1px solid ${LIGHT.soft};border-radius:16px">${card}</td></tr>${footer}`,
    ' width="600" style="width:100%;max-width:600px"',
  );
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><title>${esc(o.subject)}</title><style>${DARK_STYLE}</style></head>` +
    `<body class="bg" style="margin:0;padding:0;background:${LIGHT.bg}">` +
    `<span style="display:none">${esc(o.pre)}</span>` +
    table(`<tr><td class="bg" align="center" bgcolor="${LIGHT.bg}" style="padding:32px 16px 36px;background:${LIGHT.bg}">${column}</td></tr>`) +
    `</body></html>`;
  return { html, text };
}
