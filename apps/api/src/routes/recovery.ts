import { detailOf, recoveryBank, recoveryContact, recoveryDocument, recoveryIdentity, recoveryStatus, recoveryVerify, startRecovery, type RecoveryDeps } from "@settle/application";
import { RecoveryBankBody, RecoveryContactBody, RecoveryIdentityBody, RecoveryVerifyBody, type Outcome, type RecoveryStep } from "@settle/contracts";
import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { logOf } from "../log.js";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { deviceOf, dropReplacedPush, originIfPresent, setDeviceCookie, setSessionCookie } from "../middleware/session.js";
import { parseUpload, photosOf } from "../middleware/upload.js";
import type { AppDeps, AppEnv } from "../types.js";
import { toContact, userAgentOf } from "./auth.js";

/** The attempt's token. Recovery routes find the attempt by it and nothing else: never a user id from a request. */
export const RECOVERY_COOKIE = "settle_recovery";

/**
 * The cookie's options, set and cleared with the same ones. Its path is the browser-facing one
 * (`${PUBLIC_API_PREFIX}/recovery`, `/api/v1/recovery` by default): the proxy strips `/api` before the app sees a
 * request, and a cookie scoped to the app's own `/v1/recovery` would never be sent back by the browser.
 */
export const recoveryCookieOpts = (publicApiPrefix: string) => ({ httpOnly: true, secure: true, sameSite: "Strict", path: `${publicApiPrefix}/recovery` }) as const;

const tokenOf = (c: Context): string => getCookie(c, RECOVERY_COOKIE) ?? "";

/**
 * Account recovery for someone who lost their sign-in contact (unauthenticated). The cookie is set on start and
 * cleared when the attempt is done, dead or gone. Every step answers `{ step }` and nothing else: no user id,
 * name or contact, masked or not (pre-flight C18, C24). Start and the reload read also answer `photo`, whether the
 * photo-of-ID route is offered (the provider's, the same for every account). The use cases decide every refusal;
 * the routes only add the per-IP limits and the cookies.
 */
export function recoveryRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const origin = originIfPresent(deps.env.webOrigin);
  const kycByIp = limitByIp(deps, RATE.kyc);
  const rdeps: RecoveryDeps = { ...deps, log: logOf(deps) };
  const cookieOpts = recoveryCookieOpts(deps.env.publicApiPrefix);
  const clearRecoveryCookie = (c: Context): void => void deleteCookie(c, RECOVERY_COOKIE, cookieOpts);

  /** `{ step }` only. An attempt that ended (done, dead, expired or unknown) takes its cookie with it. */
  const answer = (c: Context, o: Outcome<{ step: RecoveryStep }>) => {
    if (o.kind === "rejected" && (o.code === "RECOVERY_EXPIRED" || detailOf(o)?.["step"] === "dead")) clearRecoveryCookie(c);
    const { step } = unwrap(o);
    if (step === "done" || step === "dead") clearRecoveryCookie(c);
    return c.json({ step });
  };

  // `{ photo }` and the cookie: the client shows the bank form next. The 10-per-IP-per-hour limit lives only here (C19).
  app.post("/recovery/start", origin, limitByIp(deps, RATE.recoveryStart), async (c) => {
    const { token, expiresAt, photo } = unwrap(await startRecovery(rdeps));
    const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - deps.clock.now().getTime()) / 1000));
    setCookie(c, RECOVERY_COOKIE, token, { ...cookieOpts, maxAge });
    return c.json({ photo });
  });

  // For a page reload: the step the attempt is at (none at the bank form), as the step routes answer it, and `photo`.
  app.get("/recovery", limitByIp(deps, RATE.publicRead), async (c) => {
    const o = await recoveryStatus(rdeps, tokenOf(c));
    if (o.kind === "rejected" && o.code === "RECOVERY_EXPIRED") clearRecoveryCookie(c);
    const { step, photo } = unwrap(o);
    if (step === "done" || step === "dead") clearRecoveryCookie(c);
    return c.json(step === undefined ? { photo } : { step, photo });
  });

  // Each try resolves an account with the bank directory: limited like `/banks/resolve`, in the same bucket.
  app.post("/recovery/bank", origin, limitByIp(deps, RATE.bankResolve), async (c) => {
    const body = await parseJson(c, RecoveryBankBody);
    return answer(c, await recoveryBank(rdeps, tokenOf(c), body));
  });

  app.post("/recovery/identity", origin, kycByIp, async (c) => {
    const body = await parseJson(c, RecoveryIdentityBody);
    return answer(c, await recoveryIdentity(rdeps, tokenOf(c), body));
  });

  // Multipart: `front`, `selfie` and optional `back`.
  app.post("/recovery/document", origin, kycByIp, async (c) => {
    const photos = await photosOf(await parseUpload(c));
    return answer(c, await recoveryDocument(rdeps, tokenOf(c), photos));
  });

  app.post("/recovery/contact", origin, async (c) => {
    const body = await parseJson(c, RecoveryContactBody);
    return answer(c, await recoveryContact(rdeps, tokenOf(c), toContact(body.contact)));
  });

  // On `done` with a session: the session cookie, never the token in a body (pre-flight C24).
  app.post("/recovery/verify", origin, async (c) => {
    const body = await parseJson(c, RecoveryVerifyBody);
    const device = deviceOf(c, deps.random, deps.env.webOrigin);
    const o = await recoveryVerify(rdeps, tokenOf(c), { code: body.code, userAgent: userAgentOf(c.req.header("user-agent")), device });
    if (o.kind === "ok" && o.value.session !== undefined) {
      await dropReplacedPush(c, deps);
      setSessionCookie(c, o.value.session);
      setDeviceCookie(c, device, deps.env.webOrigin);
    }
    return answer(c, o);
  });

  return app;
}
