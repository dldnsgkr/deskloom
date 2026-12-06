import { MAX_FRAME_DT_MS } from './frame-loop';

/** How much earlier than its interval a part may draw: the loop's frames jitter by a few ms (refresh
 *  timestamps, timers). A loop faster than the part by less than this per frame (no common refresh
 *  rate gives one) still passes every frame. */
const JITTER_MS = 4;

/** Lets one part of a page draw at a lower rate than the page's frame loop. */
export interface FrameGate {
  /** The loop drew a frame dtMs after its previous one; the part wants at most maxFps frames a second.
   *  Returns the time since the part last drew (capped like the loop's dt) once that is a whole
   *  interval, or null to skip the frame. The loop draws evenly (every n-th refresh), so the part draws
   *  on every k-th loop frame, the fewest that keep it at or under maxFps: a 37.5 fps loop gives a
   *  30 fps part 18.75. A loop no faster than maxFps passes every frame. */
  step(dtMs: number, maxFps: number): number | null;
  /** Forgets the collected time, e.g. after the part drew outside the gate. */
  reset(): void;
}

export function createFrameGate(): FrameGate {
  let since = 0; // time since the part last drew
  return {
    step(dtMs, maxFps) {
      since += dtMs;
      if (since < 1000 / maxFps - JITTER_MS) return null;
      const d = Math.min(since, MAX_FRAME_DT_MS);
      since = 0;
      return d;
    },
    reset() { since = 0; },
  };
}

/** The rate a page drawing several parts needs: the highest among those that animate or were asked
 *  to draw (`forced`), 60 by default. Allocates nothing: the layer asks for it on every frame. */
export function fastestRate(parts: readonly { wantsFrames(): boolean; maxFps?(): number }[], forced: readonly boolean[]): number {
  let fastest = 0;
  for (let i = 0; i < parts.length; i++) {
    if (forced[i] || parts[i].wantsFrames()) fastest = Math.max(fastest, parts[i].maxFps?.() ?? 60);
  }
  return fastest || 60;
}
