"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PhotoTooLarge, photoTaker, shotRows, SHOTS, type Photos, type Shot } from "../lib/photos";
import { fitWithin, PHOTO_MAX_BYTES } from "../lib/verify";

export { canSend, photosReady, type Photos, type Shot } from "../lib/photos";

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
    throw new PhotoTooLarge();
  } finally {
    bitmap.close();
  }
}

/** An object URL for a photo, made when the photo changes and let go with it. */
function usePreview(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) {
      setUrl(undefined);
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

/**
 * Photo capture for an ID document and a selfie (Settings › Tier 3, and the recovery photo step). The page owns the
 * photos: this draws `photos` and hands each change back through `onChange` as an update, so what the rows show is
 * what is sent, after Back as well. Picks are prepared one at a time (`photoTaker`); leaving the step drops any still
 * being prepared. Each row is a file input that opens the camera on a phone: the back camera for the ID (`capture`),
 * the front one for the selfie (`capture="user"`). `message` (a refusal, in the API's words) shows under the photos.
 * `onPreparing` hands the page the shots still being prepared, so its send waits for them (`canSend`): until a
 * retake is ready, its row still shows the earlier photo.
 */
export function IdCapture({
  photos,
  onChange,
  onPreparing,
  message,
}: {
  photos: Photos;
  onChange: (update: (photos: Photos) => Photos) => void;
  onPreparing: (shots: Shot[]) => void;
  message?: ReactNode;
}) {
  const [busy, setBusy] = useState<Shot[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const inputs = useRef<Partial<Record<Shot, HTMLInputElement | null>>>({});
  const owner = useRef(onChange);
  owner.current = onChange;
  const preparing = useRef(onPreparing);
  preparing.current = onPreparing;
  const [taker] = useState(() =>
    photoTaker(downscale, {
      commit: (update) => owner.current(update),
      busy: (shots) => {
        setBusy(shots);
        preparing.current(shots);
      },
      problem: setProblem,
    }),
  );
  // Leaving the step: a photo still being prepared is not added behind the person's back.
  useEffect(() => () => taker.cancel(), [taker]);

  const previews: Record<Shot, string | undefined> = { front: usePreview(photos.front), back: usePreview(photos.back), selfie: usePreview(photos.selfie) };
  const rows = shotRows(photos, busy);

  function pick(shot: Shot, file: File | undefined) {
    const input = inputs.current[shot];
    if (input) input.value = ""; // the same file can be chosen again, and the picked file is not held by the input
    if (file) void taker.take(shot, file);
  }

  return (
    <div className="idcap">
      <div className="capl" role="list">
        {SHOTS.map((s, i) => {
          const row = rows[i];
          if (!row) return null;
          const id = `cap-${s.key}`;
          const preview = row.taken ? previews[s.key] : undefined;
          return (
            <div className="cap-r" role="listitem" key={s.key}>
              {preview ? (
                <img className={`shot on${s.selfie ? " sf" : ""}`} src={preview} alt={`${s.title}, taken`} />
              ) : (
                <span className={`shot${s.selfie ? " sf" : ""}`} role="img" aria-label={`${s.title}, ${row.taken ? "taken" : "not taken yet"}`} />
              )}
              <b>{s.title}</b>
              <span className="s">{row.status}</span>
              <label htmlFor={id} className="stl-btn stl-btn-quiet cap-take">
                {row.action}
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
                onChange={(e) => pick(s.key, e.target.files?.[0])}
              />
            </div>
          );
        })}
      </div>
      {problem || message ? (
        <p className="fmsg" role="alert">
          {problem ?? message}
        </p>
      ) : null}
    </div>
  );
}
