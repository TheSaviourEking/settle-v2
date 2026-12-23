import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import {
  fitWithin,
  limitsCopy,
  loadFailure,
  missingIdLine,
  missingLede,
  returnPath,
  RETURN_LABEL,
  tier3Entry,
  tierRequiredLine,
  tierRows,
  verifiedDaily,
  verifiedLine,
  verifyBody,
  verifyEntry,
  verifyHref,
  verifyMoreLine,
  verifyPromptOf,
  verifyRefusal,
  type LimitsView,
  type VerificationView,
} from "./verify";

const SAFE = "Your balance and limits are unchanged.";
const TAIL = `${SAFE} Getting paid is never paused by a limit.`;

const view = (o: Partial<VerificationView> = {}): VerificationView => ({
  tier: 1,
  pending: null,
  inReview: false,
  idKinds: ["nin", "bvn"],
  missing: [],
  tier3Enabled: true,
  recoveryPhoto: true,
  refused: null,
  ...o,
});

const limits = (o: Partial<LimitsView> = {}): LimitsView => ({
  tier: 1,
  out: { dailyUsd: "200000000", perTxUsd: "200000000", usedTodayUsd: "50000000", remainingUsd: "150000000", resetsAt: new Date(2026, 11, 11, 0, 0).toISOString() },
  tiers: [
    { tier: 1, dailyUsd: "200000000", label: "Bank name verified" },
    { tier: 2, dailyUsd: "2000000000", label: "NIN and BVN" },
    { tier: 3, dailyUsd: "10000000000", label: "ID document" },
  ],
  next: { tier: 2, dailyUsd: "2000000000" },
  moneyOut: { frozen: false, locked: false, lockedUntil: null },
  ...o,
});

const refusal = (code: string, message: string, detail?: Record<string, string>, status = 422) => new ApiError(code, message, status, detail);

describe("limits", () => {
  it("limits copy shows used of daily and the reset time", () => {
    const c = limitsCopy(limits());
    expect(c.left).toBe("$150.00");
    expect(c.used).toBe("$50.00 used of $200.00");
    expect(c.resets).toBe("Resets at midnight");
    expect(c.share).toBe(75);
    // A reset that is not the person's own midnight names the time.
    const later = limitsCopy(limits({ out: { ...limits().out, resetsAt: new Date(2026, 11, 11, 1, 0).toISOString() } }));
    expect(later.resets).toBe("Resets at 01:00");
    // Nothing left is an empty meter, never a negative one.
    expect(limitsCopy(limits({ out: { ...limits().out, usedTodayUsd: "200000000", remainingUsd: "0" } })).share).toBe(0);
  });

  it("each tier says what it unlocks and what can be done next", () => {
    expect(tierRows(limits(), view()).map((r) => [r.tier, r.daily, r.state])).toEqual([
      [1, "$200", "here"],
      [2, "$2,000", "verify"],
      [3, "$10,000", "after-tier-2"],
    ]);
    const t2 = limits({ tier: 2 });
    expect(tierRows(t2, view({ tier: 2 })).map((r) => r.state)).toEqual(["done", "here", "add-document"]);
    expect(tierRows(t2, view({ tier: 2, missing: ["bvn"] }))[2]?.state).toBe("needs-ids");
    expect(tierRows(t2, view({ tier: 2, inReview: true }))[2]?.state).toBe("checking");
    expect(tierRows(t2, view({ tier: 2, pending: { checkId: "c", since: "2026-12-10T10:00:00Z" } }))[2]?.state).toBe("checking");
    expect(tierRows(t2, view({ tier: 2, tier3Enabled: false }))[2]?.state).toBe("not-open");
    // An open case comes first at every tier: Tier 1 sees its Tier 2 row being checked, not a Verify button.
    expect(tierRows(limits(), view({ inReview: true })).map((r) => r.state)).toEqual(["here", "checking", "after-tier-2"]);
    expect(tierRows(limits(), view({ pending: { checkId: "c", since: "2026-12-10T10:00:00Z" } }))[1]?.state).toBe("checking");
    expect(tierRows(t2, view({ tier: 2, missing: ["bvn"], inReview: true }))[2]?.state).toBe("checking");
    expect(tierRows(limits({ tier: 3 }), view({ tier: 3 })).map((r) => r.state)).toEqual(["done", "done", "here"]);
    expect(tierRows(limits(), view())[1]?.what).toBe("Your NIN and BVN. Takes about two minutes.");
  });
});

