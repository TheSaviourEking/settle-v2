/**
 * SMS text. SMS is for codes and security, plus the two notices a phone-only person would otherwise miss (money
 * received and a request). Values arrive formatted.
 */

export const codeSms = (code: string): string => `Your Settle code is ${code}. It expires in 10 minutes.`;

export const paidSms = (subject: string, line: string): string => `${subject}. ${line}`;

export const requestSms = (subject: string, pre: string, url: string): string => `${subject}. ${pre} ${url}`.trim();

/** Both lines, always: the safety line is never shortened. If this ever has to be shorter, trim `when` only. */
export const addressAddedSms = (subject: string, named: string, when: string, act: string): string => `${subject}: ${named}. ${when} ${act}`;

/** The not-me link is written without its scheme, to save room; phones still make it a link. */
export const contactChangedSms = (when: string, until: string, notMeUrl: string): string =>
  `Settle: your sign-in details changed at ${when}. Money can't leave your account until ${until}. Not you? Open ${notMeUrl.replace(/^https?:\/\//, "")}`;

export const recoveryCompleteSms = (unlock: string): string => `Settle: you're back in. Your money is safe. ${unlock}.`;

export const accountFrozenSms =
  "Settle: we stopped the change to your sign-in details. Your money is safe, but it can't leave your account while we check. We'll email you.";
