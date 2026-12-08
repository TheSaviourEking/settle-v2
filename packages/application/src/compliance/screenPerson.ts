import type { PersonName } from "@settle/contracts";
import type { ScreeningProvider } from "@settle/ports";

/**
 * The person screen before a tier is raised (D2), as one of three verdicts. `review` covers both `review` and
 * `blocked`: neither raises a tier, and a person decides. Anything that is not a clear answer (`unknown`, a
 * refusal, a throw) is `unavailable`: it fails closed and never clears a screen.
 */
export async function screenPerson(screening: ScreeningProvider, who: { name: PersonName; dob: string | null }): Promise<"clear" | "review" | "unavailable"> {
  let s: Awaited<ReturnType<ScreeningProvider["screenPerson"]>>;
  try {
    s = await screening.screenPerson({ name: who.name, dob: who.dob, country: "NG" });
  } catch {
    return "unavailable";
  }
  if (s.kind !== "ok") return "unavailable";
  return s.value.result === "clear" ? "clear" : "review";
}
