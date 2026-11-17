import { FixedClock } from "@settle/fakes";
import { describe, expect, it } from "vitest";
import { freshIp, useApi } from "../testing/harness.js";

const clock = new FixedClock(new Date());
const api = useApi({}, { clock });

describe("route rate windows", () => {
  it("a bank lookup is allowed again after the minute passes", async () => {
    const ip = freshIp();
    const body = { bankCode: "058", accountNumber: "0123456789" };
    for (let i = 0; i < 10; i++) await api.call("POST", "/v1/banks/resolve", { json: body, ip });
    expect((await api.call("POST", "/v1/banks/resolve", { json: body, ip })).status).toBe(429);
    clock.advance(61_000);
    expect((await api.call("POST", "/v1/banks/resolve", { json: body, ip })).status).toBe(200);
  });
});
