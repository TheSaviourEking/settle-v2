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
    await r.compliance.insertCheck({ id, userId, purpose: "tier3", kind: "document", number: null, providerRef: sent.value.providerRef, status: "pending", createdAt: NOW, decidedAt: null });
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
