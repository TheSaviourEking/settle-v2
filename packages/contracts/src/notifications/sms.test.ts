import { describe, expect, it } from "vitest";
import { renderNotification } from "./index.js";

const changed = { changedAt: "2026-12-08T13:32:00.000Z", until: "2026-12-09T13:32:00.000Z", token: "TKN_abc-123" };

describe("the not-me link by SMS", () => {
  it("is written without its scheme, on the app's host, port included", () => {
    const r = renderNotification("contact_changed", changed, { app: "http://localhost:3000", site: "http://localhost:3001" });
    expect(r.sms).toMatch(/ Open localhost:3000\/not-me\?t=TKN_abc-123$/);
    expect(r.text).toContain("http://localhost:3000/not-me?t=TKN_abc-123");
  });
});
