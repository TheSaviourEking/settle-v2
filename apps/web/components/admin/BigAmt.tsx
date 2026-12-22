import { usdParts } from "../../lib/admin/format";

/** A large figure (`bigAmt` in the drawing): the currency and cents small and light, tabular figures. */
export function BigAmt({ micros }: { micros: string }) {
  const p = usdParts(micros);
  return (
    <span className="amt">
      {p.neg ? "−" : ""}
      <span className="cur">$</span>
      {p.int}
      <span className="dec">.{p.dec}</span>
    </span>
  );
}