describe("verify routing", () => {
  it("routes by tier, as the one way in", () => {
    expect(verifyEntry(view({ tier: 3 }))).toEqual({ at: "verified", tier: 3 });
    expect(verifyEntry(view({ tier: 2, inReview: true }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 2, pending: { checkId: "c", since: "2026-12-10T10:00:00Z" } }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 2, missing: ["bvn"] }))).toEqual({ at: "missing", missing: ["bvn"] });
    expect(verifyEntry(view({ tier: 2 }))).toEqual({ at: "tier3" });
    expect(verifyEntry(view({ tier: 2, tier3Enabled: false }))).toEqual({ at: "verified", tier: 2 });
    expect(verifyEntry(view({ tier: 1 }))).toEqual({ at: "form" });
    // An open case comes first at every tier: never the empty form while a person is checking.
    expect(verifyEntry(view({ tier: 1, inReview: true }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 1, pending: { checkId: "c", since: "2026-12-10T10:00:00Z" } }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 1, inReview: true, idKinds: [] }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 2, inReview: true, missing: ["bvn"] }))).toEqual({ at: "review" });
    expect(verifyEntry(view({ tier: 3, inReview: true }))).toEqual({ at: "review" });
    // Nothing the provider can answer: the "can't check" panel, without a call.
    expect(verifyEntry(view({ tier: 1, idKinds: [] }))).toEqual({ at: "off" });
    expect(verifyEntry(view({ tier: 2, missing: ["bvn"], idKinds: [] }))).toEqual({ at: "off" });
  });

  it("the return path accepts only the three flows", () => {
    expect(returnPath("/cash-out")).toBe("/cash-out");
    expect(returnPath("/send")).toBe("/send");
    expect(returnPath("/settings/crypto")).toBe("/settings/crypto");
    for (const bad of [null, undefined, "", "/home", "https://evil.example/cash-out", "//evil.example", "/cash-out/../home", "/send?x=1", "/Send", " /send"]) {
      expect(returnPath(bad)).toBeNull();
    }
    expect(RETURN_LABEL["/cash-out"]).toBe("Back to your cash out");
    expect(RETURN_LABEL["/send"]).toBe("Back to your send");
    expect(RETURN_LABEL["/settings/crypto"]).toBe("Back to sending to a wallet");
    expect(verifyHref("/cash-out")).toBe("/settings/verify?return=/cash-out");
    expect(verifyHref(null)).toBe("/settings/verify");
  });
});

