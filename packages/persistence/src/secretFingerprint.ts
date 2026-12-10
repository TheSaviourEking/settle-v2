import { createHmac, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

/** The shared secrets whose fingerprint the api and the worker compare at boot. */
export type SharedSecretName = "not_me_token";

/** An HMAC of a fixed label, keyed by the secret: it proves two processes hold the same secret without storing it. */
function fingerprintOf(name: SharedSecretName, secret: string): string {
  return createHmac("sha256", secret).update(`settle:secret-fingerprint:${name}:v1`).digest("hex");
}

/**
 * The first process to start stores the fingerprint of `secret`; every later one compares. Throws on a mismatch,
 * naming only the env variable: never the secret, the fingerprint or its input. A rotation is an owner step:
 * delete the row, then restart the api and the worker with the new secret.
 */
export async function assertSharedSecret(db: Db, name: SharedSecretName, envName: string, secret: string): Promise<"stored" | "matched"> {
  const fingerprint = fingerprintOf(name, secret);
  let stored: string | undefined;
  try {
    const inserted = await db.execute(sql`
      insert into secret_fingerprints (name, fingerprint) values (${name}, ${fingerprint})
      on conflict (name) do nothing returning name`);
    if (inserted.length > 0) return "stored";
    const rows = await db.execute<{ fingerprint: string }>(sql`select fingerprint from secret_fingerprints where name = ${name}`);
    stored = rows[0]?.fingerprint;
  } catch (err) {
    // A failed query's error carries its parameters (the fingerprint): rethrow without them or the cause.
    const code = (err as { cause?: { code?: unknown } }).cause?.code ?? (err as { code?: unknown }).code;
    throw new Error(`${envName}: the boot check could not read or write its fingerprint (database error ${typeof code === "string" ? code : "unknown"})`);
  }
  const a = Buffer.from(fingerprint, "utf8");
  const b = Buffer.from(stored ?? "", "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error(`${envName} differs from the one another Settle process (api or worker) started with: refusing to start. Give both the same value; to rotate it, see the runbook.`);
  }
  return "matched";
}
