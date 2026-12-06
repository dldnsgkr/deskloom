import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { rectsChanged, type HitRect } from './hit-rect';

/** What the reporter needs from the outside; injectable so it runs without Tauri or a DOM. */
export interface HitReporterDeps {
  send(rects: HitRect[]): Promise<void>; // rectangles in physical screen px
  readOrigin(): Promise<{ x: number; y: number }>; // window position, physical screen px
  dpr(): number;
}

export interface HitReporter {
  /** The current click areas in window-relative CSS px. Sends only when the screen rectangles changed. */
  set(cssRects: HitRect[]): void;
  /** Read the window position again (call on load and on moves); rectangles are resent only if it moved. */
  refreshOrigin(): Promise<void>;
  /** Call when devicePixelRatio changed. */
  dprChanged(): void;
  /** Send an empty list and ignore everything afterwards. */
  dispose(): void;
}

/** Converts window-relative CSS rectangles to physical screen px and reports them. Sends are serialized;
 *  a failed send is logged once and not retried until the rectangles change; an origin or ratio change
 *  while a send is in flight leads to a fresh send after it ends. */
export function createHitReporter(deps: HitReporterDeps): HitReporter {
  let css: HitRect[] | null = null; // nothing is sent before the first set()
  let origin: { x: number; y: number } | null = null;
  let tried: HitRect[] | null = null; // last list we tried to send, also after a failure
  let sending = false;
  let dirty = false;
  let gone = false;

  const update = (): void => {
    if (gone || !origin || !css) return;
    if (sending) { dirty = true; return; }
    const dpr = deps.dpr() || 1;
    const o = origin;
    const rects = css.map((q) => ({ x: o.x + Math.round(q.x * dpr), y: o.y + Math.round(q.y * dpr), w: Math.round(q.w * dpr), h: Math.round(q.h * dpr) }));
    if (tried && !rectsChanged(tried, rects)) return;
    tried = rects;
    sending = true;
    deps.send(rects)
      .catch((e) => { console.warn('hit rects failed; waiting for the next change', e); })
      .finally(() => {
        sending = false;
        if (dirty) { dirty = false; update(); }
      });
  };

  return {
    set(cssRects) { css = cssRects; update(); },
    async refreshOrigin() {
      const pos = await deps.readOrigin();
      if (gone) return;
      if (origin && origin.x === pos.x && origin.y === pos.y) return;
      origin = { x: pos.x, y: pos.y };
      tried = null; // the screen rectangles depend on the origin
      update();
    },
    dprChanged() { update(); }, // the physical rectangles change with the ratio, so update() sees a difference,
    dispose() {
      if (gone) return;
      gone = true;
      void deps.send([]).catch(() => {});
    },
  };
}

/** A reporter for the current window's rectangles in the Rust click-through layer. */
export function createTauriHitReporter(): HitReporter {
  const win = getCurrentWindow();
  return createHitReporter({
    send: (rects) => invoke<void>('lab_set_hit_rects', { label: win.label, rects }),
    readOrigin: async () => { const p = await win.outerPosition(); return { x: p.x, y: p.y }; },
    dpr: () => window.devicePixelRatio,
  });
}
