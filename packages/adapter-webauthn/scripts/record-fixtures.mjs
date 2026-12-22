// Records the verifier's test fixtures with a software authenticator: one registration (P-256, ES256, attestation
// "none", RP admin.settle.test), an assertion with user verification and counter 5, and one without the UV flag
// (counter 6). Every run makes a new key and new challenges; the tests only need the set to be self-consistent.
//
//   cd packages/adapter-webauthn && node scripts/record-fixtures.mjs [out.json]   (default src/fixtures/passkey.json)
//
// Outside src/: not built (tsconfig includes src), not linted (`eslint src`), not shipped. dependency-cruiser does read
// it; it imports only node built-ins and @simplewebauthn/server, which this package may import.
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";

const out = process.argv[2] ?? new URL("../src/fixtures/passkey.json", import.meta.url).pathname;
const RP = "admin.settle.test";
const ORIGIN = "https://admin.settle.test";
const ADMIN_ID = "0192f0a0-0000-7000-8000-0000000000a1";
const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40;

const b64 = (b) => isoBase64URL.fromBuffer(new Uint8Array(b));
const sha = (b) => createHash("sha256").update(b).digest();
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))]]));
const credId = randomBytes(20);

const regChallenge = b64(randomBytes(32));
const regClient = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: regChallenge, origin: ORIGIN, crossOrigin: false }));
const regAuth = Buffer.concat([sha(RP), Buffer.from([UP | UV | BE | BS | AT]), u32(0), Buffer.alloc(16), u16(credId.length), credId, Buffer.from(cose)]);
const attObj = isoCBOR.encode(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(regAuth)]]));
const registration = {
  challenge: regChallenge,
  origin: ORIGIN,
  rpId: RP,
  response: {
    id: b64(credId),
    rawId: b64(credId),
    type: "public-key",
    authenticatorAttachment: "platform",
    clientExtensionResults: { credProps: { rk: true } },
    response: { clientDataJSON: b64(regClient), attestationObject: b64(attObj), transports: ["hybrid", "internal"], publicKeyAlgorithm: -7 },
  },
};

function assertion(flags, count) {
  const challenge = b64(randomBytes(32));
  const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false }));
  const auth = Buffer.concat([sha(RP), Buffer.from([flags]), u32(count)]);
  const signature = sign("sha256", Buffer.concat([auth, sha(client)]), privateKey);
  return {
    challenge,
    origin: ORIGIN,
    rpId: RP,
    signCount: count,
    response: {
      id: b64(credId),
      rawId: b64(credId),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: { clientDataJSON: b64(client), authenticatorData: b64(auth), signature: b64(signature), userHandle: b64(Buffer.from(ADMIN_ID)) },
    },
  };
}

const fixtures = { adminId: ADMIN_ID, registration, assertion: assertion(UP | UV | BE | BS, 5), assertionNoUv: assertion(UP | BE | BS, 6) };
writeFileSync(out, JSON.stringify(fixtures, null, 2) + "\n");
console.log(`wrote ${out}`);