describe("the verify form", () => {
  it("the verify form posts nin and bvn from idKinds", () => {
    expect(verifyBody(["nin", "bvn"], { nin: "12345678902", bvn: "22190457731" })).toEqual({ nin: "12345678902", bvn: "22190457731" });
    // No BVN asked: null, whatever was typed before the rules changed.
    expect(verifyBody(["nin"], { nin: "12345678902", bvn: "22190457731" })).toEqual({ nin: "12345678902", bvn: null });
    // Spaces and dashes typed with the number are not sent.
    expect(verifyBody(["nin", "bvn"], { nin: " 123-4567-8902 ", bvn: "2219 0457 731" })).toEqual({ nin: "12345678902", bvn: "22190457731" });
  });

  it("the missing-ID line names each missing ID", () => {
    expect(missingIdLine(["bvn"])).toBe("Add your BVN.");
    expect(missingIdLine(["nin"])).toBe("Add your NIN.");
    expect(missingIdLine(["nin", "bvn"])).toBe("Add your NIN and BVN.");
  });

  it("a { tier: 1 } answer says nothing was raised", () => {
    expect(verifyMoreLine("200000000")).toBe("We saved your NIN. Your limit stays at $200 a day until your BVN is checked too.");
  });

  it("the verified line names the IDs, or the document, and the new limit", () => {
    expect(verifiedLine(2, ["nin", "bvn"], "Ada Okonkwo", "2000000000")).toBe("Your NIN and BVN matched your bank name, Ada Okonkwo. Cash out and send up to $2,000 a day.");
    expect(verifiedLine(2, ["nin"], "Ada Okonkwo", "2000000000")).toBe("Your NIN matched your bank name, Ada Okonkwo. Cash out and send up to $2,000 a day.");
    // The new limit is not known (the re-read failed): no figure, never the old one.
    expect(verifiedLine(2, ["nin"], "Ada Okonkwo", null)).toBe("Your NIN matched your bank name, Ada Okonkwo.");
    expect(verifiedLine(3, ["nin", "bvn"], "Ada Okonkwo", "10000000000")).toBe(
      "A person checked your ID document and selfie against your bank name, Ada Okonkwo. Cash out and send up to $10,000 a day.",
    );
  });

  it("verify maps each error code to the Task 11 copy", () => {
    const support = "support@settleme.cash";
    // The name on the NIN: the API's words, then the support line (the one extra), on the NIN field.
    const nomatch = verifyRefusal(
      refusal("ID_MISMATCH", `The name on that NIN doesn't match the name on your bank account, so we couldn't verify it. ${SAFE}`, { kind: "nin" }),
    );
    expect(nomatch).toEqual({
      field: "nin",
      text: `The name on that NIN doesn't match the name on your bank account, so we couldn't verify it. ${SAFE} If it should match, email ${support}.`,
    });
    // The BVN pair: on the BVN field, with the support address already in the API's words.
    const other = `That BVN doesn't belong to the person on that NIN, so we couldn't verify it. If your BVN and NIN records differ, email ${support}. ${SAFE}`;
    expect(verifyRefusal(refusal("ID_MISMATCH", other, { kind: "bvn" }))).toEqual({ field: "bvn", text: other });
    // A held number: as it comes, no support line.
    const held = `That isn't the NIN already on your account. ${SAFE}`;
    expect(verifyRefusal(refusal("ID_MISMATCH", held, { kind: "nin", reason: "held" }))).toEqual({ field: "nin", text: held });
    // detail.kind names the field for each kind.
    for (const kind of ["nin", "bvn"] as const) {
      const name = kind === "nin" ? "NIN" : "BVN";
      const nf = `We couldn't find that ${name}. Check the number and try again. ${SAFE}`;
      expect(verifyRefusal(refusal("ID_NOT_FOUND", nf, { kind }))).toEqual({ field: kind, text: nf });
      const used = `That ${name} is already verified on another Settle account. ${SAFE} If it's yours, email ${support}.`;
      expect(verifyRefusal(refusal("ID_IN_USE", used, { kind }, 409))).toEqual({ field: kind, text: used });
      const invalid = `A ${name} is 11 digits. Check it and try again. ${SAFE}`;
      expect(verifyRefusal(refusal("VALIDATION", invalid, { kind }, 400))).toEqual({ field: kind, text: invalid });
      const unchecked = `We couldn't check your number right now, and this try doesn't count. ${SAFE} Try again shortly.`;
      expect(verifyRefusal(refusal("VERIFICATION_UNAVAILABLE", unchecked, { kind }, 503))).toEqual({ field: kind, text: unchecked });
    }
    // A screen with no answer names no kind: on the form.
    const screen = `We couldn't check your number right now, and this try doesn't count. ${SAFE} Try again shortly.`;
    expect(verifyRefusal(refusal("VERIFICATION_UNAVAILABLE", screen, undefined, 503))).toEqual({ field: null, text: screen });
    // Switched off: a step the provider can't answer (with kind) and the tier itself (no kind).
    expect(verifyRefusal(refusal("VERIFICATION_UNAVAILABLE", "We can't check this right now. Your balance is safe.", { kind: "bvn" }, 503))).toEqual({
      field: "bvn",
      text: "We can't check this right now. Your balance is safe.",
    });
    const off = `Verifying your NIN and BVN isn't available right now. ${SAFE}`;
    expect(verifyRefusal(refusal("TIER_OFF", off, undefined, 403))).toEqual({ field: null, text: off });
    const inReview = `We're already checking your details, and the result will show in Settle. ${SAFE}`;
    expect(verifyRefusal(refusal("VERIFICATION_IN_REVIEW", inReview, undefined, 409))).toEqual({ field: null, text: inReview });
    // The three RATE_LIMITED copies: daily tries, the call budget, and one at a time; and the per-IP limit.
    for (const t of [
      `You've used today's tries. You can try again after midnight, Lagos time. ${TAIL}`,
      `You've reached the most checks we can run for you in a day. Try again in 24 hours. ${TAIL}`,
      `Wait a minute and try again. ${SAFE}`,
      "Too many requests. Nothing was changed. Try again later.",
    ]) {
      expect(verifyRefusal(refusal("RATE_LIMITED", t, undefined, 429))).toEqual({ field: null, text: t });
    }
    // An unknown kind never marks a field.
    expect(verifyRefusal(refusal("VALIDATION", "x", { kind: "passport" }, 400)).field).toBeNull();
    // No answer at all: nothing changed, in words that say so.
    for (const e of [new ApiError("NETWORK", "We couldn't reach Settle. Check your connection and try again.", 0), new ApiError("INTERNAL", "boom", 500), new Error("x")]) {
      expect(verifyRefusal(e)).toEqual({ field: null, text: `We couldn't check your details just now. ${SAFE} Try again.` });
    }
  });
});

