import { FixedClock } from "@settle/fakes";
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
