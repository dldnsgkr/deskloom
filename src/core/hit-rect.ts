/** A rectangle that takes mouse clicks in a click-through window. Scenes work in window-relative CSS px;
 *  the value reported to `lab_set_hit_rects` is in physical screen px (see `hit-reporter.ts`). */
export interface HitRect { x: number; y: number; w: number; h: number }

const SAME_PX = 1; // differences below this many px count as the same rectangle

/** True when the two lists differ by count or by 1px or more in any value. */
export function rectsChanged(a: HitRect[], b: HitRect[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((p, i) => {
    const q = b[i];
    return Math.abs(p.x - q.x) >= SAME_PX || Math.abs(p.y - q.y) >= SAME_PX || Math.abs(p.w - q.w) >= SAME_PX || Math.abs(p.h - q.h) >= SAME_PX;
  });
}