describe("the in-flow verify prompt", () => {
  const over = (code: string, detail: Record<string, string>) => refusal(code, "server words", detail);

  it("asks for the Tier 2 IDs; the API's words already say what is left today", () => {
    expect(verifyPromptOf(over("LIMIT_EXCEEDED", { remainingUsd: "150000000", verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" }), "/cash-out")).toEqual({
      text: "Verify your NIN and BVN to raise it to $2,000 a day.",
      href: "/settings/verify?return=/cash-out",
    });
    expect(verifyPromptOf(over("AMOUNT_TOO_LARGE", { verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin" }), "/send")).toEqual({
      text: "Verify your NIN to raise it to $2,000 a day.",
      href: "/settings/verify?return=/send",
    });
  });

  it("the verify prompt words a Tier 3 hint with and without verifyIds", () => {
    expect(verifyPromptOf(over("AMOUNT_TOO_LARGE", { verifyTier: "3", verifyDailyUsd: "10000000000", verifyIds: "nin,bvn" }), "/send")?.text).toBe(
      "Verify your NIN and BVN, then add an ID document, to raise it to $10,000 a day.",
    );
    expect(verifyPromptOf(over("LIMIT_EXCEEDED", { remainingUsd: "0", verifyTier: "3", verifyDailyUsd: "10000000000" }), "/settings/crypto")).toEqual({
      text: "Add an ID document to raise it to $10,000 a day.",
      href: "/settings/verify?return=/settings/crypto",
    });
  });

  it("is nothing without a verifyDailyUsd, or for anything that is not a refusal", () => {
    expect(verifyPromptOf(over("LIMIT_EXCEEDED", { remainingUsd: "150000000" }), "/cash-out")).toBeNull();
    expect(verifyPromptOf(over("LIMIT_EXCEEDED", { verifyTier: "2", verifyDailyUsd: "lots" }), "/cash-out")).toBeNull();
    expect(verifyPromptOf(new Error("x"), "/cash-out")).toBeNull();
    expect(verifyPromptOf(undefined, "/send")).toBeNull();
    // An unknown ID kind is left out of the words; none left falls back to the country's Tier 2 IDs.
    expect(verifyPromptOf(over("AMOUNT_TOO_LARGE", { verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "passport" }), "/send")?.text).toBe(
      "Verify your NIN and BVN to raise it to $2,000 a day.",
    );
  });
});

describe("photos", () => {
  it("fits a photo within 2000 px on its longer side, never enlarging it", () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 1500, height: 2000 });
    expect(fitWithin(1200, 900)).toEqual({ width: 1200, height: 900 });
    expect(fitWithin(4001, 3)).toEqual({ width: 2000, height: 1 });
  });
});

describe("loadFailure", () => {
  it("keeps the API's words, ended, and says nothing changed", () => {
    expect(loadFailure(new ApiError("NOT_FOUND", "Not found", 404))).toBe("Not found. Your balance and limits are unchanged.");
    expect(loadFailure(new ApiError("NETWORK", "x", 0))).toBe(`We couldn't check your details just now. ${SAFE} Try again.`);
  });

  it("shows the shared 429, and a message that already says where the money is, as it comes", () => {
    const tooMany = "Too many requests. Nothing was changed. Try again later.";
    expect(loadFailure(new ApiError("RATE_LIMITED", tooMany, 429))).toBe(tooMany);
    expect(loadFailure(new ApiError("ACCOUNT_FROZEN", "Your account is on hold. Your balance is safe.", 403))).toBe("Your account is on hold. Your balance is safe.");
    expect(loadFailure(new ApiError("WITHDRAWALS_OFF", "Sending to a crypto wallet is not available yet. Your balance is unchanged.", 409))).toBe(
      "Sending to a crypto wallet is not available yet. Your balance is unchanged.",
    );
  });
});

describe("after a verify", () => {
  it("the verified figure is the new tier's, never the old one when the re-read fails", () => {
    const fresh = limits({ tier: 2, out: { ...limits().out, dailyUsd: "2000000000" } });
    expect(verifiedDaily(fresh, 2, true)).toBe("2000000000");
    // The re-read failed: the tier table the page already holds says what Tier 2 allows.
    expect(verifiedDaily(limits(), 2, false)).toBe("2000000000");
    // No row for the new tier: no number at all, rather than the old one.
    expect(verifiedDaily(limits({ tiers: [{ tier: 1, dailyUsd: "200000000", label: "Bank name verified" }] }), 2, false)).toBeNull();
  });

  it("says why a missing ID is asked for, from the IDs today's rules ask for", () => {
    expect(missingLede(view({ tier: 2, missing: ["bvn"] }))).toBe("Your limits stay the same. Nigerian rules ask for both your NIN and your BVN.");
    expect(missingLede(view({ tier: 2, missing: ["nin"], idKinds: ["nin"] }))).toBe("Your limits stay the same. Nigerian rules ask for your NIN.");
    // The provider can answer nothing right now, but the rules still ask for the BVN that is missing.
    expect(missingLede(view({ tier: 2, missing: ["bvn"], idKinds: [] }))).toBe("Your limits stay the same. Nigerian rules ask for both your NIN and your BVN.");
  });
});

describe("the Tier 3 step", () => {
  const pending = { checkId: "c", since: "2026-12-10T10:00:00Z" };
  it("opens only for Tier 2 with nothing missing; a document with the provider is 'sent', any other open case the review copy", () => {
    expect(tier3Entry(view({ tier: 2 }))).toBe("address");
    expect(tier3Entry(view({ tier: 2, pending }))).toBe("sent");
    // inReview does not say which kind of case is open (id_review, person_screen, document_review): the generic copy.
    expect(tier3Entry(view({ tier: 2, inReview: true }))).toBe("review");
    expect(tier3Entry(view({ tier: 2, inReview: true, pending }))).toBe("review");
    expect(tier3Entry(view({ tier: 1 }))).toBe("away");
    expect(tier3Entry(view({ tier: 1, inReview: true }))).toBe("away");
    expect(tier3Entry(view({ tier: 2, missing: ["bvn"] }))).toBe("away");
    expect(tier3Entry(view({ tier: 2, tier3Enabled: false }))).toBe("away");
    expect(tier3Entry(view({ tier: 3 }))).toBe("away");
  });
});

describe("the Tier 1 crypto disclosure", () => {
  it("TIER_REQUIRED says which IDs reach which tier, from the refusal's detail", () => {
    const tierRequired = (detail?: Record<string, string>) =>
      new ApiError("TIER_REQUIRED", "Sending to a crypto wallet needs Tier 2. Your balance is unchanged. Getting paid is never paused by a limit.", 403, detail);
    expect(tierRequiredLine(tierRequired({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin,bvn" }))).toBe("Verify your NIN and BVN to reach Tier 2, $2,000 a day.");
    expect(tierRequiredLine(tierRequired({ verifyTier: "2", verifyDailyUsd: "2000000000", verifyIds: "nin" }))).toBe("Verify your NIN to reach Tier 2, $2,000 a day.");
    // No hint (no tier above is open): the API's words stand alone.
    expect(tierRequiredLine(tierRequired())).toBeNull();
    expect(tierRequiredLine(tierRequired({ verifyTier: "2", verifyDailyUsd: "lots", verifyIds: "nin" }))).toBeNull();
    expect(tierRequiredLine(new ApiError("WITHDRAWALS_OFF", "Sending to a crypto wallet is not available yet. Your balance is unchanged.", 409))).toBeNull();
  });
});
