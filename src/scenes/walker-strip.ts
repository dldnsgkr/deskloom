import { getCurrentWindow } from '@tauri-apps/api/window';
import { createTauriHitReporter } from '../core/hit-reporter';
import type { SceneFactory } from '../lab/scenes/types';
import type { HitRect } from '../core/hit-rect';

// The character walks inside one long, still, transparent window along the bottom of the work area.
// Nothing moves the window and no JS runs per frame: the sprite is one small element, and Web Animations
// on transforms, which the compositor runs, move it one leg (edge to edge) at a time, switch its two
// walking frames and play the jump. Only the sprite (plus HIT_PAD) takes clicks; the Rust side reads the
// rectangle, which a HIT_TICK_MS timer keeps ahead of the walking sprite.
// The layer's frame cap only paces JS frames, so 30 fps on battery does not reach these animations (no JS
// runs while they play). A cap of 0 or a hidden layer pauses everything through setRunning(false).

export const SPRITE = 96; // logical px, 16 cells x SCALE
export const HIT_PAD = 12; // click slop around the sprite, logical px
export const RESEND_PX = 24; // 2 x HIT_PAD: the most the sprite can drift inside a sent rectangle, so containment alone decides
const SCALE = 6;
const SPEED = 40; // logical px / s
const JUMP_MS = 500;
const JUMP_H = 40; // logical px
const STEP_MS = 250; // how long each walking frame shows
const HIT_TICK_MS = 250; // how often the click rectangle catches up with the walking sprite

