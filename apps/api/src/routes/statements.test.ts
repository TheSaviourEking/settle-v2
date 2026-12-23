import { depositAt } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { json, signUpUser, useApi, type User } from "../testing/harness.js";

const api = useApi();
let ada: User;
let bob: User;
beforeEach(async () => {
  // The api's clock in tests is the real one: the accounts are dated back so that past months exist for them.
  ada = await signUpUser(api, "ada");
  bob = await signUpUser(api, "bob");
  await api.t.owner`update users set created_at = '2025-03-10T10:00:00Z'`;
});

const read = (month: string, who?: User) => api.call("GET", `/v1/statements/${month}`, who ? { cookie: who.token } : {});

describe("GET /v1/statements/:month", () => {
  it("is 401 signed out, whatever is asked for", async () => {
    expect((await read("2025-10")).status).toBe(401);
    expect((await read("nonsense")).status).toBe(401);
  });

  it("answers the signed-in person's own month, exact and in whole cents, never cached", async () => {
    await depositAt(api.t.owner, "2025-10-05T10:00:00Z", { userId: ada.userId, amount: 12_503_000n });
    const res = await read("2025-10", ada);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const rows = (total: string, closing: string) => ({
      opening: "0",
      paidIn: { count: 1, total },
      receivedFromPeople: "0",
      cashedOut: "0",
      cashOutReturned: "0",
      cashOutReturnedLater: "0",
      returnedLaterMonth: false,
      sent: "0",
      withdrawn: "0",
      networkFees: "0",
      broughtOver: "0",
      adjustments: null,
      closing,
    });
    expect(await json(res)).toEqual({ month: "2025-10", ...rows("12503000", "12503000"), shown: rows("12500000", "12500000") });
    // Bob sees his own empty month, not Ada's: there is no way to name another person.
    const his = await json(await read(`2025-10?userId=${ada.userId}`, bob));
    expect(his).toMatchObject({ closing: "0", paidIn: { count: 0, total: "0" } });
  });

  it("is 404 for a bad month, one not ended and one before the account", async () => {
    const lagos = new Date(Date.now() + 3_600_000).toISOString().slice(0, 7);
    for (const month of [lagos, "2099-01", "2025-02", "2025-13", "2025-1", "october", "2025-10-01", "%2e%2e"]) {
      expect((await read(month, ada)).status, month).toBe(404);
    }
    expect((await read("2025-03", ada)).status).toBe(200);
  });
});
