import { getCurrentWindow } from '@tauri-apps/api/window';
import { createTauriHitReporter } from '../core/hit-reporter';
import type { SceneFactory } from '../lab/scenes/types';
import type { HitRect } from '../core/hit-rect';

// The character walks inside one long, still, transparent window along the bottom of the work area.
// Nothing moves the window. Each frame clears and redraws only the previous and the current sprite
// rectangle, and only the sprite (plus HIT_PAD) takes clicks; the Rust side reads the rectangle.

export const SPRITE = 96; // logical px, 16 cells x SCALE
export const HIT_PAD = 12; // click slop around the sprite, logical px
export const RESEND_PX = 24; // 2 x HIT_PAD: the most the sprite can drift inside a sent rectangle, so containment alone decides
const SCALE = 6;
const SPEED = 40; // logical px / s
const JUMP_MS = 500;
const JUMP_H = 40; // logical px

const contains = (outer: HitRect, inner: HitRect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

/** The rectangle to send for `sprite` (both in the same space), or null when `prev` still covers it. */
export function nextHitRect(prev: HitRect | null, sprite: HitRect): HitRect | null {
  const padded = { x: sprite.x - HIT_PAD, y: sprite.y - HIT_PAD, w: sprite.w + 2 * HIT_PAD, h: sprite.h + 2 * HIT_PAD };
  if (prev && contains(prev, sprite)) return null;
  return padded;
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

/** The four sprites (2 walk frames x 2 directions), drawn once at `px` device px per cell. */
function makeSprites(px: number): HTMLCanvasElement[] {
  const size = 16 * px;
  return [0, 1].flatMap((frame) => [1, -1].map((dir) => {
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const g = c.getContext('2d')!;
    if (dir < 0) { g.translate(size, 0); g.scale(-1, 1); }
    [...BODY, ...LEGS[frame]].forEach((row, y) => {
      for (let x = 0; x < 16; x++) {
        const col = PALETTE[row[x]];
        if (col) { g.fillStyle = col; g.fillRect(x * px, y * px, px, px); }
      }
    });
    return c;
  }));
}

export const walkerStripScene: SceneFactory = (root) => {
  const c = document.createElement('canvas');
  c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;cursor:pointer';
  root.append(c);
  const g = c.getContext('2d')!;
  g.imageSmoothingEnabled = false;

  const reporter = '__TAURI_INTERNALS__' in window ? createTauriHitReporter() : null;
  let sent: HitRect | null = null; // the last padded rectangle handed to the reporter (window CSS px)
  let dpr = 1;
  let sprites: HTMLCanvasElement[] = [];
  let spritePx = 0; // device px per sprite side
  let cssW = 0;
  let cssH = 0;
  let x = 0; // logical px, left edge of the sprite
  let dir = 1;
  let walkT = 0;
  let jumpT = -1; // ms since jump start, <0 when grounded
  let last: { x: number; y: number } | null = null; // device px, where the sprite is drawn now
  let lastKey = '';

  const resize = (): void => {
    dpr = window.devicePixelRatio || 1;
    cssW = window.innerWidth; cssH = window.innerHeight;
    c.width = Math.round(cssW * dpr); c.height = Math.round(cssH * dpr);
    g.imageSmoothingEnabled = false;
    spritePx = Math.round(SPRITE * dpr);
    sprites = makeSprites(Math.max(1, Math.round(SCALE * dpr)));
    last = null; lastKey = ''; sent = null; // a resize cleared the canvas
    reporter?.dprChanged(); // a no-op unless the ratio changed the physical rectangles
    x = Math.min(x, Math.max(0, cssW - SPRITE));
  };
  resize();
  window.addEventListener('resize', resize);

  const groundTop = (): number => cssH - SPRITE; // logical px
  const spriteRect = (): HitRect => ({ x, y: groundTop(), w: SPRITE, h: SPRITE }); // standing on the ground

  let gone = false;
  let timers: number[] = [];
  let unlisten: (() => void) | undefined;
  if (reporter) {
    // The window is placed and attached right after it loads: read its position again a few times and on moves.
    const safe = (): void => { void reporter.refreshOrigin().catch(() => {}); };
    timers = [0, 300, 1500].map((ms) => window.setTimeout(safe, ms));
    void getCurrentWindow().onMoved(() => safe()).then((u) => { if (gone) u(); else unlisten = u; });
  }

  c.addEventListener('click', (e) => {
    const s = spriteRect();
    const inside = e.clientX >= s.x - HIT_PAD && e.clientX <= s.x + s.w + HIT_PAD && e.clientY >= s.y - HIT_PAD && e.clientY <= s.y + s.h + HIT_PAD;
    if (inside && jumpT < 0) jumpT = 0;
  });

  return {
    wantsFrames: () => true,
    frame(dtMs) {
      walkT += dtMs;
      const maxX = Math.max(0, cssW - SPRITE);
      x += dir * SPEED * dtMs / 1000;
      if (x >= maxX) { x = maxX; dir = -1; } else if (x <= 0) { x = 0; dir = 1; }
      let lift = 0; // logical px
      if (jumpT >= 0) {
        jumpT += dtMs;
        const s = Math.min(1, jumpT / JUMP_MS);
        lift = 4 * JUMP_H * s * (1 - s);
        if (jumpT >= JUMP_MS) jumpT = -1;
      }

      const px = Math.round(x * dpr);
      const py = Math.round((groundTop() - lift) * dpr);
      const key = `${px},${py},${Math.floor(walkT / 250) % 2},${dir}`;
      if (key !== lastKey) {
        lastKey = key;
        if (last) g.clearRect(last.x, last.y, spritePx, spritePx);
        g.clearRect(px, py, spritePx, spritePx);
        g.drawImage(sprites[(Math.floor(walkT / 250) % 2) * 2 + (dir > 0 ? 0 : 1)], 0, 0, sprites[0].width, sprites[0].height, px, py, spritePx, spritePx);
        last = { x: px, y: py };
      }

      if (reporter) {
        const rect = nextHitRect(sent, spriteRect());
        if (rect) { sent = rect; reporter.set([rect]); }
      }
    },
    destroy() {
      gone = true;
      window.removeEventListener('resize', resize);
      timers.forEach((t) => window.clearTimeout(t));
      unlisten?.();
      reporter?.dispose();
      c.remove();
    },
  };
};
