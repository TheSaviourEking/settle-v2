/**
 * The ID and selfie photos of Settings › Tier 3 (and the recovery photo step). The photos have one owner, the page:
 * `IdCapture` draws them from its props and hands every change back as an update. Photos are prepared one at a time,
 * so a second pick while the first is still being downscaled keeps both.
 */

export type Shot = "front" | "back" | "selfie";
/** The photos taken so far, downscaled JPEGs held in memory only. */
export type Photos = Partial<Record<Shot, Blob>>;

/** The rows, in order. */
export const SHOTS: ReadonlyArray<{ key: Shot; title: string; hint: string; selfie?: true }> = [
  { key: "front", title: "Front of your ID", hint: "Passport, driver's licence, national ID card or voter's card, every corner in view." },
  { key: "back", title: "Back of your ID", hint: "Optional. Only if your ID has details on the back." },
  { key: "selfie", title: "A selfie", hint: "Your face in good light, so we can match it to the photo on your ID.", selfie: true },
];

export const PHOTO_COPY = {
  taken: "Taken. Check it's sharp, with nothing covering it.",
  preparing: "Getting it ready",
  unreadable: "We couldn't read that photo. Take it again as a JPEG or PNG. Nothing was sent.",
  tooLarge: "That photo is too large. Take it again closer to the ID. Nothing was sent.",
} as const;

/** A photo still over the API's limit at the lowest quality tried. */
export class PhotoTooLarge extends Error {
  constructor() {
    super("too large");
    this.name = "PhotoTooLarge";
  }
}

/** Front and selfie are required; the back is optional. */
export const photosReady = (p: Photos): boolean => p.front !== undefined && p.selfie !== undefined;

/**
 * Whether the photos can be sent: the required ones are taken and none, a retake included, is still being prepared.
 * While one is, its row still shows the earlier photo, so sending then would send a photo the person has replaced.
 */
export const canSend = (p: Photos, preparing: readonly Shot[]): boolean => photosReady(p) && preparing.length === 0;

/** A photo that could not be prepared, said on the screen. Nothing left the phone. */
export const photoProblem = (e: unknown): string => (e instanceof PhotoTooLarge ? PHOTO_COPY.tooLarge : PHOTO_COPY.unreadable);

/** A copy of `photos` with `shot` set. */
export const withPhoto = (photos: Photos, shot: Shot, blob: Blob): Photos => ({ ...photos, [shot]: blob });

export interface ShotRow {
  key: Shot;
  taken: boolean;
  status: string;
  action: "Take photo" | "Retake";
}

/** What each row says, from the owner's photos and the shots still being prepared. */
export function shotRows(photos: Photos, preparing: readonly Shot[]): ShotRow[] {
  return SHOTS.map((s) => {
    const taken = photos[s.key] !== undefined;
    return { key: s.key, taken, status: preparing.includes(s.key) ? PHOTO_COPY.preparing : taken ? PHOTO_COPY.taken : s.hint, action: taken ? "Retake" : "Take photo" };
  });
}

/** The multipart parts sent: every photo the rows show as taken, and nothing else. */
export function photoParts(photos: Photos): Array<{ name: Shot; blob: Blob; filename: string }> {
  return SHOTS.flatMap((s) => {
    const blob = photos[s.key];
    return blob ? [{ name: s.key, blob, filename: `${s.key}.jpg` }] : [];
  });
}

export interface PhotoTaker {
  /** Queues a picked file: it is prepared after every pick before it, then added to the owner's photos. */
  take(shot: Shot, file: File): Promise<void>;
  /** The step was left: nothing still queued or being prepared reaches the owner. */
  cancel(): void;
}

/**
 * Prepares picked photos one at a time and hands each to the owner as an update (`commit`), so no pick is lost to
 * another. `busy` is the shots queued or being prepared; `problem` the words for the last failure, or null.
 */
export function photoTaker(
  prepare: (file: File) => Promise<Blob>,
  on: { commit(update: (photos: Photos) => Photos): void; busy(shots: Shot[]): void; problem(text: string | null): void },
): PhotoTaker {
  let chain: Promise<void> = Promise.resolve();
  let epoch = 0;
  let queued: Shot[] = [];
  const setQueued = (next: Shot[]) => {
    queued = next;
    on.busy([...queued]);
  };
  const dequeue = (shot: Shot) => {
    const i = queued.indexOf(shot);
    if (i >= 0) setQueued([...queued.slice(0, i), ...queued.slice(i + 1)]);
  };
  return {
    take(shot, file) {
      const mine = epoch;
      setQueued([...queued, shot]);
      const run = async (): Promise<void> => {
        if (mine !== epoch) return;
        try {
          const blob = await prepare(file);
          if (mine !== epoch) return;
          on.problem(null);
          on.commit((p) => withPhoto(p, shot, blob));
        } catch (e) {
          if (mine === epoch) on.problem(photoProblem(e));
        } finally {
          if (mine === epoch) dequeue(shot);
        }
      };
      chain = chain.then(run);
      return chain;
    },
    cancel() {
      epoch += 1;
      setQueued([]);
    },
  };
}
