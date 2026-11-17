import { describe, expect, it } from "vitest";
import { appPasswordFrom, DEV_APP_PASSWORD } from "./appPassword.js";

describe("appPasswordFrom (migrate-cli)", () => {
  it("uses DATABASE_APP_PASSWORD whenever it is set", () => {
    for (const NODE_ENV of ["production", "development", "test", undefined]) {
      expect(appPasswordFrom({ NODE_ENV, DATABASE_APP_PASSWORD: "s3cret" })).toBe("s3cret");
    }
  });
  it("falls back to the known development password only in development and test", () => {
    expect(DEV_APP_PASSWORD).toBe("settle_app");
    expect(appPasswordFrom({ NODE_ENV: "development" })).toBe(DEV_APP_PASSWORD);
    expect(appPasswordFrom({ NODE_ENV: "test", DATABASE_APP_PASSWORD: "" })).toBe(DEV_APP_PASSWORD);
  });
  it("fails fast anywhere else rather than create a login with a known password", () => {
    for (const NODE_ENV of ["production", "staging", "", undefined]) {
      expect(() => appPasswordFrom({ NODE_ENV, DATABASE_APP_PASSWORD: "" }), String(NODE_ENV)).toThrow(/DATABASE_APP_PASSWORD/);
      expect(() => appPasswordFrom({ NODE_ENV }), String(NODE_ENV)).toThrow(/DATABASE_APP_PASSWORD/);
    }
  });
});
