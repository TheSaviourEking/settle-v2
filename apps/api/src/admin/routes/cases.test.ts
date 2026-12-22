import { newId } from "@settle/contracts";
import { describe, expect, it } from "vitest";
import { CONSOLE_NOW as NOW, useConsole } from "../../testing/console.js";

const k = useConsole();
const { api } = k;
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (res: Response): Promise<any> => res.json();
const audits = () => api.t.owner<{ action: string; admin_id: string | null; category: string | null; subject_id: string }[]>`
  select action, admin_id, category, subject_id from ops_audit where action not like 'admin:%' order by at, id`;

async function seedAda(): Promise<void> {
  await api.t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada Obi', 'ready', 2)`;
  await api.t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
}

describe("console compliance cases", () => {
  it("case close refuses a not_me case", async () => {
    await seedAda();
    const notMe = newId();
    const daily = newId();
    await api.t.uow.run(async (r) => {
      await r.compliance.openCase({ id: notMe, userId: ADA, kind: "not_me", subjectId: newId(), openedAt: NOW });
      await r.compliance.openCase({ id: daily, userId: ADA, kind: "receive_over_threshold", subjectId: "2026-12-10", openedAt: NOW });
    });
    const ops = await k.signedIn("operations");
    const refused = await k.call("POST", `/v1/cases/${notMe}/close`, ops.token, { reason: "Called the owner" });
    expect(refused.status).toBe(409);
    expect((await body(refused)).error.code).toBe("CONFLICT");
    expect((await k.call("POST", `/v1/cases/${daily}/close`, ops.token, { reason: "Salary, checked" })).status).toBe(200);
    expect((await k.call("POST", `/v1/cases/${newId()}/close`, ops.token, { reason: "x" })).status).toBe(404);
    const support = await k.signedIn("support");
    expect((await k.call("POST", `/v1/cases/${daily}/close`, support.token, { reason: "x" })).status).toBe(403);
    expect(await audits()).toEqual([{ action: "case:close", admin_id: ops.id, category: "CASE", subject_id: daily }]);
  });

  it("a decision names the case's own check and goes through settleCheck", async () => {
    await seedAda();
    const checkId = newId();
    const caseId = newId();
    await api.t.uow.run(async (r) => {
      await r.compliance.insertCheck({ id: checkId, userId: ADA, purpose: "tier3", kind: "document", number: null, providerRef: `doc_${checkId}:review`, status: "review", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
      await r.compliance.openCase({ id: caseId, userId: ADA, kind: "document_review", subjectId: checkId, openedAt: NOW });
    });
    const ops = await k.signedIn("operations");
    const wrong = await k.call("POST", `/v1/cases/${caseId}/decide`, ops.token, { checkId: newId(), decision: "reject", reason: "Blurry photo" });
    expect(wrong.status).toBe(400);
    const res = await k.call("POST", `/v1/cases/${caseId}/decide`, ops.token, { checkId, decision: "reject", reason: "Blurry photo" });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ status: "rejected" });
    expect((await api.t.owner<{ status: string }[]>`select status from compliance_cases where id = ${caseId}`)[0]?.status).toBe("closed");
    expect(await audits()).toEqual([{ action: "kyc:decide:reject", admin_id: ops.id, category: "CASE", subject_id: checkId }]);
    expect((await body(await k.call("POST", `/v1/cases/${caseId}/decide`, ops.token, { checkId, decision: "approve", reason: "x" }))).error.code).toBe("CONFLICT");
  });

  it("a review case is never closed by hand: its check is decided instead, and nothing is audited", async () => {
    await seedAda();
    const ops = await k.signedIn("operations");
    for (const kind of ["document_review", "id_review", "person_screen"] as const) {
      const id = newId();
      await api.t.uow.run((r) => r.compliance.openCase({ id, userId: ADA, kind, subjectId: newId(), openedAt: NOW }));
      const res = await k.call("POST", `/v1/cases/${id}/close`, ops.token, { reason: "Checked" });
      expect(res.status, kind).toBe(409);
      const error = (await body(res)).error;
      expect(error.code, kind).toBe("CONFLICT");
      expect(error.message, kind).toMatch(/Decide/);
      expect((await api.t.owner<{ status: string }[]>`select status from compliance_cases where id = ${id}`)[0]?.status, kind).toBe("open");
    }
    expect(await audits()).toEqual([]);
  });

  it("a release is refused in the console's own words, never the recovery module's", async () => {
    await seedAda();
    const ops = await k.signedIn("operations");
    const refusal = async (attempt: string) => (await body(await k.call("POST", `/v1/recoveries/${attempt}/release`, ops.token, { reason: "Called the old contact" }))).error;
    // Not waiting for review.
    const early = await heldAttempt("identity");
    expect(await refusal(early)).toMatchObject({ code: "CONFLICT", message: "This recovery is not waiting for review, so there is nothing to release." });
    // Waiting, but no "It wasn't me" holds it back.
    const free = await heldAttempt();
    expect(await refusal(free)).toMatchObject({ code: "CONFLICT", message: "Nothing is holding this recovery back, so there is nothing to release." });
    // Released once, then again.
    await pressedAnHourAgo();
    expect((await k.call("POST", `/v1/recoveries/${free}/release`, ops.token, { reason: "Called the old contact" })).status).toBe(200);
    expect(await refusal(free)).toMatchObject({ code: "CONFLICT", message: "This recovery was already released." });
    // On a frozen account.
    const other = await heldAttempt();
    await api.t.owner`update users set frozen_at = ${NOW} where id = ${ADA}`;
    expect(await refusal(other)).toMatchObject({ code: "CONFLICT", message: "This account is frozen. Release the recovery while unfreezing the account." });
    // Older than 7 days.
    await api.t.owner`update users set frozen_at = null where id = ${ADA}`;
    const old = await heldAttempt("awaiting_review", new Date(NOW.getTime() - 8 * 86_400_000));
    expect(await refusal(old)).toMatchObject({ code: "CONFLICT", message: "This recovery is more than 7 days old and will end on its own. The person can start again." });
    for (const m of await api.t.owner<{ note: string }[]>`select note from ops_audit where note is not null`) expect(m.note).not.toMatch(/after_not_me|sweep|awaiting_review/);
    expect((await audits()).map((a) => a.action)).toEqual(["recovery:release"]);
  });

  it("a recovery held after It wasn't me is released; an unknown one is NOT_FOUND", async () => {
    await seedAda();
    const attempt = await heldAfterNotMe();
    const ops = await k.signedIn("operations");
    expect((await k.call("POST", `/v1/recoveries/${newId()}/release`, ops.token, { reason: "Called the old contact" })).status).toBe(404);
    const res = await k.call("POST", `/v1/recoveries/${attempt}/release`, ops.token, { reason: "Called the old contact" });
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ released: true });
    expect((await api.t.owner<{ released_at: Date | null }[]>`select released_at from recovery_attempts where id = ${attempt}`)[0]?.released_at).toEqual(NOW);
    expect(await audits()).toEqual([{ action: "recovery:release", admin_id: ops.id, category: "CASE", subject_id: attempt }]);
    expect((await body(await k.call("POST", `/v1/recoveries/${attempt}/release`, ops.token, { reason: "Again" }))).error.code).toBe("CONFLICT");
  });
});

