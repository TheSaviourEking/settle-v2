import { createHash } from "node:crypto";
import { generateRequestDetails } from "web-push";
import { ok, rejected, unknown, type Outcome } from "@settle/contracts";
import type { Logger, PushSender } from "@settle/ports";

export const DEADLINE_MS = 10_000;

export type WebPushOptions = {
  publicKey: string;
  privateKey: string;
  /** `mailto:` or `https:` address the push service can reach us on. */
  subject: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: Logger;
};

/**
 * Browser push (RFC 8030, 8291, 8292). The library encrypts and signs; the request is made here, because the endpoint
 * came from a browser: a redirect is never followed and every call has a deadline. Neither the endpoint nor a key is
 * ever logged or put in an outcome.
 *
 * 2xx ok; 404/410 PUSH_GONE (the subscription is dead); 401/403 PROVIDER_UNAVAILABLE (our keys); 429, 5xx, timeout
 * and network errors unknown; anything else, a redirect included, NOTIFY_REJECTED.
 */
export function createWebPush(o: WebPushOptions): PushSender {
  const doFetch = o.fetch ?? fetch;
  const vapidDetails = { subject: o.subject, publicKey: o.publicKey, privateKey: o.privateKey };

  const answer = (status: number): Outcome<void> => {
    if (status >= 200 && status < 300) return ok(undefined);
    if (status === 404 || status === 410) return rejected("PUSH_GONE", "the subscription is gone");
    if (status === 401 || status === 403) return rejected("PROVIDER_UNAVAILABLE", `push service refused our credentials (${status})`);
    if (status === 429 || status >= 500) return unknown(`status ${status}`);
    return rejected("NOTIFY_REJECTED", `push service rejected the message (${status})`);
  };

  return {
    async send(s, m) {
      let request: ReturnType<typeof generateRequestDetails>;
      try {
        request = generateRequestDetails(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: m.title, body: m.body, url: m.url, tag: m.tag }),
          {
            vapidDetails,
            TTL: m.ttlSeconds,
            urgency: m.urgency,
            // One topic per tag: a notice still waiting at the push service is replaced by the newer one.
            topic: createHash("sha256").update(m.tag).digest("base64url").slice(0, 32),
          },
        );
      } catch {
        // The library's message can quote what it was given.
        o.log?.warn("push.send", { outcome: "unbuildable" });
        return rejected("NOTIFY_REJECTED", "the message could not be encrypted or signed");
      }
      const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k, String(v)]));
      // fetch sets the length itself and refuses a second one.
      delete headers["Content-Length"];
      let res: Response;
      try {
        res = await doFetch(request.endpoint, {
          method: request.method,
          headers,
          body: new Uint8Array(request.body),
          redirect: "manual",
          signal: AbortSignal.timeout(o.timeoutMs ?? DEADLINE_MS),
        });
      } catch (e) {
        const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        o.log?.warn("push.send", { outcome: timeout ? "timeout" : "network" });
        return unknown(timeout ? "timeout" : "network error");
      }
      try {
        await res.body?.cancel();
      } catch {
        /* the status is all we use */
      }
      o.log?.info("push.send", { status: res.status });
      return answer(res.status);
    },
  };
}
