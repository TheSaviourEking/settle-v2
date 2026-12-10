import { createFakeKyc, FixedClock, memoryStore, type FakeKyc } from "@settle/fakes";
import { useTestDb } from "@settle/persistence/testing";
import { newId, type Outcome } from "@settle/contracts";
import type { KycProvider, Logger } from "@settle/ports";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { DOCUMENTS_PER_DAY, MAX_UPLOAD_BYTES, submitTier3, type SubmitTier3Deps } from "./verifyDocument.js";
import { IN_REVIEW_CASES } from "./verifyId.js";
import { detailOf } from "../payouts/refusal.js";

const t = useTestDb();
const ADA = "0192f0a0-0000-7000-8000-0000000000a1";
const NOW = new Date("2026-12-08T10:00:00Z");
const BVN = "22345678901";
const NIN = "12345678902";
const LIMITS = { tiers: { "1": { dailyUsd: "200.00", perTxUsd: "200.00", inDailyUsd: "1000.00" }, "2": { dailyUsd: "2000.00", perTxUsd: "2000.00", inDailyUsd: "10000.00" }, "3": { dailyUsd: "10000.00", perTxUsd: "10000.00", inDailyUsd: "50000.00" } } };
const FLAGS = { payoutsPaused: false, offrampFromAccount: false, sendsPaused: false, withdrawalsEnabled: true, tier2Enabled: true, tier3Enabled: true, recoveryEnabled: true, tier2RequiresBvn: true };
const ADDRESS = { line1: "12 Admiralty Way", city: "Lekki", state: "Lagos", country: "NG" as const };

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const image = (head: number[], body: Uint8Array = randomBytes(48)) => new Uint8Array(Buffer.concat([Buffer.from(head), body]));
/** Byte equality for ~1 MB photos: vitest's toEqual walks typed arrays element by element, seconds per photo on CI. */
const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a !== undefined && b !== undefined && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));

let clock: FixedClock;
let kyc: FakeKyc;
let submitted: Array<{ ref: string; front: Uint8Array; back?: Uint8Array | undefined; selfie: Uint8Array }>;

async function config(kind: string, version: number, value: unknown) {
  await t.owner`insert into config_versions (kind, version, value, effective_from, actor, reason)
    values (${kind}, ${version}, ${t.owner.json(value as never)}, '1970-01-01', 'seed', 'test')`;
}

beforeEach(async () => {
  clock = new FixedClock(NOW);
  kyc = createFakeKyc({ store: memoryStore() });
  submitted = [];
  await t.owner`insert into users (id, username, display_name, wallet_status, tier) values (${ADA}, 'ada', 'Ada', 'ready', 2)`;
  await config("limit_tiers", 1, LIMITS);
  await config("feature_flags", 1, FLAGS);
  // Ada holds Tier 2 with both IDs the flag asks for.
  await holds([["nin", NIN], ["bvn", BVN]]);
});

async function holds(ids: Array<readonly ["nin" | "bvn", string]>) {
  await t.uow.run(async (r) => {
    for (const [kind, number] of ids) {
      await r.compliance.claimVerifiedId(kind, number, ADA, NOW);
      await r.compliance.setIdNumber(ADA, kind, number, NOW);
    }
  });
}

/** Records what reached the provider (the only place the images may go). */
const recording = (k: KycProvider): KycProvider => ({
  ...k,
  submitDocument: (i) => {
    submitted.push({ ...i });
    return k.submitDocument(i);
  },
});
const logs: Array<{ event: string } & Record<string, unknown>> = [];
const log: Logger = {
  info: (event, fields) => void logs.push({ event, ...fields }),
  warn: (event, fields) => void logs.push({ event, ...fields }),
  error: (event, fields) => void logs.push({ event, ...fields }),
  child: () => log,
};
const deps = (over: Partial<SubmitTier3Deps> = {}): SubmitTier3Deps => ({ uow: t.uow, clock, kyc: recording(kyc), log, ...over });
const codeOf = (o: Outcome<unknown>) => (o.kind === "rejected" ? o.code : o.kind);
const input = (over: Partial<Parameters<typeof submitTier3>[2]> = {}) => ({ address: ADDRESS, front: image(JPEG_HEAD), selfie: image(PNG_HEAD), ...over });
/** One submission per user per 30 s (the in-flight guard): sequential tries in a test wait past it. */
const later = () => clock.advance(31_000);

const checks = () => t.owner<{ id: string; status: string; kind: string; purpose: string; provider_ref: string | null }[]>`
  select id, status, kind, purpose, provider_ref from identity_checks where user_id = ${ADA} order by created_at, id`;
