import { Amount, Mark, Screen } from "@settle/ui";
import { notFound } from "next/navigation";
import { TopBar } from "../../../components/TopBar";
import { cardMeta, receiptCard } from "../../../lib/meta";
import { receiptDate, SERIAL } from "../../../lib/pay";
import { payerField } from "../../../lib/copy";
import { getReceipt } from "../../../lib/server";
import { toUsd } from "../../../lib/money";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ serial: string }> }) {
  const serial = (await params).serial.toUpperCase();
  const r = SERIAL.test(serial) ? await getReceipt(serial).catch(() => null) : null;
  return r ? cardMeta(receiptCard(r)) : { title: "Receipt", robots: { index: false } };
}

export default async function ReceiptPage({ params }: { params: Promise<{ serial: string }> }) {
  const { serial: raw } = await params;
  const serial = raw.toUpperCase();
  if (!SERIAL.test(serial)) notFound();
  const r = await getReceipt(serial);
  if (!r) notFound();
  const from = payerField(r.payerName);

  return (
    <Screen className="app-col">
      <TopBar />
      <article className="rc" aria-label={`Receipt ${r.serial}`}>
        <div className="rc-top">
          <span>Receipt</span>
          <span>{receiptDate(r.createdAt)}</span>
        </div>
        <div className="rc-amt">
          <Amount value={toUsd(r.amount)} size="hero" />
        </div>
        <div className="rc-seal">
          <span role="img" aria-label={`Payment mark for ${r.serial}`}>
            <Mark seed={r.serial} size={148} />
          </span>
          <p className="rc-sn" data-testid="receipt-serial">
            {r.serial}
          </p>
        </div>
        <dl className="kv">
          <div>
            <dt>From</dt>
            <dd data-testid="receipt-from">
              {from.name}
              {from.stated ? <span className="rc-sub">As stated by the payer. Not checked.</span> : null}
            </dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>
              {r.recipient.displayName}
              <span className="rc-sub">@{r.recipient.username}</span>
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>Received</dd>
          </div>
        </dl>
      </article>

      <section className="chk" aria-labelledby="chk-h">
        <h2 id="chk-h" className="sect-h">
          Check a receipt
        </h2>
        <p className="small">
          The mark above is worked out from the receipt number, so it can't be edited or moved onto another payment. The payer's copy and the recipient's copy show the same mark. If someone sends you a receipt number, open it here and compare: the marks should match.
        </p>
      </section>
      <p className="pay-foot">Anyone with this link can see this receipt. It never shows account numbers, emails or balances.</p>
    </Screen>
  );
}
