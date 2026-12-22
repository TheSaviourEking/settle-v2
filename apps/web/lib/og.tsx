import { DARK, LIGHT } from "@settle/contracts";
import { markGeometry } from "@settle/ui";
import { ImageResponse } from "next/og";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";
import { PUBLIC_LINK_HOST } from "./config";
import { inDrawSlot } from "./drawQueue";
import { firstWord, PLAIN, siteOrigin, type Card } from "./meta";
import { SERIAL } from "./pay";
import { PICTURE_SIZES, type PictureFormat } from "./share";

/**
 * The preview cards (1200×630, `ogCanvas` in docs/v2/design/settle-comms.html), the pictures a person saves and posts
 * (`shareCanvas`, square and story) and the Mark pictures the emails load. On a preview card everything that matters
 * sits inside the centre 630px, which is what a square crop keeps.
 */

// Geist is vendored (SIL Open Font License, app/fonts/OFL.txt) so a picture never depends on a font host. The server
// runs from apps/web (`next start`, and the standalone server.js moves there itself); the Dockerfile copies the files.
const font = (file: string): Buffer => readFileSync(join(process.cwd(), "app", "fonts", file));

interface Face {
  data: Buffer;
  /** The advance of a character in ems, or undefined when the font has no glyph for it. */
  advance(codePoint: number): number | undefined;
}

/** Reads what the two tables we need say: `cmap` (format 4) for which characters exist, `hmtx` for how wide they are. */
function readFace(data: Buffer): Face {
  const tables = new Map<string, number>();
  for (let i = 0; i < data.readUInt16BE(4); i++) tables.set(data.toString("latin1", 12 + 16 * i, 16 + 16 * i), data.readUInt32BE(20 + 16 * i));
  const at = (name: string): number => tables.get(name) as number;
  const unitsPerEm = data.readUInt16BE(at("head") + 18);
  const metrics = data.readUInt16BE(at("hhea") + 34);
  const sub = at("cmap") + data.readUInt32BE(at("cmap") + 8);
  const segments = data.readUInt16BE(sub + 6);
  const u16 = (offset: number): number => data.readUInt16BE(offset);
  const glyph = (c: number): number => {
    for (let i = 0; i < segments; i += 2) {
      if (u16(sub + 14 + i) < c) continue;
      const start = u16(sub + 16 + segments + i);
      if (start > c) return 0;
      const delta = u16(sub + 16 + segments * 2 + i);
      const rangeAt = sub + 16 + segments * 3 + i;
      const range = u16(rangeAt);
      if (range === 0) return (c + delta) & 0xffff;
      const found = u16(rangeAt + range + (c - start) * 2);
      return found === 0 ? 0 : (found + delta) & 0xffff;
    }
    return 0;
  };
  return {
    data,
    advance(c) {
      const g = c > 0xfffe ? 0 : glyph(c);
      return g === 0 ? undefined : u16(at("hmtx") + 4 * Math.min(g, metrics - 1)) / unitsPerEm;
    },
  };
}

let faces: { regular: Face; medium: Face } | undefined;
const geist = (): { regular: Face; medium: Face } => (faces ??= { regular: readFace(font("Geist_400Regular.ttf")), medium: readFace(font("Geist_500Medium.ttf")) });

