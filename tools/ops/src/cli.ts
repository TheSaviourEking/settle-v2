import { settleCheck } from "@settle/application";
import { loadPiiEnv } from "@settle/config";
import { newId } from "@settle/contracts";
import { createDb, createUnitOfWork, fieldCipherForEnv, type Db, type FieldCipher } from "@settle/persistence";
import type { Logger, RecoveryAttemptStep, RecoveryAttemptSummary, Repos, UnitOfWork } from "@settle/ports";

export type CliIo = {
  out(line: string): void;
  err(line: string): void;
  /**
   * `DATABASE_URL` is the OWNER connection, as for `config:set`: only the table owner may clear a freeze, lower a
   * tier or delete a verified ID. `SETTLE_ENV` and the PII keys are read only by `kyc:decide`, which opens a
   * held ID number to apply it.
   */
  env: { DATABASE_URL?: string | undefined; SETTLE_ENV?: string | undefined; PII_KEYS?: string | undefined; PII_KEY_CURRENT?: string | undefined };
  now(): Date;
  /** The operator's OS user: the audit actor is `ops-cli:{user}`. */
  user: string;
};

const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => quiet };

/** For the commands that never open a sealed value: proves it, since any use throws. */
const closedCipher: FieldCipher = {
  seal: () => {
    throw new Error("this ops command never writes personal data");
  },
  open: () => {
    throw new Error("this ops command never reads personal data");
  },
  index: () => {
    throw new Error("this ops command never reads personal data");
  },
  last4: () => {
    throw new Error("this ops command never reads personal data");
  },
};

/** Postgres SQLSTATE or the error class: never the message, which may carry the connection URL. */
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/i.test(code)) return code;
  return e instanceof Error ? e.name : "unknown";
}

/** Positionals, `--name value` options and `--flag` switches. Unknown options are an error: a typo never drops a safety flag. */
function parse(argv: string[], options: readonly string[], flags: readonly string[] = []): { positional: string[]; values: Record<string, string>; flags: Set<string> } | { error: string } {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  const set = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--") continue; // pnpm passes a separator through on some versions
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    if (flags.includes(name)) {
      set.add(name);
      continue;
    }
    if (!options.includes(name)) return { error: `unknown option ${JSON.stringify(a)}` };
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
    values[name] = v;
  }
  return { positional, values, flags: set };
}

function fail(io: CliIo, message: string, usage?: string): number {
  io.err(`error: ${message}`);
  if (usage) io.err(usage);
  return 1;
}

const UUID_TOKEN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** 10 or more digits, single spaces, dashes or dots between them allowed: an ID, account or phone number. */
const NUMBER_RUN = /\d(?:[\s\-.]?\d){9,}/;
/** An international phone number: `+` then digits. */
const PHONE = /\+\s*\d/;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
/** A date: `1990-03-12`, `12/03/1990`, `12.03.90`, `12 March 1990`, `March 12, 1990`. A date of birth is personal data. */
const DATES = [
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/,
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\s*,?\\s*\\d{2,4}\\b`, "i"),
  new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\s*,?\\s*\\d{2,4}\\b`, "i"),
];

/**
 * The reason for an ops action, as written to `ops_audit`. Required, and it must not carry personal data. Ids
 * (UUIDs) are allowed and set aside first; then it refuses a run of 10 or more digits even with spaces, dashes or
 * dots between them (an ID, account or phone number), `+` and digits (a phone number), a date (a date of birth)
 * and an email address. Say what was checked, by ids.
 */
function noteOf(values: Record<string, string>): { note: string } | { error: string } {
  const note = values["note"]?.trim();
  if (!note) return { error: "--note is required: why" };
  if (note.length > 500) return { error: "--note is at most 500 characters" };
  const rest = note.replace(UUID_TOKEN, " ");
  // For the digit runs, every run of separators counts as one, so "222 - 333 - 444 - 55" is still a run.
  const collapsed = rest.replace(/[\s\-._/]+/g, " ");
  if (NUMBER_RUN.test(collapsed) || PHONE.test(rest)) return { error: "--note must not carry an ID, account or phone number: name things by id" };
  if (DATES.some((d) => d.test(rest))) return { error: "--note must not carry a date (it could be a date of birth): name things by id" };
  if (/\S+@\S+\.\S+/.test(rest)) return { error: "--note must not carry an email address: name things by id" };
  return { note };
}

