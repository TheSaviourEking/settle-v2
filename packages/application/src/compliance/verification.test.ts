import { createFakeKyc, FixedClock, memoryStore } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { newId } from "@settle/contracts";
import type { CaseKind, CheckStatus, KycProvider } from "@settle/ports";
import { beforeEach, describe, expect, it } from "vitest";
import { createUnconfiguredKyc } from "./unconfiguredKyc.js";
import { verificationView } from "./verification.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-08T10:00:00Z");
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: false, tier2Enabled: true, tier3Enabled: false, recoveryEnabled: true, tier2RequiresBvn: true };
const clock = new FixedClock(NOW);
const view = (kyc: KycProvider = createFakeKyc({ store: memoryStore() })) => verificationView({ uow: t.uow, clock, kyc }, ADA);

async function flags(version: number, patch: Record<string, boolean>): Promise<void> {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values ('feature_flags', ${version}, ${t.owner.json({ ...FLAGS, ...patch })}, '1970-01-01', 'seed', 'test')`;
}
const openCase = (kind: CaseKind) => t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind, subjectId: newId(), openedAt: NOW }));
const pendingCheck = (purpose: "tier2" | "tier3" | "recovery", at: Date) =>
  t.uow.run((r) =>
    r.compliance.insertCheck({ id: newId(), userId: ADA, purpose, kind: "document", number: null, providerRef: `doc_${newId()}`, status: "pending", createdAt: at, decidedAt: null, pairCheckId: null, confirmVerdict: null }),
  );

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 1)`;
  await flags(1, {});
});

describe("verificationView", () => {
  it("a Tier 1 user: both IDs asked for, nothing pending, in review or missing", async () => {
    expect(await view()).toEqual({ kind: "ok", value: { tier: 1, pending: null, inReview: false, idKinds: ["nin", "bvn"], missing: [], tier3Enabled: false, recoveryPhoto: true, refused: null } });
  });

  it("is NOT_FOUND for an unknown user", async () => {
    const r = await verificationView({ uow: t.uow, clock, kyc: createFakeKyc({ store: memoryStore() }) }, "0192f0a0-0000-7000-8000-0000000000ff");
    expect(r).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
  });

  it("asks for the NIN alone with tier2RequiresBvn off, and shows tier3Enabled", async () => {
    await flags(2, { tier2RequiresBvn: false, tier3Enabled: true });
    expect(await view()).toMatchObject({ value: { idKinds: ["nin"], tier3Enabled: true } });
  });

  it("idKinds is empty when the provider cannot answer a field the form asks for", async () => {
    expect(await view(createUnconfiguredKyc())).toMatchObject({ value: { idKinds: [] } });
    expect(await view(createFakeKyc({ store: memoryStore(), idKinds: ["bvn"] }))).toMatchObject({ value: { idKinds: [] } });
    expect(await view(createFakeKyc({ store: memoryStore(), confirmKinds: [] }))).toMatchObject({ value: { idKinds: [] } });
    // With the BVN not asked for, a provider that cannot confirm one is enough.
    await flags(2, { tier2RequiresBvn: false });
    expect(await view(createFakeKyc({ store: memoryStore(), confirmKinds: [] }))).toMatchObject({ value: { idKinds: ["nin"] } });
  });

  it("missing lists the BVN a Tier 2 user with only a NIN lacks under today's rules, and nothing at Tier 1", async () => {
    await t.uow.run((r) => r.compliance.setIdNumber(ADA, "nin", "12345678902", NOW));
    expect(await view()).toMatchObject({ value: { missing: [] } }); // Tier 1
    await t.owner`update users set tier = 2 where id = ${ADA}`;
    expect(await view()).toMatchObject({ value: { tier: 2, missing: ["bvn"] } });
    await flags(2, { tier2RequiresBvn: false });
    expect(await view()).toMatchObject({ value: { missing: [] } });
  });

  it("inReview is true only while an identity case is open", async () => {
    await openCase("receive_over_threshold");
    expect(await view()).toMatchObject({ value: { inReview: false } });
    for (const kind of ["person_screen", "document_review", "id_review"] as const) {
      await t.owner`update compliance_cases set status = 'closed', closed_at = ${NOW}, closed_by = 'test' where status = 'open'`;
      await openCase(kind);
      expect(await view(), kind).toMatchObject({ value: { inReview: true } });
    }
  });

  it("pending shows a tier check still with the provider, never a recovery check", async () => {
    await pendingCheck("recovery", new Date(NOW.getTime() - 60_000));
    expect(await view()).toMatchObject({ value: { pending: null } });
    await pendingCheck("tier3", NOW);
    const v = await view();
    expect(v).toMatchObject({ value: { pending: { since: NOW.toISOString() } } });
    expect(v.kind === "ok" && v.value.pending?.checkId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

/** The Limits page is the only place someone with no email hears that a check did not pass. */
describe("verificationView: a refused check", () => {
  const phone = () => t.owner`insert into contacts (kind, value, user_id) values ('phone', '+2348011111111', ${ADA})`;
  const check = async (o: { kind?: "document" | "nin"; purpose?: "tier2" | "tier3" | "recovery"; status?: CheckStatus; providerRef?: string | null; at?: Date; caseKind?: CaseKind }) => {
    const id = newId();
    const kind = o.kind ?? "document";
    await t.uow.run(async (r) => {
      await r.compliance.insertCheck({ id, userId: ADA, purpose: o.purpose ?? (kind === "document" ? "tier3" : "tier2"), kind, number: kind === "nin" ? "12345678902" : null, providerRef: o.providerRef === undefined ? (kind === "document" ? `doc_${id}` : null) : o.providerRef, status: o.status ?? "rejected", createdAt: o.at ?? NOW, decidedAt: o.status === "pending" ? null : NOW, pairCheckId: null, confirmVerdict: null });
      if (o.caseKind) await r.compliance.openCase({ id: newId(), userId: ADA, kind: o.caseKind, subjectId: id, openedAt: NOW });
    });
  };
  const refused = async () => {
    const r = await view();
    return r.kind === "ok" ? r.value.refused : r.kind;
  };

  beforeEach(async () => {
    await phone();
  });

  it("a refused document is shown", async () => {
    await check({});
    expect(await refused()).toBe("document");
  });

  it("a refused ID try a person looked at is shown, by what they were asked about", async () => {
    await check({ kind: "nin", caseKind: "person_screen" });
    expect(await refused()).toBe("id");
    await check({ kind: "nin", status: "mismatch", caseKind: "id_review", at: new Date(NOW.getTime() + 1000) });
    expect(await refused()).toBe("id_pair");
  });

  it("is not shown to someone with an email, who was told there", async () => {
    await check({});
    await t.owner`insert into contacts (kind, value, user_id) values ('email', 'ada@example.com', ${ADA})`;
    expect(await refused()).toBeNull();
  });

  it("is not shown for a refusal answered on the spot", async () => {
    await check({ providerRef: null });
    expect(await refused()).toBeNull();
    await check({ kind: "nin", status: "mismatch", at: new Date(NOW.getTime() + 1000) });
    expect(await refused()).toBeNull();
  });

  it("goes once a newer check is made, or the tier it was for is held", async () => {
    await check({});
    await check({ status: "pending", at: new Date(NOW.getTime() + 1000) });
    expect(await refused()).toBeNull();
    await t.owner`delete from identity_checks`;
    await check({});
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    expect(await refused()).toBeNull();
  });

  it("a recovery check is never shown", async () => {
    await check({ purpose: "recovery" });
    expect(await refused()).toBeNull();
  });
});
