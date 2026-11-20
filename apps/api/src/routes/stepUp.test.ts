import { describe, expect, it } from "vitest";
import { json, signUpUser, useApi } from "../testing/harness.js";

const api = useApi();
const body = { purpose: "cash_out", subjectId: "quote-1" };

describe("POST /v1/step-up/code", () => {
  it("needs a session", async () => {
    expect((await api.call("POST", "/v1/step-up/code", { json: body })).status).toBe(401);
  });

  it("sends the code to the signed-in account's own contact", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: body });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ sent: true });
    const sent = await api.composed.services.fakes?.notifier.sent();
    expect(sent?.at(-1)).toMatchObject({ to: ada.email, template: "step_up_code" });
  });

  it("rejects a body-supplied contact or any other extra field", async () => {
    const ada = await signUpUser(api, "ada");
    const before = (await api.composed.services.fakes?.notifier.sent())?.length;
    for (const extra of [{ contact: "evil@example.com" }, { userId: ada.userId }]) {
      const res = await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: { ...body, ...extra } });
      expect(res.status).toBe(400);
      expect((await json(res))["error"]).toMatchObject({ code: "VALIDATION" });
    }
    const sent = await api.composed.services.fakes?.notifier.sent();
    expect(sent?.length).toBe(before);
  });

  it("rejects an unknown purpose", async () => {
    const ada = await signUpUser(api, "ada");
    expect((await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: { ...body, purpose: "other" } })).status).toBe(400);
  });

  it("step-up code accepts purpose send and rejects purpose transfer", async () => {
    const ada = await signUpUser(api, "ada");
    for (const purpose of ["send", "withdraw", "add_withdraw_address"]) {
      expect((await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: { ...body, purpose } })).status).toBe(200);
    }
    expect((await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: { ...body, purpose: "transfer" } })).status).toBe(400);
  });

  it("refuses a cookie request from a foreign origin", async () => {
    const ada = await signUpUser(api, "ada");
    const res = await api.call("POST", "/v1/step-up/code", { cookie: ada.token, json: body, origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });
});
