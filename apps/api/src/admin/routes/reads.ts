import {
  readAdjustments,
  readAudit,
  readCase,
  readCases,
  readConfig,
  readConfigHistory,
  readJournal,
  readJournalEntry,
  readOverview,
  readPasskeys,
  readReconCase,
  readReconCases,
  readReconRuns,
  readSearch,
  readTeam,
  readUser,
  readUsers,
  type ReadDeps,
} from "@settle/application";
import { Hono, type Context } from "hono";
import { unwrap } from "../../middleware/errors.js";
import { requireAdmin, requirePerm } from "../middleware/adminSession.js";
import type { AdminAppEnv, AdminDeps } from "../types.js";

/** A query parameter, or undefined when absent or empty. */
const q = (c: Context<AdminAppEnv>, name: string): string | undefined => {
  const v = c.req.query(name);
  return v === undefined || v === "" ? undefined : v;
};

/** Only the parameters given: `exactOptionalPropertyTypes` keeps an absent one absent. */
const params = <K extends string>(c: Context<AdminAppEnv>, names: readonly K[]): Partial<Record<K, string>> => {
  const out: Partial<Record<K, string>> = {};
  for (const n of names) {
    const v = q(c, n);
    if (v !== undefined) out[n] = v;
  }
  return out;
};

/**
 * The console's reads (Task 14). Every route needs a session and `view`; the audit log `audit.read` as well, and the passkeys `passkeys.own`. They answer with
 * the view types of `@settle/contracts` (amounts as micro-USD strings, each view with the viewer's `actions`), and
 * never a full contact, account number or ID number. A compliance case read that opens sealed data writes its
 * `case:read` audit row in the read's transaction.
 */
export function readRoutes(deps: AdminDeps): Hono<AdminAppEnv> {
  const app = new Hono<AdminAppEnv>();
  const d: ReadDeps = { uow: deps.uow, clock: deps.clock };
  const signedIn = requireAdmin(deps);
  // Per route, never `use`: the writes of later tasks share these paths with other methods.
  const view = [signedIn, requirePerm("view")] as const;

  app.get("/overview", ...view, async (c) => c.json(unwrap(await readOverview(d, c.get("admin")))));
  app.get("/search", ...view, async (c) => c.json(unwrap(await readSearch(d, c.get("admin"), q(c, "q") ?? ""))));
  app.get("/users", ...view, async (c) => c.json(unwrap(await readUsers(d, c.get("admin"), params(c, ["q", "status", "cursor"])))));
  app.get("/users/:username", ...view, async (c) => c.json(unwrap(await readUser(d, c.get("admin"), c.req.param("username")))));
  app.get("/journal", ...view, async (c) => {
    const p = params(c, ["kind", "from", "to", "cursor"]);
    const { kind, ...rest } = p;
    return c.json(unwrap(await readJournal(d, c.get("admin"), { ...rest, ...(kind !== undefined ? { tab: kind } : {}) })));
  });
  app.get("/journal/:entryId", ...view, async (c) => c.json(unwrap(await readJournalEntry(d, c.get("admin"), c.req.param("entryId")))));
  app.get("/recon/runs", ...view, async (c) => c.json(unwrap(await readReconRuns(d, c.get("admin")))));
  app.get("/recon/cases", ...view, async (c) => c.json(unwrap(await readReconCases(d, c.get("admin"), params(c, ["status", "severity", "cursor"])))));
  app.get("/recon/cases/:serial", ...view, async (c) => c.json(unwrap(await readReconCase(d, c.get("admin"), c.req.param("serial")))));
  app.get("/adjustments", ...view, async (c) => c.json(unwrap(await readAdjustments(d, c.get("admin"), params(c, ["status", "cursor"])))));
  app.get("/cases", ...view, async (c) => c.json(unwrap(await readCases(d, c.get("admin"), params(c, ["status", "cursor"])))));
  app.get("/cases/:id", ...view, async (c) => c.json(unwrap(await readCase(d, c.get("admin"), c.req.param("id")))));
  app.get("/audit", ...view, requirePerm("audit.read"), async (c) => c.json(unwrap(await readAudit(d, c.get("admin"), params(c, ["q", "by", "category", "cursor"])))));
  app.get("/team", ...view, async (c) => c.json(unwrap(await readTeam(d, c.get("admin")))));
  app.get("/passkeys", ...view, requirePerm("passkeys.own"), async (c) => c.json(unwrap(await readPasskeys(d, c.get("admin")))));
  app.get("/config", ...view, async (c) => c.json(unwrap(await readConfig(d, c.get("admin")))));
  app.get("/config/:kind/history", ...view, async (c) => c.json(unwrap(await readConfigHistory(d, c.get("admin"), c.req.param("kind")))));

  return app;
}
