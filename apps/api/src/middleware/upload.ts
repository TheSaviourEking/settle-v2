import type { Context } from "hono";
import { ApiError } from "./errors.js";

export type Photos = { front: Uint8Array; back?: Uint8Array; selfie: Uint8Array };

/** The fields of a `multipart/form-data` body (the document routes only). Anything else is a 400. */
export async function parseUpload(c: Context): Promise<Record<string, unknown>> {
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
    throw new ApiError("VALIDATION", "Send the photos as a form upload");
  }
  try {
    return await c.req.parseBody();
  } catch {
    throw new ApiError("VALIDATION", "Invalid request");
  }
}

const bytesOf = async (v: unknown): Promise<Uint8Array | undefined> => (v instanceof File ? new Uint8Array(await v.arrayBuffer()) : undefined);

/**
 * The photos, as bytes: `front` and `selfie`, and `back` when sent. A missing photo is passed on empty, so the use
 * case answers UPLOAD_INVALID in its own words; it also checks the type (by magic bytes) and size. The bytes are
 * never logged or kept.
 */
export async function photosOf(form: Record<string, unknown>): Promise<Photos> {
  const back = await bytesOf(form["back"]);
  return {
    front: (await bytesOf(form["front"])) ?? new Uint8Array(),
    ...(back !== undefined ? { back } : {}),
    selfie: (await bytesOf(form["selfie"])) ?? new Uint8Array(),
  };
}

/** The `address` field, a JSON object as text; anything unreadable is passed on as null for the use case to refuse. */
export function jsonField(form: Record<string, unknown>, name: string): unknown {
  const v = form[name];
  if (typeof v !== "string") return null;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return null;
  }
}
