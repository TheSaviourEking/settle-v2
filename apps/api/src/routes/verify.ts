import { submitTier3, verificationView, verifyTier2 } from "@settle/application";
import { VerifyIdBody } from "@settle/contracts";
import type { DeclaredAddress } from "@settle/ports";
import { Hono } from "hono";
import { logOf } from "../log.js";
import { parseJson, unwrap } from "../middleware/errors.js";
import { limitByIp, RATE } from "../middleware/rateLimit.js";
import { requireSession } from "../middleware/session.js";
import { jsonField, parseUpload, photosOf } from "../middleware/upload.js";
import type { AppDeps, AppEnv } from "../types.js";

/**
 * Settings > Verify: Tier 2 (NIN and BVN) and Tier 3 (an ID document and an address). The user is the session's.
 * Each try can make a paid call, so after the session each spends the per-IP `kyc` bucket (D6) before anything else.
 */
export function verifyRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const session = requireSession(deps);
  const kycByIp = limitByIp(deps, RATE.kyc);

  app.get("/verify", session, async (c) => c.json(unwrap(await verificationView(deps, c.get("userId")))));

  // The 11-digit and required-BVN rules are the use case's, so its words are answered. `{ tier: 1 }` is answered as
  // is: the ID was stored but the rules in force ask for more, so nothing was raised.
  app.post("/verify/id", session, kycByIp, async (c) => {
    const body = await parseJson(c, VerifyIdBody);
    const r = unwrap(await verifyTier2({ ...deps, log: logOf(deps) }, c.get("userId"), { nin: body.nin, bvn: body.bvn }));
    return c.json("review" in r ? { review: true as const } : { tier: r.tier });
  });

  // Multipart: `front`, `selfie` and optional `back` photos, and `address` as a JSON field. The use case checks
  // the address (`parseAddress`) and the photos.
  app.post("/verify/document", session, kycByIp, async (c) => {
    const form = await parseUpload(c);
    const photos = await photosOf(form);
    const r = unwrap(await submitTier3({ ...deps, log: logOf(deps) }, c.get("userId"), { address: jsonField(form, "address") as DeclaredAddress, ...photos }));
    return c.json({ checkId: r.checkId });
  });

  return app;
}
