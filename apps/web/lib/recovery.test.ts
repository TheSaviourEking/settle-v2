import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { ID_NAMES } from "./copy";
import {
  contactBody,
  deadLede,
  fromText,
  heldLine,
  heldOf,
  idHelp,
  idLengthError,
  leftText,
  maskTyped,
  NOT_ME_DONE,
  notMeViewOf,
  photoOffered,
  refusalOf,
  restoredOf,
  triesLeft,
  triesLine,
  viewOf,
  waitingKind,
  RECOVERY_COPY,
} from "./recovery";

const SAFE = "Your money is safe.";
const NO_MATCH = `We couldn't match these details to a Settle account. Check the bank account and number, or use a photo of your ID. Wait a minute before you try again. ${SAFE}`;
/** As `api()` throws it: the API's own words kept beside any local copy. */
const err = (code: string, message: string, status: number, detail?: Record<string, string>) => new ApiError(code, message, status, detail, message);

describe("the recovery steps", () => {
  it("follow the API's { step }: {} is the bank form, identity the route this page took", () => {
    expect(viewOf(undefined, null)).toBe("bank");
    expect(viewOf("identity", null)).toBe("id");
    expect(viewOf("identity", "id")).toBe("id");
    expect(viewOf("identity", "photo")).toBe("photo");
    expect(viewOf("contact", "photo")).toBe("contact");
    expect(viewOf("verify", null)).toBe("code");
    expect(viewOf("done", "id")).toBe("done");
    expect(viewOf("awaiting_review", "photo")).toBe("waiting");
    expect(viewOf("dead", "id")).toBe("dead");
  });

  it("waiting picks its words by the route this page took, and the route-neutral ones after a reload", () => {
    expect(waitingKind("photo")).toBe("photo");
    expect(waitingKind("id")).toBe("person");
    expect(waitingKind(null)).toBe("reload");
  });
});

describe("the photo route (C1)", () => {
  it("is offered only when start or the reload read says so", () => {
    expect(photoOffered({ photo: true })).toBe(true);
    expect(photoOffered({ step: "identity", photo: true })).toBe(true);
    expect(photoOffered({ photo: false })).toBe(false);
    // An answer without it, or anything else, hides it.
    expect(photoOffered({})).toBe(false);
    expect(photoOffered({ step: "identity" })).toBe(false);
    expect(photoOffered({ photo: "true" })).toBe(false);
    expect(photoOffered(null)).toBe(false);
  });

  it("the ended attempt names a photo only when it is offered", () => {
    expect(deadLede(true)).toBe(`Start again with a photo of your ID, or try your number again tomorrow. ${SAFE}`);
    expect(deadLede(false)).toBe(`Try your number again tomorrow. ${SAFE}`);
    expect(deadLede(false)).not.toContain("photo");
  });

  it("a photo the API says is not offered hides the route and goes back to the ID step, in the API's words", () => {
    const text = `We can't check a photo of your ID right now. Use your ${ID_NAMES.nin} or ${ID_NAMES.bvn} instead. ${SAFE}`;
    expect(refusalOf("photo", err("VERIFICATION_UNAVAILABLE", text, 503, { kind: "document" }))).toEqual({ kind: "noPhoto", text });
    // Any other unavailable answer stays on its step.
    expect(refusalOf("id", err("VERIFICATION_UNAVAILABLE", "x", 503, { kind: "nin" }))).toEqual({ kind: "here", on: "field", text: "x" });
  });
});

