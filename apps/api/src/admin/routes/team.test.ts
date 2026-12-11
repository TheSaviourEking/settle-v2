import { rejected } from "@settle/contracts";
import { fakePasskey } from "@settle/fakes";
import { describe, expect, it } from "vitest";
import { useConsole } from "../../testing/console.js";

const k = useConsole();
const { api } = k;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (res: Response): Promise<any> => res.json();
const roleOf = async (id: string) => (await api.t.owner<{ role: string; status: string }[]>`select role, status from admins where id = ${id}`)[0];

describe("console team", () => {
  it("an invite answers sent, or the join link once when the email could not be sent; the link is never logged", async () => {
    const owner = await k.signedIn("owner");
    const sent = await k.call("POST", "/v1/team/invites", owner.token, { email: "nkem@settle.test", name: "Nkem", role: "support", reason: "New support hire" });
    expect(sent.status).toBe(200);
    expect(await body(sent)).toEqual({ adminId: expect.any(String), sent: true });

    k.sendAnswers(rejected("NOTIFY_REJECTED", "bounced"));
    const unsent = await k.call("POST", "/v1/team/invites", owner.token, { email: "ifeoma@settle.test", name: "Ifeoma", role: "operations", reason: "New operations hire" });
    expect(unsent.status).toBe(200);
    const u = await body(unsent);
    expect(u).toEqual({ adminId: expect.any(String), sent: false, link: expect.stringMatching(/^https:\/\/admin\.settle\.test\/admin\/join#t=[A-Za-z0-9_-]{43}$/) });
    const token = (u.link as string).split("#t=")[1] ?? "";
    expect(JSON.stringify(k.logged)).not.toContain(token);
    // Operations cannot manage the team.
    const ops = await k.signedIn("operations");
    expect((await k.call("POST", "/v1/team/invites", ops.token, { email: "x@settle.test", name: "X", role: "support", reason: "x" })).status).toBe(403);
  });

  it("an owner changes another admin's role and disables them, but never their own role", async () => {
    const owner = await k.signedIn("owner");
    const support = await k.signedIn("support");
    expect(await body(await k.call("PATCH", `/v1/team/${support.id}`, owner.token, { role: "operations", reason: "Promoted" }))).toEqual({ before: "support", after: "operations" });
    expect(await roleOf(support.id)).toEqual({ role: "operations", status: "active" });
    const own = await k.call("PATCH", `/v1/team/${owner.id}`, owner.token, { role: "support", reason: "Stepping back" });
    expect(own.status).toBe(403);
    expect((await body(own)).error.code).toBe("ADMIN_FORBIDDEN");
    expect(await body(await k.call("POST", `/v1/team/${support.id}/disable`, owner.token, { reason: "Left the company" }))).toEqual({ sessionsEnded: 1 });
    expect(await roleOf(support.id)).toEqual({ role: "operations", status: "disabled" });
    // Their session is gone.
    expect((await k.call("GET", "/v1/me", support.token)).status).toBe(401);
  });

  it("an admin adds a passkey without a reason and revokes one with a reason", async () => {
    const ro = await k.signedIn("read_only");
    const opts = await body(await k.call("POST", "/v1/passkeys/options", ro.token, {}));
    expect(opts).toMatchObject({ challengeId: expect.any(String), options: expect.any(Object) });
    const added = await k.call("POST", "/v1/passkeys/verify", ro.token, { challengeId: opts.challengeId, response: fakePasskey(`cred-second-${ro.id}`), name: "Phone" });
    expect(added.status).toBe(200);
    const { passkeyId } = await body(added);
    expect((await body(await k.call("DELETE", `/v1/passkeys/${passkeyId}`, ro.token, {}))).error.code).toBe("ADMIN_REASON_REQUIRED");
    expect(await body(await k.call("DELETE", `/v1/passkeys/${passkeyId}`, ro.token, { reason: "Lost the phone" }))).toEqual({ revoked: true });
    const actions = await api.t.owner<{ action: string }[]>`select action from ops_audit where admin_id = ${ro.id} and action like 'admin:passkey:%' order by at, id`;
    expect(actions.map((a) => a.action)).toEqual(["admin:passkey:add", "admin:passkey:revoke"]);
  });
});
