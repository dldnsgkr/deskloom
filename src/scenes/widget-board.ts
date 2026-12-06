import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { hourglassScene } from '../lab/scenes/hourglass';
import { weatherScene } from '../lab/scenes/weather';
import { calendarScene } from '../lab/scenes/calendar';
import { noteScene } from '../lab/scenes/note';
import { widgetSlots, SLOT_W, SLOT_H } from '../lab/scenes/widget-slots';
import type { Scene, SceneFactory } from '../lab/scenes/types';
import type { HitRect } from '../core/hit-rect';

// Same layout as the per-window structure (lab.rs): four 240x280 slots, filled top to bottom from
// the top-right corner and wrapping to a new column on the left (see widget-slots.ts).
const WIDGETS = [hourglassScene, weatherScene, calendarScene, noteScene];

const SAME_PX = 1; // differences below this many px count as the same rectangle

/** True when the two lists differ by count or by 1px or more in any edge value. */
export function rectsChanged(a: HitRect[], b: HitRect[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((p, i) => {
    const q = b[i];
    return Math.abs(p.x - q.x) >= SAME_PX || Math.abs(p.y - q.y) >= SAME_PX || Math.abs(p.w - q.w) >= SAME_PX || Math.abs(p.h - q.h) >= SAME_PX;
  });
}

/** One big transparent window with all four widgets, drawn by one loop. The window is click-through
 *  except over the widgets; the Rust side toggles that from the rectangles reported here. The
 *  rectangles are measured again whenever the board, a widget, the window, its position or the
 *  pixel ratio changes. */
export const widgetBoardScene: SceneFactory = (root, ctx) => {
  const slots: HTMLElement[] = [];
  const scenes: Scene[] = [];
  const force: boolean[] = []; // a scene asked for a frame while the loop was stopped
  WIDGETS.forEach((make, i) => {
    const slot = document.createElement('div');
    slot.style.cssText = `position:absolute;width:${SLOT_W}px;height:${SLOT_H}px`;
    root.append(slot);
    slots.push(slot);
    force.push(true); // everything draws once
    scenes.push(make(slot, { requestFrames() { force[i] = true; ctx.requestFrames(); } }));
  });

  const win = '__TAURI_INTERNALS__' in window ? getCurrentWindow() : null;
  let gone = false;
  let origin = { x: 0, y: 0 }; // window position, physical screen px
  let originKnown = false;
  let tried: HitRect[] | null = null; // last list we tried to send (also after a failure)
  let sending = false;
  let dirty = false; // something changed while a report was in flight

  // Visible extent of each widget: the union of its children's boxes (not the whole 240x280 slot).
  const cssRects = (): HitRect[] => slots.flatMap((slot) => {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const el of Array.from(slot.children)) {
      const q = el.getBoundingClientRect();
      if (q.width === 0 || q.height === 0) continue;
      l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
    }
    return r > l ? [{ x: l, y: t, w: r - l, h: b - t }] : [];
  });

  const report = (rects: HitRect[]): void => {
    if (!win) return;
    if (sending) { dirty = true; return; }
    sending = true;
    tried = rects;
    invoke('lab_set_hit_rects', { label: win.label, rects })
      .catch((e) => { console.warn('lab_set_hit_rects failed; waiting for the next layout change', e); })
      .finally(() => {
        sending = false;
        if (dirty && !gone) { dirty = false; measure(); }
      });
  };

  /** Measure now and send when the screen rectangles differ from the last attempt. */
  const measure = (): void => {
    if (gone || !win || !originKnown) return;
    const dpr = window.devicePixelRatio || 1;
    const rects: HitRect[] = cssRects().map((q) => ({
      x: origin.x + Math.round(q.x * dpr), y: origin.y + Math.round(q.y * dpr), w: Math.round(q.w * dpr), h: Math.round(q.h * dpr),
    }));
    // Compare with the last attempt, not the last success: a failed send is not retried until the layout changes.
    if (tried && !rectsChanged(tried, rects)) return;
    report(rects);
  };

  /** The reported rectangles depend on the origin and the pixel ratio: forget what was tried and measure again. */
  const invalidate = (): void => { tried = null; measure(); };

  // The window may still be resized when the scene starts (placed after load), so lay out again on resize.
  const layout = (): void => {
    const pos = widgetSlots(window.innerWidth, window.innerHeight, slots.length);
    slots.forEach((slot, i) => { slot.style.left = `${pos[i].x}px`; slot.style.top = `${pos[i].y}px`; });
    measure();
  };
  layout();
  window.addEventListener('resize', layout);

  const ro = new ResizeObserver(() => measure());
  ro.observe(root);
  slots.forEach((slot) => { ro.observe(slot); Array.from(slot.children).forEach((el) => ro.observe(el)); });

  // A pixel ratio change (moving to another screen, zoom) shifts the physical rectangles.
  let dprQuery: MediaQueryList | null = null;
  const onDpr = (): void => { watchDpr(); invalidate(); };
  const watchDpr = (): void => {
    dprQuery?.removeEventListener('change', onDpr);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener('change', onDpr);
  };
  watchDpr();

  let timers: number[] = [];
  let unlisten: (() => void) | undefined;
  const refreshOrigin = async (): Promise<void> => {
    if (!win) return;
    const pos = await win.outerPosition();
    if (gone) return;
    const moved = !originKnown || pos.x !== origin.x || pos.y !== origin.y;
    origin = { x: pos.x, y: pos.y };
    originKnown = true;
    if (moved) invalidate();
  };
  if (win) {
    // The window is placed and attached right after it loads: read its position again a few times and on moves.
    const safe = (): void => { void refreshOrigin().catch(() => {}); };
    timers = [0, 300, 1500].map((ms) => window.setTimeout(safe, ms));
    void win.onMoved(() => safe()).then((u) => { if (gone) u(); else unlisten = u; });
  }

  return {
    wantsFrames: () => scenes.some((s) => s.wantsFrames()),
    frame(dt, now) {
      scenes.forEach((s, i) => {
        if (force[i] || s.wantsFrames()) { force[i] = false; s.frame(dt, now); }
      });
    },
    destroy() {
      gone = true;
      window.removeEventListener('resize', layout);
      ro.disconnect();
      dprQuery?.removeEventListener('change', onDpr);
      timers.forEach((t) => window.clearTimeout(t));
      unlisten?.();
      // Clear the Rust-side rectangles, so the window stops taking clicks over a widget that is gone.
      if (win) void invoke('lab_set_hit_rects', { label: win.label, rects: [] }).catch(() => {});
      scenes.forEach((s) => s.destroy());
      slots.forEach((s) => s.remove());
    },
  };
};
