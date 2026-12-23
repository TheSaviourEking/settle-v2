import { createUnconfiguredKyc } from "@settle/application";
import { LimitsResponse, newId, RecoveryCheckupResponse, VerificationResponse, VerifyIdResponse } from "@settle/contracts";
import type { ScreeningProvider } from "@settle/ports";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { freshIp, json, ORIGIN, signUpUser, useApi, type User } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";
import { ADA_BVN, ADA_NAME, ADA_NIN } from "../testing/recovery.js";
import type { AppDeps } from "../types.js";

const api = useApi();
beforeEach(async () => {
  await seedMoneyConfig(api);
});
// The fakes' store outlives a test: the flags and the person screen are put back even when one fails.
afterEach(async () => {
  await api.composed.services.fakes?.flags.reset();
  await api.call("POST", "/v1/_test/screening/person", { json: { lastName: "Okonkwo", result: "clear" } });
});

const fakes = () => {
  const f = api.composed.services.fakes;
  if (!f) throw new Error("fakes not wired");
  return f;
};
async function knowAda(): Promise<void> {
  await fakes().kyc.setIdentity("nin", ADA_NIN, ADA_NAME);
  await fakes().kyc.setIdentity("bvn", ADA_BVN, ADA_NAME);
}
const verifyId = (u: User, body: unknown) => api.call("POST", "/v1/verify/id", { cookie: u.token, json: body, ip: freshIp() });
const view = async (u: User) => VerificationResponse.parse(await json(await api.call("GET", "/v1/verify", { cookie: u.token })));

