import { identityProved, maskContact, notMeChain, RECOVERY_AWAITING_MAX_MS, recoveryBankBuckets, recoveryHolds, settleCheck, type NotMeChain } from "@settle/application";
import { loadPiiEnv } from "@settle/config";
import { newId } from "@settle/contracts";
import { createDb, createUnitOfWork, fieldCipherForEnv, recoveryBankKey, type Db, type FieldCipher } from "@settle/persistence";
import type { ContactRef, Logger, RecoveryAttemptStep, RecoveryAttemptSummary, Repos, UnitOfWork } from "@settle/ports";

export type CliIo = {
  out(line: string): void;
  err(line: string): void;
  /**
   * `DATABASE_URL` is the OWNER connection, as for `config:set`: only the table owner may clear a freeze, lower a
   * tier, delete a verified ID or release a recovery. `SETTLE_ENV` and the PII keys are read only by the commands
   * that open or index personal data: `kyc:decide` (it opens a held ID number to apply it), `unfreeze` (it opens the
   * user's recovery changes for its chain check), `recovery:held` and `recovery:release` (they read an attempt, whose
   * new contact is sealed) and `recovery:reset-bank` (it computes a bank account's blind index).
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

/**
 * Positionals, `--name value` options, `--flag` switches and `repeatable` options (`--name value` given any number of
 * times, in `lists`). Unknown options are an error: a typo never drops a safety flag.
 */
function parse(
  argv: string[],
  options: readonly string[],
  flags: readonly string[] = [],
  repeatable: readonly string[] = [],
): { positional: string[]; values: Record<string, string>; flags: Set<string>; lists: Record<string, string[]> } | { error: string } {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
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
    const many = repeatable.includes(name);
    if (!many && !options.includes(name)) return { error: `unknown option ${JSON.stringify(a)}` };
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) return { error: `--${name} needs a value` };
    if (many) (lists[name] ??= []).push(v);
    else values[name] = v;
  }
  return { positional, values, flags: set, lists };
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

/** The field cipher from the PII keys, for the commands that open or index personal data; or the exit code of its refusal. */
function cipherOf(io: CliIo): FieldCipher | number {
  try {
    return fieldCipherForEnv(loadPiiEnv({ SETTLE_ENV: io.env.SETTLE_ENV, PII_KEYS: io.env.PII_KEYS, PII_KEY_CURRENT: io.env.PII_KEY_CURRENT }));
  } catch (e) {
    return fail(io, e instanceof Error ? e.message.replace(/^Invalid environment:\s*/, "") : "the PII keys are not set");
  }
}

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
    // A not_me case is the unfreeze gate's: closing it by hand would take the pressed change out of the chain check.
    const [kind] = await db.$client<{ kind: string }[]>`select kind from compliance_cases where id = ${caseId}`;
    if (kind?.kind === "not_me") return fail(io, `case ${caseId} is a not_me case: ops unfreeze closes it; nothing was changed`);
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

const DECIDE_USAGE = "usage: pnpm ops:kyc:decide <checkId> approve|reject --note <text> [--yes]";

/**
 * The vendor's verdict carried in a document check's `providerRef` (`doc_{checkId}:{verdict}`), or `none` when the
 * reference carries none. Unauthenticated text: shown to a person, never acted on.
 */
export function documentVerdictOf(providerRef: string | null): string {
  const m = providerRef === null ? null : /:([a-z_]{1,32})$/.exec(providerRef);
  return m?.[1] ?? "none";
}

/**
 * What a person deciding a document check has to go on, one line each, masked: the vendor's verdict, the names the
 * user's verified bank accounts carry (the account's verified legal name), and for a recovery document its attempt
 * (step, route and the step-1 bank account, masked) and the account's contacts, the old contacts to call first. Null
 * for a check that is not a document. Reads personal data: the caller audits it in the same transaction.
 */
