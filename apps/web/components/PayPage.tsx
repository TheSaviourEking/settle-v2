import { Mark, Screen } from "@settle/ui";
import { linkText } from "../lib/config";
import { linkState, type LinkState } from "../lib/pay";
import { requestLinkOrigin, type PublicLink, type PublicProfile } from "../lib/server";
import { PayForm } from "./PayForm";
import { TrustBlock } from "./TrustBlock";
import { TopBar } from "./TopBar";

const firstWord = (name: string): string => name.trim().split(/\s+/)[0] || "them";

/** Calm copy for a link that cannot take a payment. Says nothing was taken and nothing is owed. */
function unavailable(state: Exclude<LinkState, "open">, first: string): { title: string; body: string } {
  switch (state) {
    case "paid":
      return { title: "This link has been paid", body: "Nothing more is needed. Thank you." };
    case "closed":
      return { title: "This link is closed", body: `${first} is no longer taking payments on it. Nothing has been taken from you. Ask ${first} for a new link.` };
    case "expired":
      return { title: "This link has expired", body: `Nothing has been taken from you. Ask ${first} for a new link.` };
  }
}

/** The public page for a payment page (/ada) or one of its links (/ada/<slug>). Rendered on the server. */
export async function PayPage({ profile, link, slug, now, prefill }: { profile: PublicProfile; link?: PublicLink; slug?: string; now: number; prefill?: { amount?: string; note?: string } }) {
  const first = firstWord(profile.displayName);
  const state = link ? linkState(link, now) : "open";
  const closed = state === "open" ? undefined : unavailable(state, first);
  const site = await requestLinkOrigin();

  return (
    <Screen className="app-col is-list is-pay">
      <TopBar />
      <div className="paygrid">
        <div>
          <header className="pay-id">
            <span data-testid="owner-mark" role="img" aria-label={`${profile.displayName}'s mark`}>
              <Mark seed={profile.username} size={72} framed />
            </span>
            <p className="small pay-lbl">You're paying</p>
            <h1 className="pay-name">{profile.displayName}</h1>
            <p className="pay-meta">@{profile.username}</p>
            <p className="pay-url">
              {linkText(site, profile.username)}
            </p>
          </header>
          <TrustBlock profile={profile} />
        </div>
        <div className="payright">
          {link?.note && !closed ? <p className="pay-for">For {link.note}</p> : null}

          {closed ? (
            <section className="pay-closed" aria-label="Link status">
              <h2 className="empty-h">{closed.title}</h2>
              <p className="lede">{closed.body}</p>
            </section>
          ) : (
            <PayForm username={profile.username} {...(slug ? { slug } : {})} firstName={first} fixedAmount={link?.amount ?? null} {...(prefill ? { prefill } : {})} />
          )}
        </div>
      </div>
      <p className="pay-foot">Payments to {first} are checked before they are marked received. This page never shows bank or contact details.</p>
    </Screen>
  );
}
