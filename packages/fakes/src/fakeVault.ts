import { ok } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { KeyVault, SecretHandoff } from "@settle/ports";
import { storeFor } from "./store.js";

export type FakeVault = KeyVault & { escrowed(ref: string): Promise<string | undefined> };

export function createFakeVault(opts: { db?: Db } = {}): FakeVault {
  const store = storeFor(opts.db);
  return {
    async escrow(ref: string, key: SecretHandoff) {
      await store.put("vault", ref, key.reveal());
      return ok(undefined);
    },
    escrowed: (ref) => store.get<string>("vault", ref),
  };
}
