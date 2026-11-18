import { describe, expect, it } from "vitest";
import { appPasswordFrom, DEV_APP_PASSWORD } from "./appPassword.js";

const strong = "x".repeat(24);

describe("appPasswordFrom (migrate-cli)", () => {
  it("falls back to the known development password only in local and ci", () => {
    expect(DEV_APP_PASSWORD).toBe("settle_app");
    for (const SETTLE_ENV of ["local", "ci"]) {
      expect(appPasswordFrom({ SETTLE_ENV })).toBe(DEV_APP_PASSWORD);
      expect(appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: "" })).toBe(DEV_APP_PASSWORD);
      expect(appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: "s3cret" })).toBe("s3cret");
    }
  });
  it("refuses the dev password outside local and ci", () => {
    for (const SETTLE_ENV of ["staging", "production"]) {
      expect(() => appPasswordFrom({ SETTLE_ENV }), SETTLE_ENV).toThrow(/DATABASE_APP_PASSWORD/);
      expect(() => appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: "" }), SETTLE_ENV).toThrow(/DATABASE_APP_PASSWORD/);
      expect(() => appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: DEV_APP_PASSWORD }), SETTLE_ENV).toThrow(/DATABASE_APP_PASSWORD/);
      expect(() => appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: "x".repeat(23) }), SETTLE_ENV).toThrow(/24/);
      expect(appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: strong })).toBe(strong);
    }
  });
  it("fails fast when SETTLE_ENV is unset or unknown", () => {
    for (const SETTLE_ENV of ["", "development", undefined]) {
      expect(() => appPasswordFrom({ SETTLE_ENV, DATABASE_APP_PASSWORD: strong }), String(SETTLE_ENV)).toThrow(/SETTLE_ENV/);
      expect(() => appPasswordFrom({ SETTLE_ENV }), String(SETTLE_ENV)).toThrow(/SETTLE_ENV/);
    }
  });
});
