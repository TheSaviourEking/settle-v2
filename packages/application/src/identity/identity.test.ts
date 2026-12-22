import { rejected } from "@settle/contracts";
import { createFakeNotifier, FixedClock } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { randomBytes, randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { requestCode, verifyCode, type Contact, type IdentityDeps } from "./codes.js";
import { resolveSession, revokeSession } from "./sessions.js";

const t = useTestDb();
const EMAIL: Contact = { kind: "email", value: "ada@example.com" };
const START = new Date("2026-11-16T10:00:00Z");
const MIN = 60_000;

function setup() {
  const clock = new FixedClock(START);
  const notifier = createFakeNotifier();
  const deps: IdentityDeps = {
    uow: t.uow,
    clock,
    notifier,
    pepper: "test-pepper",
    random: {
      bytes: (n) => new Uint8Array(randomBytes(n)),
      digits: (n) => Array.from({ length: n }, () => String(randomInt(10))).join(""),
    },
  };
  return { clock, notifier, deps };
}

async function addUser(contact: Contact): Promise<string> {
  const id = "0192f0a0-0000-7000-8000-000000000001";
  await t.owner`insert into users (id, username, display_name) values (${id}, 'ada', 'Ada')`;
  await t.owner`insert into contacts (kind, value, user_id) values (${contact.kind}, ${contact.value}, ${id})`;
  return id;
}

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("expected a value");
  return v;
}

const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");
const verifyIn = { ip: "1.1.1.1", userAgent: "vitest", device: "d".repeat(43) };

