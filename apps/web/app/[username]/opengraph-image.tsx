import { markGeometry } from "@settle/ui";
import { readFile } from "node:fs/promises";
import { ImageResponse } from "next/og";
import { PUBLIC_LINK_HOST } from "../../lib/config";
import { USERNAME_PATH } from "../../lib/pay";
import { getProfile } from "../../lib/server";

export const alt = "A Settle payment page";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const dynamic = "force-dynamic";

// Geist is vendored (SIL Open Font License, see app/fonts/OFL.txt) so the card never depends on a font host.
const font = (file: string): Promise<Buffer> => readFile(new URL(`../fonts/${file}`, import.meta.url));

/** Cut by code points, so an emoji or a combining pair is never split. */
const shorten = (name: string): string => {
  const chars = Array.from(name);
  return chars.length > 28 ? `${chars.slice(0, 27).join("")}…` : name;
};

const PAPER = "#E3E1DC";
const INK = "#1C1B18";
const INK_3 = "#66625A";
const LINE = "#C9C5BC";

/**
 * The link-preview card: Paper ground, the person's Mark, their name and their link. Only what the page
 * itself shows to anyone. No amount, no contact, no bank details.
 */
export default async function Image({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  const profile = USERNAME_PATH.test(username) ? await getProfile(username).catch(() => null) : null;
  const seed = profile?.username ?? "settle";
  const name = profile?.displayName ?? "Settle";
  const url = profile ? `${PUBLIC_LINK_HOST}/${profile.username}` : PUBLIC_LINK_HOST;
  const { paths } = markGeometry(seed, 200);
  const ring = 280;

  const [regular, medium] = await Promise.all([font("Geist_400Regular.ttf"), font("Geist_500Medium.ttf")]);

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", background: PAPER, color: INK, padding: "0 96px", fontFamily: "Geist" }}>
        <div style={{ width: ring, height: ring, borderRadius: ring, border: `2px solid ${LINE}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <svg viewBox="-100 -100 200 200" width={236} height={236}>
            {paths.map((d, i) => (
              <path key={i} d={d} fill="none" stroke={INK} strokeWidth={0.6} strokeLinejoin="round" />
            ))}
          </svg>
        </div>
        <div style={{ display: "flex", flexDirection: "column", marginLeft: 72, minWidth: 0 }}>
          <div style={{ fontSize: 28, color: INK_3, fontWeight: 400 }}>Pay</div>
          <div style={{ fontSize: 76, fontWeight: 500, letterSpacing: -2, lineHeight: 1.1, marginTop: 8 }}>{shorten(name)}</div>
          <div style={{ fontSize: 34, color: INK_3, fontWeight: 400, marginTop: 28 }}>{url}</div>
        </div>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: "Geist", data: regular, weight: 400, style: "normal" },
        { name: "Geist", data: medium, weight: 500, style: "normal" },
      ],
    },
  );
}
