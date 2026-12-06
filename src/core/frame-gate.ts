import { MAX_FRAME_DT_MS } from './frame-loop';

/** How much shorter than its interval a loop's spacing may be for the part to still draw on every
 *  loop frame: the loop's frames jitter by a few ms (refresh timestamps, timers). */
const JITTER_MS = 4;
/** The loop frames the gate goes by: the median of their dts is the loop's spacing, so one late frame
 *  and the short one after it, back on the loop's grid, do not change it. */
const SPACING_FRAMES = 8;
/** While the spacing the gate has seen is out of date (the loop just sped up), a part still never
 *  draws sooner than this share of its interval after its last frame. */
const MIN_SHARE = 0.7;

/** Lets one part of a page draw at a lower rate than the page's frame loop. */
export interface FrameGate {
  /** The loop drew a frame dtMs after its previous one; the part wants at most maxFps frames a second.
   *  Returns the time since the part last drew (capped like the loop's dt), or null to skip the frame.
   *  The loop draws evenly (every n-th refresh), so the part draws on every k-th loop frame, the fewest
   *  whose spacing makes its interval (less JITTER_MS): a 37.5 fps loop gives a 30 fps part 18.75, and
   *  a loop no faster than maxFps passes every frame, a short one after a late one included. Until it
   *  has seen SPACING_FRAMES of the loop's frames it goes by the time since the part drew. */
  step(dtMs: number, maxFps: number): number | null;
  /** Forgets the collected time, e.g. after the part drew outside the gate. The loop's spacing stays. */
  reset(): void;
}

export function createFrameGate(): FrameGate {
  let since = 0; // time since the part last drew
  let frames = 0; // loop frames since the part last drew
  const recent = new Float64Array(SPACING_FRAMES); // the loop's last dts, a ring
  const sorted = new Float64Array(SPACING_FRAMES);
  let next = 0;
  let seen = 0;
  /** The median of the ring. Insertion sort into a scratch array: allocates nothing. */
  const spacing = (): number => {
    for (let i = 0; i < SPACING_FRAMES; i++) {
      const v = recent[i];
      let j = i - 1;
      while (j >= 0 && sorted[j] > v) { sorted[j + 1] = sorted[j]; j--; }
      sorted[j + 1] = v;
    }
    return (sorted[SPACING_FRAMES / 2 - 1] + sorted[SPACING_FRAMES / 2]) / 2;
  };
  return {
    step(dtMs, maxFps) {
      since += dtMs;
      frames++;
      if (dtMs > 0) { // the first frame after the loop starts has dt 0
        recent[next] = dtMs;
        next = (next + 1) % SPACING_FRAMES;
        if (seen < SPACING_FRAMES) seen++;
      }
      const interval = 1000 / maxFps;
      if (seen < SPACING_FRAMES) {
        if (since < interval - JITTER_MS) return null;
      } else {
        const every = Math.max(1, Math.ceil((interval - JITTER_MS) / spacing()));
        if (frames < every || since < interval * MIN_SHARE) return null;
      }
      const d = Math.min(since, MAX_FRAME_DT_MS);
      since = 0;
      frames = 0;
      return d;
    },
    reset() { since = 0; frames = 0; },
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
