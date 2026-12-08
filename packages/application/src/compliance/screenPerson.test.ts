import { createFakeScreening, memoryStore } from "@settle/fakes";
import { rejected, unknown } from "@settle/contracts";
import type { ScreeningProvider } from "@settle/ports";
import { describe, expect, it } from "vitest";
import { screenPerson } from "./screenPerson.js";

const ADA = { first: "Ada", middle: null, last: "Okafor" };

describe("screenPerson", () => {
  it("clear is clear; review and blocked both wait for a person", async () => {
    const s = createFakeScreening({ store: memoryStore() });
    expect(await screenPerson(s, { name: ADA, dob: null })).toBe("clear");
    await s.flagPerson("Okafor", "review");
    expect(await screenPerson(s, { name: ADA, dob: "1990-01-01" })).toBe("review");
    await s.flagPerson("Okafor", "blocked");
    expect(await screenPerson(s, { name: ADA, dob: null })).toBe("review");
  });

  it("fails closed: unknown, a refusal or a throw is unavailable, never clear", async () => {
    const s = createFakeScreening({ store: memoryStore() });
    await s.setUnrecognisedPersonResult("Okafor");
    expect(await screenPerson(s, { name: ADA, dob: null })).toBe("unavailable");
    const refusing: ScreeningProvider = { ...s, screenPerson: async () => rejected("BAD_INPUT", "no") };
    expect(await screenPerson(refusing, { name: ADA, dob: null })).toBe("unavailable");
    const timingOut: ScreeningProvider = { ...s, screenPerson: async () => unknown("timeout") };
    expect(await screenPerson(timingOut, { name: ADA, dob: null })).toBe("unavailable");
    const throwing: ScreeningProvider = { ...s, screenPerson: async () => Promise.reject(new Error("boom")) };
    expect(await screenPerson(throwing, { name: ADA, dob: null })).toBe("unavailable");
  });

  it("screens the person in Nigeria with the looked-up name and date of birth", async () => {
    const seen: unknown[] = [];
    const s = createFakeScreening({ store: memoryStore() });
    const spy: ScreeningProvider = { ...s, screenPerson: async (i) => (seen.push(i), s.screenPerson(i)) };
    await screenPerson(spy, { name: ADA, dob: "1990-01-01" });
    expect(seen).toEqual([{ name: ADA, dob: "1990-01-01", country: "NG" }]);
  });
});