const graphemes = (text: string): string[] => Array.from(new Intl.Segmenter("en").segment(text), (s) => s.segment);
/** Anything the renderer treats as an emoji: it would fetch a picture of it from another host. */
const EMOJI = /\p{Regional_Indicator}|(?![#*0-9])\p{Emoji}|\p{Extended_Pictographic}/u;
const INVISIBLE = /[\p{Cc}\p{Cf}\u{FE00}-\u{FE0F}\u{20E3}]/u;

/**
 * Text as it can be drawn. A character Geist has no glyph for would make the renderer fetch a font from another host,
 * and an emoji a picture, so both are left out of the picture (the tags keep them). An accented letter Geist lacks
 * keeps its base letter. An accent that is a character of its own (a Yoruba tone over "ọ") is left out too: the renderer
 * sets it beside the letter, over whatever follows.
 */
export function drawable(text: string): string {
  const { regular } = geist();
  const has = (ch: string): boolean => regular.advance(ch.codePointAt(0) as number) !== undefined;
  let out = "";
  for (const g of graphemes(text.normalize("NFC"))) {
    if (EMOJI.test(g)) continue;
    let kept = "";
    for (const ch of g) {
      if (/\s/u.test(ch)) kept += " ";
      else if (INVISIBLE.test(ch) || /\p{M}/u.test(ch)) continue;
      else if (has(ch)) kept += ch;
      else kept += Array.from(ch.normalize("NFKD")).filter((c) => !/\p{M}/u.test(c) && !EMOJI.test(c) && has(c)).join("");
    }
    out += kept;
  }
  return out.replace(/ +/g, " ").trim();
}

/** The width of a line in pixels. Measured with the medium weight, the wider one, and no kerning: never too small. */
function width(text: string, size: number, tracking = 0): number {
  const { medium } = geist();
  return Array.from(text).reduce((sum, ch) => sum + ((medium.advance(ch.codePointAt(0) as number) ?? 0) + tracking) * size, 0);
}

/** One line that fits `max` pixels: cut between characters, never inside one, and marked with an ellipsis. */
export function fitText(text: string, size: number, max: number, tracking = 0): string {
  if (width(text, size, tracking) <= max) return text;
  const parts = graphemes(text);
  while (parts.length > 0 && width(`${parts.join("")}…`, size, tracking) > max) parts.pop();
  return `${parts.join("").trimEnd()}…`;
}

const PAPER = LIGHT.bg;
const INK = LIGHT.ink;
const INK_2 = LIGHT.ink2;
const INK_3 = LIGHT.ink3;
const LINE = LIGHT.line;
/** The width a square crop keeps. */
const SAFE = 630;

/** The Mark's paths, with a hairline of `line` pixels when the 200-unit box is drawn `drawn` pixels wide. */
function markSvg(seed: string, geometry: number, drawn: number, line: number, ink: string): ReactElement {
  return (
    <svg viewBox="-100 -100 200 200" width={drawn} height={drawn}>
      {markGeometry(seed, geometry).paths.map((d, i) => (
        <path key={i} d={d} fill="none" stroke={ink} strokeWidth={(line * 200) / drawn} strokeLinejoin="round" />
      ))}
    </svg>
  );
}

/** A person's Mark in its hairline circle. */
function ringMark(seed: string, size: number): ReactElement {
  const inner = Math.round(size * 0.84);
  return (
    <div style={{ width: size, height: size, borderRadius: size, border: `2px solid ${LINE}`, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      {markSvg(seed, inner, inner, 0.9, INK)}
    </div>
  );
}

function line(text: string, style: Record<string, string | number>): ReactElement {
  return <div style={{ display: "flex", whiteSpace: "nowrap", lineHeight: 1.2, ...style }}>{text}</div>;
}

/** "$400.00" as the design draws money: a small sign, large digits, raised cents. */
function figure(amount: string, size: number, top: number): ReactElement {
  const dot = amount.lastIndexOf(".");
  const [sign, whole, cents] = [amount.slice(0, 1), amount.slice(1, dot), amount.slice(dot)];
  const ems = width(sign, 0.36) + width(whole, 1, -0.05) + width(cents, 0.38) + 0.13;
  const s = Math.min(size, Math.floor((SAFE - 20) / ems));
  const small = (text: string, em: number, margin: Record<string, number>): ReactElement => line(text, { fontSize: s * em, color: INK_2, marginTop: s * 0.13, ...margin });
  return (
    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "center", marginTop: top, height: s }}>
      {small(sign, 0.36, { marginRight: s * 0.08 })}
      {line(whole, { fontSize: s, lineHeight: 1, letterSpacing: s * -0.05 })}
      {small(cents, 0.38, { marginLeft: s * 0.05 })}
    </div>
  );
}

const button = (text: string): ReactElement => (
  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", marginTop: 30, height: 76, padding: "0 46px", borderRadius: 20, background: INK, color: PAPER, fontSize: 30, fontWeight: 500, letterSpacing: -0.3 }}>
    {text}
  </div>
);

const payLabel = (name: string, username: string): string => fitText(`Pay ${drawable(firstWord(name)) || `@${username}`}`, 30, SAFE - 100);

function body(card: Card): ReactElement[] {
  const name = (text: string, username: string): string => drawable(text) || `@${username}`;
  const person = (seed: string, title: string, under: string): ReactElement[] => [
    ringMark(seed, 196),
    line(fitText(title, 58, SAFE, -0.03), { fontSize: 58, fontWeight: 500, letterSpacing: -1.7, marginTop: 26 }),
    line(under, { fontSize: 28, color: INK_2, marginTop: 8 }),
  ];
  switch (card.kind) {
    case "plain":
      return [...person("settle", "Settle", "Get paid by anyone, anywhere."), line(PUBLIC_LINK_HOST, { fontSize: 24, color: INK_3, marginTop: 30 })];
    case "person":
      return [...person(card.username, name(card.name, card.username), `@${card.username}`), button(payLabel(card.name, card.username))];
    case "link": {
      const handle = ` · @${card.username}`;
      const who = fitText(name(card.name, card.username), 30, SAFE - 84 - 20 - width(handle, 30), -0.02);
      const label = drawable(card.label ?? "");
      return [
        <div style={{ display: "flex", alignItems: "center" }}>
          {ringMark(card.username, 84)}
          {line(who, { fontSize: 30, fontWeight: 500, letterSpacing: -0.6, marginLeft: 20 })}
          {line(handle, { fontSize: 30, color: INK_2, whiteSpace: "pre" })}
        </div>,
        figure(card.amount, 150, 18),
        ...(label ? [line(fitText(`for ${label}`, 30, SAFE), { fontSize: 30, color: INK_2, marginTop: 12 })] : []),
        button(payLabel(card.name, card.username)),
      ];
    }
    case "receipt": {
      const payer = drawable(card.payer) || "Someone";
      const payee = name(card.name, card.username);
      // Both names fit on the line: a short one leaves its room to the other.
      const room = SAFE - width(" paid ", 30);
      const payerText = fitText(payer, 30, Math.max(room / 2, room - width(payee, 30)));
      return [
        markSvg(card.serial, 176, 176, 0.9, INK),
        figure(card.amount, 118, 22),
        line(`${payerText} paid ${fitText(payee, 30, room - width(payerText, 30))}`, { fontSize: 30, marginTop: 12 }),
        line(`${card.date} · ${card.serial}`, { fontSize: 24, color: INK_3, marginTop: 12 }),
      ];
    }
  }
}

function canvas(card: Card): ReactElement {
  const right = card.kind === "receipt" ? "Receipt" : card.kind === "plain" ? "" : `${PUBLIC_LINK_HOST}/${card.username}`;
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", position: "relative", padding: "52px 64px 56px", background: PAPER, color: INK, fontFamily: "Geist" }}>
      <div style={{ position: "absolute", top: 48, left: 64, right: 64, display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 26, color: INK_3 }}>
        <div style={{ display: "flex", alignItems: "center", color: INK, fontSize: 30, fontWeight: 500, letterSpacing: -0.3 }}>
          {markSvg("settle", 34, 34, 0.9, INK)}
          <div style={{ display: "flex", marginLeft: 12 }}>Settle</div>
        </div>
        <div style={{ display: "flex" }}>{right}</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, alignItems: "center", justifyContent: "center", paddingTop: card.kind === "receipt" ? 36 : 44 }}>{body(card)}</div>
    </div>
  );
}

