"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { fitWithin, PHOTO_MAX_BYTES } from "../lib/verify";

export type Shot = "front" | "back" | "selfie";
/** The photos taken so far, downscaled JPEGs held in memory only. */
export type Photos = Partial<Record<Shot, Blob>>;

const SHOTS: ReadonlyArray<{ key: Shot; title: string; hint: string; selfie?: true }> = [
  { key: "front", title: "Front of your ID", hint: "Passport, driver's licence, national ID card or voter's card, every corner in view." },
  { key: "back", title: "Back of your ID", hint: "Optional. Only if your ID has details on the back." },
  { key: "selfie", title: "A selfie", hint: "Your face in good light, so we can match it to the photo on your ID.", selfie: true },
];

const TAKEN = "Taken. Check it's sharp, with nothing covering it.";
const UNREADABLE = "We couldn't read that photo. Take it again as a JPEG or PNG.";

/** Front and selfie are required; the back is optional. */
export const photosReady = (p: Photos): boolean => p.front !== undefined && p.selfie !== undefined;

/**
 * A photo as a JPEG at most 2000 px on its longer side, under the API's 5 MB. Lower quality is tried until it fits.
 * Nothing is written anywhere: the result lives in memory until it is sent.
 */
async function downscale(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.85, 0.7, 0.55, 0.4]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= PHOTO_MAX_BYTES) return blob;
    }
    throw new Error("too large");
  } finally {
    bitmap.close();
  }
}

/**
 * Photo capture for an ID document and a selfie (Settings › Tier 3, and the recovery photo step). Each row is a
 * file input that opens the camera on a phone: the back camera for the ID (`capture`), the front one for the selfie
 * (`capture="user"`). Photos are downscaled before they are handed on, and are never kept in storage. `message`
 * (a refusal, in the API's words) shows under the photos.
 */
export function IdCapture({ onChange, message }: { onChange: (photos: Photos) => void; message?: ReactNode }) {
  const [photos, setPhotos] = useState<Photos>({});
  const [previews, setPreviews] = useState<Partial<Record<Shot, string>>>({});
  const [busy, setBusy] = useState<Shot>();
  const [problem, setProblem] = useState<string>();
  const inputs = useRef<Partial<Record<Shot, HTMLInputElement | null>>>({});
  const urls = useRef(previews);
  urls.current = previews;

  // Object URLs are memory only; let them go with the page.
  useEffect(() => () => Object.values(urls.current).forEach((u) => u && URL.revokeObjectURL(u)), []);

  async function take(shot: Shot, file: File | undefined) {
    if (!file) return;
    setBusy(shot);
    setProblem(undefined);
    try {
      const blob = await downscale(file);
      const next = { ...photos, [shot]: blob };
      setPhotos(next);
      setPreviews((p) => {
        const old = p[shot];
        if (old) URL.revokeObjectURL(old);
        return { ...p, [shot]: URL.createObjectURL(blob) };
      });
      onChange(next);
    } catch {
      setProblem(UNREADABLE);
    } finally {
      setBusy(undefined);
      const input = inputs.current[shot];
      if (input) input.value = ""; // the same file can be chosen again, and the picked file is not held by the input
    }
  }

  return (
    <div className="idcap">
      <div className="capl" role="list">
        {SHOTS.map((s) => {
          const taken = photos[s.key] !== undefined;
          const id = `cap-${s.key}`;
          return (
            <div className="cap-r" role="listitem" key={s.key}>
              {previews[s.key] ? (
                <img className={`shot on${s.selfie ? " sf" : ""}`} src={previews[s.key]} alt={`${s.title}, taken`} />
              ) : (
                <span className={`shot${s.selfie ? " sf" : ""}`} role="img" aria-label={`${s.title}, not taken yet`} />
              )}
              <b>{s.title}</b>
              <span className="s">{busy === s.key ? "Getting it ready" : taken ? TAKEN : s.hint}</span>
              <label htmlFor={id} className="stl-btn stl-btn-quiet cap-take">
                {taken ? "Retake" : "Take photo"}
                <span className="sr"> {s.title.toLowerCase()}</span>
              </label>
              <input
                id={id}
                ref={(el) => {
                  inputs.current[s.key] = el;
                }}
                className="cap-in"
                type="file"
                accept="image/jpeg,image/png"
                {...(s.selfie ? { capture: "user" as const } : { capture: true })}
                onChange={(e) => void take(s.key, e.target.files?.[0])}
              />
            </div>
          );
        })}
      </div>
      {problem || message ? (
        <p className="fmsg" role="status">
          {problem ?? message}
        </p>
      ) : null}
    </div>
  );
}
