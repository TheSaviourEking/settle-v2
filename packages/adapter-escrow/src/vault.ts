import { deriveEvmAddress } from "@settle/adapter-evm";
import { ok, rejected, unknown } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { Clock, KeyVault, Logger } from "@settle/ports";
import { escrowKeyId, seal, type EscrowEnvelope } from "./envelope.js";

export type EscrowVaultOptions = {
  db: Db;
  /** The offline escrow key's public half (Env.escrow.publicKeyPem). */
  publicKeyPem: string;
  /** Its fingerprint, `sha256:` + hex of the SPKI DER (Env.escrow.keyId). */
  keyId: string;
  clock: Clock;
  logger?: Logger;
};

const KEY_HEX = /^(?:0x)?([0-9a-fA-F]{64})$/;

/** Postgres SQLSTATE or the error class: never the message, which may carry query parameters. */
const errorCode = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/i.test(code)) return code;
  return e instanceof Error ? e.name : "unknown";
};

/**
 * The real KeyVault (ADR 0006): checks the key controls the wallet's EVM address, seals it under the
 * offline escrow public key and inserts the envelope into `escrow.keys`. Holds no decrypt capability.
 */
export function createEscrowVault(opts: EscrowVaultOptions): KeyVault {
  // Fail at startup, not at the first signup: seal performs the same checks per call.
  if (escrowKeyId(opts.publicKeyPem) !== opts.keyId) throw new Error("escrow: the key id is not the public key's fingerprint");
  const sql = opts.db.$client;

  return {
    async escrow(ref, key, expect) {
      const expected = expect.evmAddress.toLowerCase();
      const hex = KEY_HEX.exec(key.reveal())?.[1];
      let derived: string | undefined;
      try {
        derived = hex ? deriveEvmAddress(hex) : undefined;
      } catch {
        derived = undefined;
      }
      if (!hex || derived !== expected) {
        opts.logger?.warn("escrow.key_mismatch", { ref, expected });
        return rejected("ESCROW_KEY_MISMATCH", "the key does not derive the wallet's EVM address");
      }

      const bytes = Buffer.from(hex, "hex");
      let envelope: EscrowEnvelope;
      try {
        envelope = seal(opts.publicKeyPem, opts.keyId, bytes);
      } catch (e) {
        opts.logger?.error("escrow.seal_failed", { ref, code: errorCode(e) });
        return rejected("ESCROW_SEAL_FAILED", "the key could not be sealed for escrow");
      } finally {
        bytes.fill(0);
      }

      try {
        // No conflict target: `on conflict (ref)` needs SELECT on ref, which the app must not hold.
        // ref is the table's only unique constraint, so this is the same as conflicting on ref.
        await sql`
          insert into escrow.keys (ref, key_id, envelope, evm_address, created_at)
          values (${ref}, ${opts.keyId}, ${JSON.stringify(envelope)}::jsonb, ${expected}, ${opts.clock.now().toISOString()}::timestamptz)
          on conflict do nothing`;
      } catch (e) {
        // The insert may or may not have committed; retrying is safe (first envelope wins).
        const code = errorCode(e);
        opts.logger?.error("escrow.write_failed", { ref, code });
        return unknown(`escrow insert failed (${code})`);
      }
      return ok(undefined);
    },
  };
}
