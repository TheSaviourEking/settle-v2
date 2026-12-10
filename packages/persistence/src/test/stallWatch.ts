/** How often the watch ticks; a tick that comes `STALL_MS` or more late is a stall. */
export const TICK_MS = 1_000;
export const STALL_MS = 10_000;

/** A reading of both clocks. */
export type Mark = { wall: number; mono: number };

/**
 * Notices when this process stopped running: a 1 s tick that comes far too late, by the wall clock or the monotonic
 * one (a frozen process or VM delays both; a sleeping host moves the wall clock alone). Clocks are injected so the
 * test can drive them; `wall` must be the real `Date.now`, which a test's fake timers never replace.
 */
export class StallWatch {
  private last: Mark;
  private readonly stalls: Array<{ end: Mark; ms: number }> = [];

  constructor(
    private readonly wall: () => number,
    private readonly mono: () => number,
  ) {
    this.last = this.mark();
  }

  /** Both clocks now: mark a test's start with it. */
  mark(): Mark {
    return { wall: this.wall(), mono: this.mono() };
  }

  /** The tick: records the gap since the last one when it is a stall. */
  tick(): void {
    const now = this.mark();
    const gap = this.gap(now);
    if (gap >= STALL_MS) this.stalls.push({ end: now, ms: gap });
    this.last = now;
  }

  /**
   * The longest stall, or part of one, after `start`, including one still going on (a failing test's timeout timer
   * can fire before the watch's own late tick does). 0 when no stall of `STALL_MS` or more overlapped it.
   */
  longestSince(start: Mark): number {
    const now = this.mark();
    const after = (end: Mark) => Math.max(end.wall - start.wall, end.mono - start.mono);
    const overlaps = [...this.stalls.map((s) => Math.min(s.ms, after(s.end))), Math.min(this.gap(now), after(now))];
    const longest = Math.max(0, ...overlaps);
    return longest >= STALL_MS ? longest : 0;
  }

  /** How late a tick at `now` is. */
  private gap(now: Mark): number {
    return Math.max(now.wall - this.last.wall, now.mono - this.last.mono) - TICK_MS;
  }
}
