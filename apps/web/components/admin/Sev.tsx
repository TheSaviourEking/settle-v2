import type { AdminSeverity } from "@settle/contracts";
import { SEVERITY_LABEL } from "../../lib/admin/copy";

/** A discrepancy's severity: Critical, Warn or Info. */
export function Sev({ s }: { s: AdminSeverity }) {
  return <span className={`sev ${s}`}>{SEVERITY_LABEL[s]}</span>;
}