const contains = (outer: HitRect, inner: HitRect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

/** The rectangle to send for `sprite` (both in the same space), or null when `prev` still covers it. */
export function nextHitRect(prev: HitRect | null, sprite: HitRect): HitRect | null {
  const padded = { x: sprite.x - HIT_PAD, y: sprite.y - HIT_PAD, w: sprite.w + 2 * HIT_PAD, h: sprite.h + 2 * HIT_PAD };
  if (prev && contains(prev, sprite)) return null;
  return padded;
}

/** One straight walk at constant speed: the sprite's left edge goes from `fromX` to `toX` (logical px) in `ms`. */
export interface Leg { fromX: number; toX: number; dir: 1 | -1; ms: number }

/** The leg from `x` heading `dir` on a strip `stripW` px wide, to the edge where the sprite turns. `x` is
 *  clamped onto the strip first; standing on the edge it heads for already turns it, as the old per-frame
 *  rule did. A strip no wider than the sprite gives an empty leg at 0. */
export function planLeg(x: number, dir: 1 | -1, stripW: number, speed: number): Leg {
  const maxX = Math.max(0, stripW - SPRITE);
  if (maxX === 0) return { fromX: 0, toX: 0, dir, ms: 0 };
  const fromX = Math.min(Math.max(0, x), maxX);
  const atEdge = dir > 0 ? fromX >= maxX : fromX <= 0;
  const d: 1 | -1 = atEdge ? (dir > 0 ? -1 : 1) : dir;
  const toX = d > 0 ? maxX : 0;
  return { fromX, toX, dir: d, ms: Math.abs(toX - fromX) * 1000 / speed };
}

/** The sprite's left edge `elapsedMs` into `leg` (linear, like the animation that moves it), never past either end. */
export function xAt(leg: Leg, elapsedMs: number): number {
  if (leg.ms <= 0) return leg.toX;
  const t = Math.min(Math.max(0, elapsedMs), leg.ms);
  return leg.fromX + (leg.toX - leg.fromX) * t / leg.ms;
}

/** The grounded sprite `elapsedMs` into `leg`, stretched to where it will be `aheadMs` later: what the click
 *  rectangle has to cover until the next check. `top` is the sprite's top edge. */
export function sweptRect(leg: Leg, elapsedMs: number, aheadMs: number, top: number): HitRect {
  const now = xAt(leg, elapsedMs);
  const then = xAt(leg, elapsedMs + aheadMs);
  return { x: Math.min(now, then), y: top, w: SPRITE + Math.abs(then - now), h: SPRITE };
}

// 16x16 pixel creature, two walking frames. Rows 0-11 are shared, rows 12-15 are the legs.
const BODY = [
  '................',
  '...kk......kk...',
  '..kook....kook..',
  '..kooooooooook..',
  '.kooooooooooook.',
  '.kookkooookkook.',
  '.kooowoooowoook.',
  '.koooopppoooook.',
  '.kooooooooooook.',
  '..kooooooooook..',
  '..koowwwwwwook..',
  '..koowwwwwwook..',
];
const LEGS = [
  ['..kooook.kooook.', '...kppk...kppk..', '...kkk....kkk...', '................'],
  ['...kooook.koook.', '....kppk...kppk.', '....kkk....kkk..', '................'],
];
const PALETTE: Record<string, string> = { k: '#2b2233', o: '#f0a050', w: '#fff4e0', p: '#f08090' };

/** Both walking frames side by side (frame 0 left), facing right, at `px` device px per cell, as a PNG data
 *  URL. Drawn once per pixel ratio; walking left mirrors the element, which gives the same pixels. */
function makeSheet(px: number): string {
  const size = 16 * px;
  const c = document.createElement('canvas');
  c.width = 2 * size; c.height = size;
  const g = c.getContext('2d')!;
  LEGS.forEach((legs, frame) => {
    [...BODY, ...legs].forEach((row, y) => {
      for (let x = 0; x < 16; x++) {
        const col = PALETTE[row[x]];
        if (col) { g.fillStyle = col; g.fillRect(frame * size + x * px, y * px, px, px); }
      }
    });
  });
  const url = c.toDataURL('image/png');
  c.width = 0; c.height = 0; // let the canvas go now; the image keeps the pixels
  return url;
}

// The two walking frames, STEP_MS each: a hard cut (two keyframes at the same offset) rather than steps(),
// because WebKit's Core Animation path does not take steps() and would animate on the main thread instead.
const WALK: Keyframe[] = [
  { offset: 0, transform: 'translateX(0px)' },
  { offset: 0.5, transform: 'translateX(0px)' },
  { offset: 0.5, transform: `translateX(-${SPRITE}px)` },
  { offset: 1, transform: `translateX(-${SPRITE}px)` },
];
// lift = 4 * JUMP_H * s * (1 - s) for s = 0..1: a quadratic ease-out up and a quadratic ease-in down,
// each written exactly as a cubic Bezier.
const JUMP: Keyframe[] = [
  { transform: 'translateY(0px)', easing: 'cubic-bezier(0.3333, 0.6667, 0.6667, 1)' },
  { transform: `translateY(-${JUMP_H}px)`, easing: 'cubic-bezier(0.3333, 0, 0.6667, 0.3333)' },
  { transform: 'translateY(0px)' },
];

const box = (css: string): HTMLDivElement => {
  const d = document.createElement('div');
  d.style.cssText = css;
  return d;
};

export const walkerStripScene: SceneFactory = (root) => {
  // walker: stands on the ground and moves along the strip (translateX); takes clicks, with a HIT_PAD margin
  //   pad: the margin, which stays on the ground
  //   jumper: lifts the sprite while it jumps (translateY)
  //     facer: mirrors the sprite while it walks left, and crops the sheet to one frame
  //       sheet: both walking frames side by side, shifted to show one (translateX)
  const walker = box(`position:absolute;left:0;bottom:0;width:${SPRITE}px;height:${SPRITE}px;cursor:pointer`);
  const pad = box(`position:absolute;inset:-${HIT_PAD}px`);
  const jumper = box('position:absolute;inset:0');
  const facer = box('position:absolute;inset:0;overflow:hidden');
  const sheet = document.createElement('img');
  sheet.alt = '';
  sheet.draggable = false;
  sheet.style.cssText = `position:absolute;left:0;top:0;width:${2 * SPRITE}px;height:${SPRITE}px;image-rendering:pixelated;pointer-events:none`;
  facer.append(sheet);
  jumper.append(facer);
  walker.append(pad, jumper);
  root.append(walker);

  const reporter = '__TAURI_INTERNALS__' in window ? createTauriHitReporter() : null;
  let sent: HitRect | null = null; // the last padded rectangle handed to the reporter (window CSS px)
  let cssW = 0;
  let cssH = 0;
  let cell = 0; // device px per sprite cell the sheet was drawn at
  let running = true;
  let gone = false;
  let leg: Leg = { fromX: 0, toX: 0, dir: 1, ms: 0 };
  let move: Animation | null = null; // the current leg; null on an empty leg
  let jump: Animation | null = null; // null when grounded
  let hitTimer = 0;
  const walk = sheet.animate(WALK, { duration: 2 * STEP_MS, iterations: Infinity });

  // Animation time, not computed style: reading it forces no style or layout work.
  const elapsed = (a: Animation | null): number => (typeof a?.currentTime === 'number' ? a.currentTime : 0);
  const groundTop = (): number => cssH - SPRITE; // logical px

  /** Hands the reporter a rectangle covering the sprite now and `aheadMs` later, if the last one no longer does. */
  const report = (aheadMs: number): void => {
    if (!reporter) return;
    const rect = nextHitRect(sent, sweptRect(leg, elapsed(move), aheadMs, groundTop()));
    if (rect) { sent = rect; reporter.set([rect]); }
  };

  // The timer runs only while the sprite walks: not on an empty leg, not while paused.
  const syncTimer = (): void => {
    const want = running && !gone && leg.ms > 0;
    if (want && !hitTimer) hitTimer = window.setInterval(() => report(HIT_TICK_MS), HIT_TICK_MS);
    else if (!want && hitTimer) { window.clearInterval(hitTimer); hitTimer = 0; }
  };

  const startLeg = (next: Leg): void => {
    move?.cancel();
    move = null;
    leg = next;
    facer.style.transform = next.dir < 0 ? 'scaleX(-1)' : '';
    walker.style.transform = `translateX(${next.fromX}px)`; // where it rests on an empty leg
    if (next.ms > 0) {
      // fill: hold the edge until the finish event has started the next leg.
      const a = walker.animate([{ transform: `translateX(${next.fromX}px)` }, { transform: `translateX(${next.toX}px)` }],
        { duration: next.ms, fill: 'forwards' });
      a.onfinish = () => { if (a === move && running) turn(); };
      if (!running) a.pause();
      move = a;
    }
    report(running ? HIT_TICK_MS : 0);
    syncTimer();
  };
  // At the end of a leg the sprite stands on the edge it headed for, so planLeg turns it.
  const turn = (): void => startLeg(planLeg(leg.toX, leg.dir, cssW, SPEED));

  const measure = (): void => {
    cssW = window.innerWidth; cssH = window.innerHeight;
    const px = Math.max(1, Math.round(SCALE * (window.devicePixelRatio || 1)));
    if (px !== cell) { cell = px; sheet.src = makeSheet(px); }
  };
  // A new size or pixel ratio: redraw the sheet if needed and plan the leg again from where the sprite is.
  const relayout = (): void => {
    const x = xAt(leg, elapsed(move));
    measure();
    sent = null;
    reporter?.dprChanged(); // a no-op unless the ratio changed the physical rectangles
    startLeg(planLeg(x, leg.dir, cssW, SPEED));
  };
  let dprQuery: MediaQueryList | null = null;
  const watchDpr = (): void => {
    dprQuery?.removeEventListener('change', onDpr);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener('change', onDpr);
  };
  const onDpr = (): void => { watchDpr(); relayout(); };

  measure();
  watchDpr();
  window.addEventListener('resize', relayout);
  startLeg(planLeg(0, 1, cssW, SPEED));

  let timers: number[] = [];
  let unlisten: (() => void) | undefined;
  if (reporter) {
    // The window is placed and attached right after it loads: read its position again a few times and on moves.
    const safe = (): void => { void reporter.refreshOrigin().catch(() => {}); };
    timers = [0, 300, 1500].map((ms) => window.setTimeout(safe, ms));
    void getCurrentWindow().onMoved(() => safe()).then((u) => { if (gone) u(); else unlisten = u; });
  }

  // A paused layer ignores clicks: nothing may animate while it is paused.
  walker.addEventListener('click', () => {
    if (!running || jump) return;
    const a = jumper.animate(JUMP, { duration: JUMP_MS });
    a.onfinish = () => { if (jump === a) jump = null; };
    jump = a;
  });

  return {
    wantsFrames: () => false,
    frame() {}, // the compositor animates; the layer calls this once when it starts
    setRunning(on) {
      if (on === running || gone) return;
      running = on;
      if (!on) {
        walk.pause();
        move?.pause();
        jump?.pause();
        report(0); // the sprite stays where it stopped
      } else {
        walk.play();
        // play() rewinds a finished animation, so one that ended while paused is finished off here instead.
        if (jump && elapsed(jump) < JUMP_MS) jump.play(); else { jump?.cancel(); jump = null; }
        if (move && elapsed(move) < leg.ms) { move.play(); report(HIT_TICK_MS); } else if (move) turn();
      }
      syncTimer();
    },
    destroy() {
      gone = true;
      syncTimer();
      window.removeEventListener('resize', relayout);
      dprQuery?.removeEventListener('change', onDpr);
      timers.forEach((t) => window.clearTimeout(t));
      unlisten?.();
      reporter?.dispose();
      walk.cancel();
      move?.cancel();
      jump?.cancel();
      walker.remove();
    },
  };
};
