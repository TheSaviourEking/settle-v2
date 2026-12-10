import type { MoneyOutBanner } from "../lib/cashout";

const BANNER_ID: Record<MoneyOutBanner["kind"], string> = { frozen: "frozen-banner", held: "locked-banner", paused: "paused-banner" };

/** Why money can't leave (Home, Cash out, Send), or nothing. Frozen wins over held, held over paused (`moneyOutBanner`). */
export function MoneyOutNotice({ banner }: { banner: MoneyOutBanner | null }) {
  if (!banner) return null;
  return (
    <div className="banner" role="status" data-testid={BANNER_ID[banner.kind]}>
      <span className="bd" />
      <b>{banner.title}</b>
      <p>{banner.body}</p>
    </div>
  );
}
