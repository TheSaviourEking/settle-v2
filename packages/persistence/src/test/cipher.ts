import { randomBytes } from "node:crypto";
import { createFieldCipher, type FieldCipher } from "../crypto/fieldCipher.js";

let cipher: FieldCipher | undefined;

/** One cipher per test process, under a fresh random key: values sealed in one test open in the next. */
export function testCipher(): FieldCipher {
  cipher ??= createFieldCipher({ current: "test", keys: { test: randomBytes(32) } });
  return cipher;
}