const actorOf = (io: CliIo): string => `ops-cli:${io.user}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNPARSEABLE = "(unparseable URL)";
const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
const DATABASE = /^[a-z0-9_$.-]*$/i;

/**
 * `host[:port]/database` of a postgres URL, never its user, password or options. Read by hand, not with
 * `new URL`, whose error carries the whole input. A strict rule that never guesses; anything it does not
 * cover is `(unparseable URL)`:
 *  1. `rest` is the text after `postgres://` (or `postgresql://`).
 *  2. More than one `@` in `rest`: unparseable. Exactly one: the userinfo before it must hold no `/`, `?` or
 *     `#`, and the authority is the text after it up to the first `/`, `?` or `#`. None: the authority is
 *     `rest` up to the first `/`, `?` or `#`.
 *  3. The database is what follows a `/` right after the authority, cut at the first `?` or `#`; it may be empty.
 *  4. The host and the database must pass `HOST` and `DATABASE`.
 */
function targetOf(url: string): string {
  const m = /^postgres(?:ql)?:\/\/(.*)$/is.exec(url.trim());
  if (!m) return UNPARSEABLE;
  const rest = m[1] ?? "";
  const ats = rest.split("@").length - 1;
  if (ats > 1) return UNPARSEABLE;
  let afterUser = rest;
  if (ats === 1) {
    const at = rest.indexOf("@");
    if (/[/?#]/.test(rest.slice(0, at))) return UNPARSEABLE;
    afterUser = rest.slice(at + 1);
  }
  const end = afterUser.search(/[/?#]/);
  const host = end < 0 ? afterUser : afterUser.slice(0, end);
  const path = end >= 0 && afterUser[end] === "/" ? afterUser.slice(end + 1) : "";
  const cut = path.search(/[?#]/);
  const database = cut < 0 ? path : path.slice(0, cut);
  if (!HOST.test(host) || !DATABASE.test(database)) return UNPARSEABLE;
  return `${host}/${database}`;
}

/** Only a postgres URL is ever opened. */
const POSTGRES_URL = /^postgres(?:ql)?:\/\//i;

type DbRun = {
  /** What failed, for the error: `could not {what}`. */
  what: string;
  /** What a failure leaves behind, after the code. One transaction: nothing. */
  ifFailed?: string;
  /** A command that changes the database names it (`database: host/db`) before it runs. */
  mutates?: boolean;
};

/**
 * Opens the owner connection, runs `fn`, and always closes it. Errors, opening included, are reported by
 * SQLSTATE or class only: a message can carry the URL and its password.
 */
async function withDb(io: CliIo, run: DbRun, fn: (db: Db) => Promise<number>): Promise<number> {
  const url = io.env.DATABASE_URL;
  if (!url) return fail(io, "DATABASE_URL (the owner connection) is not set");
  if (!POSTGRES_URL.test(url.trim())) return fail(io, "DATABASE_URL is not a postgres:// URL");
  if (run.mutates) io.out(`database: ${targetOf(url)}`);
  let db: Db | undefined;
  try {
    db = createDb(url, { max: 1 });
    return await fn(db);
  } catch (e) {
    return fail(io, `could not ${run.what} (${errorCode(e)}); ${run.ifFailed ?? "nothing was changed"}`);
  } finally {
    await db?.$client.end().catch(() => undefined);
  }
}

/**
 * A command that cannot be undone by running another (`unfreeze`, `id:release`) names its database and needs
 * `--yes`. Null: go on.
 */
function confirmed(io: CliIo, flags: Set<string>, usage: string): number | null {
  if (flags.has("yes")) return null;
  const target = io.env.DATABASE_URL ? targetOf(io.env.DATABASE_URL) : null;
  if (target) io.out(`database: ${target}`);
  const which = target && target !== UNPARSEABLE ? "the database above" : "the database DATABASE_URL names";
  return fail(io, `this changes ${which}: check it, then run the same command with --yes`, usage);
}

/**
 * Runs an entry and turns anything it throws into the error's class name: never its message or stack, which
 * can carry the connection URL.
 */
export async function main(run: (argv: string[], io: CliIo) => Promise<number>, argv: string[], io: CliIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (e) {
    io.err(`error: ${e instanceof Error ? e.name : "unknown"}`);
    return 1;
  }
}

const uowOf = (db: Db, cipher: FieldCipher = closedCipher): UnitOfWork => createUnitOfWork(db, { cipher, log: quiet });

async function userIdOf(db: Db, username: string): Promise<string | null> {
  const rows = await db.$client<{ id: string }[]>`select id from users where username = ${username.trim().toLowerCase()}`;
  return rows[0]?.id ?? null;
}

const iso = (d: Date | null): string => (d ? d.toISOString() : "");

const CASES_USAGE = "usage: pnpm ops:cases [--open]";

/** `pnpm ops:cases [--open]`: every compliance case (or the open ones), oldest first, by id. Never a note or any personal data. */
export async function runCases(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, [], ["open"]);
  if ("error" in args) return fail(io, args.error, CASES_USAGE);
  if (args.positional.length > 0) return fail(io, "ops:cases takes no arguments", CASES_USAGE);
  return withDb(io, { what: "read cases" }, async (db) => {
    const cases = await uowOf(db).run((r) => r.compliance.listCases(args.flags.has("open") ? "open" : undefined));
    for (const c of cases) {
      const closed = c.status === "closed" ? ` closed=${iso(c.closedAt)} by=${c.closedBy ?? ""}` : "";
      io.out(`${c.id} ${c.kind} ${c.status} user=${c.userId} subject=${c.subjectId} opened=${iso(c.openedAt)}${closed}`);
    }
    io.out(`${cases.length} case(s)`);
    return 0;
  });
}

const CLOSE_USAGE = "usage: pnpm ops:case:close <caseId> --note <text>";

/** `pnpm ops:case:close <caseId> --note <text>`: closes an open case, with the note, and audits it in the same transaction. */
export async function runCaseClose(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"]);
  if ("error" in args) return fail(io, args.error, CLOSE_USAGE);
  const [caseId, ...extra] = args.positional;
  if (caseId === undefined || extra.length > 0 || !UUID.test(caseId)) return fail(io, "expected one case id", CLOSE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, CLOSE_USAGE);
  return withDb(io, { what: "close the case", mutates: true }, async (db) => {
    const at = io.now();
    const closed = await uowOf(db).run(async (r) => {
      if (!(await r.compliance.closeCase(caseId, actorOf(io), n.note, at))) return false;
      await r.compliance.audit({ at, actor: actorOf(io), action: "case:close", subjectId: caseId, note: n.note });
      return true;
    });
    if (!closed) return fail(io, `no open case ${caseId}`);
    io.out(`case ${caseId} closed`);
    return 0;
  });
}

/**
 * For a check that is one row of a Tier 2 NIN and BVN pair (either row): the anchor (the NIN row), the BVN row's
 * `confirmVerdict` and the kinds of the anchor's open cases, sorted. Null for any other check. Never a number.
 */
async function pairSummary(r: Repos, checkId: string): Promise<{ anchorId: string; verdict: string | null; openCases: string[] } | null> {
  const c = await r.compliance.checkById(checkId);
  if (!c || (c.kind !== "nin" && c.kind !== "bvn")) return null;
  const anchor = c.pairCheckId === null ? c : await r.compliance.checkById(c.pairCheckId);
  const bvn = c.pairCheckId === null ? await r.compliance.pairOf(c.id) : c;
  if (!anchor || !bvn) return null;
  const open = anchor.userId === null ? [] : (await r.compliance.openCasesOf(anchor.userId)).filter((k) => k.subjectId === anchor.id).map((k) => k.kind);
  return { anchorId: anchor.id, verdict: bvn.confirmVerdict, openCases: [...open].sort() };
}

const DECIDE_USAGE = "usage: pnpm ops:kyc:decide <checkId> approve|reject --note <text>";

/**
 * `pnpm ops:kyc:decide <checkId> approve|reject --note <text>`: a person's decision on a document check (pending
 * or in review) or a Tier 2 ID try held for a person (the screen, or a BVN that only partly matched), through the
 * application's `settleCheck` (the same code as the automatic path). Either row of a NIN and BVN pair names the
 * try; before acting on one it prints the BVN's verdict and the try's open case kinds. Only this command applies
 * a pair: `case:close` on one of its cases never does. Needs the PII keys: approving an ID check opens the held
 * numbers to claim them. Approving a recovery document only records the pass (`identity_passed_at`): the worker's
 * sweep completes the recovery with its own not-me secret, so ops never holds that secret (ATO-2).
 */
export async function runKycDecide(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"]);
  if ("error" in args) return fail(io, args.error, DECIDE_USAGE);
  const [checkId, decision, ...extra] = args.positional;
  if (checkId === undefined || extra.length > 0) return fail(io, "expected a check id and a decision", DECIDE_USAGE);
  if (decision !== "approve" && decision !== "reject") return fail(io, "the decision is approve or reject", DECIDE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, DECIDE_USAGE);
  let cipher: FieldCipher;
  try {
    cipher = fieldCipherForEnv(loadPiiEnv({ SETTLE_ENV: io.env.SETTLE_ENV, PII_KEYS: io.env.PII_KEYS, PII_KEY_CURRENT: io.env.PII_KEY_CURRENT }));
  } catch (e) {
    return fail(io, e instanceof Error ? e.message.replace(/^Invalid environment:\s*/, "") : "the PII keys are not set");
  }
  // settleCheck runs more than one transaction (an ID approval applies, then audits): a failure can fall between.
  const run = { what: "decide the check", ifFailed: "the decision may be partly applied; run the same command again to finish it", mutates: true };
  return withDb(io, run, async (db) => {
    // Before acting on a NIN and BVN pair, what a person is deciding: the BVN's verdict and the try's open cases.
    const pair = UUID.test(checkId) ? await uowOf(db, cipher).run((r) => pairSummary(r, checkId)) : null;
    if (pair) io.out(`pair ${pair.anchorId}: BVN ${pair.verdict ?? "unconfirmed"}; open cases: ${pair.openCases.join(", ") || "none"}`);
    const settled = await settleCheck({ uow: uowOf(db, cipher), clock: { now: io.now }, log: quiet }, checkId, decision, { actor: actorOf(io), note: n.note });
    if (settled.kind !== "ok") return fail(io, settled.kind === "rejected" ? `${settled.code}: ${settled.message}` : "unavailable");
    io.out(`check ${checkId} ${settled.value.status}`);
    return 0;
  });
}

const UNFREEZE_USAGE = "usage: pnpm ops:unfreeze <username> --note <text> [--release-recoveries] --yes";

/** The steps a recovery is held at while its account is frozen. */
const HELD: readonly RecoveryAttemptStep[] = ["awaiting_review"];

/** One line per held recovery: id, when it started and its route. Never a contact. */
function printHeld(io: CliIo, held: RecoveryAttemptSummary[]): void {
  for (const a of held) io.out(`held recovery ${a.id} since ${a.createdAt.toISOString()} via ${a.route}`);
  if (held.length > 0) io.out(`${held.length} held recovery(ies): --yes ends them; --release-recoveries leaves them for the sweep to complete`);
}

/**
 * `pnpm ops:unfreeze <username> --note <text> [--release-recoveries] --yes`: clears `frozen_at`, closes the user's
 * open `not_me` cases and ends (moves to `dead`) the user's recoveries held at `awaiting_review`, with one audit
 * row, in one transaction. A recovery held while the account was frozen may be the very attacker the freeze
 * stopped, so by default it is never completed; `--release-recoveries` leaves them for the worker's sweep to
 * complete (only when the owner confirmed they started it) and marks them released (`released_at`), which lifts
 * the 30-day hold after "It wasn't me" for those attempts only. Before asking for `--yes` it lists the held
 * recoveries (id, start, route). Only the owner connection can: the app role is refused by a trigger.
 */
export async function runUnfreeze(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"], ["yes", "release-recoveries"]);
  if ("error" in args) return fail(io, args.error, UNFREEZE_USAGE);
  const [username, ...extra] = args.positional;
  if (username === undefined || extra.length > 0) return fail(io, "expected one username", UNFREEZE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, UNFREEZE_USAGE);
  if (!args.flags.has("yes")) {
    // What --yes would end, before asking for it (read only).
    const url = io.env.DATABASE_URL;
    if (url && POSTGRES_URL.test(url.trim())) {
      await withDb(io, { what: "read the user's held recoveries" }, async (db) => {
        const userId = await userIdOf(db, username);
        if (userId) printHeld(io, await uowOf(db).run((r) => r.recovery.attemptSummariesOf(userId, HELD)));
        return 0;
      });
    }
    const refused = confirmed(io, args.flags, UNFREEZE_USAGE);
    if (refused !== null) return refused;
  }
  const release = args.flags.has("release-recoveries");
  return withDb(io, { what: "unfreeze", mutates: true }, async (db) => {
    const userId = await userIdOf(db, username);
    if (!userId) return fail(io, "no such user");
    const at = io.now();
    const actor = actorOf(io);
    const done = await uowOf(db).run(async (r) => {
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile?.frozenAt) return null;
      const held = await r.recovery.attemptSummariesOf(userId, HELD);
      printHeld(io, held);
      await r.accounts.setFrozen(userId, null);
      let closed = 0;
      for (const c of await r.compliance.openCasesOf(userId)) {
        if (c.kind === "not_me" && (await r.compliance.closeCase(c.id, actor, n.note, at))) closed++;
      }
      // Released attempts are marked (`released_at`), so the hold after "It wasn't me" no longer applies to them.
      const ended = release ? (await r.recovery.releaseAttemptsOf(userId, HELD, at), 0) : await r.recovery.endAttemptsOf(userId, HELD);
      await r.compliance.audit({ at, actor, action: release ? "unfreeze:release-recoveries" : "unfreeze", subjectId: userId, note: n.note });
      return { closed, held: held.length, ended };
    });
    if (done === null) return fail(io, `user ${userId} is not frozen; nothing was changed`);
    const recoveries = release ? `${done.held} held recovery(ies) left for the sweep` : `${done.ended} held recovery(ies) ended`;
    io.out(`user ${userId} unfrozen; ${done.closed} not_me case(s) closed; ${recoveries}`);
    return 0;
  });
}

const RELEASE_USAGE = "usage: pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes";

/**
 * `pnpm ops:id:release <username> [--kind bvn|nin] --note <text> --yes`: settles a proven ID_IN_USE dispute
 * (someone verified another person's number). By default it releases every Tier 2 ID the user holds, NIN and BVN,
 * so one run frees a whole pair an impersonator verified (R9); `--kind` releases that kind only. In one
 * transaction, as the owner: deletes the user's `verified_ids` rows of those kinds, clears the matching
 * `users_kyc` numbers, puts the user back to Tier 1, freezes them and audits it as `id:release:{kinds}` (`nin`,
 * `bvn` or `nin+bvn`: ids and kinds only, never a number). A user holding none of them is refused, and nothing
 * changes. The numbers' owner can then verify them.
 *
 * `users_kyc` numbers are set once for every role on UPDATE (a trigger), so a number is cleared by deleting the
 * row and writing back what else it held (a kept number and the address, still sealed).
 */
export async function runIdRelease(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note", "kind"], ["yes"]);
  if ("error" in args) return fail(io, args.error, RELEASE_USAGE);
  const [username, ...extra] = args.positional;
  if (username === undefined || extra.length > 0) return fail(io, "expected one username (a kind goes in --kind)", RELEASE_USAGE);
  const only = args.values["kind"];
  if (only !== undefined && only !== "bvn" && only !== "nin") return fail(io, "the kind is bvn or nin", RELEASE_USAGE);
  const asked: Array<"nin" | "bvn"> = only === undefined ? ["nin", "bvn"] : [only];
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, RELEASE_USAGE);
  const refused = confirmed(io, args.flags, RELEASE_USAGE);
  if (refused !== null) return refused;
  return withDb(io, { what: "release the ID", mutates: true }, async (db) => {
    const userId = await userIdOf(db, username);
    if (!userId) return fail(io, "no such user");
    const at = io.now().toISOString();
    const actor = actorOf(io);
    const released = await db.$client.begin(async (sql) => {
      await sql`select id from users where id = ${userId} for update`;
      const gone = await sql<{ kind: "nin" | "bvn" }[]>`delete from verified_ids where user_id = ${userId} and kind in ${sql(asked)} returning kind`;
      if (gone.length === 0) return null;
      // In a fixed order, so the audit action reads the same however the rows came back.
      const kinds = (["nin", "bvn"] as const).filter((k) => gone.some((g) => g.kind === k));
      const [kyc] = await sql<{ bvn_sealed: string | null; bvn_bidx: string | null; nin_sealed: string | null; nin_bidx: string | null; address_sealed: string | null }[]>`
        delete from users_kyc where user_id = ${userId} returning bvn_sealed, bvn_bidx, nin_sealed, nin_bidx, address_sealed`;
      if (kyc) {
        const keep = { ...kyc };
        if (kinds.includes("bvn")) Object.assign(keep, { bvn_sealed: null, bvn_bidx: null });
        if (kinds.includes("nin")) Object.assign(keep, { nin_sealed: null, nin_bidx: null });
        if (keep.bvn_sealed !== null || keep.nin_sealed !== null || keep.address_sealed !== null) {
          await sql`insert into users_kyc (user_id, bvn_sealed, bvn_bidx, nin_sealed, nin_bidx, address_sealed, updated_at)
            values (${userId}, ${keep.bvn_sealed}, ${keep.bvn_bidx}, ${keep.nin_sealed}, ${keep.nin_bidx}, ${keep.address_sealed}, ${at}::timestamptz)`;
        }
      }
      await sql`update users set tier = 1, frozen_at = ${at}::timestamptz where id = ${userId}`;
      await sql`insert into ops_audit (id, at, actor, action, subject_id, note) values (${newId()}, ${at}::timestamptz, ${actor}, ${`id:release:${kinds.join("+")}`}, ${userId}, ${n.note})`;
      return kinds;
    });
    if (!released) return fail(io, `user ${userId} has no verified ${asked.join(" or ")}; nothing was changed`);
    io.out(`user ${userId}: ${released.join(" and ")} released, tier 1, frozen`);
    return 0;
  });
}