async function documentEvidence(r: Repos, checkId: string): Promise<string[] | null> {
  const c = await r.compliance.checkById(checkId);
  if (!c || c.kind !== "document") return null;
  const lines = [`document ${c.id} for ${c.purpose}: ${c.status}; vendor verdict ${documentVerdictOf(c.providerRef)}`];
  if (c.userId === null) return [...lines, "no user: the attempt resolved no account, so this check can only be rejected"];
  const accounts = await r.accounts.listBankAccountsPublic(c.userId);
  lines.push(`verified name: ${[...new Set(accounts.map((a) => a.accountName))].join("; ") || "none"}`);
  if (c.purpose !== "recovery") return lines;
  const a = await r.recovery.attemptByDocumentCheck(c.id);
  if (!a) return [...lines, "no recovery attempt: approve rejects it instead"];
  const bank = accounts.find((b) => b.id === a.bankAccountId);
  const route = a.documentCheckId === null ? "identity" : "document";
  lines.push(`recovery ${a.id} at ${a.step} via ${route}; bank ${bank ? `${bank.bankCode} ···${bank.last4} (${bank.accountName})` : "not a verified account of the user"}`);
  lines.push(`call the account's contacts before approving: ${contactsLine(await r.accounts.contactsOf(c.userId))}`);
  return lines;
}

/**
 * `pnpm ops:kyc:decide <checkId> approve|reject --note <text> [--yes]`: a person's decision on a document check
 * (pending or in review) or a Tier 2 ID try held for a person (the screen, or a BVN that only partly matched),
 * through the application's `settleCheck` (the same code as the automatic path). Either row of a NIN and BVN pair
 * names the try; before acting on one it prints the BVN's verdict and the try's open case kinds. Only this command
 * applies a pair: `case:close` on one of its cases never does. Needs the PII keys: approving an ID check opens the
 * held numbers to claim them. Approving a recovery document only records the pass (`identity_passed_at`): the
 * worker's sweep completes the recovery with its own not-me secret, so ops never holds that secret (ATO-2).
 *
 * For a document it first prints what there is to decide on (`documentEvidence`: the vendor's verdict, the verified
 * name, and for a recovery its attempt, masked bank account and the contacts to call), audited as `kyc:decide:read`
 * (subject the check) in the read's transaction. Approving a document needs `--yes`: without it the command stops
 * after that read, so the person reads it (and, for a recovery, calls the account's contacts) before deciding.
 */
export async function runKycDecide(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"], ["yes"]);
  if ("error" in args) return fail(io, args.error, DECIDE_USAGE);
  const [checkId, decision, ...extra] = args.positional;
  if (checkId === undefined || extra.length > 0) return fail(io, "expected a check id and a decision", DECIDE_USAGE);
  if (decision !== "approve" && decision !== "reject") return fail(io, "the decision is approve or reject", DECIDE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, DECIDE_USAGE);
  const cipher = cipherOf(io);
  if (typeof cipher === "number") return cipher;
  // settleCheck runs more than one transaction (an ID approval applies, then audits): a failure can fall between.
  const run = { what: "decide the check", ifFailed: "the decision may be partly applied; run the same command again to finish it", mutates: true };
  return withDb(io, run, async (db) => {
    // Before acting on a NIN and BVN pair, what a person is deciding: the BVN's verdict and the try's open cases.
    const pair = UUID.test(checkId) ? await uowOf(db, cipher).run((r) => pairSummary(r, checkId)) : null;
    if (pair) io.out(`pair ${pair.anchorId}: BVN ${pair.verdict ?? "unconfirmed"}; open cases: ${pair.openCases.join(", ") || "none"}`);
    // Before acting on a document: what there is to go on, audited with the read.
    const evidence = UUID.test(checkId)
      ? await uowOf(db, cipher).run(async (r) => {
          const lines = await documentEvidence(r, checkId);
          if (lines) await r.compliance.audit({ at: io.now(), actor: actorOf(io), action: "kyc:decide:read", subjectId: checkId, note: n.note });
          return lines;
        })
      : null;
    for (const l of evidence ?? []) io.out(l);
    if (evidence && decision === "approve" && !args.flags.has("yes")) {
      return fail(io, "approving a document needs --yes: read the lines above (for a recovery, call the account's contacts first), then run the same command with --yes; nothing was decided", DECIDE_USAGE);
    }
    const settled = await settleCheck({ uow: uowOf(db, cipher), clock: { now: io.now }, log: quiet }, checkId, decision, { actor: actorOf(io), note: n.note });
    if (settled.kind !== "ok") return fail(io, settled.kind === "rejected" ? `${settled.code}: ${settled.message}` : "unavailable");
    io.out(`check ${checkId} ${settled.value.status}`);
    return 0;
  });
}

