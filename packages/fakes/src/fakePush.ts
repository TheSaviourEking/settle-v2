import { ok } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { PushSender } from "@settle/ports";
import { storeFor } from "./store.js";

/** One push as it was handed to the sender. */
export type SentPush = Parameters<PushSender["send"]>[1] & { endpoint: string };
export type FakePush = PushSender & { sent(): Promise<SentPush[]> };

export function createFakePush(opts: { db?: Db } = {}): FakePush {
  const store = storeFor(opts.db);
  return {
    async send(s, m) {
      const n = await store.incr("push-seq", "n");
      await store.put("push", String(n).padStart(12, "0"), { ...m, endpoint: s.endpoint });
      return ok(undefined);
    },
    sent: () => store.list<SentPush>("push"),
  };
}