/** The pictures a person saves and posts. `person` null is the plain Settle one, in the same shape. */
export interface SharePicture {
  kind: "share";
  format: PictureFormat;
  person: { username: string; name: string; verified: boolean } | null;
}
/** The last line. The bank is named as verified only when the public profile says so. */
export const shareFoot = (verified: boolean): string => (verified ? "Dollars from anywhere. Name and bank verified." : "Dollars from anywhere.");

/** The size at which `host/username` fits `max` pixels: a link is shrunk, never cut, or it would be the wrong link. */
export function shareLinkSize(host: string, username: string, size: number, max: number): number {
  return Math.min(size, Math.floor(max / width(`${host}/${username}`, 1, -0.04)));
}

/** The host printed on a share picture: the site's, as this environment has it. */
const shareHost = (): string => {
  const site = siteOrigin(process.env);
  return site ? new URL(site).host : PUBLIC_LINK_HOST;
};

/** `shareCanvas` in the design. A story keeps 250px at the top and 340px at the bottom for the app's own controls. */
function shareCanvas({ format, person }: SharePicture): ReactElement {
  const story = format === "story";
  const host = shareHost();
  const side = story ? 96 : 88;
  const room = PICTURE_SIZES[format].width - side * 2;
  const username = person?.username ?? "settle";
  const title = person ? drawable(person.name) || `@${username}` : "Settle";
  const nameSize = story ? 92 : 76;
  const linkSize = person ? shareLinkSize(host, username, story ? 100 : 92, room) : story ? 100 : 92;
  const lk = { fontSize: linkSize, letterSpacing: linkSize * -0.04, lineHeight: 1.1 };
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", padding: story ? "250px 96px 340px" : "88px", background: PAPER, color: INK, fontFamily: "Geist" }}>
      <div style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: story ? 34 : 32, color: INK_3 }}>
        <div style={{ display: "flex", alignItems: "center", color: INK, fontSize: 36, fontWeight: 500, letterSpacing: -0.36 }}>
          {markSvg("settle", story ? 40 : 36, story ? 40 : 36, 0.9, INK)}
          <div style={{ display: "flex", marginLeft: 14 }}>Settle</div>
        </div>
        <div style={{ display: "flex" }}>{host}</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1, alignItems: "center", justifyContent: "center" }}>
        {ringMark(username, story ? 440 : 300)}
        {line(fitText(title, nameSize, room, -0.03), { fontSize: nameSize, fontWeight: 500, letterSpacing: nameSize * -0.03, lineHeight: 1.1, marginTop: story ? 64 : 44 })}
        {person ? line(`@${username}`, { fontSize: story ? 42 : 36, color: INK_2, marginTop: 10 }) : line("Get paid by anyone, anywhere.", { fontSize: story ? 42 : 36, color: INK_2, marginTop: 10 })}
        <div style={{ width: 120, height: 2, background: LINE, margin: story ? "88px 0 64px" : "56px 0 44px" }} />
        {person ? line("Pay me at", { fontSize: 34, color: INK_3 }) : null}
        {person ? (
          // One line, so the letters either side of the slash sit as in any word; the host's lighter ink is laid over its own letters.
          <div style={{ display: "flex", position: "relative", marginTop: 10 }}>
            {line(`${host}/${username}`, lk)}
            {line(`${host}/`, { ...lk, color: INK_2, position: "absolute", top: 0, left: 0 })}
          </div>
        ) : (
          line(host, { fontSize: 34, color: INK_3 })
        )}
      </div>
      {person ? line(shareFoot(person.verified), { fontSize: story ? 34 : 30, color: INK_3, marginTop: story ? 40 : 0 }) : null}
    </div>
  );
}

