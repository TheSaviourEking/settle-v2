import { screenPersonConformance } from "@settle/fakes/conformance";
import { describe, expect, it } from "vitest";
import { API_KEY, APP_ID, bodyOf, callTo, capture, hang, json, makeDojah, recorded, type Handler } from "./testkit.js";

/** Last names the conformance control has made the vendor answer with an unrecognised status for. */
const unrecognised = new Set<string>();
const routes: Handler = (url, init) => {
  if (url.pathname !== "/api/v2/aml/screening") return recorded("html_404");
  const names = String(JSON.parse(String(init.body)).properties?.names ?? "");
  const last = names.split(" ").at(-1) ?? "";
  return unrecognised.has(last) ? recorded("screen_unrecognised") : recorded("screen_no_hit");
};

screenPersonConformance(() => makeDojah(routes).screening, "dojah", {
  setUnrecognisedResult: async (lastName) => {
    unrecognised.add(lastName);
  },
});

const ADA = { name: { first: "Ada", middle: "Ngozi", last: "Okafor" }, dob: "1990-01-01", country: "NG" as const };
const screen = (h: Handler) => makeDojah(h).screening.screenPerson(ADA);
const withEntity = (entity: Record<string, unknown>): Handler => () => json({ entity });

describe("screenPerson", () => {
  it("POSTs the joined name and every check, with a random reference, and nothing else about the person", async () => {
    const d = makeDojah(routes);
    await d.screening.screenPerson(ADA);
    await d.screening.screenPerson({ ...ADA, name: { first: "Ada", middle: null, last: "Okafor" } });
    const a = callTo(d.calls, undefined, 0);
    const b = callTo(d.calls, undefined, 1);
    expect(a.init.method).toBe("POST");
    expect(`${a.url.origin}${a.url.pathname}`).toBe("https://api.dojah.io/api/v2/aml/screening");
    const h = new Headers(a.init.headers);
    expect(h.get("authorization")).toBe(API_KEY);
    expect(h.get("appid")).toBe(APP_ID);
    expect(h.get("content-type")).toBe("application/json");
    expect(a.body).toEqual({
      schema: "individual",
      unique_reference: expect.stringMatching(/^[0-9a-f-]{36}$/),
      properties: { names: "Ada Ngozi Okafor", id_number: "" },
      screening_options: { pep_check: true, sanction: true, adverse_media_check: true, match_threshold: 0.85 },
    });
    // The date of birth's format is unconfirmed: a wrong one could hide a true match, so it is never sent.
    expect(JSON.stringify(a.body)).not.toContain("1990");
    expect(b.body.properties.names).toBe("Ada Okafor");
    expect(b.body.unique_reference).not.toBe(a.body.unique_reference);
  });

  it("an explicit no-hit is clear", async () => {
    expect(await screen(() => recorded("screen_no_hit"))).toEqual({ kind: "ok", value: { result: "clear" } });
  });

  it("a possible match is review", async () => {
    expect(await screen(() => recorded("screen_potential"))).toEqual({ kind: "ok", value: { result: "review" } });
    expect(await screen(withEntity({ match_status: "Partially Matched", results: [] }))).toEqual({ kind: "ok", value: { result: "review" } });
  });

  it("a confirmed PEP or adverse-media match is review", async () => {
    expect(await screen(() => recorded("screen_confirmed_pep"))).toEqual({ kind: "ok", value: { result: "review" } });
  });

  it("a sanctions hit is blocked, whatever the match status says", async () => {
    expect(await screen(() => recorded("screen_sanctions"))).toEqual({ kind: "ok", value: { result: "blocked" } });
    for (const match_status of ["No Match", "Potential Match", "Partially Matched"]) {
      const b = bodyOf("screen_sanctions");
      b.entity.match_status = match_status;
      b.entity.results[0].source_type = " sanction ";
      expect(await screen(() => json(b)), match_status).toEqual({ kind: "ok", value: { result: "blocked" } });
    }
  });

  it("a sanctions item that is not a match is review, not blocked", async () => {
    const b = bodyOf("screen_sanctions");
    b.entity.results[0].match = false;
    expect(await screen(() => json(b))).toEqual({ kind: "ok", value: { result: "review" } });
  });

  it("No Match with results is review, and with no results array is unknown", async () => {
    expect(await screen(withEntity({ match_status: "No Match", results: [{ source_type: "PEP", match: false }] }))).toEqual({ kind: "ok", value: { result: "review" } });
    expect((await screen(withEntity({ match_status: "No Match" }))).kind).toBe("unknown");
    expect((await screen(withEntity({ match_status: "No Match", results: null }))).kind).toBe("unknown");
  });

  it("an unrecognised status is unknown", async () => {
    expect((await screen(() => recorded("screen_unrecognised"))).kind).toBe("unknown");
    for (const match_status of ["no match", "False Positive", "", undefined, 1]) {
      expect((await screen(withEntity({ match_status, results: [] }))).kind, String(match_status)).toBe("unknown");
    }
  });

  it("a timeout is unknown", async () => {
    expect((await screen(hang)).kind).toBe("unknown");
  });

  it("any non-200, a redirect, a body that is not JSON, or no entity is unknown", async () => {
    for (const s of [400, 401, 402, 403, 404, 408, 424, 429, 500, 504]) expect((await screen(() => json({ error: "x" }, s))).kind, String(s)).toBe("unknown");
    expect((await screen(() => new Response(null, { status: 302, headers: { location: "/not-found" } }))).kind).toBe("unknown");
    expect((await screen(() => recorded("html_404"))).kind).toBe("unknown");
    expect((await screen(() => new Response("No Match", { status: 200, headers: { "content-type": "text/plain" } }))).kind).toBe("unknown");
    expect((await screen(() => json({ match_status: "No Match", results: [] }))).kind).toBe("unknown");
    expect(
      (
        await screen(() => {
          throw new TypeError("fetch failed");
        })
      ).kind,
    ).toBe("unknown");
  });

  it("logs never carry the name, the key or what came back about the person", async () => {
    const { log, lines } = capture();
    await makeDojah(() => recorded("screen_confirmed_pep"), { log }).screening.screenPerson(ADA);
    await makeDojah(withEntity({ match_status: "Odd", search_query: "Ada Ngozi Okafor" }), { log }).screening.screenPerson(ADA);
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const s of ["Ada", "Okafor", API_KEY, "Anon Doe", "Governor"]) expect(text, s).not.toContain(s);
  });
});
