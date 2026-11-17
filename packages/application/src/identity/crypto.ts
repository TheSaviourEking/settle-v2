import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Contact } from "./contact.js";

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Bound to the contact, so a stored hash cannot be replayed for another contact. */
export const codeHmac = (pepper: string, c: Contact, code: string): string =>
  createHmac("sha256", pepper).update(`${c.kind}:${c.value}:${code}`).digest("hex");

export function hexEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}
