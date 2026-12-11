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

/** A change pressed "It wasn't me" an hour ago (account not frozen), and a recovery of Ada held at awaiting_review. */
async function heldAfterNotMe(): Promise<string> {
  const change = newId();
  const at = new Date(NOW.getTime() - 3_600_000);
  const attempt = newId();
  await api.composed.services.uow.run(async (r) => {
    await r.recovery.insertContactChange({
      id: change, userId: ADA, attemptId: newId(), oldContacts: [{ kind: "email", value: "ada@example.com" }], newContact: { kind: "email", value: "thief@new.example" },
      notMeTokenSha256: `nm-${change}`, notMeExpiresAt: new Date(at.getTime() + 2_592_000_000), holdUntil: new Date(at.getTime() - 1), createdAt: new Date(at.getTime() - 60_000),
    });
    await r.recovery.markUndone(change, at);
    await r.recovery.insertAttempt({ id: attempt, tokenSha256: attempt.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
    await r.recovery.advanceAttempt(attempt, "bank", { userId: ADA, step: "awaiting_review", identityPassedAt: NOW, newContact: { kind: "phone", value: "+2348055555555" } });
  });
  return attempt;
}
