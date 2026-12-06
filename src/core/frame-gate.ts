import { FRAME_TOLERANCE_MS, MAX_FRAME_DT_MS } from './frame-loop';

/** Lets one part of a page draw at a lower rate than the page's frame loop. */
export interface FrameGate {
  /** The loop drew a frame dtMs after its previous one. Returns the time since this part last drew
   *  (capped like the loop's dt) when it is due again, or null to skip it this frame. */
  step(dtMs: number): number | null;
  /** Forgets the collected time, e.g. after the part drew outside the gate. */
  reset(): void;
}

export function createFrameGate(maxFps: number): FrameGate {
  const min = 1000 / maxFps - FRAME_TOLERANCE_MS;
  let acc = 0;
  return {
    step(dtMs) {
      acc += dtMs;
      if (acc < min) return null;
      const d = Math.min(acc, MAX_FRAME_DT_MS);
      acc = 0;
      return d;
    },
    reset() { acc = 0; },
  };
}

/** The rate a page drawing several parts needs: the highest among those that animate (60 by default). */
export function fastestRate(parts: { animating: boolean; maxFps?: number }[]): number {
  const rates = parts.filter((p) => p.animating).map((p) => p.maxFps ?? 60);
  return rates.length ? Math.max(...rates) : 60;
}
