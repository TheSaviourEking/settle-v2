import { completeRecovery } from "@settle/application";
import { createFakeKyc, FixedClock } from "@settle/fakes";
import { newId } from "@settle/contracts";
import type { KycProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { seedUser, useWorker } from "../testing/harness.js";
import { seedConfig } from "../testing/payouts.js";
import { createKycPoll } from "./kycPoll.js";

const h = useWorker();
const NOW = new Date("2026-12-08T10:00:00Z");

beforeEach(async () => {
  h.logs.length = 0;
  await seedConfig(h);
});

async function pendingDocument(userId: string): Promise<{ id: string; ref: string }> {
  const id = newId();
  const deps = h.deps();
  const sent = await deps.kyc.submitDocument({ ref: id, front: new Uint8Array([0xff, 0xd8, 0xff]), selfie: new Uint8Array([0xff, 0xd8, 0xff]) });
  if (sent.kind !== "ok") throw new Error("fake kyc refused");
  await deps.uow.run(async (r) => {
    await r.compliance.setAddress(userId, { line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" }, NOW);
    await r.compliance.insertCheck({ id, userId, purpose: "tier3", kind: "document", number: null, providerRef: sent.value.providerRef, status: "pending", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
  });
  return { id, ref: sent.value.providerRef };
}

describe("kyc poll", () => {
  it("a pass asks the provider about pending documents and is clean when every answer came back", async () => {
    const userId = await seedUser(h);
    await h.t.owner`update users set tier = 2 where id = ${userId}`;
    const doc = await pendingDocument(userId);
    const deps = h.deps({ clock: new FixedClock(NOW) });
    expect(await createKycPoll(deps)()).toBe(true);
    const [row] = await h.t.owner<{ status: string }[]>`select status from identity_checks where id = ${doc.id}`;
    expect(row?.status).toBe("pending");
  });

  it("an unknown answer withholds the clean pass", async () => {
    const userId = await seedUser(h);
    await pendingDocument(userId);
    const unsure: KycProvider = { ...h.deps().kyc, documentResult: async () => ({ kind: "unknown", evidence: "timeout" }) };
    expect(await createKycPoll(h.deps({ clock: new FixedClock(NOW), kyc: unsure }))()).toBe(false);
  });
});

describe("kyc poll cursor", () => {
  it("checks that never resolve cannot starve the rest: the 51st is polled within two passes and gets its case", async () => {
    const userId = await seedUser(h);
    const docs: { id: string; ref: string }[] = [];
    for (let i = 0; i < 51; i++) docs.push(await pendingDocument(userId));
    const asked: string[] = [];
    const base = h.deps().kyc;
    const counting: KycProvider = {
      ...base,
      documentResult: async (ref) => {
        asked.push(ref);
        return base.documentResult(ref);
      },
    };
    const poll = createKycPoll(h.deps({ clock: new FixedClock(new Date(NOW.getTime() + 73 * 3600_000)), kyc: counting }));
    const order = await h.t.owner<{ id: string }[]>`select id from identity_checks where kind = 'document' order by created_at, id`;
    const lastId = order.at(-1)?.id;
    const lastRef = docs.find((d) => d.id === lastId)?.ref;
    expect(await poll()).toBe(true);
    expect(asked).toHaveLength(50);
    expect(asked).not.toContain(lastRef);
    expect(await poll()).toBe(true);
    expect(asked.slice(50)).toEqual([lastRef]);
    const cases = await h.t.owner<{ subject_id: string }[]>`select subject_id from compliance_cases where kind = 'document_review' and status = 'open'`;
    expect(cases.map((c) => c.subject_id)).toContain(lastId);
    expect(cases).toHaveLength(51);
    // The short page wraps the cursor: the next pass starts from the oldest again.
    expect(await poll()).toBe(true);
    expect(asked[51]).toBe(docs.find((d) => d.id === order[0]?.id)?.ref);
  });
});

describe("kyc poll: recovery completions", () => {
  const NEW_PHONE = { kind: "phone" as const, value: "+2348099999999" };

  /** A document recovery waiting at awaiting_review, its document approved by the provider with Ada's name. */
  async function awaitingRecovery(): Promise<{ attemptId: string; checkId: string; userId: string }> {
    const userId = await seedUser(h);
    const deps = h.deps();
    const checkId = newId();
    const attemptId = newId();
    const sent = await deps.kyc.submitDocument({ ref: checkId, front: new Uint8Array([0xff, 0xd8, 0xff]), selfie: new Uint8Array([0xff, 0xd8, 0xff]) });
    if (sent.kind !== "ok") throw new Error("fake kyc refused");
    await createFakeKyc({ db: h.t.db }).setDocumentResult(sent.value.providerRef, "approved", { first: "Ada", middle: null, last: "Okonkwo" });
    await deps.uow.run(async (r) => {
      await r.accounts.insertBankAccount({ userId, bankCode: "058", accountNumber: "0123456789", accountName: "ADA OKONKWO", verified: true, now: NOW });
      const [account] = await r.accounts.listBankAccountsPublic(userId);
      await r.compliance.insertCheck({ id: checkId, userId, purpose: "recovery", kind: "document", number: null, providerRef: sent.value.providerRef, status: "pending", createdAt: NOW, decidedAt: null, pairCheckId: null, confirmVerdict: null });
      await r.recovery.insertAttempt({ id: attemptId, tokenSha256: attemptId.replace(/-/g, "").padEnd(64, "0"), expiresAt: new Date(NOW.getTime() + 1_800_000), createdAt: NOW });
      await r.recovery.advanceAttempt(attemptId, "bank", { userId, bankAccountId: account?.id ?? null, step: "awaiting_review", documentCheckId: checkId, newContact: NEW_PHONE });
    });
    return { attemptId, checkId, userId };
  }
  const stepOf = async (id: string) => (await h.t.owner<{ step: string }[]>`select step from recovery_attempts where id = ${id}`)[0]?.step;
  const changes = () => h.t.owner<{ attempt_id: string }[]>`select attempt_id from contact_changes`;

  it("an approved recovery document completes the attempt in the same pass", async () => {
    const a = await awaitingRecovery();
    expect(await createKycPoll(h.deps({ clock: new FixedClock(NOW) }))()).toBe(true);
    expect(await stepOf(a.attemptId)).toBe("done");
    expect(await changes()).toEqual([{ attempt_id: a.attemptId }]);
    expect(await h.t.owner`select kind, value from contacts where user_id = ${a.userId} order by kind`).toEqual([
      { kind: "email", value: "ada@example.com" },
      { kind: "phone", value: NEW_PHONE.value },
    ]);
  });

  it("a completion that throws once after approval is completed by the next pass, exactly once", async () => {
    const a = await awaitingRecovery();
    const deps = h.deps({ clock: new FixedClock(NOW) });
    let calls = 0;
    const flaky = async (id: string) => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      return completeRecovery(deps, id);
    };
    const poll = createKycPoll(deps, flaky);
    expect(await poll()).toBe(false);
    expect(await stepOf(a.attemptId)).toBe("awaiting_review");
    expect(await h.t.owner`select status from identity_checks where id = ${a.checkId}`).toEqual([{ status: "approved" }]);
    expect(h.logs).toContainEqual(expect.objectContaining({ event: "kyc.poll", checkId: a.checkId, outcome: "error" }));
    expect(await poll()).toBe(true);
    expect(await stepOf(a.attemptId)).toBe("done");
    expect(await poll()).toBe(true);
    expect(await changes()).toEqual([{ attempt_id: a.attemptId }]);
    expect(calls).toBe(2);
  });

  it("a sweep that fails logs the attempt at error level and does not withhold the heartbeat", async () => {
    const a = await awaitingRecovery();
    await h.t.owner`update identity_checks set status = 'approved', decided_at = ${NOW} where id = ${a.checkId}`;
    h.logs.length = 0;
    const poll = createKycPoll(h.deps({ clock: new FixedClock(NOW) }), async () => {
      throw new Error("connection reset");
    });
    expect(await poll()).toBe(true);
    expect(h.logs).toContainEqual({ event: "recovery.sweep", attemptId: a.attemptId, outcome: "error", errorName: "Error" });
    expect(await stepOf(a.attemptId)).toBe("awaiting_review");
  });
});