describe("identity", () => {
  it("known contact gets a session; unknown gets a signup ticket", async () => {
    const { deps, notifier } = setup();
    const userId = await addUser(EMAIL);
    expect((await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" })).kind).toBe("ok");
    const code = must(await notifier.lastCode(EMAIL.value));
    const r = await verifyCode(deps, { contact: EMAIL, code, ...verifyIn });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok" || r.value.kind !== "session") throw new Error("expected session");
    expect(r.value.userId).toBe(userId);
    expect(await resolveSession(deps, r.value.token)).toEqual({ userId, sessionId: expect.any(String) });

    const stranger: Contact = { kind: "phone", value: "+2348012345678" };
    await requestCode(deps, { contact: stranger, ip: "1.1.1.1" });
    const code2 = must(await notifier.lastCode(stranger.value));
    const r2 = await verifyCode(deps, { contact: stranger, code: code2, ...verifyIn });
    expect(r2.kind === "ok" && r2.value.kind).toBe("signup");
    const [row] = await t.owner<{ n: number }[]>`select count(*)::int as n from signup_tickets`;
    expect(must(row).n).toBe(1);
  });

  it("a failed send leaves no usable code", async () => {
    const { deps } = setup();
    let sentCode = "";
    const failing: IdentityDeps = {
      ...deps,
      notifier: {
        async send(m) {
          sentCode = m.data["code"] ?? "";
          return rejected("PROVIDER_UNAVAILABLE", "down");
        },
      },
    };
    const r = await requestCode(failing, { contact: EMAIL, ip: "1.1.1.1" });
    expect(r).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(await verifyCode(deps, { contact: EMAIL, code: sentCode, ...verifyIn })).toMatchObject({
      kind: "rejected",
      code: "CODE_INVALID",
    });
    // The per-IP bucket still counts the attempt; the contact bucket does not.
    const [ip] = await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket like 'code:ip:%'`;
    expect(must(ip).n).toBe(1);
    const [row] = await t.owner<{ n: number }[]>`select count(*)::int as n from rate_events where bucket like 'code:contact:%' and refunded_at is null`;
    expect(must(row).n).toBe(0);
  });

  it("an outage never locks a person out: failed sends do not use up the contact limit", async () => {
    const { deps } = setup();
    const failing: IdentityDeps = { ...deps, notifier: { async send() { return rejected("PROVIDER_UNAVAILABLE", "down"); } } };
    for (let i = 0; i < 4; i++) {
      expect(await requestCode(failing, { contact: EMAIL, ip: `1.1.1.${i}` })).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    }
  });

  it("a failed send consumes only the new code; an earlier delivered code stays valid", async () => {
    const { deps, notifier } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const first = must(await notifier.lastCode(EMAIL.value));
    const failing: IdentityDeps = { ...deps, notifier: { async send() { return rejected("PROVIDER_UNAVAILABLE", "down"); } } };
    await requestCode(failing, { contact: EMAIL, ip: "1.1.1.1" });
    expect((await verifyCode(deps, { contact: EMAIL, code: first, ...verifyIn })).kind).toBe("ok");
  });

  it("a rejected send for another reason still reads as PROVIDER_UNAVAILABLE", async () => {
    const { deps } = setup();
    const failing: IdentityDeps = { ...deps, notifier: { async send() { return rejected("NOTIFY_REJECTED", "bad"); } } };
    expect(await requestCode(failing, { contact: EMAIL, ip: "1.1.1.1" })).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it("an unknown send outcome also leaves no usable code", async () => {
    const { deps } = setup();
    let sentCode = "";
    const failing: IdentityDeps = {
      ...deps,
      notifier: { async send(m) { sentCode = m.data["code"] ?? ""; return { kind: "unknown", evidence: "timeout" }; } },
    };
    expect(await requestCode(failing, { contact: EMAIL, ip: "1.1.1.1" })).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    expect(await verifyCode(deps, { contact: EMAIL, code: sentCode, ...verifyIn })).toMatchObject({ code: "CODE_INVALID" });
  });

  it("normalises email and rejects invalid contacts", async () => {
    const { deps, notifier } = setup();
    const r = await requestCode(deps, { contact: { kind: "email", value: "  Ada@Example.COM " }, ip: "1.1.1.1" });
    expect(r.kind).toBe("ok");
    expect(await notifier.lastCode("ada@example.com")).toMatch(/^\d{6}$/);
    for (const contact of [
      { kind: "email", value: "nope" },
      { kind: "phone", value: "08012345678" },
      { kind: "phone", value: "+0123456789" },
    ] as Contact[]) {
      expect(await requestCode(deps, { contact, ip: "1.1.1.1" })).toMatchObject({ kind: "rejected", code: "VALIDATION" });
    }
  });

  it("stores only an HMAC of the code", async () => {
    const { deps, notifier } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    const [row] = await t.owner<{ code_hmac: string }[]>`select code_hmac from sign_in_codes`;
    expect(must(row).code_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(must(row).code_hmac).not.toContain(code);
  });

  it("code expires after 10 minutes", async () => {
    const { deps, notifier, clock } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    clock.advance(10 * MIN);
    expect(await verifyCode(deps, { contact: EMAIL, code, ...verifyIn })).toMatchObject({
      kind: "rejected",
      code: "CODE_EXPIRED",
    });
  });

  it("code is valid just before expiry", async () => {
    const { deps, notifier, clock } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    clock.advance(10 * MIN - 1);
    expect((await verifyCode(deps, { contact: EMAIL, code, ...verifyIn })).kind).toBe("ok");
  });

  it("sixth wrong attempt fails even with the right code", async () => {
    const { deps, notifier } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    for (let i = 0; i < 5; i++) {
      expect(await verifyCode(deps, { contact: EMAIL, code: wrongOf(code), ...verifyIn })).toMatchObject({
        kind: "rejected",
        code: "CODE_INVALID",
      });
    }
    expect(await verifyCode(deps, { contact: EMAIL, code, ...verifyIn })).toMatchObject({
      kind: "rejected",
      code: "CODE_INVALID",
    });
  });

  it("concurrent guesses never exceed five attempts", async () => {
    const { deps, notifier } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    await Promise.all(
      Array.from({ length: 12 }, () => verifyCode(deps, { contact: EMAIL, code: wrongOf(code), ...verifyIn })),
    );
    const [row] = await t.owner<{ attempts: number }[]>`select attempts from sign_in_codes`;
    expect(must(row).attempts).toBe(5);
  });

  it("concurrent correct verifications yield exactly one session", async () => {
    const { deps, notifier } = setup();
    await addUser(EMAIL);
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => verifyCode(deps, { contact: EMAIL, code, ...verifyIn })),
    );
    expect(results.filter((r) => r.kind === "ok")).toHaveLength(1);
    const [row] = await t.owner<{ n: number }[]>`select count(*)::int as n from sessions`;
    expect(must(row).n).toBe(1);
  });

  it("code is single-use", async () => {
    const { deps, notifier } = setup();
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    expect((await verifyCode(deps, { contact: EMAIL, code, ...verifyIn })).kind).toBe("ok");
    expect(await verifyCode(deps, { contact: EMAIL, code, ...verifyIn })).toMatchObject({
      kind: "rejected",
      code: "CODE_INVALID",
    });
  });

  it("a code for one contact does not verify another", async () => {
    const { deps, notifier } = setup();
    const other: Contact = { kind: "email", value: "bob@example.com" };
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    await requestCode(deps, { contact: other, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    const otherCode = must(await notifier.lastCode(other.value));
    if (code !== otherCode) {
      expect((await verifyCode(deps, { contact: other, code, ...verifyIn })).kind).toBe("rejected");
    }
  });

  it("fourth code request in 15 minutes is RATE_LIMITED", async () => {
    const { deps, clock } = setup();
    for (let i = 0; i < 3; i++) {
      expect((await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" })).kind).toBe("ok");
    }
    expect(await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" })).toMatchObject({
      kind: "rejected",
      code: "RATE_LIMITED",
      message: "Too many code requests. Nothing was changed. Try again later.",
    });
    clock.advance(15 * MIN + 1);
    expect((await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" })).kind).toBe("ok");
  });

  it("eleventh code request from one IP in an hour is RATE_LIMITED", async () => {
    const { deps } = setup();
    for (let i = 0; i < 10; i++) {
      const contact: Contact = { kind: "email", value: `u${i}@example.com` };
      expect((await requestCode(deps, { contact, ip: "9.9.9.9" })).kind).toBe("ok");
    }
    expect(
      await requestCode(deps, { contact: { kind: "email", value: "u10@example.com" }, ip: "9.9.9.9" }),
    ).toMatchObject({ kind: "rejected", code: "RATE_LIMITED" });
  });

  it("stored session holds only the sha256 of the token", async () => {
    const { deps, notifier } = setup();
    await addUser(EMAIL);
    await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
    const code = must(await notifier.lastCode(EMAIL.value));
    const r = await verifyCode(deps, { contact: EMAIL, code, ...verifyIn });
    if (r.kind !== "ok" || r.value.kind !== "session") throw new Error("expected session");
    const { createHash } = await import("node:crypto");
    const rows = await t.owner<{ token_sha256: string; expires_at: Date }[]>`select token_sha256, expires_at from sessions`;
    expect(rows).toHaveLength(1);
    expect(must(rows[0]).token_sha256).toBe(createHash("sha256").update(r.value.token).digest("hex"));
    expect(must(rows[0]).token_sha256).not.toBe(r.value.token);
    expect(must(rows[0]).expires_at.getTime()).toBe(START.getTime() + 30 * 24 * 60 * MIN);
    expect(Buffer.from(r.value.token, "base64url")).toHaveLength(32);
  });

  it("revoked or expired session resolves to null", async () => {
    const { deps, notifier, clock } = setup();
    await addUser(EMAIL);
    const login = async () => {
      await requestCode(deps, { contact: EMAIL, ip: "1.1.1.1" });
      const code = must(await notifier.lastCode(EMAIL.value));
      const r = await verifyCode(deps, { contact: EMAIL, code, ...verifyIn });
      if (r.kind !== "ok" || r.value.kind !== "session") throw new Error("expected session");
      return r.value.token;
    };
    const token = await login();
    const live = await resolveSession(deps, token);
    expect(live).not.toBeNull();
    await revokeSession(deps, must(live ?? undefined).sessionId);
    expect(await resolveSession(deps, token)).toBeNull();

    const token2 = await login();
    expect(await resolveSession(deps, token2)).not.toBeNull();
    clock.advance(30 * 24 * 60 * MIN);
    expect(await resolveSession(deps, token2)).toBeNull();
    expect(await resolveSession(deps, "not-a-token")).toBeNull();
  });
});
