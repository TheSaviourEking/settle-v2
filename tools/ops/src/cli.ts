import { settleCheck } from "@settle/application";
import { loadPiiEnv } from "@settle/config";
import { newId } from "@settle/contracts";
import { createDb, createUnitOfWork, fieldCipherForEnv, type Db, type FieldCipher } from "@settle/persistence";
import type { Logger, UnitOfWork } from "@settle/ports";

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

/**
 * The reason for an ops action, as written to `ops_audit`. Required, and it must not carry personal data: no
 * run of 10 or more digits (an ID, account or phone number) and no email address. Say what was checked, by ids.
 */
function noteOf(values: Record<string, string>): { note: string } | { error: string } {
  const note = values["note"]?.trim();
  if (!note) return { error: "--note is required: why" };
  if (note.length > 500) return { error: "--note is at most 500 characters" };
  if (/\d{10,}/.test(note.replace(/[\s-]/g, ""))) return { error: "--note must not carry an ID, account or phone number: name things by id" };
  if (/\S+@\S+\.\S+/.test(note)) return { error: "--note must not carry an email address: name things by id" };
  return { note };
}

const actorOf = (io: CliIo): string => `ops-cli:${io.user}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opens the owner connection, runs `fn`, and always closes it. Database errors are reported by code only. */
async function withDb(io: CliIo, what: string, fn: (db: Db) => Promise<number>): Promise<number> {
  const url = io.env.DATABASE_URL;
  if (!url) return fail(io, "DATABASE_URL (the owner connection) is not set");
  const db = createDb(url, { max: 1 });
  try {
    return await fn(db);
  } catch (e) {
    return fail(io, `could not ${what} (${errorCode(e)}); nothing was changed`);
  } finally {
    await db.$client.end().catch(() => undefined);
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
  return withDb(io, "read cases", async (db) => {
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
  return withDb(io, "close the case", async (db) => {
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

const DECIDE_USAGE = "usage: pnpm ops:kyc:decide <checkId> approve|reject --note <text>";

/**
 * `pnpm ops:kyc:decide <checkId> approve|reject --note <text>`: a person's decision on a document check (pending
 * or in review) or a Tier 2 ID check held by the person screen, through the application's `settleCheck` (the
 * same code as the automatic path). Needs the PII keys: approving an ID check opens the held number to claim it.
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
  return withDb(io, "decide the check", async (db) => {
    const settled = await settleCheck({ uow: uowOf(db, cipher), clock: { now: io.now }, log: quiet }, checkId, decision, { actor: actorOf(io), note: n.note });
    if (settled.kind !== "ok") return fail(io, settled.kind === "rejected" ? `${settled.code}: ${settled.message}` : "unavailable");
    io.out(`check ${checkId} ${settled.value.status}`);
    return 0;
  });
}

const UNFREEZE_USAGE = "usage: pnpm ops:unfreeze <username> --note <text>";

/**
 * `pnpm ops:unfreeze <username> --note <text>`: clears `frozen_at` and closes the user's open `not_me` cases, with
 * one audit row, in one transaction. Only the owner connection can: the app role is refused by a trigger.
 */
export async function runUnfreeze(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"]);
  if ("error" in args) return fail(io, args.error, UNFREEZE_USAGE);
  const [username, ...extra] = args.positional;
  if (username === undefined || extra.length > 0) return fail(io, "expected one username", UNFREEZE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, UNFREEZE_USAGE);
  return withDb(io, "unfreeze", async (db) => {
    const userId = await userIdOf(db, username);
    if (!userId) return fail(io, "no such user");
    const at = io.now();
    const actor = actorOf(io);
    const closed = await uowOf(db).run(async (r) => {
      const profile = await r.accounts.lockCashoutProfile(userId);
      if (!profile?.frozenAt) return null;
      await r.accounts.setFrozen(userId, null);
      let count = 0;
      for (const c of await r.compliance.openCasesOf(userId)) {
        if (c.kind === "not_me" && (await r.compliance.closeCase(c.id, actor, n.note, at))) count++;
      }
      await r.compliance.audit({ at, actor, action: "unfreeze", subjectId: userId, note: n.note });
      return count;
    });
    if (closed === null) return fail(io, `user ${userId} is not frozen; nothing was changed`);
    io.out(`user ${userId} unfrozen; ${closed} not_me case(s) closed`);
    return 0;
  });
}

const RELEASE_USAGE = "usage: pnpm ops:id:release <username> <bvn|nin> --note <text>";

/**
 * `pnpm ops:id:release <username> <bvn|nin> --note <text>`: settles a proven ID_IN_USE dispute (someone verified
 * another person's number). In one transaction, as the owner: deletes the user's `verified_ids` row of that kind,
 * clears the matching `users_kyc` number, puts the user back to Tier 1, freezes them and audits it (ids and kind
 * only, never the number). The number's owner can then verify it.
 *
 * `users_kyc` numbers are set once for every role on UPDATE (a trigger), so the number is cleared by deleting
 * the row and writing back what else it held (the other kind's number and the address, still sealed).
 */
export async function runIdRelease(argv: string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["note"]);
  if ("error" in args) return fail(io, args.error, RELEASE_USAGE);
  const [username, kind, ...extra] = args.positional;
  if (username === undefined || kind === undefined || extra.length > 0) return fail(io, "expected a username and a kind", RELEASE_USAGE);
  if (kind !== "bvn" && kind !== "nin") return fail(io, "the kind is bvn or nin", RELEASE_USAGE);
  const n = noteOf(args.values);
  if ("error" in n) return fail(io, n.error, RELEASE_USAGE);
  return withDb(io, "release the ID", async (db) => {
    const userId = await userIdOf(db, username);
    if (!userId) return fail(io, "no such user");
    const at = io.now().toISOString();
    const actor = actorOf(io);
    const released = await db.$client.begin(async (sql) => {
      await sql`select id from users where id = ${userId} for update`;
      const gone = await sql`delete from verified_ids where user_id = ${userId} and kind = ${kind} returning kind`;
      if (gone.length === 0) return false;
      const [kyc] = await sql<{ bvn_sealed: string | null; bvn_bidx: string | null; nin_sealed: string | null; nin_bidx: string | null; address_sealed: string | null }[]>`
        delete from users_kyc where user_id = ${userId} returning bvn_sealed, bvn_bidx, nin_sealed, nin_bidx, address_sealed`;
      if (kyc) {
        const keep = kind === "bvn" ? { ...kyc, bvn_sealed: null, bvn_bidx: null } : { ...kyc, nin_sealed: null, nin_bidx: null };
        if (keep.bvn_sealed !== null || keep.nin_sealed !== null || keep.address_sealed !== null) {
          await sql`insert into users_kyc (user_id, bvn_sealed, bvn_bidx, nin_sealed, nin_bidx, address_sealed, updated_at)
            values (${userId}, ${keep.bvn_sealed}, ${keep.bvn_bidx}, ${keep.nin_sealed}, ${keep.nin_bidx}, ${keep.address_sealed}, ${at}::timestamptz)`;
        }
      }
      await sql`update users set tier = 1, frozen_at = ${at}::timestamptz where id = ${userId}`;
      await sql`insert into ops_audit (id, at, actor, action, subject_id, note) values (${newId()}, ${at}::timestamptz, ${actor}, ${`id:release:${kind}`}, ${userId}, ${n.note})`;
      return true;
    });
    if (!released) return fail(io, `user ${userId} has no verified ${kind}; nothing was changed`);
    io.out(`user ${userId}: ${kind} released, tier 1, frozen`);
    return 0;
  });
}
