import { MAX_FRAME_DT_MS } from './frame-loop';

/** Remainder carried past a passed frame, so a rate the loop's frames do not divide evenly (a 144 Hz
 *  display) still averages out. Kept small so that it never lets the very next loop frame through. */
const MAX_CARRY_MS = 2;

/** Lets one part of a page draw at a lower rate than the page's frame loop. */
export interface FrameGate {
  /** The loop drew a frame dtMs after its previous one; the part wants at most maxFps frames a second.
   *  Returns the time since the part last drew (capped like the loop's dt) when this frame is the one
   *  nearest to when it is due, or null to skip it. A loop no faster than maxFps passes every frame. */
  step(dtMs: number, maxFps: number): number | null;
  /** Forgets the collected time, e.g. after the part drew outside the gate. */
  reset(): void;
}

export function createFrameGate(): FrameGate {
  let credit = 0; // time toward the part's next frame
  let since = 0; // time since the part last drew
  return {
    step(dtMs, maxFps) {
      const interval = 1000 / maxFps;
      credit += dtMs;
      since += dtMs;
      // Draw now unless the next loop frame, about dtMs later, would be nearer to the due time.
      if (credit < interval - dtMs / 2) return null;
      credit = Math.min(Math.max(credit - interval, 0), MAX_CARRY_MS);
      const d = Math.min(since, MAX_FRAME_DT_MS);
      since = 0;
      return d;
    },
    reset() { credit = 0; since = 0; },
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