/** "It wasn't me" pressed an hour ago on a change of Ada's (account not frozen). */
async function pressedAnHourAgo(): Promise<void> {
  const change = newId();
  const at = new Date(NOW.getTime() - 3_600_000);
  await api.composed.services.uow.run(async (r) => {
    await r.recovery.insertContactChange({
      id: change, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
      notMeTokenSha256: `nm-${change}`, notMeExpiresAt: new Date(at.getTime() + 2_592_000_000), holdUntil: new Date(at.getTime() - 1), createdAt: new Date(at.getTime() - 60_000),
    });
    await r.recovery.markUndone(change, at);
  });
}

/** A recovery of Ada's at `step` (sealed through the api's uow, whose keys the admin app shares). */
async function heldAttempt(step: "identity" | "awaiting_review" = "awaiting_review", createdAt = NOW): Promise<string> {
  const attempt = newId();
  await api.composed.services.uow.run(async (r) => {
    await r.recovery.insertAttempt({ id: attempt, tokenSha256: attempt.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt });
    await r.recovery.advanceAttempt(attempt, "bank", { userId: ADA, step, ...(step === "awaiting_review" ? { identityPassedAt: NOW, newContact: { kind: "phone" as const, value: "+2348055555555" } } : {}) });
  });
  return attempt;
}

/** A change pressed "It wasn't me" an hour ago, and a recovery of Ada held at awaiting_review. */
async function heldAfterNotMe(): Promise<string> {
  await pressedAnHourAgo();
  return heldAttempt();
}