const kycStatus = () => t.uow.run((r) => r.compliance.kycStatus(ADA));
/** What a decision does to the user's pending document checks, so the next one may be sent. */
const rejectPending = () => t.owner`update identity_checks set status = 'rejected', decided_at = ${NOW.toISOString()} where user_id = ${ADA} and status = 'pending'`;

describe("submitTier3", () => {
  it("the providerRef is doc_ plus the check id", async () => {
    const r = await submitTier3(deps(), ADA, input());
    expect(r.kind).toBe("ok");
    const checkId = r.kind === "ok" ? r.value.checkId : "";
    expect(await checks()).toEqual([{ id: checkId, status: "pending", kind: "document", purpose: "tier3", provider_ref: `doc_${checkId}` }]);
    expect(submitted.map((s) => s.ref)).toEqual([checkId]);
    expect(await kycStatus()).toEqual({ hasBvn: true, hasNin: true, hasAddress: true });
    expect((await t.uow.run((r) => r.compliance.getKyc(ADA)))?.address).toEqual(ADDRESS);
  });

  it("tier 3 needs tier 2 first", async () => {
    await t.owner`update users set tier = 1 where id = ${ADA}`;
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("TIER_REQUIRED");
    expect(submitted).toEqual([]);
    expect(await checks()).toEqual([]);
    expect(await kycStatus()).toEqual({ hasBvn: true, hasNin: true, hasAddress: false });
  });

  it("tier3Enabled off is TIER_OFF", async () => {
    await config("feature_flags", 2, { ...FLAGS, tier3Enabled: false });
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("TIER_OFF");
    expect(submitted).toEqual([]);
  });

  it("a PDF is UPLOAD_INVALID, and so is a 6 MB JPEG", async () => {
    const pdf = new Uint8Array([...Buffer.from("%PDF-1.7\n"), ...randomBytes(32)]);
    const big = image(JPEG_HEAD, new Uint8Array(6 * 1024 * 1024));
    expect(big.byteLength).toBeGreaterThan(MAX_UPLOAD_BYTES);
    for (const bad of [{ front: pdf }, { front: big }, { selfie: pdf }, { back: pdf }, { front: new Uint8Array() }, { selfie: image([0xff, 0xd8], new Uint8Array(48)) }]) {
      const r = await submitTier3(deps(), ADA, input(bad));
      expect(codeOf(r), Object.keys(bad).join()).toBe("UPLOAD_INVALID");
      expect(r.kind === "rejected" && r.message).toMatch(/JPEG or PNG/);
    }
    expect(submitted).toEqual([]);
    expect(await checks()).toEqual([]);
  });

  it("a JPEG of exactly 5 MB and an optional back are accepted", async () => {
    const r = await submitTier3(deps(), ADA, input({ front: image(JPEG_HEAD, new Uint8Array(MAX_UPLOAD_BYTES - JPEG_HEAD.length)), back: image(PNG_HEAD) }));
    expect(codeOf(r)).toBe("ok");
    expect(submitted[0]?.back).toBeDefined();
  });

  it("an address that is not a Nigerian street address is VALIDATION, and nothing is sent", async () => {
    for (const address of [null, {}, { ...ADDRESS, line1: " " }, { ...ADDRESS, city: "" }, { ...ADDRESS, state: undefined }, { ...ADDRESS, country: "GH" }, { ...ADDRESS, line1: "x".repeat(201) }, { ...ADDRESS, line2: 7 }]) {
      expect(codeOf(await submitTier3(deps(), ADA, input({ address: address as never }))), JSON.stringify(address)).toBe("VALIDATION");
    }
    expect(submitted).toEqual([]);
  });

  it("stores only the address fields, trimmed", async () => {
    const r = await submitTier3(deps(), ADA, input({ address: { line1: " 12 Admiralty Way ", line2: " ", city: "Lekki", state: "Lagos", country: "NG", extra: "x" } as never }));
    expect(codeOf(r)).toBe("ok");
    expect((await t.uow.run((r) => r.compliance.getKyc(ADA)))?.address).toEqual(ADDRESS);
  });

  it("the images are never stored: not after an accepted, a refused or an unknown submission", async () => {
    const MB = 1024 * 1024;
    const sizes = () =>
      t.owner<{ n: string }[]>`select (pg_total_relation_size('identity_checks') + pg_total_relation_size('users_kyc') + pg_total_relation_size('outbox'))::text as n`.then((x) => Number(x[0]?.n));
    const before = await sizes();
    /** ~1 MB photos, each starting with a mark the scan looks for. */
    const photos = () => {
      const marks = [randomBytes(40), randomBytes(40), randomBytes(40)];
      const body = (m: Buffer) => Buffer.concat([m, randomBytes(MB)]);
      return { marks, front: image(JPEG_HEAD, body(marks[0] ?? Buffer.alloc(0))), back: image(PNG_HEAD, body(marks[1] ?? Buffer.alloc(0))), selfie: image(JPEG_HEAD, body(marks[2] ?? Buffer.alloc(0))) };
    };
    const scan = async (marks: Buffer[]) => {
      // No column of any table holds them, in any encoding.
      const tables = await t.owner<{ s: string; n: string }[]>`
        select table_schema as s, table_name as n from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`;
      expect(tables.map((x) => x.n)).toEqual(expect.arrayContaining(["identity_checks", "users_kyc", "outbox"]));
      let dump = "";
      for (const { s, n } of tables) {
        const rows = await t.owner.unsafe<{ row: string }[]>(`select t::text as row from "${s}"."${n}" t`);
        dump += rows.map((r) => r.row).join("\n");
      }
      dump = dump.toLowerCase();
      for (const m of marks) {
        for (const encoded of [m.toString("hex"), m.toString("base64").slice(0, 40), m.toString("base64url").slice(0, 40), m.subarray(0, 16).toString("latin1")]) {
          expect(dump.includes(encoded.toLowerCase())).toBe(false);
        }
      }
      // Nor any log line.
      const logged = JSON.stringify(logs);
      for (const m of marks) expect(logged).not.toContain(m.toString("hex"));
      expect(logs.every((l) => Object.keys(l).every((k) => ["event", "checkId", "outcome", "result"].includes(k)))).toBe(true);
    };
    logs.length = 0;

    const refusing: KycProvider = { ...kyc, submitDocument: async () => ({ kind: "rejected", code: "IMAGE_UNREADABLE", message: "x" }) };
    const refused = photos();
    expect(codeOf(await submitTier3(deps({ kyc: refusing }), ADA, input(refused)))).toBe("UPLOAD_INVALID");
    await scan(refused.marks);
    later();

    const unsure: KycProvider = { ...kyc, submitDocument: async () => ({ kind: "unknown", evidence: "timeout" }) };
    const unknown = photos();
    expect(codeOf(await submitTier3(deps({ kyc: unsure }), ADA, input(unknown)))).toBe("VERIFICATION_UNAVAILABLE");
    await scan(unknown.marks);
    later();

    const accepted = photos();
    expect(codeOf(await submitTier3(deps(), ADA, input(accepted)))).toBe("ok");
    // The provider received them, once.
    expect(submitted).toHaveLength(1);
    expect(sameBytes(submitted[0]?.front, accepted.front)).toBe(true);
    expect(sameBytes(submitted[0]?.back, accepted.back)).toBe(true);
    expect(sameBytes(submitted[0]?.selfie, accepted.selfie)).toBe(true);
    await scan([...refused.marks, ...unknown.marks, ...accepted.marks]);

    // Nine photos of ~1 MB went in; the tables that hold a submission grew by far less than one.
    expect(await sizes()).toBeLessThan(before + MB / 4);
  });

  it("an unknown answer stores nothing and spends nothing", async () => {
    const unsure: KycProvider = { ...kyc, submitDocument: async () => ({ kind: "unknown", evidence: "timeout" }) };
    for (let i = 0; i < DOCUMENTS_PER_DAY + 1; i++) {
      expect(codeOf(await submitTier3(deps({ kyc: unsure }), ADA, input()))).toBe("VERIFICATION_UNAVAILABLE");
      later();
    }
    const throws: KycProvider = { ...kyc, submitDocument: () => Promise.reject(new Error("socket hang up")) };
    expect(codeOf(await submitTier3(deps({ kyc: throws }), ADA, input()))).toBe("VERIFICATION_UNAVAILABLE");
    expect(await checks()).toEqual([]);
    expect(await kycStatus()).toEqual({ hasBvn: true, hasNin: true, hasAddress: false });
    later();
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
  });

  it("a refused submission is a counted, rejected check and UPLOAD_INVALID, with no address stored", async () => {
    const refusing: KycProvider = { ...kyc, submitDocument: async () => ({ kind: "rejected", code: "IMAGE_UNREADABLE", message: "x" }) };
    const r = await submitTier3(deps({ kyc: refusing }), ADA, input());
    expect(codeOf(r)).toBe("UPLOAD_INVALID");
    expect((await checks()).map((c) => [c.status, c.provider_ref])).toEqual([["rejected", null]]);
    expect(await kycStatus()).toEqual({ hasBvn: true, hasNin: true, hasAddress: false });
  });

  it("a fourth document in one Lagos day is RATE_LIMITED", async () => {
    for (let i = 0; i < DOCUMENTS_PER_DAY; i++) {
      expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
      await rejectPending();
      later();
    }
    const r = await submitTier3(deps(), ADA, input());
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(r.kind === "rejected" && r.message).toMatch(/Getting paid is never paused by a limit/);
    expect(submitted).toHaveLength(DOCUMENTS_PER_DAY);
  });

  it("ID lookups do not count toward the document cap", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < 3; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "tier2", kind: "bvn", number: "22345678901", providerRef: null, status: "mismatch", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
  });

  it("rejected recovery documents never touch the Tier 3 cap", async () => {
    await t.uow.run(async (r) => {
      for (let i = 0; i < DOCUMENTS_PER_DAY; i++) {
        await r.compliance.insertCheck({ id: newId(), userId: ADA, purpose: "recovery", kind: "document", number: null, providerRef: null, status: "rejected", createdAt: NOW, decidedAt: NOW, pairCheckId: null, confirmVerdict: null });
      }
    });
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
    expect(submitted).toHaveLength(1);
  });

  it("only one submission is in flight per user", async () => {
    const [a, b] = await Promise.all([submitTier3(deps(), ADA, input()), submitTier3(deps(), ADA, input())]);
    // The loser meets the in-flight guard, or, if the winner has already stored its check, the pending check.
    const codes = [codeOf(a), codeOf(b)];
    expect(codes.filter((c) => c === "ok")).toHaveLength(1);
    expect(["RATE_LIMITED", "VERIFICATION_IN_REVIEW"]).toContain(codes.find((c) => c !== "ok"));
    expect(submitted).toHaveLength(1);
  });

  it("an open person screen or document review case is VERIFICATION_IN_REVIEW, with nothing sent", async () => {
    for (const kind of ["person_screen", "document_review"] as const) {
      const id = newId();
      await t.uow.run((r) => r.compliance.openCase({ id, userId: ADA, kind, subjectId: newId(), openedAt: NOW }));
      expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("VERIFICATION_IN_REVIEW");
      await t.uow.run((r) => r.compliance.closeCase(id, "test", null, NOW));
    }
    expect(submitted).toEqual([]);
  });

  it("a pending document check is VERIFICATION_IN_REVIEW, with nothing sent, until it is decided", async () => {
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
    later();
    const r = await submitTier3(deps(), ADA, input());
    expect(codeOf(r)).toBe("VERIFICATION_IN_REVIEW");
    expect(submitted).toHaveLength(1);
    await rejectPending();
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("ok");
  });

  it("the in-flight guard asks only to wait, which is true after a failed try too", async () => {
    const unsure: KycProvider = { ...kyc, submitDocument: async () => ({ kind: "unknown", evidence: "timeout" }) };
    expect(codeOf(await submitTier3(deps({ kyc: unsure }), ADA, input()))).toBe("VERIFICATION_UNAVAILABLE");
    const r = await submitTier3(deps(), ADA, input());
    expect(codeOf(r)).toBe("RATE_LIMITED");
    expect(r.kind === "rejected" && r.message).toBe("Wait half a minute and try again. Your balance and limits are unchanged.");
  });

  it("tier 3 asks a one-ID tier 2 user for the missing ID first", async () => {
    await t.owner`delete from users_kyc where user_id = ${ADA}`;
    await t.owner`delete from verified_ids where user_id = ${ADA}`;
    await holds([["nin", NIN]]);
    const r = await submitTier3(deps(), ADA, input());
    expect(codeOf(r)).toBe("TIER_REQUIRED");
    expect(detailOf(r)).toEqual({ missingIds: "bvn" });
    expect(r.kind === "rejected" && r.message).toBe("Add your BVN first, then your ID document. Your balance and limits are unchanged.");
    expect(submitted).toEqual([]);
    expect(await checks()).toEqual([]);
    expect(await kycStatus()).toEqual({ hasBvn: false, hasNin: true, hasAddress: false });
  });

  it("IN_REVIEW_CASES holds the three review kinds, and an open id_review also stops a Tier 3 submission", async () => {
    expect([...IN_REVIEW_CASES].sort()).toEqual(["document_review", "id_review", "person_screen"]);
    await t.uow.run((r) => r.compliance.openCase({ id: newId(), userId: ADA, kind: "id_review", subjectId: newId(), openedAt: NOW }));
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("VERIFICATION_IN_REVIEW");
    expect(submitted).toEqual([]);
  });

  it("a tier 3 user is refused, with nothing sent", async () => {
    await t.owner`update users set tier = 3 where id = ${ADA}`;
    expect(codeOf(await submitTier3(deps(), ADA, input()))).toBe("CONFLICT");
    expect(submitted).toEqual([]);
  });
});
