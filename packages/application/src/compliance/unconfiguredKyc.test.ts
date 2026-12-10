import { kycConformance, screenAddressConformance, screenPersonConformance } from "@settle/fakes/conformance";
import { describe, expect, it } from "vitest";
import { createUnconfiguredScreening } from "../screening/unconfigured.js";
import { createUnconfiguredKyc } from "./unconfiguredKyc.js";

describe("createUnconfiguredKyc", () => {
  it("unconfigured kyc confirmId is unknown with no confirmKinds, and kyc and screenPerson answer unknown", async () => {
    const kyc = createUnconfiguredKyc();
    const img = new Uint8Array([1]);
    expect(kyc.manifest).toEqual({ provider: "unconfigured", idKinds: [], confirmKinds: [], documents: false, documentNames: false });
    expect((await kyc.lookupId({ kind: "bvn", number: "22222222201" })).kind).toBe("unknown");
    expect((await kyc.lookupId({ kind: "nin", number: "22222222201" })).kind).toBe("unknown");
    expect((await kyc.confirmId({ kind: "bvn", number: "22222222201", name: { first: "Ada", middle: null, last: "Okonkwo" }, dob: null })).kind).toBe("unknown");
    expect((await kyc.submitDocument({ ref: "r", front: img, selfie: img })).kind).toBe("unknown");
    expect((await kyc.documentResult("doc_r")).kind).toBe("unknown");
    const person = await createUnconfiguredScreening().screenPerson({ name: { first: "Ada", middle: null, last: "Okonkwo" }, dob: null, country: "NG" });
    expect(person.kind).toBe("unknown");
  });
});

kycConformance(() => createUnconfiguredKyc(), "unconfigured");
screenPersonConformance(() => createUnconfiguredScreening(), "unconfigured");
screenAddressConformance(() => createUnconfiguredScreening(), "unconfigured");
