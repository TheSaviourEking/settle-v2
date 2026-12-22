import { Amount } from "@settle/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { Mark } from "../../../components/site/Marks";
import { payerField } from "../../../lib/copy";
import { toUsd } from "../../../lib/money";
import { receiptDate } from "../../../lib/pay";
import { getReceipt, ServerFetchError, type Receipt } from "../../../lib/server";
import { readSerial } from "../../../lib/site";

export const metadata: Metadata = { title: "Check a receipt · Settle", description: "Type a Settle receipt number and see whether the payment is real." };

type Answer = { at: "none" } | { at: "malformed" } | { at: "busy" } | { at: "missing"; serial: string } | { at: "real"; receipt: Receipt };

async function look(typed: string | undefined): Promise<Answer> {
  if (typed === undefined) return { at: "none" };
  const serial = readSerial(typed);
  if (!serial) return { at: "malformed" };
  try {
    const receipt = await getReceipt(serial);
    return receipt ? { at: "real", receipt } : { at: "missing", serial };
  } catch (e) {
    if (e instanceof ServerFetchError || e instanceof TypeError) return { at: "busy" };
    throw e;
  }
}

function Real({ r }: { r: Receipt }) {
  const from = payerField(r.payerName);
  return (
    <>
      <div className="st-verdict" role="status">
        <b>This receipt is real.</b>
        <p>Settle recorded this payment. The details below come from Settle, not from the copy you were shown.</p>
      </div>
      <div className="st-chk-grid">
        <article className="st-sheet" aria-label={`Receipt ${r.serial}`}>
          <div className="st-rc-top">
            <span>Receipt</span>
            <span>{receiptDate(r.createdAt)}</span>
          </div>
          <Amount value={toUsd(r.amount)} size="hero" />
          <div className="st-rc-seal">
            <span role="img" aria-label={`Payment mark for ${r.serial}`}>
              <Mark seed={r.serial} size={148} />
            </span>
            <p className="st-sn">{r.serial}</p>
          </div>
          <dl className="st-kv">
            <div>
              <dt>From</dt>
              <dd>
                {from.name}
                {from.stated ? <small>As stated by the payer. Not checked.</small> : null}
              </dd>
            </div>
            <div>
              <dt>To</dt>
              <dd>
                {r.recipient.displayName}
                <small>@{r.recipient.username}</small>
              </dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>Received</dd>
            </div>
          </dl>
        </article>
        <div className="st-cmp">
          <h2 className="st-h3">Compare it with your copy</h2>
          <p className="st-body">The receipt you were sent should match this one exactly.</p>
          <ol>
            <li>The amount is the same.</li>
            <li>The person paid is the same.</li>
            <li>The Mark is the same, line for line.</li>
          </ol>
          <Link className="st-linkish" href={`/r/${r.serial}`}>
            Open the full receipt
          </Link>
          <p className="st-help">This page never shows account numbers, emails or balances.</p>
        </div>
      </div>
    </>
  );
}

/** A plain form, so it works without JavaScript and an answer can be shared as a link. */
export default async function CheckPage({ searchParams }: { searchParams: Promise<{ n?: string | string[] }> }) {
  const { n } = await searchParams;
  const typed = Array.isArray(n) ? n[0] : n;
  const a = await look(typed);
  const bad = a.at === "malformed";
  const shown = a.at === "real" ? a.receipt.serial : a.at === "missing" ? a.serial : (typed ?? "").slice(0, 24);
  return (
    <>
      <section className="st-wrap st-phead">
        <p className="st-eyebrow">Check a receipt</p>
        <h1 className="st-h-hero">Is this payment real?</h1>
        <p className="st-lead">Every payment to a Settle link has a receipt number and a Mark drawn from it. Type the number and compare what you see with the copy you were sent.</p>
      </section>
      <section className="st-wrap st-phead-end" aria-label="Receipt check">
        <form action="/check" method="get" className={bad ? "st-chkwrap st-fld err" : "st-chkwrap st-fld"}>
          <label className="st-lb" htmlFor="n">
            Receipt number
          </label>
          <div className="st-inp">
            <input key={shown} id="n" name="n" placeholder="STL-0000-0000" defaultValue={shown} autoComplete="off" autoCapitalize="characters" spellCheck={false} maxLength={24} required aria-invalid={bad || undefined} aria-describedby="n-help" />
            <button type="submit" className="st-btn st-btn-line">
              Check
            </button>
          </div>
          <p className="st-help" id="n-help" role={bad ? "alert" : undefined}>
            {bad ? "Receipt numbers look like STL-4Q7K-2291. Check for a missing letter or number." : null}
          </p>
        </form>
        {a.at === "real" ? <Real r={a.receipt} /> : null}
        {a.at === "missing" ? (
          <div className="st-verdict no" role="status">
            <b>No receipt has this number.</b>
            <p>Check each character of {a.serial} with the person who sent it. Until a payment shows in your Settle balance, treat it as not received; a screenshot is not a payment.</p>
          </div>
        ) : null}
        {a.at === "busy" ? (
          <div className="st-verdict" role="status">
            <b>We couldn&apos;t check that just now.</b>
            <p>This says nothing about the receipt. Wait a minute and try again.</p>
          </div>
        ) : null}
      </section>
    </>
  );
}
