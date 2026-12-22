import type { Metadata } from "next";
import { Calculator } from "../../../components/site/Calculator";
import { getPricing } from "../../../lib/server";
import { holdText, percentText } from "../../../lib/site";

export const metadata: Metadata = { title: "Pricing · Settle", description: "One fee to cash out, shown as the naira you'll receive before you confirm." };

export default async function PricingPage() {
  const pricing = await getPricing();
  const hold = pricing ? holdText(pricing.quoteTtlSeconds) : undefined;
  return (
    <>
      <section className="st-wrap st-phead">
        <p className="st-eyebrow">Pricing</p>
        <h1 className="st-h-hero">
          See the naira <span className="st-dim">before you confirm.</span>
        </h1>
        <p className="st-lead">Settle&apos;s fee is a share of what you cash out, and the app shows it as the amount you&apos;ll receive.{hold ? ` The rate you see holds for ${hold}.` : ""}</p>
      </section>
      <section className="st-wrap st-phead-end" aria-label="Calculator">
        {pricing ? <Calculator pricing={pricing} /> : <p className="st-body">We can&apos;t show today&apos;s fee right now. The app always shows it before you confirm. Reload the page to try again.</p>}
      </section>
      <section className="st-sec" aria-labelledby="pt-h">
        <div className="st-wrap">
          <div className="st-sec-head">
            <h2 className="st-h2" id="pt-h">
              Everything that costs money, <span className="st-dim">on one line each.</span>
            </h2>
          </div>
          <ul className="st-ptable">
            <li>
              <p className="st-k">Cash out to your bank</p>
              <p className="st-v">{pricing ? `${percentText(pricing.feeBps)}%` : "One fee"}</p>
              <p className="st-body">Set by Settle and taken from the naira, so what you see is what you get.</p>
            </li>
            <li>
              <p className="st-k">Send to a Settle user</p>
              <p className="st-v">
                $0.05<small>about</small>
              </p>
              <p className="st-body">A network cost, not a Settle fee, and it can change. The sender pays it and sees it before confirming; the other person gets the full amount.</p>
            </li>
            <li>
              <p className="st-k">Getting paid</p>
              <p className="st-v">
                $0<small>from Settle</small>
              </p>
              <p className="st-body">Settle takes nothing when money arrives. Your payer may pay their own network&apos;s cost to send it.</p>
            </li>
          </ul>
        </div>
      </section>
    </>
  );
}
