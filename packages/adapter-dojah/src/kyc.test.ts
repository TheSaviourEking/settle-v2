import { kycConformance } from "@settle/fakes/conformance";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normaliseDob } from "./dates.js";
import { DEADLINE_MS } from "./http.js";
import { createDojah } from "./index.js";
import { API_KEY, APP_ID, bodyOf, callTo, capture, fakeFetch, hang, JPEG, json, makeDojah, PNG, recorded, type Handler } from "./testkit.js";

// Conformance numbers are this file's own (nothing is shared with the fakes).
const SEEDED_NIN = "31415926535";
const SLOW_NIN = "31415926599";
const SLOW_BVN = "27182818299";

/** The vendor as its docs describe it: the seeded NIN exists, every other is "no record"; documents pass. */
const routes: Handler = (url, init) => {
  if (url.pathname === "/api/v1/kyc/nin") {
    const nin = url.searchParams.get("nin");
    if (nin === SLOW_NIN) return hang(url, init);
    return nin === SEEDED_NIN ? recorded("nin_ok") : recorded("nin_not_found_404");
  }
  if (url.pathname === "/api/v1/kyc/bvn") return url.searchParams.get("bvn") === SLOW_BVN ? hang(url, init) : recorded("bvn_validate_ok");
  if (url.pathname === "/api/v1/document/analysis") return recorded("analysis_valid");
  if (url.pathname === "/api/v1/kyc/photoid/verify") return recorded("photoid_ok");
  return recorded("html_404");
};

// setUnrecognisedDocumentStatus stays unsupplied: the vendor answers documents synchronously and reports no later status.
kycConformance(() => makeDojah(routes).kyc, "dojah", {
  seedIdentity: async () => ({ kind: "nin", number: SEEDED_NIN }),
  setLookupTimeout: async () => ({ kind: "nin", number: SLOW_NIN }),
  setConfirmTimeout: async () => SLOW_BVN,
});

const PERSON = { first: "John", middle: null, last: "Musa" };
const one = (h: Handler) => makeDojah(h);
const status = (s: number, body: unknown = { error: "x" }): Handler => () => json(body, s);
const ninWith = (entity: Record<string, unknown>): Handler => () => json({ entity });

