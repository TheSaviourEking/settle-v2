import type { Context } from "hono";
import { ApiError } from "./errors.js";

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

function ipv4(s: string): string | null {
  const m = IPV4.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts.join(".") : null;
}

/** "a:b:c:d::/64" for any address in that /64, or null if `s` is not an IPv6 address. */
function ipv6Prefix(s: string): string | null {
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string): string[] | null => {
    if (part === "") return [];
    const out: string[] = [];
    const items = part.split(":");
    for (const [i, g] of items.entries()) {
      if (i === items.length - 1 && g.includes(".")) {
        const v4 = ipv4(g);
        if (!v4) return null;
        const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
        out.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
      } else if (HEXTET.test(g)) out.push(g);
      else return null;
    }
    return out;
  };
  const left = groups(halves[0] ?? "");
  const right = halves.length === 2 ? groups(halves[1] ?? "") : [];
  if (!left || !right) return null;
  let all: string[];
  if (halves.length === 2) {
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    all = [...left, ...Array<string>(fill).fill("0"), ...right];
  } else {
    all = left;
  }
  if (all.length !== 8) return null;
  return `${all.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(":")}::/64`;
}

/**
 * One bucket key per client: IPv4 as is, IPv4-mapped IPv6 as IPv4, other IPv6 by its /64 (a
 * subscriber controls a whole /64, so per-address limits would be free to evade).
 * Null for anything empty or malformed: it must never collapse into a shared bucket.
 */
export function normalizeIp(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let s = raw.trim().toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s === "") return null;
  const mapped = /^::ffff:(.+)$/.exec(s);
  if (mapped?.[1]) {
    const rest = mapped[1];
    const v4 = ipv4(rest);
    if (v4) return v4;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex?.[1] && hex[2]) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
    }
  }
  return s.includes(":") ? ipv6Prefix(s) : ipv4(s);
}

type Bindings = { incoming?: { socket?: { remoteAddress?: string } }; server?: Bindings };

function socketAddress(c: Context): string | undefined {
  const env = c.env as Bindings | undefined;
  return (env?.server ?? env)?.incoming?.socket?.remoteAddress;
}

/**
 * The caller's normalised address for rate limiting. Behind a trusted proxy: the right-most
 * x-forwarded-for entry (the one our proxy appended; earlier entries are client-supplied). Otherwise: the socket address, never a header. Throws 400 when there is none.
 */
export function clientIp(c: Context, trustProxy: boolean): string {
  const raw = trustProxy ? c.req.header("x-forwarded-for")?.split(",").at(-1) : socketAddress(c);
  const ip = normalizeIp(raw);
  if (ip === null) throw new ApiError("VALIDATION", "Could not determine your network address");
  return ip;
}
