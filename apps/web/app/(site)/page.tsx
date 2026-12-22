import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { AppLink } from "../../components/Origins";
import { Arrival, Person } from "../../components/site/Arrival";
import { Claim } from "../../components/site/Claim";
import { HeroCoin } from "../../components/site/HeroCoin";
import { Mark } from "../../components/site/Marks";
import { ngnText } from "../../lib/cashout";
import { getPricing } from "../../lib/server";
import { exampleNairaKobo, percentText } from "../../lib/site";
import { dailyText } from "../../lib/verify";

export const metadata: Metadata = {
  title: "Settle: get paid by anyone, anywhere",
  description: "One link for every client. Keep what you're paid in dollars, or cash out to your bank in seconds.",
};

/** "₦140,540.61" drawn as the design draws money: a small sign, thin digits, raised cents. */
function Figure({ sign, value }: { sign: string; value: string }) {
  const [whole, cents] = value.split(".");
  return (
    <span className="st-amt" role="img" aria-label={`${sign}${value}`}>
      <span className="st-cur">{sign}</span>
      {whole}
      {cents ? <span className="st-dec">.{cents}</span> : null}
    </span>
  );
}

function Question({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="st-disc">
      <summary>
        {q}
        <span className="st-pm" aria-hidden="true" />
      </summary>
      <div className="st-disc-body">{children}</div>
    </details>
  );
}

