import { describe, expect, it } from "vitest";
import { assertSharedSecret } from "./secretFingerprint.js";
import { useTestDb } from "./test/index.js";

const t = useTestDb();
const A = "shared-secret-a-0123456789abcdef0123";
const B = "shared-secret-b-0123456789abcdef0123";

describe("assertSharedSecret (M4)", () => {
  it("the first start stores a fingerprint, a later start with the same secret matches", async () => {
    expect(await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", A)).toBe("stored");
    expect(await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", A)).toBe("matched");
    const [row] = await t.owner<{ fingerprint: string }[]>`select fingerprint from secret_fingerprints where name = 'not_me_token'`;
    // Stored as an HMAC, never the secret.
    expect(row?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.fingerprint).not.toContain(A);
  });

  it("a different secret refuses, and the message names only the env variable", async () => {
    await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", A);
    const err = await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", B).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/NOT_ME_TOKEN_SECRET differs/);
    const [row] = await t.owner<{ fingerprint: string }[]>`select fingerprint from secret_fingerprints where name = 'not_me_token'`;
    for (const leak of [A, B, row?.fingerprint ?? "-", "secret-fingerprint:"]) expect(err?.message).not.toContain(leak);
    // The first fingerprint stands: a mismatched start never overwrites it.
    expect(await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", A)).toBe("matched");
  });

  it("the app role can never change or delete a stored fingerprint", async () => {
    await assertSharedSecret(t.db, "not_me_token", "NOT_ME_TOKEN_SECRET", A);
    await expect(t.db.$client`update secret_fingerprints set fingerprint = 'x'`).rejects.toThrow(/permission denied/);
    await expect(t.db.$client`delete from secret_fingerprints`).rejects.toThrow(/permission denied/);
  });

  it("a database error is rethrown without the fingerprint", async () => {
    const err = await assertSharedSecret(
      { execute: () => Promise.reject(Object.assign(new Error("Failed query: insert ... params: not_me_token,abc123"), { cause: { code: "28P01" } })) } as never,
      "not_me_token",
      "NOT_ME_TOKEN_SECRET",
      A,
    ).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe("NOT_ME_TOKEN_SECRET: the boot check could not read or write its fingerprint (database error 28P01)");
    expect(err?.cause).toBeUndefined();
  });
});