describe("tries left on the ID step", () => {
  it("is 3 less the refusals this page has seen in this attempt, and unknown after a reload", () => {
    expect(triesLeft(1, true)).toBe(2);
    expect(triesLeft(2, true)).toBe(1);
    expect(triesLeft(5, true)).toBe(0);
    expect(triesLeft(1, false)).toBeNull();
  });

  it("goes before the money line of the API's refusal, and is left out when unknown", () => {
    expect(triesLine(NO_MATCH, 2)).toBe(`${NO_MATCH.replace(` ${SAFE}`, "")} 2 tries left. ${SAFE}`);
    expect(triesLine(NO_MATCH, 1)).toBe(`${NO_MATCH.replace(` ${SAFE}`, "")} 1 try left. ${SAFE}`);
    expect(triesLine(NO_MATCH, null)).toBe(NO_MATCH);
    expect(triesLine("Words without a money line.", 2)).toBe("Words without a money line. 2 tries left.");
  });
});

describe("refusals, by code", () => {
  it("chooses the drawn copy for the two codes the API scrubs on recovery routes", () => {
    expect(refusalOf("bank", err("BANK_ACCOUNT_UNRESOLVED", "Bank account could not be verified", 422))).toEqual({
      kind: "here",
      on: "field",
      text: "We couldn't find that bank account. Check the bank and the number and try again.",
    });
    expect(refusalOf("bank", err("PROVIDER_UNAVAILABLE", "Temporarily unavailable. Try again.", 503))).toEqual({
      kind: "here",
      on: "form",
      text: "We couldn't check that bank account right now. Try again shortly. Your money is safe.",
    });
    for (const at of ["contact", "code"] as const) {
      expect(refusalOf(at, err("PROVIDER_UNAVAILABLE", "Temporarily unavailable. Try again.", 503))).toEqual({
        kind: "here",
        on: "form",
        text: "We couldn't send the code. Try again shortly. Your money is safe.",
      });
    }
  });

  it("shows every other message as the API sent it, the switched-off check and the shared 429 included", () => {
    const off = `We can't check a ${ID_NAMES.nin} right now. Use your ${ID_NAMES.bvn} if you verified one, or a photo of your ID. ${SAFE}`;
    expect(refusalOf("id", err("VERIFICATION_UNAVAILABLE", off, 503, { kind: "nin" }))).toEqual({ kind: "here", on: "field", text: off });
    const ip = "Too many requests. Nothing was changed. Try again later.";
    expect(refusalOf("start", err("RATE_LIMITED", ip, 429))).toEqual({ kind: "here", on: "form", text: ip });
    expect(refusalOf("id", err("RATE_LIMITED", ip, 429))).toEqual({ kind: "here", on: "field", text: ip });
    const used = `You've sent photos too many times today. Try again tomorrow. ${SAFE}`;
    expect(refusalOf("photo", err("RATE_LIMITED", used, 429))).toEqual({ kind: "here", on: "form", text: used });
    const codes = `Too many codes were sent. Wait a few minutes and try again. ${SAFE}`;
    expect(refusalOf("contact", err("RATE_LIMITED", codes, 429))).toEqual({ kind: "here", on: "form", text: codes });
    expect(refusalOf("code", err("RATE_LIMITED", codes, 429))).toEqual({ kind: "here", on: "form", text: codes });
  });

  it("keeps the API's words even where api() has its own copy for the code", () => {
    const wrong = new ApiError("CODE_INVALID", "That code isn't right. Try again.", 400, undefined, "That code isn't right. Check it, or ask for a new one.");
    expect(refusalOf("code", wrong)).toEqual({ kind: "here", on: "field", text: "That code isn't right. Check it, or ask for a new one." });
  });

  it("offers a new code when the code expired, or none is live", () => {
    expect(refusalOf("code", err("CODE_EXPIRED", "That code has expired. Ask for a new one.", 400))).toEqual({
      kind: "here",
      on: "field",
      text: "That code has expired. Ask for a new one.",
      resend: true,
    });
  });

  it("counts a no-match, and ends the attempt on detail.step dead", () => {
    expect(refusalOf("id", err("RECOVERY_NO_MATCH", NO_MATCH, 422))).toEqual({ kind: "noMatch", text: NO_MATCH });
    expect(refusalOf("id", err("RECOVERY_NO_MATCH", NO_MATCH, 422, { step: "dead" }))).toEqual({ kind: "dead" });
  });

  it("goes back to the start on an ended attempt or with recovery off, in the API's words", () => {
    const ended = `This recovery has ended. Start again to get back into your account. ${SAFE}`;
    expect(refusalOf("contact", err("RECOVERY_EXPIRED", ended, 410))).toEqual({ kind: "start", text: ended, off: false });
    const off = `Account recovery isn't available right now. ${SAFE} Email support@settleme.cash and we'll help you get back in.`;
    expect(refusalOf("start", err("RECOVERY_OFF", off, 403))).toEqual({ kind: "start", text: off, off: true });
  });

  it("resumes at detail.step on CONFLICT, calmly, and at the bank form without one", () => {
    const conflict = `That step isn't open on this recovery. ${SAFE}`;
    expect(refusalOf("id", err("CONFLICT", conflict, 409, { step: "contact" }))).toEqual({ kind: "resume", step: "contact", text: RECOVERY_COPY.resumed });
    expect(refusalOf("contact", err("CONFLICT", conflict, 409))).toEqual({ kind: "resume", step: undefined, text: RECOVERY_COPY.resumed });
    expect(refusalOf("contact", err("CONFLICT", conflict, 409, { step: "bogus" }))).toEqual({ kind: "resume", step: undefined, text: RECOVERY_COPY.resumed });
    expect(RECOVERY_COPY.resumed).toBe("You'd already got this far on this recovery, so you're back on this step. Your money is safe.");
  });

  it("takes a contact someone else holds back to the contact form, from the code step too", () => {
    const inUse = "This email or phone can't be used. Try another.";
    expect(refusalOf("contact", err("CONTACT_IN_USE", inUse, 409))).toEqual({ kind: "contact", text: inUse });
    expect(refusalOf("code", err("CONTACT_IN_USE", inUse, 409))).toEqual({ kind: "contact", text: inUse });
  });

  it("says the money is safe when no answer came at all", () => {
    for (const e of [new ApiError("NETWORK", "We couldn't reach Settle. Check your connection and try again.", 0), err("INTERNAL", "Something went wrong", 500), new Error("boom")]) {
      expect(refusalOf("bank", e)).toEqual({ kind: "here", on: "form", text: "We couldn't reach Settle just now. Your money is safe. Try again." });
    }
  });
});

