import { hourglassScene } from '../lab/scenes/hourglass';
import { weatherScene } from '../lab/scenes/weather';
import { calendarScene } from '../lab/scenes/calendar';
import { noteScene } from '../lab/scenes/note';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { widgetSlots, SLOT_W, SLOT_H } from '../lab/scenes/widget-slots';
import type { Scene, SceneFactory } from '../lab/scenes/types';
import { rectsChanged, type HitRect } from '../core/hit-rect';
import { createTauriHitReporter } from '../core/hit-reporter';
import { createFrameGate, fastestRate, type FrameGate } from '../core/frame-gate';

// Same layout as the per-window structure (lab.rs): four 240x280 slots, filled top to bottom from
// the top-right corner and wrapping to a new column on the left (see widget-slots.ts).
const WIDGETS = [hourglassScene, weatherScene, calendarScene, noteScene];

export { rectsChanged };

/** One big transparent window with all four widgets, drawn by one loop. The window is click-through
 *  except over the widgets; the Rust side toggles that from the rectangles reported here. The
 *  rectangles are measured again whenever the board, a widget, the window, its position or the
 *  pixel ratio changes. The loop runs at the rate of the fastest animating widget; a slower one
 *  (the weather pane, 30 fps) skips frames through its own gate. */
export const widgetBoardScene: SceneFactory = (root, ctx) => {
  const slots: HTMLElement[] = [];
  const scenes: Scene[] = [];
  const force: boolean[] = []; // a scene asked for a frame while the loop was stopped
  const gates: (FrameGate | null)[] = []; // for widgets that set their own rate (maxFps)
  const isTauri = '__TAURI_INTERNALS__' in window;
  const reporter = isTauri ? createTauriHitReporter() : null;
  let gone = false;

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

  /** Measure now; the reporter sends only when the screen rectangles differ. */
  const measure = (): void => { if (!gone) reporter?.set(cssRects()); };

  const ro = new ResizeObserver(() => measure());
  const watchChildren = (slot: HTMLElement): void => { Array.from(slot.children).forEach((el) => ro.observe(el)); };
  // A widget that adds elements later changes its visible extent without resizing anything we watch yet.
  const mo = new MutationObserver((records) => {
    records.forEach((rec) => rec.addedNodes.forEach((n) => { if (n instanceof Element) ro.observe(n); }));
    measure();
  });

  WIDGETS.forEach((make, i) => {
    const slot = document.createElement('div');
    slot.style.cssText = `position:absolute;width:${SLOT_W}px;height:${SLOT_H}px`;
    root.append(slot);
    slots.push(slot);
    force.push(true); // everything draws once
    const scene = make(slot, { requestFrames() { force[i] = true; ctx.requestFrames(); measure(); } });
    scenes.push(scene);
    gates.push(scene.maxFps ? createFrameGate() : null);
    ro.observe(slot);
    watchChildren(slot);
    mo.observe(slot, { childList: true });
  });
  ro.observe(root);

  // The window may still be resized when the scene starts (placed after load), so lay out again on resize.
  const layout = (): void => {
    const pos = widgetSlots(window.innerWidth, window.innerHeight, slots.length);
    slots.forEach((slot, i) => { slot.style.left = `${pos[i].x}px`; slot.style.top = `${pos[i].y}px`; });
    measure();
  };
  layout();
  window.addEventListener('resize', layout);

  // A pixel ratio change (moving to another screen, zoom) shifts the physical rectangles.
  let dprQuery: MediaQueryList | null = null;
  const onDpr = (): void => { watchDpr(); reporter?.dprChanged(); };
  const watchDpr = (): void => {
    dprQuery?.removeEventListener('change', onDpr);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener('change', onDpr);
  };
  watchDpr();

  let timers: number[] = [];
  let unlisten: (() => void) | undefined;
  if (reporter) {
    // The window is placed and attached right after it loads: read its position again a few times and on moves.
    const safe = (): void => { void reporter.refreshOrigin().then(measure).catch(() => {}); };
    timers = [0, 300, 1500].map((ms) => window.setTimeout(safe, ms));
    void getCurrentWindow().onMoved(() => safe()).then((u) => { if (gone) u(); else unlisten = u; });
  }

  return {
    // Called on every frame: plain loops, so nothing is allocated per frame.
    wantsFrames() {
      for (let i = 0; i < scenes.length; i++) if (scenes[i].wantsFrames()) return true;
      return false;
    },
    maxFps: () => fastestRate(scenes, force),
    frame(dt, now) {
      let redrew = false; // a widget redrawn on request may have moved or gained elements
      for (let i = 0; i < scenes.length; i++) {
        const s = scenes[i];
        if (force[i]) { redrew = true; force[i] = false; gates[i]?.reset(); s.frame(dt, now); }
        else if (s.wantsFrames()) {
          const gate = gates[i];
          const d = gate && s.maxFps ? gate.step(dt, s.maxFps()) : dt;
          if (d !== null) s.frame(d, now);
        }
      }
      if (redrew) measure();
    },
    destroy() {
      gone = true;
      window.removeEventListener('resize', layout);
      ro.disconnect();
      mo.disconnect();
      dprQuery?.removeEventListener('change', onDpr);
      timers.forEach((t) => window.clearTimeout(t));
      unlisten?.();
      reporter?.dispose(); // clears the Rust-side rectangles
      scenes.forEach((s) => s.destroy());
      slots.forEach((s) => s.remove());
    },
  };
};
