import { FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { getNotificationPrefs, setNotificationPrefs } from "./prefs.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-000000000001";
const BOB = "0192f0a0-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-22T10:00:00Z");
const DEFAULTS = { requests: true, limits: true, statement: true, hideAmounts: false };
const deps = () => ({ uow: t.uow, clock: new FixedClock(NOW) });

beforeEach(async () => {
  await t.owner`insert into users (id, username, display_name) values (${ADA}, 'ada', 'Ada'), (${BOB}, 'bob', 'Bob')`;
});

describe("notification preferences", () => {
  it("no row reads as the defaults", async () => {
    expect(await getNotificationPrefs(deps(), ADA)).toEqual(DEFAULTS);
    expect(await t.owner`select * from notification_prefs`).toHaveLength(0);
  });

  it("changes only the switches given, on a first write and after", async () => {
    expect(await setNotificationPrefs(deps(), ADA, { requests: false })).toEqual({ ...DEFAULTS, requests: false });
    expect(await setNotificationPrefs(deps(), ADA, { hideAmounts: true })).toEqual({ ...DEFAULTS, requests: false, hideAmounts: true });
    expect(await setNotificationPrefs(deps(), ADA, { requests: true })).toEqual({ ...DEFAULTS, hideAmounts: true });
    expect(await getNotificationPrefs(deps(), ADA)).toEqual({ ...DEFAULTS, hideAmounts: true });
    expect(await getNotificationPrefs(deps(), BOB)).toEqual(DEFAULTS);
    expect(await t.owner`select user_id, updated_at from notification_prefs`).toEqual([{ user_id: ADA, updated_at: NOW }]);
  });

  it("two first writes at once both land", async () => {
    await Promise.all([setNotificationPrefs(deps(), ADA, { requests: false }), setNotificationPrefs(deps(), ADA, { limits: false })]);
    expect(await getNotificationPrefs(deps(), ADA)).toEqual({ ...DEFAULTS, requests: false, limits: false });
  });
});