describe("the ID step's words", () => {
  it("names the IDs from the country config", () => {
    expect(idHelp).toBe(`Use the ${ID_NAMES.nin} or ${ID_NAMES.bvn} you verified with. If you never verified one, use your ${ID_NAMES.nin}.`);
    expect(idLengthError("bvn", "1234")).toBe(`A ${ID_NAMES.bvn} is 11 digits. This one has 4.`);
    expect(idLengthError("nin", "12345678901")).toBeNull();
  });
});

describe("the new contact", () => {
  it("takes an email as typed, and a local phone number as E.164", () => {
    expect(contactBody("email", "  Ada@Example.com ")).toEqual({ ok: true, contact: "Ada@Example.com" });
    expect(contactBody("phone", "0812 555 3017")).toEqual({ ok: true, contact: "+2348125553017" });
    expect(contactBody("phone", "+234 812 555 3017")).toEqual({ ok: true, contact: "+2348125553017" });
  });

  it("says what is wrong before anything is sent", () => {
    expect(contactBody("email", "")).toEqual({ ok: false, error: "Enter your email." });
    expect(contactBody("email", "ada.example.com")).toEqual({ ok: false, error: "That email is missing an @." });
    expect(contactBody("email", "ada@example")).toEqual({ ok: false, error: "Check the part after the @. It should look like example.com." });
    expect(contactBody("phone", "0812 555")).toEqual({ ok: false, error: "Phone numbers here have 11 digits, like 0803 000 0000." });
  });

  it("is masked as the person typed it: an email's first letter and domain, a phone's first and last four digits", () => {
    expect(maskTyped("ada.okafor@gmail.com")).toBe("a···@gmail.com");
    expect(maskTyped("0812 555 3017")).toBe("0812 ··· 3017");
  });
});

