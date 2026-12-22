/**
 * A cap on drawing pictures, which is CPU work anyone can ask for on a small server: `running` at a time, `waiting` in
 * line in the order they came, and the rest turned away at once. Take a slot for the drawing only, never around a
 * lookup, so a slow API can't hold one.
 */
export type DrawQueue = (draw: () => Promise<Response>) => Promise<Response>;

const busy = (): Response => new Response("Busy", { status: 503, headers: { "retry-after": "5", "cache-control": "no-store" } });

export function createDrawQueue(running: number, waiting: number): DrawQueue {
  let taken = 0;
  const line: (() => void)[] = [];
  return async (draw) => {
    if (taken < running) taken += 1;
    else if (line.length < waiting) await new Promise<void>((turn) => line.push(turn));
    else return busy();
    try {
      // Drawing doesn't give the thread back until it is done. Without this pause the requests that have already arrived
      // would not be read until then, the line would never fill and nothing would be turned away.
      await new Promise((resume) => setImmediate(resume));
      return await draw();
    } finally {
      // The slot passes straight to whoever is first in line, so a newcomer can't get in ahead of them.
      const next = line.shift();
      if (next) next();
      else taken -= 1;
    }
  };
}

/** One queue for the whole server process. Kept on `globalThis` because each route is bundled on its own. */
const shared = globalThis as { settleDrawQueue?: DrawQueue };
export const inDrawSlot: DrawQueue = (shared.settleDrawQueue ??= createDrawQueue(2, 20));