const UNFREEZE_USAGE = "usage: pnpm ops:unfreeze <username> --note <text> [--release-recovery <attemptId>]... --yes";

/** The steps a recovery is held at while its account is frozen. */
const HELD: readonly RecoveryAttemptStep[] = ["awaiting_review"];

/** One line per held recovery: id, when it started and its route. Never a contact. */
function printHeld(io: CliIo, held: RecoveryAttemptSummary[]): void {
  for (const a of held) io.out(`held recovery ${a.id} since ${a.createdAt.toISOString()} via ${a.route}`);
  if (held.length > 0) io.out(`${held.length} held recovery(ies): --yes ends them, except each named by --release-recovery <attemptId>, which the sweep then completes`);
}

/** When the user was last unfrozen (their latest `unfreeze` audit row), or null if never. Read outside the transaction. */
async function lastUnfreezeOf(db: Db, userId: string): Promise<Date | null> {
  const [row] = await db.$client<{ at: Date | string | null }[]>`select max(at) as at from ops_audit where action = 'unfreeze' and subject_id = ${userId}`;
  return row?.at ? new Date(row.at) : null;
}

/**
 * The chain check (`notMeChain`) for the user, with the app's TTL. Seeds: the subjects of their open `not_me` cases
 * and every change undone ("It wasn't me") since their last unfreeze (`since`; ever, if null), so closing a case by
 * hand never takes a press out of the check.
 */
async function chainOf(r: Repos, userId: string, since: Date | null, now: Date): Promise<NotMeChain> {
  const changes = await r.recovery.contactChangesOf(userId);
  const seeds = new Set((await r.compliance.openCasesOf(userId)).filter((c) => c.kind === "not_me").map((c) => c.subjectId));
  for (const c of changes) if (c.undoneAt !== null && (since === null || c.undoneAt.getTime() > since.getTime())) seeds.add(c.id);
  const ttlMs = (await r.config.effective("risk_settings", now)).value.notMeTokenTtlSeconds * 1000;
  return notMeChain(changes, [...seeds], ttlMs, now);
}

const contactsLine = (cs: readonly ContactRef[]): string => cs.map((c) => `${c.kind} ${maskContact(c)}`).join(", ") || "none";
const linkOf = (c: NotMeChain["chain"][number], now: Date): string =>
  c.undoneAt !== null ? "link used" : c.notMeExpiresAt.getTime() > now.getTime() ? "link works" : "link expired";

const OUT_OF_ORDER = "a link was pressed out of order; the contacts may still include one a recovery installed; escalate to the founder";

/** Why the chain blocks an unfreeze, one line each, or none when it is clean. Masked contacts only. */
function refusalOf(c: NotMeChain, now: Date): string[] {
  if (c.outOfOrder.length > 0) return [OUT_OF_ORDER];
  if (c.live.length === 0) return [];
  return [
    "the account still carries a contact a recovery installed; these changes are still live, newest first:",
    ...c.live.map((x) => `  change ${x.id} made ${iso(x.createdAt)} new ${x.newContact.kind} ${maskContact(x.newContact)} ${linkOf(x, now)}`),
    c.linksWork ? "the owner presses these links, newest first, then run this again" : "escalate to the founder",
  ];
}

/**
 * The dry run's account of the chain: each change (time, live or undone, new contact masked, link), the verdict,
 * and the earliest change's snapshot, masked: the contacts to call, and the account's once the check passes. True
 * when a change was opened (a read of personal data, which the caller audits).
 */
function printChain(io: CliIo, c: NotMeChain, now: Date): boolean {
  if (c.chain.length === 0) return false;
  for (const x of c.chain) {
    const state = x.undoneAt === null ? "live" : `undone ${iso(x.undoneAt)}`;
    io.out(`change ${x.id} made ${iso(x.createdAt)} ${state} new ${x.newContact.kind} ${maskContact(x.newContact)} ${linkOf(x, now)}`);
  }
  const remedy = c.linksWork ? "the owner presses these links, newest first, then run this again" : "escalate to the founder";
  if (c.outOfOrder.length > 0) io.out(`verdict: refused (b): ${OUT_OF_ORDER}`);
  else if (c.live.length > 0) io.out(`verdict: refused (a): ${c.live.length} change(s) still live (listed above); ${remedy}`);
  else io.out("verdict: clean");
  io.out(`call the contacts of the earliest change's snapshot: ${contactsLine(c.earliest?.oldContacts ?? [])}`);
  return true;
}

