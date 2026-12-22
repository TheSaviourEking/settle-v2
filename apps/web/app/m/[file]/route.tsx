import { markResponse } from "../../../lib/og";
import { SERIAL } from "../../../lib/pay";

export const dynamic = "force-dynamic";

/** The sizes the emails ask for (twice 20, 44, 52, 64, 72 and 88). */
const SIZES = ["40", "88", "104", "128", "144", "176"];
/** A username as stored, lower case; "settle" matches it too. */
const USERNAME = /^[a-z][a-z0-9_]{2,19}$/;

const notFound = (): Response => new Response("Not found", { status: 404 });

/**
 * `/m/{seed}.png?s=&t=l|d`: the Mark drawn from a username, a receipt serial or "settle". Nothing is looked up, so it
 * says nothing about who exists. Everything is checked before anything is drawn.
 */
export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }): Promise<Response> {
  const { file } = await params;
  const seed = file.endsWith(".png") ? file.slice(0, -4) : "";
  const query = new URL(request.url).searchParams;
  const size = query.get("s") ?? "";
  const theme = query.get("t");
  // Exactly one `s` and one `t`, and nothing else.
  if ([...query.keys()].sort().join() !== "s,t" || !SIZES.includes(size) || (theme !== "l" && theme !== "d")) return notFound();
  if (!USERNAME.test(seed) && !SERIAL.test(seed)) return notFound();
  return markResponse(seed, Number(size), theme);
}
