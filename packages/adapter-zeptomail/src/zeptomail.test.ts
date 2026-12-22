import type { Logger } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { createZeptoMailEmail } from "./email.js";
import emailFx from "./fixtures/email_request.json" with { type: "json" };

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { f, calls };
}
function logger() {
  const lines: string[] = [];
  const rec = (e: string, f?: Record<string, unknown>) => lines.push(JSON.stringify([e, f]));
  const log: Logger = { info: rec, warn: rec, error: rec, child: () => log };
  return { log, lines };
}
const mail = { to: "ada@example.com", subject: "Your Settle code is 482 913", text: "Your Settle code is 482 913", html: "<p>Your Settle code is 482 913</p>" };
const mkEmail = (f: typeof fetch, log: Logger, timeoutMs?: number, host?: string) =>
  createZeptoMailEmail({ token: "test-token", fromEmail: "no-reply@example.com", fromName: "Settle", fetch: f, log, ...(timeoutMs ? { timeoutMs } : {}), ...(host ? { host } : {}) });

describe("zeptomail email", () => {
  it("sends the exact request", async () => {
    const { f, calls } = fakeFetch(() => new Response("{}", { status: 201 }));
    expect((await mkEmail(f, logger().log).send(mail)).kind).toBe("ok");
    expect(calls[0]?.url).toBe(emailFx.url);
    expect(calls[0]?.init.headers).toEqual(emailFx.headers);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(emailFx.body);
  });
  it("uses the configured host", async () => {
    const { f, calls } = fakeFetch(() => new Response("{}", { status: 201 }));
    await mkEmail(f, logger().log, undefined, "api.zeptomail.eu").send(mail);
    expect(calls[0]?.url).toBe("https://api.zeptomail.eu/v1.1/email");
  });
  it("401 is PROVIDER_UNAVAILABLE and the vendor text does not cross the port", async () => {
    const { f } = fakeFetch(() => new Response(JSON.stringify({ message: "Key not found VENDOR_TEXT" }), { status: 401 }));
    const r = await mkEmail(f, logger().log).send(mail);
    expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(JSON.stringify(r)).not.toContain("VENDOR_TEXT");
  });
  it("400 is NOTIFY_REJECTED", async () => {
    const { f } = fakeFetch(() => new Response("{}", { status: 400 }));
    expect(await mkEmail(f, logger().log).send(mail)).toMatchObject({ kind: "rejected", code: "NOTIFY_REJECTED" });
  });
  it("a 429 and a connection never made are PROVIDER_UNAVAILABLE: definitely not sent", async () => {
    const limited = await mkEmail(fakeFetch(() => new Response("{}", { status: 429 })).f, logger().log).send(mail);
    expect(limited).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    for (const code of ["ECONNREFUSED", "ENOTFOUND"]) {
      const f = (async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("VENDOR_TEXT"), { code }) }); }) as unknown as typeof fetch;
      const r = await mkEmail(f, logger().log).send(mail);
      expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
      expect(JSON.stringify(r)).not.toContain("VENDOR_TEXT");
    }
  });
  it("a connection lost after it was made is unknown", async () => {
    const f = (async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET", syscall: "read" }) }); }) as unknown as typeof fetch;
    expect((await mkEmail(f, logger().log).send(mail)).kind).toBe("unknown");
  });
  it("503 is unknown", async () => {
    const { f } = fakeFetch(() => new Response("{}", { status: 503 }));
    expect((await mkEmail(f, logger().log).send(mail)).kind).toBe("unknown");
  });
  it("a timeout is unknown", async () => {
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(init.signal?.reason)))) as unknown as typeof fetch;
    expect((await mkEmail(f, logger().log, 20).send(mail)).kind).toBe("unknown");
  });
  it("a network error is unknown", async () => {
    const f = (async () => { throw new TypeError("boom"); }) as unknown as typeof fetch;
    expect((await mkEmail(f, logger().log).send(mail)).kind).toBe("unknown");
  });
  it("logs neither the code nor the recipient", async () => {
    const { log, lines } = logger();
    for (const status of [201, 401, 503]) await mkEmail(fakeFetch(() => new Response("{}", { status })).f, log).send(mail);
    const all = lines.join("\n");
    expect(all).not.toContain("482");
    expect(all).not.toContain("ada@example.com");
  });
});
