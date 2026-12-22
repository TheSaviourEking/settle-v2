import { SHARE } from "./copy";

/** The Share page's rules: the link, where its pictures are and what the share sheet is given. */

export type PictureFormat = "square" | "story";

export const PICTURE_SIZES: Readonly<Record<PictureFormat, { width: number; height: number }>> = { square: { width: 1080, height: 1080 }, story: { width: 1080, height: 1920 } };

/** The link as copied, and the host as shown. `site` is the public site's origin, as this environment has it. */
export const shareLink = (site: string, username: string): { host: string; url: string } => ({ host: new URL(site).host, url: `${new URL(site).origin}/${username}` });

export const pictureFile = (username: string, format: PictureFormat): string => `settle-${username}-${format}.png`;

/** On the page's own address, which is what lets the browser save it under its name. */
export const picturePath = (username: string, format: PictureFormat, version: string): string => `/og/share/${username}/${format}?v=${version}`;

/**
 * The `?v=` of a person's picture: it changes with anything the picture shows, so a day-old copy in the browser is not
 * shown after a change. The server never reads it.
 */
export function pictureVersion(username: string, name: string, verified: boolean): string {
  let hash = 5381;
  for (const ch of JSON.stringify([username, name, verified])) hash = (Math.imul(hash, 33) ^ (ch.codePointAt(0) as number)) >>> 0;
  return hash.toString(36);
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * A picture's bytes. A server busy drawing (503) is asked once more after its Retry-After. Throws for anything that is
 * not the person's picture, the plain card standing in for it included.
 */
export async function loadPicture(url: string, fetcher: (url: string) => Promise<Response> = (u) => fetch(u), wait: (ms: number) => Promise<void> = sleep): Promise<Blob> {
  let res = await fetcher(url);
  if (res.status === 503) {
    await wait((Number(res.headers.get("retry-after")) || 5) * 1000);
    res = await fetcher(url);
  }
  if (!res.ok || res.headers.get("x-settle-picture") === "plain") throw new Error(`no picture (${res.status})`);
  return res.blob();
}

/** The picture with the link where the sheet takes files; the link alone otherwise, or while the picture isn't ready. */
export function shareData(file: File | null, url: string, canShare: ((data: ShareData) => boolean) | undefined): ShareData {
  const withFile = file ? { files: [file], url } : null;
  return withFile && canShare?.(withFile) ? withFile : { title: SHARE.sheetTitle, url };
}
