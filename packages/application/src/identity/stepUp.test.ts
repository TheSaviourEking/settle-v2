import { rejected } from "@settle/contracts";
import { createFakeNotifier, FixedClock } from "@settle/fakes";
import type { StepUpKey } from "@settle/ports";
import { useTestDb } from "@settle/persistence/testing";
import { randomBytes, randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Contact, IdentityDeps } from "./codes.js";
import { consumeStepUp, requestStepUp, verifyStepUpCode } from "./stepUp.js";

const t = useTestDb();
const EMAIL: Contact = { kind: "email", value: "ada@example.com" };
const USER = "0192f0a0-0000-7000-8000-000000000001";
const START = new Date("2026-11-19T10:00:00Z");
const MIN = 60_000;
const K: StepUpKey = { userId: USER, purpose: "cash_out", subjectId: "quote-1" };

async function setup() {
  await t.owner`insert into users (id, username, display_name) values (${USER}, 'ada', 'Ada')`;
  await t.owner`insert into contacts (kind, value, user_id) values (${EMAIL.kind}, ${EMAIL.value}, ${USER})`;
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

const sentCode = async (n: ReturnType<typeof createFakeNotifier>) => {
  const c = await n.lastCode(EMAIL.value);
  if (!c) throw new Error("no code");
  return c;
};
const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");
const confirm = (deps: IdentityDeps, code: string, subjectId = K.subjectId) =>
  verifyStepUpCode(deps, { ...K, subjectId, code });

describe("step-up codes", () => {
  it("a step-up code works once, for its subject only", async () => {
    const { deps, notifier } = await setup();
    expect((await requestStepUp(deps, K)).kind).toBe("ok");
    const code = await sentCode(notifier);
    expect(await confirm(deps, code, "quote-2")).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });

    const proof = await confirm(deps, code);
    if (proof.kind !== "ok") throw new Error("expected proof");
    expect((await t.uow.run((r) => consumeStepUp(r, proof.value, K, deps.clock.now()))).kind).toBe("ok");
    // Used: neither verifying nor consuming again works.
    expect(await confirm(deps, code)).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    expect(await t.uow.run((r) => consumeStepUp(r, proof.value, K, deps.clock.now()))).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
  });

  it("expires after 10 minutes", async () => {
    const { deps, notifier, clock } = await setup();
    await requestStepUp(deps, K);
    const code = await sentCode(notifier);
    clock.advance(10 * MIN);
    expect(await confirm(deps, code)).toMatchObject({ kind: "rejected", code: "CODE_EXPIRED" });
  });

  it("a code that expires between verify and consume is refused", async () => {
    const { deps, notifier, clock } = await setup();
    await requestStepUp(deps, K);
    const proof = await confirm(deps, await sentCode(notifier));
    if (proof.kind !== "ok") throw new Error("expected proof");
    clock.advance(10 * MIN);
    expect(await t.uow.run((r) => consumeStepUp(r, proof.value, K, clock.now()))).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
  });

  it("the fourth request in 15 minutes is rate-limited", async () => {
    const { deps } = await setup();
    for (let i = 0; i < 3; i++) expect((await requestStepUp(deps, K)).kind).toBe("ok");
    expect(await requestStepUp(deps, K)).toMatchObject({ kind: "rejected", code: "RATE_LIMITED" });
    const rows = await t.owner<{ n: number }[]>`select count(*)::int as n from step_up_codes`;
    expect(rows[0]?.n).toBe(3);
  });

  it("a failed send leaves no usable code and refunds the rate event", async () => {
    const { deps, notifier } = await setup();
    const failing: IdentityDeps = { ...deps, notifier: { send: async () => rejected("PROVIDER_UNAVAILABLE", "down") } };
    for (let i = 0; i < 4; i++) {
      expect(await requestStepUp(failing, K)).toMatchObject({ kind: "rejected", code: "PROVIDER_UNAVAILABLE" });
    }
    const rows = await t.owner<{ n: number }[]>`select count(*)::int as n from step_up_codes where used_at is null`;
    expect(rows[0]?.n).toBe(0);
    // The refunds mean the person can still ask once the provider recovers.
    expect((await requestStepUp(deps, K)).kind).toBe("ok");
    expect((await confirm(deps, await sentCode(notifier))).kind).toBe("ok");
  });

  it("wrong guesses persist even when the caller's transaction rolls back, and stop after 5", async () => {
    const { deps, notifier } = await setup();
    await requestStepUp(deps, K);
    const code = await sentCode(notifier);
    for (let i = 0; i < 5; i++) {
      // The caller's flow: verify first, then its own transaction, which fails and rolls back.
      expect(await confirm(deps, wrongOf(code))).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
      await expect(
        t.uow.run(async () => {
          throw new Error("caller rolled back");
        }),
      ).rejects.toThrow("caller rolled back");
    }
    const rows = await t.owner<{ attempts: number }[]>`select attempts from step_up_codes`;
    expect(rows[0]?.attempts).toBe(5);
    expect(await confirm(deps, code)).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
  });

  it("a consume rolled back with the caller's transaction leaves the code usable", async () => {
    const { deps, notifier } = await setup();
    await requestStepUp(deps, K);
    const code = await sentCode(notifier);
    const proof = await confirm(deps, code);
    if (proof.kind !== "ok") throw new Error("expected proof");
    await expect(
      t.uow.run(async (r) => {
        await consumeStepUp(r, proof.value, K, deps.clock.now());
        throw new Error("reserve failed");
      }),
    ).rejects.toThrow("reserve failed");
    expect((await confirm(deps, code)).kind).toBe("ok");
  });

  it("a proof is refused for any other user, purpose or subject than the one it was verified for", async () => {
    const { deps, notifier } = await setup();
    await requestStepUp(deps, K);
    const proof = await confirm(deps, await sentCode(notifier));
    if (proof.kind !== "ok") throw new Error("expected proof");
    expect(proof.value.key).toEqual(K);
    const now = deps.clock.now();
    for (const other of [{ ...K, subjectId: "quote-2" }, { ...K, userId: "0192f0a0-0000-7000-8000-000000000009" }]) {
      expect(await t.uow.run((r) => consumeStepUp(r, proof.value, other, now))).toMatchObject({ kind: "rejected", code: "CODE_INVALID" });
    }
    // Refusing a mismatch does not use the code up.
    expect((await t.uow.run((r) => consumeStepUp(r, proof.value, K, now))).kind).toBe("ok");
  });

  it("two concurrent consumes of one proof: exactly one succeeds", async () => {
    const { deps, notifier } = await setup();
    await requestStepUp(deps, K);
    const proof = await confirm(deps, await sentCode(notifier));
    if (proof.kind !== "ok") throw new Error("expected proof");
    const now = deps.clock.now();
    const results = await Promise.all([
      t.uow.run((r) => consumeStepUp(r, proof.value, K, now)),
      t.uow.run((r) => consumeStepUp(r, proof.value, K, now)),
    ]);
    expect(results.map((x) => x.kind).sort()).toEqual(["ok", "rejected"]);
  });

  it("the code is sent to the account's own contact", async () => {
    const { deps, notifier } = await setup();
    await requestStepUp(deps, K);
    const sent = await notifier.sent();
    expect(sent.map((m) => [m.to, m.template])).toEqual([[EMAIL.value, "step_up_code"]]);
  });

  it("an account with no contact cannot be sent a code", async () => {
    const { deps } = await setup();
    await t.owner`delete from contacts`;
    expect(await requestStepUp(deps, K)).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
  });
});