/**
 * `pnpm ops:unfreeze <username> --note <text> [--release-recovery <attemptId>]... --yes`: clears `frozen_at`,
 * closes the user's open `not_me` cases and ends (moves to `dead`) the user's recoveries held at `awaiting_review`,
 * except each named by `--release-recovery`, with audit rows, in one transaction. A recovery held while the account
 * was frozen may be the very attacker the freeze stopped, so by default it is never completed; `--release-recovery
 * <attemptId>` (repeatable) leaves that one attempt for the worker's sweep to complete (only the one the owner
 * confirmed on the call they started) and marks it released (`released_at`), which lifts the 30-day hold after "It
 * wasn't me" for it only. An id that is not a held attempt of this user is refused, changing nothing; one already
 * released is skipped with a line.
 *
 * The gate is the clean-account chain check (`notMeChain`, ADR 0013): seeded from the pressed changes of the open
 * `not_me` cases and every change undone since the user's last unfreeze, it takes in every change within a change's
 * own window, both ways, and every older live change whose contact is in the earliest change's snapshot. `--yes`
 * refuses, with no override and nothing changed but an audit of its read (`unfreeze:read-contacts`), while (a) a change in the chain is still live (the owner presses those
 * links newest first if they all still work, else the founder decides) or (b) a change was pressed out of order
 * (it restored nothing: the founder decides). Without `--yes` (a dry run) it prints the chain, the verdict and the
 * earliest change's snapshot masked (the contacts to call), audits that read (`unfreeze:read-contacts`, subject the
 * user), and lists the held recoveries. Both need the PII keys: the changes are sealed. Only the owner connection can
 * unfreeze: the app role is refused by a trigger.
 */