/** The same app over other providers: what the real composition wires, or a provider a test steers. */
function appWith(over: Partial<AppDeps>) {
  const app = createApp({ ...api.composed.services, ...over });
  return (method: "GET" | "POST", path: string, u: User, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: `settle_session=${u.token}`, "x-forwarded-for": freshIp(), ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
function documentForm(address: unknown): FormData {
  const f = new FormData();
  f.set("front", new Blob([JPEG], { type: "image/jpeg" }), "front.jpg");
  f.set("selfie", new Blob([JPEG], { type: "image/jpeg" }), "selfie.jpg");
  f.set("address", typeof address === "string" ? address : JSON.stringify(address));
  return f;
}
async function submitDocument(u: User, form: FormData): Promise<Response> {
  const req = new Request("http://localhost/v1/verify/document", { method: "POST", body: form });
  const headers = new Headers(req.headers);
  headers.set("cookie", `settle_session=${u.token}`);
  headers.set("origin", ORIGIN);
  headers.set("x-forwarded-for", freshIp());
  return api.composed.app.request("/v1/verify/document", { method: "POST", headers, body: await req.arrayBuffer() });
}

describe("verification routes", () => {
  it("verify id needs a session", async () => {
    const ada = await signUpUser(api, "ada");
    expect((await api.call("POST", "/v1/verify/id", { json: { nin: ADA_NIN, bvn: ADA_BVN } })).status).toBe(401);
    expect((await api.call("GET", "/v1/verify")).status).toBe(401);
    expect((await api.call("POST", "/v1/verify/document", { json: {} })).status).toBe(401);
    expect((await api.call("GET", "/v1/limits")).status).toBe(401);
    expect((await api.call("POST", "/v1/me/recovery-checkup")).status).toBe(401);
    // A cookie session from a foreign origin is refused (CSRF).
    expect((await api.call("POST", "/v1/verify/id", { cookie: ada.token, json: { nin: ADA_NIN, bvn: ADA_BVN }, origin: "https://evil.example" })).status).toBe(403);
  });

  it("verify id takes nin and bvn and answers the Tier 2 result", async () => {
    const ada = await signUpUser(api, "ada");
    await knowAda();
    // The 11-digit rule is the use case's, in its words; a user id in the body is a 400.
    const bad = await verifyId(ada, { nin: "123", bvn: ADA_BVN });
    expect(bad.status).toBe(400);
    expect((await json(bad))["error"]).toMatchObject({ code: "VALIDATION", message: expect.stringContaining("NIN is 11 digits"), detail: { kind: "nin" } });
    expect((await verifyId(ada, { nin: ADA_NIN, bvn: ADA_BVN, userId: ada.userId })).status).toBe(400);
    expect((await verifyId(ada, { nin: ADA_NIN })).status).toBe(400);

    const res = await verifyId(ada, { nin: ADA_NIN, bvn: ADA_BVN });
    expect(res.status).toBe(200);
    expect(VerifyIdResponse.parse(await json(res))).toEqual({ tier: 2 });
    expect(await json(await api.call("GET", "/v1/me", { cookie: ada.token }))).toMatchObject({ tier: 2 });
    expect(await view(ada)).toMatchObject({ tier: 2, pending: null, inReview: false, missing: [] });
  });

  it("verify id answers tier 1 as is when the rules changed during the try: the ID is stored, nothing is raised", async () => {
    const ada = await signUpUser(api, "ada");
    await knowAda();
    await fakes().flags.set({ tier2RequiresBvn: false });
    // The flag is turned on while the try is out at the screen.
    const base = api.composed.services.screening;
    const screening: ScreeningProvider = {
      ...base,
      screenPerson: async (i) => {
        await fakes().flags.set({ tier2RequiresBvn: true });
        return base.screenPerson(i);
      },
    };
    const res = await appWith({ screening })("POST", "/v1/verify/id", ada, { nin: ADA_NIN, bvn: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tier: 1 });
    expect(await json(await api.call("GET", "/v1/me", { cookie: ada.token }))).toMatchObject({ tier: 1 });
    // Tier 1 shows nothing missing; the NIN is on file, so the next try needs only to add the BVN.
    expect(await view(ada)).toMatchObject({ tier: 1, missing: [], idKinds: ["nin", "bvn"] });
  });

  it("verify shows the missing bvn for a tier 2 user with only a NIN", async () => {
    const ada = await signUpUser(api, "ada");
    await knowAda();
    await fakes().flags.set({ tier2RequiresBvn: false });
    expect(await json(await verifyId(ada, { nin: ADA_NIN, bvn: null }))).toEqual({ tier: 2 });
    expect(await view(ada)).toMatchObject({ tier: 2, idKinds: ["nin"], missing: [] });
    await fakes().flags.set({ tier2RequiresBvn: true });
    expect(await view(ada)).toEqual({ tier: 2, pending: null, inReview: false, idKinds: ["nin", "bvn"], missing: ["bvn"], tier3Enabled: false, recoveryPhoto: true, refused: null });
  });

  it("verify shows inReview while a person screen case is open", async () => {
    const ada = await signUpUser(api, "ada");
    await knowAda();
    const screened = await api.call("POST", "/v1/_test/screening/person", { json: { lastName: "Okonkwo", result: "review" } });
    expect(screened.status).toBe(200);
    expect(await json(await verifyId(ada, { nin: ADA_NIN, bvn: ADA_BVN }))).toEqual({ review: true });
    expect(await view(ada)).toMatchObject({ tier: 1, inReview: true, pending: null });
    // Another try while a person looks is VERIFICATION_IN_REVIEW (409).
    const again = await verifyId(ada, { nin: ADA_NIN, bvn: ADA_BVN });
    expect(again.status).toBe(409);
    expect((await json(again))["error"]).toMatchObject({ code: "VERIFICATION_IN_REVIEW" });
  });

  it("verify shows inReview while an id_review case is open", async () => {
    const ada = await signUpUser(api, "ada");
    expect(await view(ada)).toMatchObject({ inReview: false });
    const s = api.composed.services;
    await s.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ada.userId, kind: "id_review", subjectId: newId(), openedAt: s.clock.now() }));
    expect(await view(ada)).toMatchObject({ inReview: true });
  });

  it("idKinds is empty when real providers have no kyc vendor", async () => {
    const ada = await signUpUser(api, "ada");
    // What the composition wires with PROVIDERS=real: no KYC vendor is chosen yet.
    const res = await appWith({ kyc: createUnconfiguredKyc() })("GET", "/v1/verify", ada);
    expect(VerificationResponse.parse(await res.json())).toMatchObject({ tier: 1, idKinds: [], recoveryPhoto: false });
  });

  it("verify document takes the photos and address as multipart, and the check shows as pending", async () => {
    const ada = await signUpUser(api, "ada");
    await knowAda();
    expect(await json(await verifyId(ada, { nin: ADA_NIN, bvn: ADA_BVN }))).toEqual({ tier: 2 });
    const address = { line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" };
    // Tier 3 off: TIER_OFF (403).
    expect((await submitDocument(ada, documentForm(address))).status).toBe(403);
    await fakes().flags.set({ tier3Enabled: true });
    // A malformed address is the use case's VALIDATION.
    const bad = await submitDocument(ada, documentForm("{not json"));
    expect(bad.status).toBe(400);
    expect((await json(bad))["error"]).toMatchObject({ code: "VALIDATION" });
    const res = await submitDocument(ada, documentForm(address));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Object.keys(body)).toEqual(["checkId"]);
    expect(await view(ada)).toMatchObject({ tier: 2, tier3Enabled: true, pending: { checkId: body["checkId"] } });
  });

  it("the document routes take photos above the JSON body limit, and refuse a body above three photos", async () => {
    const ada = await signUpUser(api, "ada");
    const photo = (bytes: number) => {
      const b = new Uint8Array(bytes);
      b.set(JPEG);
      return new Blob([b], { type: "image/jpeg" });
    };
    const form = (bytes: number) => {
      const f = documentForm({ line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" });
      f.set("front", photo(bytes), "front.jpg");
      return f;
    };
    // 200 KB is over the 64 KB JSON limit but reaches the use case (Tier 3 is off: TIER_OFF).
    const big = await submitDocument(ada, form(200 * 1024));
    expect(big.status).toBe(403);
    expect((await json(big))["error"]).toMatchObject({ code: "TIER_OFF" });
    // More than three 5 MB photos' worth is refused before it is read.
    expect((await submitDocument(ada, form(3 * 5 * 1024 * 1024 + 128 * 1024))).status).toBe(413);
    // Every other route keeps the small limit.
    expect((await api.call("POST", "/v1/verify/id", { cookie: ada.token, body: JSON.stringify({ nin: "x".repeat(70_000), bvn: null }), headers: { "content-type": "application/json" } })).status).toBe(413);
  });

  it("limits answers the limits view", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("GET", "/v1/limits", { cookie: ada.token });
    expect(res.status).toBe(200);
    const v = LimitsResponse.parse(await res.json());
    expect(v).toMatchObject({ tier: 1, out: { dailyUsd: "200000000", usedTodayUsd: "0" }, next: { tier: 2, dailyUsd: "2000000000" }, moneyOut: { frozen: false, locked: false, lockedUntil: null } });
    expect(v.tiers.map((t) => t.tier)).toEqual([1, 2, 3]);
  });

  it("the recovery checkup records when the person confirmed their contacts", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("POST", "/v1/me/recovery-checkup", { cookie: ada.token });
    expect(res.status).toBe(200);
    const body = RecoveryCheckupResponse.parse(await res.json());
    const [row] = await api.t.owner<{ recovery_checked_at: Date | null }[]>`select recovery_checked_at from users where id = ${ada.userId}`;
    expect(row?.recovery_checked_at?.toISOString()).toBe(body.checkedAt);
  });
});
