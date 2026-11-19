import { ok } from "@settle/contracts";
import type { Db } from "@settle/persistence";
import type { Notifier } from "@settle/ports";
import { storeFor } from "./store.js";

export type Sent = Parameters<Notifier["send"]>[0];
export type FakeNotifier = Notifier & {
  sent(): Promise<Sent[]>;
  /** The 6-digit code of the latest `sign_in_code` or `step_up_code` sent to `to`. */
  lastCode(to: string): Promise<string | undefined>;
};

export function createFakeNotifier(opts: { db?: Db } = {}): FakeNotifier {
  const store = storeFor(opts.db);
  const sent = () => store.list<Sent>("notifier");
  return {
    async send(m) {
      const n = await store.incr("notifier-seq", "n");
      await store.put("notifier", String(n).padStart(12, "0"), m);
      return ok(undefined);
    },
    sent,
    async lastCode(to) {
      const all = await sent();
      for (const m of all.reverse()) {
        const code = m.data["code"];
        if (m.to === to && (m.template === "sign_in_code" || m.template === "step_up_code") && code && /^\d{6}$/.test(code)) return code;
      }
      return undefined;
    },
  };
}
