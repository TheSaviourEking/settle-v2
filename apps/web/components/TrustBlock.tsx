import { trustRows } from "../lib/pay";
import type { PublicProfile } from "../lib/server";

/** "You're paying": what the person lets payers see, and only what is true. Nothing when there is nothing to show. */
export function TrustBlock({ profile }: { profile: Pick<PublicProfile, "verifiedBank" | "identityVerified" | "memberSince" | "paymentsReceived"> }) {
  const rows = trustRows(profile);
  if (rows.length === 0) return null;
  return (
    <dl className="kv pay-trust" data-testid="trust">
      {rows.map((r) => (
        <div key={r.label}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}
