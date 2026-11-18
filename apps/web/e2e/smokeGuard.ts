/**
 * The staging smoke test creates accounts and moves fake money, so it must never be pointed at
 * production. It runs only against a host with `staging` in a subdomain label, or localhost.
 */
export function assertSmokeHost(baseUrl: string | undefined): void {
  const refuse = (why: string): never => {
    throw new Error(`smoke test refused: ${why}. It runs only against a staging host or localhost.`);
  };
  if (!baseUrl) return refuse("E2E_BASE_URL is not set");
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return refuse("E2E_BASE_URL is not a URL");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return;
  // Everything left of the registrable domain (the last two labels): staging.settleme.cash, api.staging.example.com.
  const subdomains = hostname.split(".").slice(0, -2);
  if (subdomains.some((label) => label.includes("staging"))) return;
  return refuse(`${hostname} is not a staging host`);
}

/**
 * TLS errors are ignored only for a local stack, whose Caddy signs with its own internal CA. A real
 * staging host has a public certificate, and a bad one must fail the run.
 */
export function localTlsOnly(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1";
  } catch {
    return false;
  }
}
