import {
  addUserNote,
  checkNote,
  confirmContactsFromConsole,
  freezeUser,
  reprovisionUserWallet,
  revealUserField,
  unfreezeFromConsole,
  unlockUserCodes,
  type UserActionDeps,
} from "@settle/application";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError, parseJson, unwrap } from "../../middleware/errors.js";
import { logOf } from "../../log.js";
import { requireWrite } from "../middleware/adminSession.js";
import { reasonOf } from "../middleware/audit.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

const Reason = z.object({ reason: z.unknown() });
/** At most 20 held recoveries released in one unfreeze: a user never has more held. */
const Unfreeze = Reason.extend({ release: z.array(z.string().min(1).max(64)).max(20).optional() });
const Confirm = Reason.extend({ keep: z.union([z.literal("current"), z.object({ snapshotOf: z.string().uuid() })]) });
const Reveal = Reason.extend({ field: z.string().min(1).max(64) });
const Note = z.object({ text: z.unknown() });

/** A note's text, checked as a reason is (D17: no ID, account or phone number, no date, no email), in a note's words. */
function noteTextOf(body: { text?: unknown }): string {
  const c = checkNote(typeof body.text === "string" ? body.text : undefined);
  if ("note" in c) return c.note;
  if (c.error === "pii") throw new ApiError("ADMIN_REASON_PII", "Name things by id: a note can't hold an ID, account or phone number, a date or an email.", undefined, { kind: c.kind });
  if (c.error === "too_long") throw new ApiError("ADMIN_REASON_REQUIRED", "Keep the note under 500 characters.", undefined, { max: "500" });
  throw new ApiError("ADMIN_REASON_REQUIRED", "Write the note first.");
}

/**
 * A user's actions (D21): freeze, unfreeze, confirm contacts, unlock codes, provision the wallet again, add a note and
 * reveal one personal field. Each needs its permission and, but for a note, sudo; each use case writes its own audit
 * rows in its transaction. `:username` is the user's username, as the console reads them.
 */
export function userRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const d: UserActionDeps = { uow: deps.uow, clock: deps.clock, log: logOf(deps) };

  app.post("/users/:username/freeze", requireWrite(deps, "users.freeze"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await freezeUser(d, c.get("admin"), { username: c.req.param("username"), reason })));
  });

  app.post("/users/:username/unfreeze", requireWrite(deps, "users.unfreeze"), async (c) => {
    const body = await parseJson(c, Unfreeze);
    const reason = reasonOf(body);
    return c.json(unwrap(await unfreezeFromConsole(d, c.get("admin"), { username: c.req.param("username"), release: body.release ?? [], reason })));
  });

  app.post("/users/:username/confirm-contacts", requireWrite(deps, "contacts.confirm"), async (c) => {
    const body = await parseJson(c, Confirm);
    const reason = reasonOf(body);
    return c.json(unwrap(await confirmContactsFromConsole(d, c.get("admin"), { username: c.req.param("username"), keep: body.keep, reason })));
  });

  app.post("/users/:username/unlock-codes", requireWrite(deps, "codes.unlock"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await unlockUserCodes(d, c.get("admin"), { username: c.req.param("username"), reason })));
  });

  app.post("/users/:username/reprovision", requireWrite(deps, "wallet.reprovision"), async (c) => {
    const reason = reasonOf(await parseJson(c, Reason));
    return c.json(unwrap(await reprovisionUserWallet(d, c.get("admin"), { username: c.req.param("username"), reason })));
  });

  app.post("/users/:username/notes", requireWrite(deps, "notes.add"), async (c) => {
    const text = noteTextOf(await parseJson(c, Note));
    return c.json(unwrap(await addUserNote(d, c.get("admin"), { username: c.req.param("username"), text })));
  });

  // The value is in this response only: never logged (the access log carries no bodies) and never cached (no-store).
  app.post("/users/:username/reveal", requireWrite(deps, "pii.reveal"), async (c) => {
    const body = await parseJson(c, Reveal);
    const reason = reasonOf(body);
    return c.json(unwrap(await revealUserField(d, c.get("admin"), { username: c.req.param("username"), field: body.field, reason })));
  });

  return app;
}
