import type { Metadata } from "next";
import { SupportLink } from "../../../components/Support";
import { getPricing } from "../../../lib/server";
import type { Pricing } from "../../../lib/site";
import { dailyText } from "../../../lib/verify";

export const metadata: Metadata = { title: "Security and limits · Settle", description: "How you sign in, how limits grow as you verify, and what happens if you lose access." };

function Tiers({ pricing }: { pricing: Pricing }) {
  const top = Number(BigInt(pricing.tiers[2]?.dailyUsd ?? "1") / 1_000_000n) || 1;
  const words = [
    { tag: "To start", title: "Your bank confirms your name", body: "The name on your Settle account is the name your bank holds. That's what payers see next to your Mark." },
    { tag: "Next", title: pricing.tier2RequiresBvn ? "Add your NIN and BVN" : "Add your NIN", body: "Checked once, in the app, when you want a higher limit." },
    { tag: "Highest", title: "Add an ID document", body: "For businesses and anyone moving larger amounts." },
  ];
  return (
    <ul className="st-tiers">
      {pricing.tiers.map((t, i) => (
        <li key={t.tier}>
          <p className="st-k">
            <span>Tier {t.tier}</span>
            <span>{t.open ? words[i]?.tag : "Coming soon"}</span>
          </p>
          <p className="st-v">{dailyText(t.dailyUsd)}</p>
          <p className="st-per">a day, out of Settle</p>
          <div className="st-bar" aria-hidden="true">
            <i style={{ width: `${Math.min(100, (Number(BigInt(t.dailyUsd) / 1_000_000n) / top) * 100)}%` }} />
          </div>
          <h3 className="st-h3">{words[i]?.title}</h3>
          <p className="st-body">{words[i]?.body}</p>
        </li>
      ))}
    </ul>
  );
}

export default async function SecurityPage() {
  const pricing = await getPricing();
  return (
    <>
      <section className="st-wrap st-phead">
        <p className="st-eyebrow">Security and limits</p>
        <h1 className="st-h-hero">
          Your bank account <span className="st-dim">is your identity.</span>
        </h1>
        <p className="st-lead">There&apos;s no password to steal and no seed phrase to lose. You sign in with a one-time code, and your limits rise as you verify more.</p>
      </section>
      <section className="st-wrap st-phead-end" aria-labelledby="ti-h">
        <h2 className="sr" id="ti-h">
          Limits
        </h2>
        {pricing ? <Tiers pricing={pricing} /> : <p className="st-body">We can&apos;t show today&apos;s limits right now. The app shows yours before you confirm. Reload the page to try again.</p>}
        <p className="st-tiers-note">Limits can change. The app shows yours, and how much of today&apos;s is left. Receiving money is never blocked by a limit.</p>
      </section>

      <section className="st-sec" aria-labelledby="si-h">
        <div className="st-wrap st-split">
          <h2 className="st-h2" id="si-h">
            How you sign in.
          </h2>
          <ul className="st-signin-list">
            <li>
              <h3 className="st-h3">A code, not a password</h3>
              <p className="st-body">We send a 6-digit code to your email. It works once and expires in minutes.</p>
            </li>
            <li>
              <h3 className="st-h3">A second code when money leaves</h3>
              <p className="st-body">Cashing out or sending asks for a fresh code, so an open phone isn&apos;t enough to move your money.</p>
            </li>
            <li>
              <h3 className="st-h3">Changes we tell you about</h3>
              <p className="st-body">If your sign-in email changes, we write to the old one too, so it never happens quietly.</p>
            </li>
          </ul>
        </div>
      </section>

      <section className="st-sec" aria-labelledby="rc-h">
        <div className="st-wrap st-split">
          <div>
            <h2 className="st-h2" id="rc-h">
              If you lose access.
            </h2>
            <p className="st-lead">Can&apos;t open your email? Getting back in takes a few minutes of your time, then a day&apos;s wait before money can leave.</p>
          </div>
          <div>
            <ol className="st-steps">
              <li>
                <span>First</span>You choose to get back into your account and give the bank account on it.
              </li>
              <li>
                <span>Then</span>You confirm it&apos;s you with your ID, and add a new email.
              </li>
              <li>
                <span>At once</span>We write to your old email too, in case this wasn&apos;t you.
              </li>
              <li>
                <span>For 24 hours</span>Cash-outs and sends pause. Payments to you keep arriving.
              </li>
              <li className="last">
                <span>After that</span>Everything works as before.
              </li>
            </ol>
            <p className="st-calm">The wait exists so that someone who takes your details can&apos;t empty your account. If it wasn&apos;t you, the link in our email to your old address stops it.</p>
          </div>
        </div>
      </section>

      <section className="st-sec" aria-labelledby="nv-h">
        <div className="st-wrap st-split">
          <h2 className="st-h2" id="nv-h">
            What we never do.
          </h2>
          <div>
            <ul className="st-never">
              <li>ask for a seed phrase or a password</li>
              <li>ask for your sign-in code by phone, email or chat</li>
              <li>add a fee you didn&apos;t see before confirming</li>
              <li>show your account number, email or balance on your link or receipts</li>
            </ul>
            <p className="st-body st-found">
              Found a security problem? Write to <SupportLink />.
            </p>
          </div>
        </div>
      </section>
    </>
  );
}
