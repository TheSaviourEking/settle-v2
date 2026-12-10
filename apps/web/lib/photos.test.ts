import { describe, expect, it } from "vitest";
import { canSend, photoParts, photoProblem, photosReady, photoTaker, PhotoTooLarge, shotRows, type Photos, type Shot } from "./photos";

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const file = (name: string): File => new File(["x"], name, { type: "image/jpeg" });
const blob = (label: string): Blob => new Blob([label], { type: "image/jpeg" });

/** The parent's state, owned outside the taker, updated the way React's setState applies an updater. */
function harness(prepare: (f: File) => Promise<Blob>) {
  const state = { photos: {} as Photos, busy: [] as Shot[], problem: null as string | null, started: [] as string[] };
  const taker = photoTaker(
    (f) => {
      state.started.push(f.name);
      return prepare(f);
    },
    {
      commit: (update) => {
        state.photos = update(state.photos);
      },
      busy: (shots) => {
        state.busy = shots;
      },
      problem: (text) => {
        state.problem = text;
      },
    },
  );
  return { state, taker };
}

describe("photoTaker", () => {
  it("keeps both photos when a second is picked while the first is still being prepared", async () => {
    const jobs = new Map<string, ReturnType<typeof deferred<Blob>>>();
    const { state, taker } = harness((f) => {
      const d = deferred<Blob>();
      jobs.set(f.name, d);
      return d.promise;
    });
    const front = blob("front");
    const selfie = blob("selfie");
    const first = taker.take("front", file("front.jpg"));
    const second = taker.take("selfie", file("selfie.jpg"));
    await Promise.resolve();
    // One at a time: the selfie waits for the front, and both rows say so.
    expect(state.started).toEqual(["front.jpg"]);
    expect(state.busy).toEqual(["front", "selfie"]);
    jobs.get("front.jpg")?.resolve(front);
    await first;
    expect(state.photos).toEqual({ front });
    expect(state.started).toEqual(["front.jpg", "selfie.jpg"]);
    expect(state.busy).toEqual(["selfie"]);
    jobs.get("selfie.jpg")?.resolve(selfie);
    await second;
    expect(state.photos).toEqual({ front, selfie });
    expect(state.busy).toEqual([]);
    expect(photosReady(state.photos)).toBe(true);
  });

  it("a photo that fails says nothing was sent, keeps what was taken, and the next one still runs", async () => {
    const front = blob("front");
    const { state, taker } = harness(async (f) => {
      if (f.name === "huge.jpg") throw new PhotoTooLarge();
      if (f.name === "broken.jpg") throw new Error("decode");
      return front;
    });
    await taker.take("front", file("front.jpg"));
    await taker.take("selfie", file("huge.jpg"));
    expect(state.problem).toBe("That photo is too large. Take it again closer to the ID. Nothing was sent.");
    expect(state.photos).toEqual({ front });
    await taker.take("selfie", file("broken.jpg"));
    expect(state.problem).toBe("We couldn't read that photo. Take it again as a JPEG or PNG. Nothing was sent.");
    expect(state.busy).toEqual([]);
    // A later good photo clears the problem.
    await taker.take("back", file("back.jpg"));
    expect(state.problem).toBeNull();
    expect(Object.keys(state.photos).sort()).toEqual(["back", "front"]);
  });

  it("after cancel (the step is left), nothing still being prepared reaches the parent's photos", async () => {
    const d = deferred<Blob>();
    const { state, taker } = harness(() => d.promise);
    const job = taker.take("front", file("front.jpg"));
    taker.cancel();
    d.resolve(blob("front"));
    await job;
    expect(state.photos).toEqual({});
    expect(state.busy).toEqual([]);
    // A queued photo that had not started does not start either.
    const { state: s2, taker: t2 } = harness(() => d.promise);
    const a = t2.take("front", file("a.jpg"));
    const b = t2.take("selfie", file("b.jpg"));
    await Promise.resolve(); // the first has started; the second waits its turn
    t2.cancel();
    await Promise.all([a, b]);
    expect(s2.started).toEqual(["a.jpg"]);
    expect(s2.photos).toEqual({});
  });
});

describe("one owner for the photos", () => {
  it("what the rows show as taken is exactly what is sent", () => {
    const cases: Photos[] = [{}, { front: blob("f") }, { front: blob("f"), selfie: blob("s") }, { front: blob("f"), back: blob("b"), selfie: blob("s") }, { selfie: blob("s") }];
    for (const photos of cases) {
      const shown = shotRows(photos, []).filter((r) => r.taken).map((r) => r.key);
      const sent = photoParts(photos).map((p) => p.name);
      expect(sent.sort(), JSON.stringify(Object.keys(photos))).toEqual(shown.sort());
    }
  });

  it("a row being prepared says so; a taken row offers a retake", () => {
    const rows = shotRows({ front: blob("f") }, ["selfie"]);
    expect(rows.map((r) => [r.key, r.taken, r.status, r.action])).toEqual([
      ["front", true, "Taken. Check it's sharp, with nothing covering it.", "Retake"],
      ["back", false, "Optional. Only if your ID has details on the back.", "Take photo"],
      ["selfie", false, "Getting it ready", "Take photo"],
    ]);
  });

  it("front and selfie are required, the back is optional", () => {
    expect(photosReady({})).toBe(false);
    expect(photosReady({ front: blob("f") })).toBe(false);
    expect(photosReady({ front: blob("f"), selfie: blob("s") })).toBe(true);
    expect(photoProblem(new PhotoTooLarge())).toContain("too large");
  });
});

describe("sending the photos", () => {
  it("stays off while any photo, a retake included, is still being prepared, so only the photos shown are sent", async () => {
    const jobs: Array<ReturnType<typeof deferred<Blob>>> = [];
    const { state, taker } = harness(() => {
      const d = deferred<Blob>();
      jobs.push(d);
      return d.promise;
    });
    const front = blob("front");
    const selfie = blob("selfie");
    const retake = blob("front again");
    expect(canSend(state.photos, state.busy)).toBe(false);
    const a = taker.take("front", file("front.jpg"));
    const b = taker.take("selfie", file("selfie.jpg"));
    await Promise.resolve();
    jobs[0]?.resolve(front);
    await a;
    await Promise.resolve();
    jobs[1]?.resolve(selfie);
    await b;
    expect(canSend(state.photos, state.busy)).toBe(true);

    // A retake of the front: the old front is still shown under "Getting it ready", and Send waits for the new one.
    const c = taker.take("front", file("front2.jpg"));
    expect(state.busy).toEqual(["front"]);
    expect(photosReady(state.photos)).toBe(true);
    expect(canSend(state.photos, state.busy)).toBe(false);
    await Promise.resolve();
    jobs[2]?.resolve(retake);
    await c;
    expect(state.photos.front).toBe(retake);
    expect(canSend(state.photos, state.busy)).toBe(true);

    // The back, optional, still holds Send while it is prepared.
    const d = taker.take("back", file("back.jpg"));
    expect(canSend(state.photos, state.busy)).toBe(false);
    await Promise.resolve();
    jobs[3]?.reject(new Error("decode"));
    await d;
    expect(canSend(state.photos, state.busy)).toBe(true);
  });
});