describe("manifest", () => {
  it("is the brief's manifest", () => {
    expect(makeDojah(routes).kyc.manifest).toEqual({ provider: "dojah", idKinds: ["nin"], confirmKinds: ["bvn"], documents: true, documentNames: false });
  });

  it("reads no name from a document, so recovery by photo is not offered (C1)", () => {
    expect(makeDojah(routes).kyc.manifest.documentNames).toBe(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("every call has the 10 s deadline by default", async () => {
    expect(DEADLINE_MS).toBe(10_000);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await createDojah({ apiKey: API_KEY, appId: APP_ID, fetch: fakeFetch(routes).fetch }).kyc.lookupId({ kind: "nin", number: SEEDED_NIN });
    expect(timeout).toHaveBeenCalledWith(10_000);
  });
});

describe("lookupId", () => {
  it("a nin lookup is GET /api/v1/kyc/nin?nin= on the production host, with the raw key and the app id, never Bearer", async () => {
    const d = makeDojah(routes);
    await d.kyc.lookupId({ kind: "nin", number: SEEDED_NIN });
    expect(d.calls).toHaveLength(1);
    const c = callTo(d.calls);
    expect(c.init.method).toBe("GET");
    expect(`${c.url.origin}${c.url.pathname}`).toBe("https://api.dojah.io/api/v1/kyc/nin");
    expect([...c.url.searchParams]).toEqual([["nin", SEEDED_NIN]]);
    const h = new Headers(c.init.headers);
    expect(h.get("authorization")).toBe(API_KEY);
    expect(h.get("appid")).toBe(APP_ID);
    expect(c.init.body).toBeUndefined();
    expect(c.init.redirect).toBe("manual");
  });

  it("a NIN record maps to the name and date of birth", async () => {
    expect(await one(routes).kyc.lookupId({ kind: "nin", number: SEEDED_NIN })).toEqual({
      kind: "ok",
      value: { name: { first: "John", middle: "Doe", last: "Musa" }, dob: "1982-01-01" },
    });
  });

  it("keeps the record's casing, and a missing middle name is null", async () => {
    expect(await one(() => recorded("nin_ok_quickstart")).kyc.lookupId({ kind: "nin", number: "1" })).toEqual({
      kind: "ok",
      value: { name: { first: "JOHN", middle: null, last: "DOE" }, dob: "1990-01-01" },
    });
  });

  it("reads the alternate spellings (firstname, surname, birthdate)", async () => {
    expect(await one(() => recorded("nin_alt_names")).kyc.lookupId({ kind: "nin", number: "1" })).toEqual({
      kind: "ok",
      value: { name: { first: "JOHN", middle: null, last: "MUSA" }, dob: "1983-06-10" },
    });
    expect(await one(() => recorded("nin_dob_mon")).kyc.lookupId({ kind: "nin", number: "1" })).toEqual({
      kind: "ok",
      value: { name: { first: "JOHN", middle: "DOE", last: "MUSA" }, dob: "1985-04-15" },
    });
  });

  it("a NIN record's dob is normalised to yyyy-mm-dd or null", async () => {
    const cases: Array<[unknown, string | null]> = [
      ["1982-01-01", "1982-01-01"],
      ["10-06-1983", "1983-06-10"],
      ["15-Apr-1985", "1985-04-15"],
      ["15-APR-1985", "1985-04-15"],
      ["1985/04/15", null],
      ["12/10/2000", null],
      ["31-02-1990", null],
      ["1990-13-01", null],
      ["30-Feb-1990", null],
      ["1982-1-1", null],
      ["", null],
      [null, null],
      [19820101, null],
    ];
    for (const [raw, want] of cases) {
      const r = await one(ninWith({ first_name: "John", last_name: "Musa", date_of_birth: raw })).kyc.lookupId({ kind: "nin", number: "1" });
      expect(r, JSON.stringify(raw)).toEqual({ kind: "ok", value: { name: { first: "John", middle: null, last: "Musa" }, dob: want } });
    }
    expect(normaliseDob("29-02-2000")).toBe("2000-02-29");
    expect(normaliseDob("29-02-1900")).toBeNull();
    expect(normaliseDob(" 1982-01-01 ")).toBe("1982-01-01");
  });

  it("trims and collapses whitespace in names", async () => {
    const r = await one(ninWith({ first_name: "  John ", middle_name: " Paul  Ade ", last_name: "Musa\t" })).kyc.lookupId({ kind: "nin", number: "1" });
    expect(r).toEqual({ kind: "ok", value: { name: { first: "John", middle: "Paul Ade", last: "Musa" }, dob: null } });
    // Nullability is undocumented: a null or empty middle name is no middle name.
    for (const middle_name of [null, "", " "]) {
      const n = await one(ninWith({ first_name: "John", middle_name, last_name: "Musa" })).kyc.lookupId({ kind: "nin", number: "1" });
      expect(n, JSON.stringify(middle_name)).toMatchObject({ kind: "ok", value: { name: { middle: null } } });
    }
  });

  it("a record without a first or last name, or with two spellings that differ, is unknown", async () => {
    for (const entity of [
      { last_name: "Musa" },
      { first_name: "John" },
      { first_name: "  ", last_name: "Musa" },
      { first_name: "John", last_name: 7 },
      { first_name: null, last_name: "Musa" },
      { first_name: "John", middle_name: 3, last_name: "Musa" },
      { first_name: "John", firstname: "Jon", last_name: "Musa" },
      { first_name: "John", last_name: "Musa", surname: "Moses" },
    ]) {
      expect((await one(ninWith(entity)).kyc.lookupId({ kind: "nin", number: "1" })).kind, JSON.stringify(entity)).toBe("unknown");
    }
    // The same name under both spellings is no conflict.
    expect((await one(ninWith({ first_name: "John", firstname: "John", last_name: "Musa" })).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("ok");
  });

  it("two spellings that differ only in case or Unicode form agree, and the first spelling's casing is kept", async () => {
    const lookup = (entity: Record<string, unknown>) => one(ninWith(entity)).kyc.lookupId({ kind: "nin", number: "1" });
    expect(await lookup({ first_name: "Adaeze", firstname: "ADAEZE", last_name: "Okafor" })).toMatchObject({ kind: "ok", value: { name: { first: "Adaeze", last: "Okafor" } } });
    const nfc = "Ad\u00e9";
    const nfd = "Ade\u0301";
    expect(await lookup({ first_name: nfc, firstname: nfd, last_name: "Okafor" })).toMatchObject({ kind: "ok", value: { name: { first: nfc } } });
    // A blank spelling is absent: the other one stands.
    expect(await lookup({ first_name: "John", middle_name: "", middlename: "Doe", last_name: "Musa" })).toMatchObject({ kind: "ok", value: { name: { middle: "Doe" } } });
  });

  it("only an explicit no record is NOT_FOUND, and the vendor's text never crosses the port", async () => {
    for (const f of ["nin_not_found_404", "nin_not_found_400"]) {
      const r = await one(() => recorded(f)).kyc.lookupId({ kind: "nin", number: "1" });
      expect(r, f).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
      expect(JSON.stringify(r)).not.toMatch(/record not found|result not found|dojah/i);
    }
  });

  it("a wrong path (404 Page Not Found, an HTML 404, a redirect) is unknown, never NOT_FOUND", async () => {
    for (const h of [() => recorded("page_not_found_404"), () => recorded("html_404"), () => new Response(null, { status: 302, headers: { location: "/not-found" } })] as Handler[]) {
      expect((await one(h).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("unknown");
    }
  });

  it("any other 4xx, every 5xx and our account's refusals are unknown", async () => {
    const answers: Handler[] = [
      () => recorded("bad_request_400"),
      () => recorded("unauthorised_401"),
      status(400, {}),
      status(404, {}),
      status(404, { error: 7 }),
      ...[401, 402, 403, 405, 408, 424, 429, 500, 502, 503, 504].map((s) => status(s)),
      () => new Response("Result Not Found", { status: 400, headers: { "content-type": "text/plain" } }),
    ];
    for (const h of answers) expect((await one(h).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("unknown");
  });

  it("a 200 that is not a recognised record is unknown", async () => {
    for (const h of [
      () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }),
      () => json({ data: {} }),
      () => json({ entity: "John Musa" }),
      () => json([]),
    ] as Handler[]) {
      expect((await one(h).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("unknown");
    }
  });

  it("a timeout is unknown", async () => {
    expect(await one(hang).kyc.lookupId({ kind: "nin", number: "1" })).toMatchObject({ kind: "unknown" });
  });

  it("a timeout is unknown even when the HTTP client ignores the abort signal", async () => {
    const deaf: Handler = () => new Promise<Response>(() => {});
    expect((await one(deaf).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("unknown");
  });

  it("a network error is unknown", async () => {
    const down: Handler = () => {
      throw new TypeError("fetch failed");
    };
    expect((await one(down).kyc.lookupId({ kind: "nin", number: "1" })).kind).toBe("unknown");
  });

  it("a bvn lookup makes no call and is unknown", async () => {
    const d = makeDojah(routes);
    expect((await d.kyc.lookupId({ kind: "bvn", number: "22222222222" })).kind).toBe("unknown");
    expect(d.calls).toHaveLength(0);
  });
});

describe("confirmId (Validate BVN)", () => {
  const confirm = (h: Handler, dob: string | null = "1982-01-01") => one(h).kyc.confirmId({ kind: "bvn", number: "22345678901", name: PERSON, dob });

  it("is GET /api/v1/kyc/bvn with bvn, first_name, last_name and dob, and never the full lookup", async () => {
    const d = makeDojah(routes);
    await d.kyc.confirmId({ kind: "bvn", number: "22345678901", name: { first: "John", middle: "Doe", last: "Musa" }, dob: "1982-01-01" });
    expect(d.calls).toHaveLength(1);
    const c = callTo(d.calls);
    expect(c.init.method).toBe("GET");
    expect(`${c.url.origin}${c.url.pathname}`).toBe("https://api.dojah.io/api/v1/kyc/bvn");
    expect(Object.fromEntries(c.url.searchParams)).toEqual({ bvn: "22345678901", first_name: "John", last_name: "Musa", dob: "1982-01-01" });
    expect(new Headers(c.init.headers).get("authorization")).toBe(API_KEY);
    expect(new Headers(c.init.headers).get("appid")).toBe(APP_ID);
  });

  it("omits dob when it is null", async () => {
    const d = makeDojah(routes);
    await d.kyc.confirmId({ kind: "bvn", number: "22345678901", name: PERSON, dob: null });
    expect([...callTo(d.calls).url.searchParams.keys()]).toEqual(["bvn", "first_name", "last_name"]);
  });

  it("validate bvn maps per-field status and confidence", async () => {
    expect(await confirm(() => recorded("bvn_validate_ok"))).toEqual({
      kind: "ok",
      value: { firstName: { match: true, confidence: 100 }, lastName: { match: false, confidence: 64 }, dob: { match: true, confidence: null } },
    });
  });

  it("the date of birth is null when absent, or when none was sent", async () => {
    expect(await confirm(() => recorded("bvn_validate_no_dob"))).toEqual({
      kind: "ok",
      value: { firstName: { match: true, confidence: 100 }, lastName: { match: true, confidence: 100 }, dob: null },
    });
    expect(await confirm(() => recorded("bvn_validate_ok"), null)).toMatchObject({ kind: "ok", value: { dob: null } });
  });

  it("a name without a confidence has confidence null", async () => {
    const body = bodyOf("bvn_validate_no_dob");
    delete body.entity.first_name.confidence_value;
    expect(await confirm(() => json(body))).toMatchObject({ kind: "ok", value: { firstName: { match: true, confidence: null } } });
  });

  it("a BVN not found is NOT_FOUND", async () => {
    const r = await confirm(() => recorded("bvn_not_found_400"));
    expect(r).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    expect(JSON.stringify(r)).not.toMatch(/bvn not found|dojah/i);
  });

  it("a BVN confirmation that answers an unrecognised 400 counts", async () => {
    expect(await confirm(() => recorded("bvn_invalid_400"))).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    // Whatever the JSON says, an answered 4xx is a counted try: a format error, a 404, a 422.
    for (const h of [() => recorded("bad_request_400"), () => recorded("page_not_found_404"), status(422, { error: "dob must be yyyy-mm-dd" }), status(400, {})] as Handler[]) {
      expect(await confirm(h)).toMatchObject({ kind: "rejected", code: "NOT_FOUND" });
    }
  });

  it("a 401, 402, 403, 408, 424 or 429 is unknown", async () => {
    for (const s of [401, 402, 403, 408, 424, 429]) {
      expect((await confirm(status(s, { error: "BVN not found" }))).kind, String(s)).toBe("unknown");
    }
    expect((await confirm(() => recorded("unauthorised_401"))).kind).toBe("unknown");
  });

  it("a 404 with an HTML body is unknown", async () => {
    expect((await confirm(() => recorded("html_404"))).kind).toBe("unknown");
    // JSON text under a non-JSON content type is not a JSON body either, nor is an empty body.
    expect((await confirm(() => new Response('{"error":"BVN not found"}', { status: 400, headers: { "content-type": "text/html" } }))).kind).toBe("unknown");
    expect((await confirm(() => new Response(null, { status: 400, headers: { "content-type": "application/json" } }))).kind).toBe("unknown");
  });

  it("any 5xx, a redirect, a timeout or a network error is unknown", async () => {
    for (const s of [500, 502, 503, 504]) expect((await confirm(status(s))).kind).toBe("unknown");
    expect((await confirm(() => new Response(null, { status: 302, headers: { location: "/not-found" } }))).kind).toBe("unknown");
    expect((await confirm(hang)).kind).toBe("unknown");
    expect(
      (
        await confirm(() => {
          throw new TypeError("fetch failed");
        })
      ).kind,
    ).toBe("unknown");
  });

  it("a validate answer with no status is unknown", async () => {
    expect((await confirm(() => recorded("bvn_validate_no_status"))).kind).toBe("unknown");
  });

  it("any other 200 shape is unknown", async () => {
    const shapes: unknown[] = [
      {},
      { entity: {} },
      { entity: { first_name: { status: true } } },
      { entity: { first_name: { status: "true" }, last_name: { status: true } } },
      { entity: { first_name: { status: true, confidence_value: 150 }, last_name: { status: true } } },
      { entity: { first_name: { status: true, confidence_value: "100" }, last_name: { status: true } } },
      { entity: { first_name: { status: true }, last_name: { status: true }, dob: { confidence_value: 100 } } },
      { entity: { bvn: { value: "2*****89012", status: false }, first_name: { status: true }, last_name: { status: true } } },
    ];
    for (const b of shapes) expect((await confirm(() => json(b))).kind, JSON.stringify(b)).toBe("unknown");
    expect((await confirm(() => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }))).kind).toBe("unknown");
  });
});

describe("submitDocument and documentResult", () => {
  const docRoutes = (analysis: () => Response, photo: () => Response): Handler => (url) => {
    if (url.pathname === "/api/v1/document/analysis") return analysis();
    if (url.pathname === "/api/v1/kyc/photoid/verify") return photo();
    return recorded("html_404");
  };
  const photoWith = (selfie: Record<string, unknown>) => () => {
    const b = bodyOf("photoid_ok");
    Object.assign(b.entity.selfie, selfie);
    return json(b);
  };
  const verdict = async (h: Handler): Promise<unknown> => {
    const d = one(h);
    const sent = await d.kyc.submitDocument({ ref: "0192f0a0-0000-7000-8000-00000000d0c1", front: JPEG, selfie: JPEG });
    if (sent.kind !== "ok") return sent.kind;
    const r = await d.kyc.documentResult(sent.value.providerRef);
    return r.kind === "ok" ? r.value : r.kind;
  };

  it("sends the analysis and the face match as base64 with no data-URI prefix; the back goes only to the analysis", async () => {
    const d = makeDojah(routes);
    await d.kyc.submitDocument({ ref: "r1", front: JPEG, back: PNG, selfie: PNG });
    const analysis = callTo(d.calls, "/api/v1/document/analysis");
    const photo = callTo(d.calls, "/api/v1/kyc/photoid/verify");
    expect(analysis.init.method).toBe("POST");
    expect(analysis.body).toEqual({ input_type: "base64", imagefrontside: Buffer.from(JPEG).toString("base64"), imagebackside: Buffer.from(PNG).toString("base64") });
    expect(photo.body).toEqual({ photoid_image: Buffer.from(JPEG).toString("base64"), selfie_image: Buffer.from(PNG).toString("base64") });
    expect(new Headers(photo.init.headers).get("content-type")).toBe("application/json");
    expect(new Headers(photo.init.headers).get("authorization")).toBe(API_KEY);
  });

  it("an image that is neither JPEG nor PNG is unknown and nothing is sent", async () => {
    const d = makeDojah(routes);
    expect((await d.kyc.submitDocument({ ref: "r1", front: new Uint8Array([0x47, 0x49, 0x46, 0x38]), selfie: JPEG })).kind).toBe("unknown");
    expect((await d.kyc.submitDocument({ ref: "r1", front: JPEG, back: new Uint8Array([1, 2, 3]), selfie: JPEG })).kind).toBe("unknown");
    expect((await d.kyc.submitDocument({ ref: "r1", front: JPEG, selfie: new Uint8Array() })).kind).toBe("unknown");
    expect(d.calls).toHaveLength(0);
  });

  it("a valid document whose face matches is approved, and the name never comes back (it is never stored)", async () => {
    expect(await verdict(routes)).toEqual({ status: "approved", name: null });
  });

  it("the providerRef carries our ref and the verdict only: no name, no number, no vendor text", async () => {
    const sent = await makeDojah(routes).kyc.submitDocument({ ref: "0192f0a0-0000-7000-8000-00000000d0c1", front: JPEG, selfie: JPEG });
    expect(sent).toEqual({ kind: "ok", value: { providerRef: "doc_0192f0a0-0000-7000-8000-00000000d0c1:approved" } });
  });

  it("derives the verdict from the documented signals", async () => {
    const valid = () => recorded("analysis_valid");
    // A different face on clean images: rejected.
    expect(await verdict(docRoutes(valid, photoWith({ match: false, confidence_value: 12 })))).toEqual({ status: "rejected", name: null });
    // A different face, but an image flag is set: a person looks.
    expect(await verdict(docRoutes(valid, photoWith({ match: false, confidence_value: 12, sunglasses: true })))).toEqual({ status: "review", name: null });
    // A different face with the image flags missing (an older shape): a person looks.
    const unflagged = () => {
      const b = bodyOf("photoid_ok");
      Object.assign(b.entity.selfie, { match: false, confidence_value: 12 });
      for (const f of ["photoId_glare", "photoId_image_blurry", "selfie_glare", "selfie_image_blurry", "sunglasses"]) Reflect.deleteProperty(b.entity.selfie, f);
      return json(b);
    };
    expect(await verdict(docRoutes(valid, unflagged))).toEqual({ status: "review", name: null });
    // A different face scored where the vendor's cutoff is ambiguous (60 to 90): a person looks, never rejected.
    expect(await verdict(docRoutes(valid, photoWith({ match: false, confidence_value: 75 })))).toEqual({ status: "review", name: null });
    expect(await verdict(docRoutes(valid, photoWith({ match: false, confidence_value: 60 })))).toEqual({ status: "review", name: null });
    expect(await verdict(docRoutes(valid, photoWith({ match: false, confidence_value: 59.9 })))).toEqual({ status: "rejected", name: null });
    // A match below 90: a person looks.
    expect(await verdict(docRoutes(valid, photoWith({ confidence_value: 89.9 })))).toEqual({ status: "review", name: null });
    // An invalid document (overall_status 0): review, never rejected, even with a readable name.
    expect(await verdict(docRoutes(() => recorded("analysis_invalid"), photoWith({})))).toEqual({ status: "review", name: null });
    const invalidNamed = bodyOf("analysis_valid");
    invalidNamed.entity.status = bodyOf("analysis_invalid").entity.status;
    expect(await verdict(docRoutes(() => json(invalidNamed), photoWith({})))).toEqual({ status: "review", name: null });
    // No trusted name read (only status-1 items count): review.
    const unread = bodyOf("analysis_valid");
    unread.entity.text_data[1].status = 2;
    expect(await verdict(docRoutes(() => json(unread), photoWith({})))).toEqual({ status: "review", name: null });
    // given_names and last_name are a readable name too.
    const given = bodyOf("analysis_valid");
    given.entity.text_data[0].field_key = "given_names";
    given.entity.text_data[0].value = "JOHN DOE";
    expect(await verdict(docRoutes(() => json(given), photoWith({})))).toEqual({ status: "approved", name: null });
  });

  it("an unrecognised answer from either call is unknown, and nothing is kept", async () => {
    const valid = () => recorded("analysis_valid");
    const photo = () => recorded("photoid_ok");
    const answers: Handler[] = [
      docRoutes(() => json({ error: "bad image" }, 400), photo),
      docRoutes(valid, () => json({ error: "x" }, 424)),
      docRoutes(valid, () => json({}, 500)),
      docRoutes(() => recorded("html_404"), photo),
      docRoutes(valid, photoWith({ match: "true" })),
      docRoutes(valid, photoWith({ confidence_value: "99" })),
      docRoutes(() => {
        const b = bodyOf("analysis_valid");
        b.entity.status.overall_status = 2;
        return json(b);
      }, photo),
      docRoutes(() => json({ entity: {} }), photo),
      (url, init) => (url.pathname === "/api/v1/kyc/photoid/verify" ? hang(url, init) : valid()),
    ];
    for (const h of answers) expect(await verdict(h)).toBe("unknown");
  });

  it("documentResult on a ref this adapter never minted is unknown, never a rejection", async () => {
    const kyc = makeDojah(routes).kyc;
    for (const ref of ["doc_never-submitted", "doc_x:mystery", "doc_:approved", "other_x:approved", ""]) {
      expect(await kyc.documentResult(ref), ref).toMatchObject({ kind: "unknown" });
    }
  });
});

describe("logs", () => {
  it("never carry the key, the number, a name, a date of birth, an image or a body", async () => {
    const { log, lines } = capture();
    const d = makeDojah(routes, { log });
    await d.kyc.lookupId({ kind: "nin", number: SEEDED_NIN });
    await d.kyc.lookupId({ kind: "nin", number: "30000000001" });
    await d.kyc.confirmId({ kind: "bvn", number: "22345678901", name: PERSON, dob: "1982-01-01" });
    await d.kyc.submitDocument({ ref: "r1", front: JPEG, selfie: JPEG });
    await makeDojah(() => json({ entity: { first_name: "John", oddity: "Musa 1982-01-01" } }), { log }).kyc.lookupId({ kind: "nin", number: SEEDED_NIN });
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [API_KEY, SEEDED_NIN, "30000000001", "22345678901", "John", "Musa", "1982-01-01", Buffer.from(JPEG).toString("base64"), "Record Not Found"]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("a 404 that is not JSON is logged as a wrong path; a JSON 404 is an answer", async () => {
    const categoryOf = async (h: Handler): Promise<unknown> => {
      const { log, lines } = capture();
      await makeDojah(h, { log }).kyc.lookupId({ kind: "nin", number: "1" });
      return lines.map((l) => JSON.parse(l) as [string, Record<string, unknown>]).find(([e]) => e === "kyc.vendor")?.[1]["category"];
    };
    expect(await categoryOf(() => recorded("html_404"))).toBe("route");
    expect(await categoryOf(() => recorded("nin_not_found_404"))).toBe("answered");
  });

  it("an unexpected shape logs the status and the top-level key names only", async () => {
    const { log, lines } = capture();
    await makeDojah(() => json({ entity: { first_name: "John" }, extra: { nin: "31415926535" } }), { log }).kyc.lookupId({ kind: "nin", number: "1" });
    const shape = lines.map((l) => JSON.parse(l) as [string, Record<string, unknown>]).find(([, f]) => "keys" in f);
    expect(shape?.[1]).toMatchObject({ status: 200, keys: ["entity", "extra"] });
  });
});