export default async function Landing() {
  const pricing = await getPricing();
  const fee = pricing ? `${percentText(pricing.feeBps)}%` : undefined;
  const limits = pricing?.tiers.map((t) => dailyText(t.dailyUsd));
  const ids = pricing && !pricing.tier2RequiresBvn ? "NIN" : "NIN and BVN";
  const tier3 = pricing?.tiers[2]?.open ?? false;
  const naira = ngnText(exampleNairaKobo(pricing?.feeBps ?? 80));

  return (
    <>
      <section className="st-wrap" aria-label="Introduction">
        <div className="st-hero">
          <div className="st-hero-copy">
            <h1 className="st-h-hero">
              Get paid by anyone, anywhere. <span className="st-dim">Keep it in dollars, or cash out in seconds.</span>
            </h1>
            <p className="st-lead">One link for every client. They pay from wherever they are, and you see a name, an amount and a note.</p>
            <div className="st-ctas">
              <AppLink className="st-btn st-btn-primary" href="/signup">
                Get your link
              </AppLink>
              <Link className="st-btn-quiet" href="#how">
                See how it works
              </Link>
            </div>
            <p className="st-hero-foot">Sign up with your bank account. No passwords, no seed phrases.</p>
          </div>
          <div className="st-hero-stage">
            <HeroCoin />
          </div>
        </div>
      </section>

      <section className="st-sec" aria-labelledby="mo-h">
        <div className="st-wrap st-moment">
          <div className="st-rv">
            <p className="st-eyebrow">When the money arrives</p>
            <h2 className="st-h2" id="mo-h">
              Hans pays at noon. <span className="st-dim">Ada sees it land.</span>
            </h2>
            <p className="st-lead">No screenshots, no waiting on someone to confirm. The digits roll, the payment&apos;s Mark draws itself, and the dollars are hers.</p>
            <ul className="st-moment-points">
              <li>
                <span>12:04</span>Hans opens settleme.cash/ada in Berlin and pays $400 for a logo.
              </li>
              <li>
                <span>12:04</span>Ada sees his name, the amount and the note.
              </li>
              <li>
                <span>Any time</span>She keeps it in dollars, or cashes out to her bank.
              </li>
            </ul>
          </div>
          <Arrival />
        </div>
      </section>

      <section className="st-sec" id="how" aria-labelledby="how-h">
        <div className="st-wrap">
          <div className="st-sec-head st-rv">
            <p className="st-eyebrow">How it works</p>
            <h2 className="st-h2" id="how-h">
              Three steps. <span className="st-dim">The first one takes a minute.</span>
            </h2>
          </div>
          <ol className="st-how">
            <li className="st-rv">
              <span className="st-n">01</span>
              <div className="st-art">
                <span className="st-lk-art">
                  <Mark seed="ada" size={44} framed />
                  <span>
                    settleme.cash<span className="st-dim">/</span>ada
                  </span>
                </span>
              </div>
              <h3 className="st-h3">Share your link</h3>
              <p className="st-body">Your link is yours for good. Add an amount and a note and it becomes an invoice. In a chat it shows up as a card with your name on it.</p>
            </li>
            <li className="st-rv">
              <span className="st-n">02</span>
              <div className="st-art st-figure">
                <Figure sign="+$" value="400.00" />
              </div>
              <h3 className="st-h3">Get paid</h3>
              <p className="st-body">Your client opens the link and pays. You see their name, the amount and the note, in dollars, with a receipt for both of you.</p>
            </li>
            <li className="st-rv">
              <span className="st-n">03</span>
              <div className="st-art st-figure">
                <Figure sign="₦" value={naira.slice(1)} />
              </div>
              <h3 className="st-h3">Cash out</h3>
              <p className="st-body">Keep it in dollars, or send it to your bank. You see the exact naira before you confirm. Here, $100 became {naira}, at an example rate.</p>
            </li>
          </ol>
        </div>
      </section>

      <section className="st-sec" aria-labelledby="pf-h">
        <div className="st-wrap">
          <div className="st-sec-head st-rv">
            <p className="st-eyebrow">What you can count on</p>
            <h2 className="st-h2" id="pf-h">
              Fast, stated upfront, <span className="st-dim">and in your own name.</span>
            </h2>
          </div>
          <ul className="st-proof">
            <li className="st-rv">
              <div className="st-pf-fig">
                <span className="st-amt">
                  7<span className="st-dec">sec</span>
                </span>
              </div>
              <h3 className="st-h3">Most cash-outs land in about 7 seconds</h3>
              <p className="st-body">From confirm to your bank. Now and then a bank is slow and it takes up to about 25 minutes. The app shows where the money is the whole time.</p>
            </li>
            <li className="st-rv">
              <div className="st-pf-fig">
                {pricing ? (
                  <span className="st-amt">
                    {percentText(pricing.feeBps)}
                    <span className="st-dec">%</span>
                  </span>
                ) : (
                  <span className="st-amt">1</span>
                )}
              </div>
              <h3 className="st-h3">{fee ? "Fees stated upfront" : "One fee, stated upfront"}</h3>
              <p className="st-body">{fee ? `${fee} to cash out, set by Settle` : "Set by Settle"}, and shown as the naira you&apos;ll receive before you confirm. Nothing is added afterwards.</p>
            </li>
            <li className="st-rv">
              <div className="st-pf-fig">
                <Mark seed="ada" size={96} framed />
              </div>
              <h3 className="st-h3">Your name, checked by your bank</h3>
              <p className="st-body">Payers see the name your bank holds, next to a Mark drawn from your username. They know who they&apos;re paying.</p>
            </li>
            <li className="st-rv">
              <div className="st-pf-fig">
                <Mark seed="STL-4Q7K-2291" size={96} />
              </div>
              <h3 className="st-h3">Receipts with matching Marks</h3>
              <p className="st-body">Every payment gets a receipt number and a Mark drawn from it. The payer&apos;s copy and yours show the same one.</p>
              <Link className="st-linkish" href="/check">
                Check a receipt
              </Link>
            </li>
          </ul>
        </div>
      </section>

      <section className="st-sec" id="pay" aria-labelledby="pay-h">
        <div className="st-wrap st-ways">
          <div className="st-rv">
            <p className="st-eyebrow">Ways people pay you</p>
            <h2 className="st-h2" id="pay-h">
              You send one link. <span className="st-dim">They choose how to pay.</span>
            </h2>
            <p className="st-lead">Whichever way they pay, you see dollars, a name and a note.</p>
          </div>
          <ul className="st-wlist st-rv">
            <li>
              <h3 className="st-h3">In digital dollars</h3>
              <span className="st-tag">Today</span>
              <p className="st-body">For clients anywhere who already hold them. It reaches you in seconds, at any hour.</p>
              <p className="st-cw">
                <b>Paying from a crypto wallet?</b> Send USDC or USDT on a network the payment page lists. The page shows the address, the network and the exact amount, so nothing is guessed.
              </p>
            </li>
            <li>
              <h3 className="st-h3">Bank transfer, in naira</h3>
              <span className="st-tag soon">Coming soon</span>
              <p className="st-body">The payer sends naira from their usual bank app, and it lands with you as dollars.</p>
            </li>
            <li>
              <h3 className="st-h3">Any other coin</h3>
              <span className="st-tag soon">Coming soon</span>
              <p className="st-body">The payer pays with whatever coin they hold. It&apos;s converted before it&apos;s sent, so you still receive dollars.</p>
            </li>
          </ul>
        </div>
      </section>

      <section className="st-sec" aria-labelledby="who-h">
        <div className="st-wrap">
          <div className="st-sec-head st-rv">
            <p className="st-eyebrow">Who it&apos;s for</p>
            <h2 className="st-h2" id="who-h">
              People whose clients <span className="st-dim">are somewhere else.</span>
            </h2>
          </div>
          <ul className="st-whom">
            <li className="st-rv">
              <Person seed="ada" name="Ada Okafor" line="@ada, designer" />
              <h3 className="st-h3">Freelancers</h3>
              <p className="st-body">Send an invoice as a link. A studio in Berlin pays it the same afternoon, and you know it&apos;s paid because you watched it land.</p>
            </li>
            <li className="st-rv">
              <Person seed="tunde" name="Tunde" line="@tunde, photographer" />
              <h3 className="st-h3">Creators</h3>
              <p className="st-body">Brands and collaborators pay one link. Split a job with a friend by sending to their username; it arrives in seconds.</p>
            </li>
            <li className="st-rv">
              <Person seed="kola_shop" name="Kola's Shop" line="@kola_shop, small business" />
              <h3 className="st-h3">Small businesses</h3>
              <p className="st-body">Customers in London and Toronto pay the same link. Every sale has a receipt you can both check.</p>
            </li>
          </ul>
          <p className="st-who-note st-rv">Settle starts with cash-outs to Nigerian banks. Your link already works for payers anywhere in the world.</p>
        </div>
      </section>

      <section className="st-sec" id="trust" aria-labelledby="tr-h">
        <div className="st-wrap">
          <div className="st-sec-head st-rv">
            <p className="st-eyebrow">Trust</p>
            <h2 className="st-h2" id="tr-h">
              Trust you can check, <span className="st-dim">not just read.</span>
            </h2>
          </div>
          <ul className="st-trust">
            <li className="st-rv">
              <h3 className="st-h3">Limits that grow with verification</h3>
              <p className="st-body">
                You start once your bank confirms your name{limits ? `, with up to ${limits[0]} a day` : ""}. Add your {ids} and your daily limit rises{limits ? ` to ${limits[1]}` : ""}.
              </p>
              <Link className="st-linkish" href="/security">
                Security and limits
              </Link>
            </li>
            <li className="st-rv">
              <h3 className="st-h3">What we never do</h3>
              <ul className="st-never">
                <li>ask for a seed phrase or a password</li>
                <li>add a fee you didn&apos;t see before confirming</li>
                <li>ask for your sign-in code by phone, email or chat</li>
                <li>show your account number, email or balance on your link</li>
              </ul>
            </li>
          </ul>
        </div>
      </section>

      <section className="st-sec" id="faq" aria-labelledby="faq-h">
        <div className="st-wrap st-faq">
          <div className="st-rv">
            <p className="st-eyebrow">Questions</p>
            <h2 className="st-h2" id="faq-h">
              What people ask first.
            </h2>
          </div>
          <div className="st-rv">
            <Question q="What does Settle cost?">
              <p>
                {fee ? `Cashing out to your bank costs ${fee}, set by Settle` : "Cashing out to your bank has one fee, set by Settle"}, and you see it as the naira you&apos;ll receive before you confirm. Sending to another Settle user has a small network cost, paid by the sender and shown before they confirm.
              </p>
              <p>
                <Link className="st-linkish" href="/pricing">
                  See pricing
                </Link>
              </p>
            </Question>
            <Question q="How fast is a cash-out?">
              <p>Most take about 7 seconds from confirm to your bank. Occasionally a bank is slow and it takes up to about 25 minutes. If that happens, the app tells you, and shows where the money is until it lands.</p>
            </Question>
            <Question q="Are there limits?">
              <p>
                Yes, and they rise as you verify{limits ? `: ${limits[0]} a day once your bank confirms your name, and ${limits[1]} with your ${ids}` : ""}
                {limits && tier3 ? `, then ${limits[2]} with an ID document` : ""}. Receiving money is never blocked by a limit.
              </p>
            </Question>
            <Question q="What if a cash-out fails?">
              <p>Your dollars come back to your Settle balance, and you get a message saying what happened. Nothing is lost. You can try again or pick another bank account.</p>
            </Question>
            <Question q="Is Settle crypto?">
              <p>You see dollars and naira, nothing else. Behind the scenes, money can travel as digital dollars, which is how a client abroad pays you in seconds rather than days. You never handle keys, seed phrases or exchanges.</p>
            </Question>
            <Question q="What do I need to sign up?">
              <p>A Nigerian bank account in your name and an email address. We confirm your name with your bank, you choose a username, and your link is ready to share.</p>
            </Question>
            <Question q="How do I know a receipt is real?">
              <p>
                Type the receipt number into{" "}
                <Link className="st-linkish" href="/check">
                  Check a receipt
                </Link>
                . The copy you were sent should match what you see there, Mark included. A screenshot is not a payment; the money in your balance is.
              </p>
            </Question>
          </div>
        </div>
      </section>

      <section className="st-sec" id="start" aria-labelledby="st-h">
        <div className="st-wrap st-claim">
          <Mark seed="settle" size={56} />
          <h2 className="st-h2" id="st-h">
            Claim your link.
          </h2>
          <p className="st-lead">Pick the name people will pay. You&apos;ll confirm it with your bank account next.</p>
          <Claim />
        </div>
      </section>
    </>
  );
}