type Drawing = Card | SharePicture;

async function drawCard(card: Drawing): Promise<ArrayBuffer> {
  const { regular, medium } = geist();
  return new ImageResponse(card.kind === "share" ? shareCanvas(card) : canvas(card), {
    ...(card.kind === "share" ? PICTURE_SIZES[card.format] : { width: 1200, height: 630 }),
    fonts: [
      { name: "Geist", data: regular.data, weight: 400, style: "normal" },
      { name: "Geist", data: medium.data, weight: 500, style: "normal" },
    ],
  }).arrayBuffer();
}

const DAY = "public, max-age=86400";
/** For the plain card standing in for something: the name may be taken, or the API back, in a minute. */
const SHORT = "public, max-age=60";
const FOREVER = "public, max-age=31536000, immutable";
/** How long a preview waits for the API before it draws the plain card. */
const API_TIMEOUT_MS = 3000;

const png = (data: ArrayBuffer, cache: string, extra: Record<string, string> = {}): Response =>
  new Response(data, { headers: { "content-type": "image/png", "cache-control": cache, ...extra } });

/**
 * A preview or share picture. `load` gives the card, or null when there is nothing to show; a failure or a slow API
 * counts as nothing, and `plain` is drawn instead, marked so the Share page doesn't save it as the person's. Drawn whole
 * before answering, so a failure is never a broken picture or a stack trace.
 */
export async function ogResponse(load: (signal: AbortSignal) => Promise<Drawing | null>, plain: Drawing = PLAIN): Promise<Response> {
  const card = await load(AbortSignal.timeout(API_TIMEOUT_MS)).catch(() => null);
  // The lookup is done: only now is a drawing slot taken.
  return inDrawSlot(() => drawAnswer(card, plain));
}

async function drawAnswer(card: Drawing | null, plain: Drawing): Promise<Response> {
  try {
    if (card) return png(await drawCard(card), card.kind === "receipt" ? FOREVER : DAY);
  } catch {
    console.error("og.draw.failed", card?.kind);
  }
  try {
    return png(await drawCard(plain), SHORT, { "x-settle-picture": "plain" });
  } catch {
    console.error("og.draw.failed", "plain");
    return new Response(null, { status: 500 });
  }
}

/**
 * A Mark for an email: opaque, on that palette's card ground. A person's is padded to 84%, because the email draws a
 * round border on the picture itself; a receipt's and Settle's fill it. `size` is twice the size it is shown at.
 */
export async function markResponse(seed: string, size: number, theme: "l" | "d"): Promise<Response> {
  const { card: ground, ink } = theme === "l" ? LIGHT : DARK;
  const share = seed === "settle" || SERIAL.test(seed) ? 1 : 0.84;
  const drawn = Math.round(size * share);
  return inDrawSlot(async () => {
    const image = new ImageResponse(
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: ground }}>{markSvg(seed, Math.round((size / 2) * share), drawn, 1.5, ink)}</div>,
      { width: size, height: size },
    );
    return png(await image.arrayBuffer(), FOREVER);
  });
}