export async function runUnfreeze(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"], ["yes"], ["release-recovery"]);
  if ("error" in args) return fail(io, args.error, UNFREEZE_USAGE);
  const [username, ...extra] = args.positional;
  if (username === undefined || extra.length > 0) return fail(io, "expected one username", UNFREEZE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, UNFREEZE_USAGE);
  const release = [...new Set(args.lists["release-recovery"] ?? [])];
  const malformed = release.find((id) => !UUID.test(id));
  if (malformed !== undefined) return fail(io, `--release-recovery takes an attempt id, not ${JSON.stringify(malformed)}`, UNFREEZE_USAGE);
  // The changes are sealed: the keys open them, for the dry run's account and for --yes's check.
  const cipher = cipherOf(io);
  if (typeof cipher === "number") return cipher;
  if (!args.flags.has("yes")) {
    const url = io.env.DATABASE_URL;
    if (url && POSTGRES_URL.test(url.trim())) {
      await withDb(io, { what: "read the user's recovery changes and held recoveries" }, async (db) => {
        const userId = await userIdOf(db, username);
        if (!userId) return 0;
        const now = io.now();
        const since = await lastUnfreezeOf(db, userId);
        await uowOf(db, cipher).run(async (r) => {
          if (printChain(io, await chainOf(r, userId, since, now), now)) {
            await r.compliance.audit({ at: now, actor: actorOf(io), action: "unfreeze:read-contacts", subjectId: userId, note: n.note });
          }
          printHeld(io, await r.recovery.attemptSummariesOf(userId, HELD));
        });
        return 0;
      });
    }
    const refused = confirmed(io, args.flags, UNFREEZE_USAGE);
    if (refused !== null) return refused;
  }
  return withDb(io, { what: "unfreeze", mutates: true }, async (db) => {
    const userId = await userIdOf(db, username);
    if (!userId) return fail(io, "no such user");
    const at = io.now();
    const actor = actorOf(io);
    const since = await lastUnfreezeOf(db, userId);
    type Refused = { refused: string[]; opened: boolean };
    const done = await uowOf(db, cipher).run(async (r): Promise<Refused | { closed: number; released: number; skipped: string[]; ended: number }> => {
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile?.frozenAt) return { refused: [`user ${userId} is not frozen`], opened: false };
      // Every check before any write: a refusal changes nothing.
      const chain = await chainOf(r, userId, since, at);
      const opened = chain.chain.length > 0;
      const refusal = refusalOf(chain, at);
      if (refusal.length > 0) return { refused: refusal, opened };
      const held = await r.recovery.attemptSummariesOf(userId, HELD);
      const heldIds = new Set(held.map((a) => a.id));
      const foreign = release.find((id) => !heldIds.has(id));
      if (foreign !== undefined) return { refused: [`${foreign} is not a held recovery of user ${userId}`], opened };
      printHeld(io, held);
      await r.accounts.setFrozen(userId, null);
      let closed = 0;
      for (const c of await r.compliance.openCasesOf(userId)) {
        if (c.kind === "not_me" && (await r.compliance.closeCase(c.id, actor, n.note, at))) closed++;
      }
      await r.compliance.audit({ at, actor, action: "unfreeze", subjectId: userId, note: n.note });
      // A released attempt is marked (`released_at`), so the hold after "It wasn't me" no longer applies to it.
      let released = 0;
      let ended = 0;
      const skipped: string[] = [];
      for (const a of held) {
        if (release.includes(a.id)) {
          // Under the user-row lock nothing else moves it: false means ops released it before (recovery:release).
          if (await r.recovery.releaseAttempt(a.id, at)) {
            released++;
            await r.compliance.audit({ at, actor, action: "unfreeze:release-recovery", subjectId: a.id, note: n.note });
          } else {
            skipped.push(a.id);
          }
        } else if (await r.recovery.advanceAttempt(a.id, HELD, { step: "dead" })) {
          ended++;
        }
      }
      return { closed, released, skipped, ended };
    });
    if ("refused" in done) {
      // The refused check still opened sealed contacts: that read is audited, in its own transaction (m4).
      if (done.opened) await uowOf(db).run((r) => r.compliance.audit({ at, actor, action: "unfreeze:read-contacts", subjectId: userId, note: n.note }));
      const last = done.refused.length - 1;
      done.refused.forEach((line, i) => (i === last ? fail(io, `${line}; nothing was changed`) : io.err(line)));
      return 1;
    }
    for (const id of done.skipped) io.out(`held recovery ${id} was already released: left for the sweep as it was`);
    io.out(`user ${userId} unfrozen; ${done.closed} not_me case(s) closed; ${done.released} held recovery(ies) released for the sweep, ${done.ended} ended`);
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

const HELD_USAGE = "usage: pnpm ops:recovery:held [<username>] [--note <text>]";

/**
 * `pnpm ops:recovery:held [<username>] [--note <text>]`: every recovery of a known user (or of the one named) waiting
 * at `awaiting_review`, oldest first, so ops can pick one to release (`recovery:release`). One line each: the attempt id, the user id, when it started, its route,
 * whether identity is proved (an ID try that passed, or an approved document) or still waits on a document, the new
 * contact masked (`···9999`, `a···@example.com`), and what holds it (`frozen`, `recent_change`, `after_not_me`, or
 * `none`: the sweep completes it once identity is proved), plus when ops released it. It changes nothing, but it opens
 * sealed contacts, so each run is audited (`recovery:held`, subject the user id when one is named, else `list`; the
 * note optional). It never prints a contact in full. Needs the PII keys to open the contact. Ops only: no route
 * answers this.
 */
export async function runRecoveryHeld(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"]);
  if ("error" in args) return fail(io, args.error, HELD_USAGE);
  const [username, ...extra] = args.positional;
  if (extra.length > 0) return fail(io, "expected at most one username", HELD_USAGE);
  const n = args.values["note"] === undefined ? { note: null } : noteOf(args.values);
  if ("error" in n) return fail(io, n.error, HELD_USAGE);
  const cipher = cipherOf(io);
  if (typeof cipher === "number") return cipher;
  return withDb(io, { what: "read held recoveries" }, async (db) => {
    const userId = username === undefined ? null : await userIdOf(db, username);
    if (username !== undefined && userId === null) return fail(io, "no such user");
    const ids = userId
      ? await db.$client<{ id: string }[]>`select id from recovery_attempts where step = 'awaiting_review' and user_id = ${userId} order by created_at, id`
      : await db.$client<{ id: string }[]>`select id from recovery_attempts where step = 'awaiting_review' and user_id is not null order by created_at, id`;
    const now = io.now();
    const lines = await uowOf(db, cipher).run(async (r) => {
      // The read opens sealed contacts: audited first, in the same transaction.
      await r.compliance.audit({ at: now, actor: actorOf(io), action: "recovery:held", subjectId: userId ?? "list", note: n.note });
      const ttl = (await r.config.effective("risk_settings", now)).value.notMeTokenTtlSeconds;
      const out: string[] = [];
      for (const { id } of ids) {
        const a = await r.recovery.attemptById(id);
        if (!a || a.userId === null) continue;
        const frozen = (await r.accounts.getCashoutProfile(a.userId))?.frozenAt != null;
        const holds = await recoveryHolds(r, { id: a.id, userId: a.userId, releasedAt: a.releasedAt }, { frozen, now, notMeTtlSeconds: ttl });
        const route = a.documentCheckId === null ? "identity" : "document";
        const identity = (await identityProved(r, a)) ? "proved" : "pending";
        const contact = a.newContact ? maskContact(a.newContact) : "none";
        const released = a.releasedAt ? ` released=${iso(a.releasedAt)}` : "";
        out.push(`attempt ${a.id} user=${a.userId} since=${iso(a.createdAt)} via=${route} identity=${identity} contact=${contact} hold=${holds.join(",") || "none"}${released}`);
      }
      return out;
    });
    for (const l of lines) io.out(l);
    io.out(`${lines.length} recovery(ies) at awaiting_review`);
    return 0;
  });
}

const RECOVERY_RELEASE_USAGE = "usage: pnpm ops:recovery:release <attemptId> --note <text> --yes";

/**
 * `pnpm ops:recovery:release <attemptId> --note <text> --yes`: lifts the 30-day hold after "It wasn't me" from one
 * recovery, for a real owner who lost their contacts again (call the old contact first). In one transaction, as the
 * owner, under the user-row lock (as `finishRecovery` takes it): sets the attempt's `released_at` (set once) and
 * audits `recovery:release` with the attempt id. No freeze is needed or changed. It refuses, changing nothing:
 *  - an unknown attempt, or one with no user;
 *  - one not at `awaiting_review` (dead, done, or still under way);
 *  - one already released;
 *  - one older than `RECOVERY_AWAITING_MAX_MS` (7 days): the sweep ends it, and the person starts again;
 *  - one on a frozen account: `ops:unfreeze --release-recovery <attemptId>` decides those;
 *  - one not held after "It wasn't me" (nothing to release; a `recent_change` hold ends by itself).
 * The worker's sweep then completes it, if nothing else holds it and its identity is proved. Needs the PII keys: the
 * attempt is read whole, its new contact included (never printed).
 */
export async function runRecoveryRelease(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"], ["yes"]);
  if ("error" in args) return fail(io, args.error, RECOVERY_RELEASE_USAGE);
  const [attemptId, ...extra] = args.positional;
  if (attemptId === undefined || extra.length > 0 || !UUID.test(attemptId)) return fail(io, "expected one attempt id", RECOVERY_RELEASE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, RECOVERY_RELEASE_USAGE);
  // The attempt is read whole, its new contact sealed: the keys open it (it is never printed).
  const cipher = cipherOf(io);
  if (typeof cipher === "number") return cipher;
  const refused = confirmed(io, args.flags, RECOVERY_RELEASE_USAGE);
  if (refused !== null) return refused;
  return withDb(io, { what: "release the recovery", mutates: true }, async (db) => {
    const at = io.now();
    const actor = actorOf(io);
    const done = await uowOf(db, cipher).run(async (r): Promise<string | null> => {
      const seen = await r.recovery.attemptById(attemptId);
      if (!seen || seen.userId === null) return `no recovery ${attemptId} of a known user`;
      // The user-row lock first, as finishRecovery takes it, then the attempt read again.
      const frozen = (await r.accounts.lockCashoutProfile(seen.userId))?.frozenAt != null;
      const a = await r.recovery.attemptById(attemptId);
      if (!a || a.userId === null) return `no recovery ${attemptId} of a known user`;
      if (a.step !== "awaiting_review") return `recovery ${a.id} is ${a.step}: only one held at awaiting_review can be released`;
      if (a.releasedAt !== null) return `recovery ${a.id} was already released at ${iso(a.releasedAt)}`;
      if (at.getTime() - a.createdAt.getTime() > RECOVERY_AWAITING_MAX_MS) return `recovery ${a.id} is older than 7 days: the sweep ends it, and the person starts again`;
      if (frozen) return `user ${a.userId} is frozen: use pnpm ops:unfreeze <username> --release-recovery ${a.id}`;
      const ttl = (await r.config.effective("risk_settings", at)).value.notMeTokenTtlSeconds;
      const holds = await recoveryHolds(r, { id: a.id, userId: a.userId, releasedAt: a.releasedAt }, { frozen, now: at, notMeTtlSeconds: ttl });
      if (!holds.includes("after_not_me")) return `recovery ${a.id} is not held after "It wasn't me" (holds: ${holds.join(", ") || "none"}); nothing to release`;
      if (!(await r.recovery.releaseAttempt(a.id, at))) return `recovery ${a.id} could not be released`;
      await r.compliance.audit({ at, actor, action: "recovery:release", subjectId: a.id, note: n.note });
      return null;
    });
    if (done !== null) return fail(io, `${done}; nothing was changed`);
    io.out(`attempt ${attemptId} released; the next sweep completes it`);
    return 0;
  });
}

const RESET_BANK_USAGE = "usage: pnpm ops:recovery:reset-bank <bankCode> <accountNumber> --note <text> --yes";

/**
 * `pnpm ops:recovery:reset-bank <bankCode> <accountNumber> --note <text> --yes`: clears the recovery limits of one
 * bank account (the daily try cap, the call budget, the minute guard and the document cap and guard), for a real
 * owner locked out for the day because someone spent the account's tries. Recovery keys every limit on the account's
 * key (`bank_key`, its bank code and blind index), which SQL cannot compute, so this command computes it with the
 * persistence code the bank step uses (`recoveryBankKey`) and names the buckets with the application's
 * (`recoveryBankBuckets`). In one transaction, as the owner: deletes those buckets' events and audits
 * `recovery:reset-bank` with the key (never the number). An account with nothing recorded is refused, with no audit.
 * Needs the PII keys. A recovery that already ended (dead) stays ended: the person starts again. Run it as the owner
 * like every ops command, by convention only: the app role may delete `rate_events` and insert `ops_audit`, so the
 * database would not refuse it on the app URL.
 */
export async function runRecoveryResetBank(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"], ["yes"]);
  if ("error" in args) return fail(io, args.error, RESET_BANK_USAGE);
  const [bankCode, accountNumber, ...extra] = args.positional;
  if (bankCode === undefined || accountNumber === undefined || extra.length > 0) return fail(io, "expected a bank code and an account number", RESET_BANK_USAGE);
  // The bank step's own checks: a bank code of 3 to 6 digits and a 10-digit account number.
  if (!/^\d{3,6}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) return fail(io, "the bank code is 3 to 6 digits and the account number 10 digits", RESET_BANK_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, RESET_BANK_USAGE);
  const cipher = cipherOf(io);
  if (typeof cipher === "number") return cipher;
  const refused = confirmed(io, args.flags, RESET_BANK_USAGE);
  if (refused !== null) return refused;
  const key = recoveryBankKey(cipher, bankCode, accountNumber);
  return withDb(io, { what: "reset the bank account's recovery limits", mutates: true }, async (db) => {
    const at = io.now().toISOString();
    const cleared = await db.$client.begin(async (sql) => {
      const gone = await sql`delete from rate_events where bucket in ${sql(recoveryBankBuckets(key))} returning bucket`;
      if (gone.length === 0) return 0;
      await sql`insert into ops_audit (id, at, actor, action, subject_id, note) values (${newId()}, ${at}::timestamptz, ${actorOf(io)}, 'recovery:reset-bank', ${key}, ${n.note})`;
      return gone.length;
    });
    if (cleared === 0) return fail(io, `no recovery limits recorded for that account at bank ${bankCode}; nothing was changed`);
    io.out(`bank ${bankCode}: ${cleared} recovery limit event(s) cleared`);
    return 0;
  });
}
