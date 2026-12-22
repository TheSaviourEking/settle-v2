import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/(app)/settings/push-card/route";
import { needsSession } from "./hosts";

const APP = "https://app.settleme.cash";
const post = (headers: Record<string, string>, url = "http://web:3000/settings/push-card") => POST(new Request(url, { method: "POST", headers }));
afterEach(() => void vi.unstubAllEnvs());

describe("POST /settings/push-card", () => {
  it("sets a long-lived, host-only cookie the page can read, Secure where the app is https", async () => {
    vi.stubEnv("WEB_ORIGIN", APP);
    const res = post({ origin: APP });
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toBe("settle_push_card=no; Path=/; Max-Age=34560000; SameSite=Lax; Secure");
  });
  it("leaves Secure off where the app is plain http", () => {
    vi.stubEnv("WEB_ORIGIN", "http://app.localhost:3000");
    expect(post({ origin: "http://app.localhost:3000" }).headers.get("set-cookie")).toBe("settle_push_card=no; Path=/; Max-Age=34560000; SameSite=Lax");
  });
  it("refuses any other origin, and none at all", () => {
    vi.stubEnv("WEB_ORIGIN", APP);
    for (const headers of [{ origin: "https://settleme.cash" }, { origin: "https://evil.example" }, { origin: "null" }, {}]) {
      const res = post(headers);
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });
  it("with no address configured, takes only the page's own host", () => {
    vi.stubEnv("WEB_ORIGIN", "");
    expect(post({ origin: "http://localhost:3000", host: "localhost:3000" }).status).toBe(204);
    expect(post({ origin: "https://evil.example", host: "localhost:3000" }).status).toBe(403);
  });
  it("sits behind sign-in, under a name nobody can take", () => {
    expect(needsSession("/settings/push-card")).toBe(true);
  });
});
