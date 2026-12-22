import { Field, type FieldProps } from "@settle/ui";
import type { CSSProperties } from "react";

/** The amount being typed. On a laptop it is the screen's main image, so its width and size follow what is typed. */
export function AmountField({ value, ...rest }: Omit<FieldProps, "label" | "name" | "value" | "className" | "style"> & { value: string }) {
  const shown = value || "0.00";
  // Digits share one width (tabular figures); a point or comma is about half of it.
  const n = [...shown].reduce((w, c) => w + (/\d/.test(c) ? 1 : 0.5), 0);
  return (
    <Field
      label="Amount"
      name="amount"
      className="amt-field"
      inputMode="decimal"
      autoComplete="off"
      placeholder="0.00"
      value={value}
      style={{ "--n": Math.max(n, 1) } as CSSProperties}
      {...rest}
    />
  );
}
