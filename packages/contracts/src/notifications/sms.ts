/**
 * SMS text. SMS is for codes and security only, and never carries an amount. Every text is GSM-7, so it is billed
 * and split as expected: a code fits one segment (160), a security notice two (306). Values arrive formatted.
 */

/** GSM 03.38: the basic set, and the extension set, whose characters each take two places. */
const BASIC = new Set("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà");
const EXTENSION = new Set("^{}\\[~]|€");
const inSet = (c: string): boolean => BASIC.has(c) || EXTENSION.has(c);

/** Characters the set lacks that have a plain form: punctuation a keyboard writes, and letters with no accent to strip. */
const PLAIN = new Map<string, string>(
  (
    [
      ["‘’‚‛′", "'"],
      ["“”„‟″«»", '"'],
      ["‐‑‒–—―−", "-"],
      ["\t", " "],
      ["⁄", "/"],
      ["ɓ", "b"], ["Ɓ", "B"], ["ɗ", "d"], ["Ɗ", "D"], ["ƙ", "k"], ["Ƙ", "K"], ["ƴ", "y"], ["Ƴ", "Y"],
      ["đ", "d"], ["Đ", "D"], ["ł", "l"], ["Ł", "L"], ["ı", "i"],
    ] as const
  ).flatMap(([from, to]) => [...from].map((c): [string, string] => [c, to])),
);

/** One character the set lacks, as the nearest the set has, or nothing. */
function plain(c: string): string {
  const known = PLAIN.get(c);
  if (known !== undefined) return known;
  // NFKD takes the accents off a letter, and writes ellipses, odd spaces and styled letters plainly.
  return [...c.normalize("NFKD").replace(/\p{M}/gu, "")].map((part) => (inSet(part) ? part : (PLAIN.get(part) ?? ""))).join("");
}

/** `text` in GSM-7 characters only: what the set lacks is written plainly or dropped. Never throws. */
export function toGsm7(text: string): string {
  return [...text.normalize("NFC")]
    .map((c) => (inSet(c) ? c : plain(c)))
    .join("")
    .replace(/ {2,}/g, " ")
    .replace(/ +\n/g, "\n")
    .replace(/^ +| +$/g, "");
}

/** The places a GSM-7 text takes. */
export const smsLength = (text: string): number => [...text].reduce((n, c) => n + (EXTENSION.has(c) ? 2 : 1), 0);

const NOTICE_MAX = 306;

/**
 * A sign-in or step-up code. The last line is what a phone reads to fill the code in: `@` and the host the code is
 * typed on (no scheme, no port), then `#` and the code with no space. Nothing may follow it.
 */
export const codeSms = (spaced: string, code: string, appOrigin: string): string =>
  toGsm7(`Your Settle code is ${spaced}. It expires in 10 minutes. Don't share it with anyone.\n\n@${new URL(appOrigin).hostname} #${code}`);

/**
 * Only the label is ever cut, so the address, the time and the safety line always arrive whole. A dot inside the
 * label is followed by a space, so that a phone does not make a link of an address someone wrote there.
 */
export function addressAddedSms(o: { subject: string; label: string; address: string; when: string; act: string }): string {
  const label = [...toGsm7(o.label).replace(/\.(?=[^\s.])/g, ". ")];
  const text = () => toGsm7(`${o.subject}: ${label.join("")} ${o.address}. ${o.when} ${o.act}`);
  while (label.length > 0 && smsLength(text()) > NOTICE_MAX) label.pop();
  return text();
}

/** The not-me link is written without its scheme, to save room; phones still make it a link. */
export const contactChangedSms = (when: string, until: string, notMeUrl: string): string =>
  toGsm7(`Settle: your sign-in details changed at ${when}. Money can't leave your account until ${until}. Not you? Open ${notMeUrl.replace(/^https?:\/\//, "")}`);

export const recoveryCompleteSms = (unlock: string): string => toGsm7(`Settle: you're back in. Your money is safe. ${unlock}.`);

/** "We'll message you": this may be read by someone with no email on the account. */
export const accountFrozenSms =
  "Settle: we stopped the change to your sign-in details. Your money is safe, but it can't leave your account while we check. We'll message you.";
