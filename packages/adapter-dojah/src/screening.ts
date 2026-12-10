import { ok, unknown, type Outcome } from "@settle/contracts";
import type { ScreeningProvider } from "@settle/ports";
import { randomUUID } from "node:crypto";
import { objectOf, type Http } from "./http.js";

/** The vendor's documented example; a compliance setting, always sent (the defaults are undocumented). */
export const MATCH_THRESHOLD = 0.85;
const MATCH_STATUSES: ReadonlySet<string> = new Set(["No Match", "Partially Matched", "Potential Match", "Confirmed Match"]);
/** The sanctions wire value is known only from an archived field table (staging call S8 confirms it). */
const SANCTIONS: ReadonlySet<string> = new Set(["SANCTIONS", "SANCTION"]);

type Result = "clear" | "review" | "blocked";

/**
 * A screening answer, or null when it is not one we recognise. Ordered: a status outside the four documented ones is
 * null; any result that is a sanctions match is `blocked`, whatever the status; "No Match" with an empty results
 * array is `clear`, with results `review`, with no results array null; every other status (a possible match) is
 * `review`.
 */
function resultOf(json: unknown): Result | null {
  const entity = objectOf(objectOf(json)?.["entity"]);
  const status = entity?.["match_status"];
  if (!entity || typeof status !== "string" || !MATCH_STATUSES.has(status)) return null;
  const results = entity["results"];
  const items = Array.isArray(results) ? results : [];
  const sanctioned = items.some((i) => {
    const o = objectOf(i);
    const source = o?.["source_type"];
    return o?.["match"] === true && typeof source === "string" && SANCTIONS.has(source.trim().toUpperCase());
  });
  if (sanctioned) return "blocked";
  if (status !== "No Match") return "review";
  if (!Array.isArray(results)) return null;
  return results.length === 0 ? "clear" : "review";
}

/**
 * Person screening (PEP, sanctions and adverse media) on the identity provider. Only the joined name is sent: the
 * date of birth's and nationality's formats are unconfirmed, and a wrong one could hide a true match (a false
 * clear), while the name alone fails towards `review`. The reference is random per call, never personal data.
 * Anything but a recognised 200 (a timeout, 3xx, 4xx, 5xx, a body that is not JSON) is `unknown`.
 */
export function createDojahScreening(http: Http, newRef: () => string = randomUUID): Pick<ScreeningProvider, "screenPerson"> {
  return {
    async screenPerson({ name }): Promise<Outcome<{ result: Result }>> {
      const names = [name.first, name.middle, name.last].map((n) => n?.trim()).filter(Boolean).join(" ");
      const r = await http.call({
        op: "aml_screening",
        method: "POST",
        path: "/api/v2/aml/screening",
        body: {
          schema: "individual",
          unique_reference: newRef(),
          properties: { names, id_number: "" },
          screening_options: { pep_check: true, sanction: true, adverse_media_check: true, match_threshold: MATCH_THRESHOLD },
        },
      });
      if (r.kind === "failed") return unknown(`person screen: ${r.reason}`);
      if (r.status !== 200) return unknown(`person screen: status ${r.status}`);
      const result = resultOf(r.json);
      if (!result) {
        http.unrecognised("aml_screening", r.status, r.json);
        return unknown("person screen: unrecognised answer");
      }
      return ok({ result });
    },
  };
}
