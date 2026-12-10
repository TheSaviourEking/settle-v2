import { notMeToken } from "@settle/application";
import { NotMeResponse, NotMeStatusResponse } from "@settle/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { freshIp, json, signUpUser, useApi } from "../testing/harness.js";
import { seedMoneyConfig } from "../testing/money.js";
import { NEW_EMAIL, recoverAda } from "../testing/recovery.js";

const SECRET = "not-me-token-secret-0123456789abcdef";
const api = useApi({ NOT_ME_TOKEN_SECRET: SECRET });
beforeEach(async () => {
  await seedMoneyConfig(api);
});

/** Ada recovers onto a new email; answers the "It wasn't me" token of that change, as the message carries it. */
async function changed(): Promise<{ userId: string; token: string }> {
  const ada = await signUpUser(api, "ada");
  await recoverAda(api);
  const [change] = await api.t.owner<{ id: string }[]>`select id from contact_changes where user_id = ${ada.userId}`;
  if (!change) throw new Error("no contact change");
  return { userId: ada.userId, token: notMeToken(SECRET, change.id) };
}
const state = async (userId: string) => ({
  contacts: (await api.t.owner<{ value: string }[]>`select value from contacts where user_id = ${userId} order by value`).map((c) => c.value),
  frozen: (await api.t.owner<{ frozen_at: Date | null }[]>`select frozen_at from users where id = ${userId}`)[0]?.frozen_at !== null,
  undone: (await api.t.owner<{ undone_at: Date | null }[]>`select undone_at from contact_changes where user_id = ${userId}`).map((c) => c.undone_at !== null),
});
const status = async (t: string) => {
  const res = await api.call("GET", `/v1/not-me/status?t=${encodeURIComponent(t)}`, { ip: freshIp() });
  return { status: res.status, body: await json(res) };
};

describe("not-me routes", () => {
  it("not-me status does not change anything", async () => {
    const { userId, token } = await changed();
    const before = await state(userId);
    expect(before).toEqual({ contacts: [NEW_EMAIL], frozen: false, undone: [false] });
    for (let i = 0; i < 3; i++) expect(await status(token)).toEqual({ status: 200, body: { status: "live" } });
    expect(await state(userId)).toEqual(before);
    expect(NotMeStatusResponse.parse((await status("unknown-token")).body)).toEqual({ status: "expired" });
    expect((await api.call("GET", "/v1/not-me/status")).status).toBe(400);
  });

  it("not-me answers only { frozen: true, restored }", async () => {
    const { userId, token } = await changed();
    const res = await api.call("POST", "/v1/not-me", { json: { token } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(NotMeResponse.parse(JSON.parse(text))).toEqual({ frozen: true, restored: "all" });
    expect(JSON.parse(text)).toEqual({ frozen: true, restored: "all" });
    for (const secret of ["ada@example.com", NEW_EMAIL, "ada", userId, "contact"]) expect(text, secret).not.toContain(secret);
    expect(await state(userId)).toEqual({ contacts: ["ada@example.com"], frozen: true, undone: [true] });
    expect(await status(token)).toEqual({ status: 200, body: { status: "used" } });
  });

  it("a used, expired or unknown token is NOT_ME_USED (410) with detail.state", async () => {
    const { token } = await changed();
    expect((await api.call("POST", "/v1/not-me", { json: { token } })).status).toBe(200);
    const again = await api.call("POST", "/v1/not-me", { json: { token } });
    expect(again.status).toBe(410);
    expect((await json(again))["error"]).toMatchObject({ code: "NOT_ME_USED", detail: { state: "used" } });
    const unknown = await api.call("POST", "/v1/not-me", { json: { token: "x".repeat(43) } });
    expect(unknown.status).toBe(410);
    expect((await json(unknown))["error"]).toMatchObject({ code: "NOT_ME_USED", detail: { state: "expired" } });
  });

  it("not-me takes only a token, from the web origin", async () => {
    const { token } = await changed();
    for (const body of [{}, { token, userId: "x" }, { token: "" }]) expect((await api.call("POST", "/v1/not-me", { json: body })).status).toBe(400);
    expect((await api.call("POST", "/v1/not-me", { json: { token }, origin: "https://evil.example" })).status).toBe(403);
  });
});
