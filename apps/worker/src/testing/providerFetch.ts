import { readFile } from "node:fs/promises";

/**
 * A `fetch` that answers every provider host the composition root can reach with a canned 200,
 * and records each call. Anything else throws: an integration test must never reach the network.
 * Hosts and paths only; the bodies are the smallest shape each adapter accepts.
 */
export type ProviderCall = { host: string; method: string; path: string; headers: Headers; body: string };

export const HOSTS = {
  wallet: "onswitch.test",
  rpc: "rpc.base.test",
  indexer: "dashboard.alchemy.com",
  zepto: "mail.zepto.test",
  brevo: "api.brevo.com",
  sanctions: "sanctionslistservice.ofac.treas.gov",
  kyc: "api.dojah.io",
} as const;

/** The offramp adapter's recorded status answer for a completed payout, served as the wallet host's /payment/status. */
const PAYMENT_COMPLETED = new URL("../../../../packages/adapter-onswitch/src/fixtures/payment_status_completed.json", import.meta.url);

/** The sanctions list adapter's fixture (excerpts of the real export), served as the list host's SDN.XML. */
const SDN_FIXTURE = new URL("../../../../packages/adapter-ofac/src/fixtures/sdn-sample.xml", import.meta.url);
export const SDN_LAST_MODIFIED = "Mon, 07 Dec 2026 15:02:11 GMT";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export type CannedOpts = {
  /** Private key and lowercased base address the wallet provider hands out on create. */
  wallet?: { id: string; key: string; address: string };
  /** eth_blockNumber. */
  head?: bigint;
  /** What every `eth_call balanceOf` answers, in token units (USDC: micro-dollars). Default 0. */
  tokenBalance?: bigint;
};

type RpcRequest = { id: number; method: string };

export function providerFetch(opts: CannedOpts = {}): { fetch: typeof fetch; calls: ProviderCall[] } {
  const calls: ProviderCall[] = [];
  const f = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const body = typeof init.body === "string" ? init.body : "";
    calls.push({ host: url.host, method: init.method ?? "GET", path: url.pathname, headers: new Headers(init.headers), body });
    switch (url.host) {
      case HOSTS.wallet: {
        if (url.pathname === "/institution") return json({ success: true, message: "ok", data: [{ code: "000013", name: "Test Bank" }] });
        if (url.pathname === "/payment/status") return json(JSON.parse(await readFile(PAYMENT_COMPLETED, "utf8")));
        if (url.pathname === "/wallets") return json({ success: true, message: "ok", data: { data: [], page: 1, limit: 20, total: 0, pages: 0 } });
        if (url.pathname === "/wallet/create" && opts.wallet) {
          const w = opts.wallet;
          return json({ success: true, message: "ok", data: { id: w.id, name: JSON.parse(body).name, address: { BASE: w.address }, private_key: w.key } });
        }
        return json({ success: false, message: "not canned" }, 404);
      }
      case HOSTS.rpc: {
        const answer = (req: RpcRequest) => {
          const result =
            req.method === "eth_blockNumber"
              ? `0x${(opts.head ?? 1_000_000n).toString(16)}`
              : req.method === "eth_getLogs"
                ? []
                : req.method === "eth_call"
                  ? `0x${(opts.tokenBalance ?? 0n).toString(16).padStart(64, "0")}`
                  : null;
          return { jsonrpc: "2.0", id: req.id, result };
        };
        // A JSON-RPC batch (balance reads) is an array of requests, answered with an array.
        const req = JSON.parse(body) as RpcRequest | RpcRequest[];
        return json(Array.isArray(req) ? req.map(answer) : answer(req));
      }
      case HOSTS.indexer:
        return json({});
      case HOSTS.zepto:
        return json({ data: [{ code: "EM_104", message: "Email request received" }] });
      case HOSTS.brevo:
        return json({ messageId: 1 }, 201);
      case HOSTS.sanctions:
        // The list host answers a HEAD with its own validators; the GET gets the file itself.
        if (init.method === "HEAD") return new Response(null, { status: 302, headers: { location: "https://s3.sanctions.test/SDN.XML", "last-modified": SDN_LAST_MODIFIED } });
        return new Response(new Uint8Array(await readFile(SDN_FIXTURE)), { status: 200, headers: { "content-type": "application/xml" } });
      case HOSTS.kyc:
        // The identity provider's documented shapes: a NIN record, a Validate BVN match and a no-hit screen.
        if (url.pathname === "/api/v1/kyc/nin") return json({ entity: { first_name: "Ada", last_name: "Okafor", date_of_birth: "1990-01-01" } });
        if (url.pathname === "/api/v1/kyc/bvn") return json({ entity: { first_name: { status: true, confidence_value: 100 }, last_name: { status: true, confidence_value: 100 } } });
        if (url.pathname === "/api/v2/aml/screening") return json({ entity: { match_status: "No Match", results: [] } });
        return json({ error: "Page Not Found" }, 404);
      default:
        throw new Error(`providerFetch: unexpected host ${url.host}`);
    }
  };
  return { fetch: f as typeof fetch, calls };
}
