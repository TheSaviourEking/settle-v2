import { rejected, type Outcome } from "@settle/contracts";

export type Contact = { kind: "email" | "phone"; value: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+[1-9]\d{7,14}$/;

/** Trims and lowercases email; phone must already be E.164. */
export function normalizeContact(c: Contact): Outcome<Contact> {
  if (c.kind === "email") {
    const value = c.value.trim().toLowerCase();
    return EMAIL.test(value) ? { kind: "ok", value: { kind: "email", value } } : rejected("VALIDATION", "Invalid email address");
  }
  if (c.kind === "phone") {
    const value = c.value.trim();
    return PHONE.test(value) ? { kind: "ok", value: { kind: "phone", value } } : rejected("VALIDATION", "Phone must be E.164");
  }
  return rejected("VALIDATION", "Unknown contact kind");
}
