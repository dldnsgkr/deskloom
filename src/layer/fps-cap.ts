/**
 * The layer's frame-rate cap: 0 (draw once and stop), 30 or 60. It starts at the value in the page's
 * hash, so the first frame is right before anything is answered. `ask` fetches the current cap once
 * (an `fps-cap` event sent before the page listened is lost); an event applied before that answer
 * arrives is newer and wins. A failed ask keeps the value it has.
 */
export function createFpsCap(initial: number, ask: () => Promise<number>): {
  apply(fps: number): void;
  readonly fps: number;
  onChange(f: (fps: number) => void): void;
} {
  let fps = initial;
  let heard = false; // an event has been applied, so the answer is stale
  const listeners: Array<(fps: number) => void> = [];
  const set = (v: number): void => {
    if (v === fps) return;
    fps = v;
    for (const f of listeners) f(v);
  };
  ask().then((v) => { if (!heard) set(v); }, () => {});
  return {
    apply(v) { heard = true; set(v); },
    get fps() { return fps; },
    onChange(f) { listeners.push(f); },
  };
}
