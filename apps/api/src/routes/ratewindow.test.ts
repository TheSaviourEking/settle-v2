import { FixedClock } from "@settle/fakes";
import { describe, expect, it } from "vitest";
import { freshIp, signupTicket, useApi } from "../testing/harness.js";

const clock = new FixedClock(new Date());
const api = useApi({}, { clock });

describe("route rate windows", () => {
  it("a bank lookup is allowed again after the minute passes", async () => {
    const ip = freshIp();
    const ticket = await signupTicket(api);
    const headers = { "x-settle-ticket": ticket };
    const body = { bankCode: "058", accountNumber: "0123456789" };
    for (let i = 0; i < 10; i++) await api.call("POST", "/v1/banks/resolve", { json: body, ip, headers });
    expect((await api.call("POST", "/v1/banks/resolve", { json: body, ip, headers })).status).toBe(429);
    clock.advance(61_000);
    expect((await api.call("POST", "/v1/banks/resolve", { json: body, ip, headers })).status).toBe(200);
  });
});
