import { ok, rejected } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { KeyVault, SecretHandoff } from "@settle/ports";
import { fakeDeriveEvmAddress } from "./evmKey.js";
import { storeFor } from "./store.js";

export type FakeVault = KeyVault & { escrowed(ref: string): Promise<string | undefined> };

/** Performs the real vault's address check (ADR 0006); stores the key in the clear (fake only). */
export function createFakeVault(opts: { db?: Db } = {}): FakeVault {
  const store = storeFor(opts.db);
  return {
    async escrow(ref: string, key: SecretHandoff, expect: { evmAddress: string }) {
      if (fakeDeriveEvmAddress(key.reveal()) !== expect.evmAddress.toLowerCase()) {
        return rejected("ESCROW_KEY_MISMATCH", "the key does not derive the wallet's EVM address");
      }
      await store.putIfAbsent("vault", ref, key.reveal());
      return ok(undefined);
    },
    escrowed: (ref) => store.get<string>("vault", ref),
  };
}
