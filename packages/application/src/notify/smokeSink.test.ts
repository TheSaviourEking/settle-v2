import { ok, type Outcome } from "@settle/contracts";
import type { Notifier } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { SMOKE_RECIPIENT_SUFFIX, smokeSinkEnabled, withSmokeSink } from "./smokeSink.js";

const recorder = () => {
  const calls: { to: string }[] = [];
  const n: Notifier = { async send(m): Promise<Outcome<void>> { calls.push({ to: m.to }); return ok(undefined); } };
  return { n, calls };
};
const msg = (to: string) => ({ channel: "email" as const, to, template: "sign_in_code" as const, data: { code: "482913" } });

describe("smoke sink", () => {
  it("a smoke recipient goes to the fake store and never reaches the real sender", async () => {
    const fake = recorder(), real = recorder();
    const n = withSmokeSink(fake.n, real.n);
    await n.send(msg(`smoke-1${SMOKE_RECIPIENT_SUFFIX}`));
    await n.send(msg(`SMOKE-2${SMOKE_RECIPIENT_SUFFIX.toUpperCase()}`));
    expect(fake.calls).toHaveLength(2);
    expect(real.calls).toHaveLength(0);
  });
  it("a normal recipient goes to the real notifier and never lands in the fake store", async () => {
    const fake = recorder(), real = recorder();
    const n = withSmokeSink(fake.n, real.n);
    for (const to of ["ada@example.com", "x@smoke.settle.test.evil.com", "smoke.settle.test@example.com", "+2348000000000"]) {
      await n.send(msg(to));
    }
    expect(real.calls).toHaveLength(4);
    expect(fake.calls).toHaveLength(0);
  });
  it("is enabled only with test routes on, fake providers and SETTLE_ENV other than production", () => {
    expect(smokeSinkEnabled({ settleEnv: "staging", enableTestRoutes: true, providers: "fake" })).toBe(true);
    expect(smokeSinkEnabled({ settleEnv: "local", enableTestRoutes: true, providers: "fake" })).toBe(true);
    expect(smokeSinkEnabled({ settleEnv: "production", enableTestRoutes: true, providers: "fake" })).toBe(false);
    expect(smokeSinkEnabled({ settleEnv: "production", enableTestRoutes: true, providers: "real" })).toBe(false);
    expect(smokeSinkEnabled({ settleEnv: "staging", enableTestRoutes: false, providers: "fake" })).toBe(false);
    expect(smokeSinkEnabled({ settleEnv: "staging", enableTestRoutes: true, providers: "real" })).toBe(false);
  });
});