describe("the held screen", () => {
  const now = new Date(2026, 10, 16, 14, 32, 0);
  it("keys on locked, and names a time only when /me has one", () => {
    const at = new Date(2026, 10, 17, 14, 32, 0).toISOString();
    expect(heldOf({ frozen: false, locked: true, moneyOutLockedUntil: at })).toEqual({ kind: "timed", at });
    expect(heldOf({ frozen: false, locked: true, moneyOutLockedUntil: null })).toEqual({ kind: "notime" });
    expect(heldOf({ frozen: true, locked: false, moneyOutLockedUntil: null })).toEqual({ kind: "frozen" });
    // A time alone is not a lock.
    expect(heldOf({ frozen: false, locked: false, moneyOutLockedUntil: at })).toEqual({ kind: "open" });
    expect(heldLine({ kind: "timed", at }, now)).toBe("Your money is safe. Cash-outs and sends unlock at 14:32 tomorrow.");
    expect(heldLine({ kind: "notime" }, now)).toBe("Money can't leave your account right now. Your balance is safe.");
    expect(heldLine({ kind: "frozen" }, now)).toBe("Money can't leave your account while we check something. Your balance is safe.");
    expect(heldLine({ kind: "open" }, now)).toBeNull();
  });

  it("counts down calmly to the unlock", () => {
    expect(leftText(86_400_000)).toBe("24:00:00 left");
    expect(leftText(3_723_000)).toBe("1:02:03 left");
    expect(leftText(-5)).toBe("0:00:00 left");
    expect(fromText(new Date(2026, 10, 17, 14, 32, 0).toISOString())).toBe("14:32, 17 Nov");
  });
});

describe("It wasn't me", () => {
  it("shows the view the status or the refusal names, and an unknown answer as expired", () => {
    expect(notMeViewOf("live")).toBe("live");
    expect(notMeViewOf("used")).toBe("used");
    expect(notMeViewOf("expired")).toBe("expired");
    expect(notMeViewOf("something else")).toBe("expired");
    expect(notMeViewOf(undefined)).toBe("expired");
  });
});

describe("the not-me done screen (M3)", () => {
  it("says what was put back, and an answer it can't read promises nothing", () => {
    expect(restoredOf({ frozen: true, restored: "all" })).toBe("all");
    expect(restoredOf({ frozen: true, restored: "partial" })).toBe("partial");
    expect(restoredOf({ frozen: true, restored: "none" })).toBe("none");
    expect(restoredOf({ frozen: true })).toBe("none");
    expect(restoredOf(null)).toBe("none");
  });

  it("claims the old details are back only when all of them are", () => {
    expect(NOT_ME_DONE.all).toEqual({ title: "We've stopped it. Your money is safe.", lead: "Your old sign-in details are back.", rest: "Your codes go where they went before." });
    expect(`${NOT_ME_DONE.partial.lead} ${NOT_ME_DONE.partial.rest}`).toBe("Some of your old sign-in details are back. We couldn't put the others back yet. We'll contact you.");
    expect(`${NOT_ME_DONE.none.lead} ${NOT_ME_DONE.none.rest}`).toBe("Your sign-in details weren't changed back yet. We'll contact you.");
    for (const k of ["partial", "none"] as const) {
      expect(NOT_ME_DONE[k].title).toBe("We froze your money. It's safe.");
      expect(NOT_ME_DONE[k].rest).not.toContain("codes go where they went before");
    }
    // No contact value in any of it (tools/providerNames.test.ts keeps provider names out of apps/web).
    expect(JSON.stringify(NOT_ME_DONE)).not.toMatch(/@|\+234/);
  });
});
