import { inviteFromCli } from "@settle/application";
import { loadAdminEnv } from "@settle/config";
import { FixedClock } from "@settle/fakes";
import { createLogger } from "@settle/observability";
import type { Notifier } from "@settle/ports";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { useApi } from "../testing/harness.js";
import { HOSTS, providerFetch } from "../testing/providerFetch.js";
import { composeAdmin, type ComposedAdmin } from "./compose.js";

/**
 * A registration recorded once with a software authenticator for RP `admin.settle.test` at origin
 * `https://admin.settle.test` (the WebAuthn adapter's own fixture). Only the real adapter, bound to that RP id and
 * origin, verifies it.
 */
type Ceremony = { challenge: string; origin: string; rpId: string; response: unknown };
const FIXTURE = new URL("../../../../packages/adapter-webauthn/src/fixtures/passkey.json", import.meta.url);
const REG = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { registration: Ceremony }).registration;

const NOW = new Date("2026-12-10T10:00:00Z");
const api = useApi();
const clock = new FixedClock(NOW);
const notifier: Notifier = { send: async () => ({ kind: "ok", value: undefined }) };
const quiet = createLogger({ service: "admin", env: "ci", sink: () => {} });
let ipN = 0;

function adminFor(origin: string, rpId: string): Promise<ComposedAdmin> {
  const env = loadAdminEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    EMAIL_PROVIDER: "fake",
    DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused",
    ADMIN_ORIGIN: origin,
    ADMIN_RP_ID: rpId,
    TRUST_PROXY: "true",
  });
  // No `passkeys`: the composition root picks the verifier itself.
  return composeAdmin(env, { db: api.t.adminDb, clock: { now: () => clock.now() }, notifier, logger: quiet });
}

function post(admin: ComposedAdmin, origin: string, path: string, json: unknown): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", origin, "x-settle-admin": "1", "x-forwarded-for": `192.0.2.${(ipN++ % 250) + 1}` });
  return Promise.resolve(admin.app.request(path, { method: "POST", headers, body: JSON.stringify(json) }));
}

/** Invites `email`, opens the join, and pins the stored challenge to the recorded one; returns what verify needs. */
async function joinWithRecordedChallenge(admin: ComposedAdmin, origin: string, email: string) {
  const inv = await inviteFromCli(
    { uow: api.t.adminUow, clock, random: admin.services.random, adminOrigin: origin },
    { email, name: "Nkem", role: "owner", actor: "ops-cli:test", note: "first owner" },
  );
  if (inv.kind !== "ok") throw new Error("invite");
  const token = new URLSearchParams(new URL(inv.value.link).hash.slice(1)).get("t") ?? "";
  const res = await post(admin, origin, "/v1/join/options", { token });
  expect(res.status).toBe(200);
  const opened = (await res.json()) as { challengeId: string; options: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  await api.t.owner`update webauthn_challenges set challenge = ${REG.challenge} where id = ${opened.challengeId}`;
  return { token, opened };
}

describe("composeAdmin", () => {
  it("the admin compose wires the webauthn adapter with ADMIN_RP_ID and ADMIN_ORIGIN", async () => {
    const admin = await adminFor(REG.origin, REG.rpId);
    try {
      const { token, opened } = await joinWithRecordedChallenge(admin, REG.origin, "owner@settle.test");
      // The adapter's own options: bound to ADMIN_RP_ID, user verification required, discoverable, no attestation.
      expect(opened.options).toMatchObject({
        rp: { id: REG.rpId },
        attestation: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      });
      const res = await post(admin, REG.origin, "/v1/join/verify", { token, challengeId: opened.challengeId, response: REG.response });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { admin: { name: string } }).admin.name).toBe("Nkem");
    } finally {
      await admin.close();
    }
  });

  it("the same recorded passkey does not verify for another ADMIN_RP_ID and ADMIN_ORIGIN", async () => {
    const origin = "https://admin.other.test";
    const admin = await adminFor(origin, "admin.other.test");
    try {
      const { token, opened } = await joinWithRecordedChallenge(admin, origin, "owner2@settle.test");
      expect(opened.options).toMatchObject({ rp: { id: "admin.other.test" } });
      const res = await post(admin, origin, "/v1/join/verify", { token, challengeId: opened.challengeId, response: REG.response });
      expect(res.status).not.toBe(200);
      expect(await api.t.owner`select 1 from admins where email = 'owner2@settle.test' and status = 'active'`).toHaveLength(0);
    } finally {
      await admin.close();
    }
  });

  it("emails through ZeptoMail with the site's and the app's addresses in the message", async () => {
    const env = loadAdminEnv({
      NODE_ENV: "test",
      SETTLE_ENV: "ci",
      EMAIL_PROVIDER: "zeptomail",
      ZEPTOMAIL_TOKEN: "synthetic-zepto-token",
      ZEPTOMAIL_HOST: HOSTS.zepto,
      ZEPTOMAIL_FROM_EMAIL: "no-reply@settle.test",
      DATABASE_ADMIN_URL: "postgres://unused:unused@localhost:1/unused",
      ADMIN_ORIGIN: REG.origin,
      ADMIN_RP_ID: REG.rpId,
      SITE_ORIGIN: "https://public.settle.test",
      TRUST_PROXY: "true",
    });
    const p = providerFetch();
    const admin = await composeAdmin(env, { db: api.t.adminDb, logger: quiet, fetch: p.fetch });
    try {
      const data = { inviter: "Ada", role: "Support", link: `${env.adminOrigin}/join#t=abc` };
      expect((await admin.services.notifier.send({ channel: "email", to: "new@settle.test", template: "admin_invite", data })).kind).toBe("ok");
      const mail = p.calls.find((c) => c.host === HOSTS.zepto)?.body ?? "";
      expect(mail).toContain("https://public.settle.test/m/settle.png");
      expect(mail).toContain(`${env.adminOrigin}/join#t=abc`);
    } finally {
      await admin.close();
    }
  });
});
