// One rainy window pane in WebGL2, at any size: its canvas, the night city and the condensation painted
// once into textures, the drop simulation and its renderer (gl.ts), and the context's loss and restore.
// Used by the full-screen background and by the weather widget.
import { createRainGl, type RainGl } from './gl';
import { createRainSim, type RainSim } from './sim';

/** Canvas resolution relative to the screen's (capped at 2x). Settled by measurement in plan 2, Task 4:
 *  it stays 1, since with every layer on, half scale measured the same (17.9 % vs 17.8 % at 1). */
const RENDER_SCALE = 1;
/** The city textures' resolution relative to the canvas: drops show the sharp city shrunk five times
 *  and the blurred one is soft, so half per axis looks the same. */
const CITY_SCALE = 0.5;
const MICRO_TILE = 512; // condensation tile side, in texels; smaller on a pane smaller than that

const COLS = ['rgba(255,176,90,A)', 'rgba(255,176,90,A)', 'rgba(255,214,140,A)', 'rgba(255,110,80,A)',
  'rgba(90,205,255,A)', 'rgba(150,130,255,A)', 'rgba(255,190,110,A)'];
const rand = (a: number, b: number): number => a + Math.random() * (b - a);
const pixelScale = (): number => Math.min(window.devicePixelRatio || 1, 2) * RENDER_SCALE;

interface Light { x: number; y: number; r: number; a: number; c: string }

function makeLights(W: number, H: number): Light[] {
  const lights: Light[] = [];
  const count = Math.min(600, Math.round(85 * W * H / (216 * 162)));
  for (let i = 0; i < count; i++) {
    const y = H * (0.36 + Math.pow(Math.random(), 0.7) * 0.64);
    lights.push({ x: rand(-6, W + 6), y, r: rand(1.4, 4.2) * (0.6 + y / H * 0.6), a: rand(0.45, 0.95), c: COLS[(Math.random() * COLS.length) | 0] });
  }
  return lights;
}

/** The night city behind the pane: sharp as seen through a drop, or soft as seen through the fog. */
function paintCity(x: CanvasRenderingContext2D, W: number, H: number, lights: Light[], soft: boolean): void {
  const g = x.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#0a1230'); g.addColorStop(0.55, '#1a1f44'); g.addColorStop(1, '#3a2442');
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  const hg = x.createRadialGradient(W * 0.5, H * 1.05, 10, W * 0.5, H * 1.05, H * 0.95);
  hg.addColorStop(0, 'rgba(255,140,80,.38)'); hg.addColorStop(1, 'rgba(255,140,80,0)');
  x.fillStyle = hg; x.fillRect(0, 0, W, H);
  for (const L of lights) {
    const r = soft ? L.r * 3.3 : L.r * 1.25;
    const rg = x.createRadialGradient(L.x, L.y, 0, L.x, L.y, r);
    rg.addColorStop(0, L.c.replace('A', String(soft ? L.a * 0.5 : L.a)));
    rg.addColorStop(soft ? 0.6 : 0.55, L.c.replace('A', String(soft ? L.a * 0.32 : L.a * 0.75)));
    rg.addColorStop(1, L.c.replace('A', '0'));
    x.fillStyle = rg; x.beginPath(); x.arc(L.x, L.y, r, 0, Math.PI * 2); x.fill();
  }
  if (soft) { x.fillStyle = 'rgba(150,165,200,.07)'; x.fillRect(0, 0, W, H); }
}

/** A canvas of w x h CSS px at `scale` canvas px per CSS px, drawn in CSS px. */
function canvas2d(w: number, h: number, scale: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const x = c.getContext('2d')!;
  x.setTransform(scale, 0, 0, scale, 0, 0);
  return [c, x];
}

/** A seamless tile of fine condensation, `texels` on a side, `density` dots per CSS px². */
function paintMicro(scale: number, density: number, texels: number): HTMLCanvasElement {
  const T = texels / scale;
  const [c, x] = canvas2d(T, T, scale);
  const dot = (px: number, py: number, r: number): void => {
    x.fillStyle = 'rgba(0,0,12,.3)'; x.beginPath(); x.arc(px, py + 0.4, r, 0, Math.PI * 2); x.fill();
    x.fillStyle = 'rgba(220,230,255,.38)'; x.beginPath(); x.arc(px - 0.2, py - 0.2, r * 0.6, 0, Math.PI * 2); x.fill();
  };
  const n = Math.round(density * T * T);
  for (let i = 0; i < n; i++) {
    const px = rand(0, T), py = rand(0, T), r = rand(0.4, 1.4);
    // Dots near an edge are repeated across it so the tile has no seams.
    for (const ox of [-T, 0, T]) for (const oy of [-T, 0, T]) {
      const qx = px + ox, qy = py + oy;
      if (qx > -2 && qx < T + 2 && qy > -2 && qy < T + 2) dot(qx, qy, r);
    }
  }
  return c;
}

const place = (c: HTMLCanvasElement, W: number, H: number): void => {
  c.style.cssText = `position:absolute;left:0;top:0;width:${W}px;height:${H}px`;
};

function paintStill(host: HTMLElement, W: number, H: number, scale: number, lights: Light[]): HTMLCanvasElement {
  const [c, x] = canvas2d(W, H, scale);
  place(c, W, H);
  paintCity(x, W, H, lights, true);
  host.append(c);
  return c;
}

/** Without WebGL2: the blurred city, drawn once on a 2D canvas at the top left of `host`. Remove the
 *  returned canvas to take it away. */
export function stillCity(host: HTMLElement, width: number, height: number): HTMLCanvasElement {
  return paintStill(host, width, height, pixelScale(), makeLights(width, height));
}

/** width/height in CSS px. */
export interface RainPaneOptions {
  width: number;
  height: number;
  /** The context was lost: `live` is false and frame() does nothing until it comes back. */
  onLost?: () => void;
  /** The context came back and the pane has drawn once; a stopped frame loop can start again. Not
   *  called if the pane could not be rebuilt (it then shows the still city and stays not live). */
  onRestored?: () => void;
}

export interface RainPane {
  /** Steps the rain by dtMs and draws it; does nothing while not live. */
  frame(dtMs: number): void;
  /** Clears drops and fog in a circle (CSS px from the pane's top left). */
  wipe(x: number, y: number, radius: number): void;
  /** Sizes the pane again (and picks up a new pixel ratio) and draws once; the rain starts over. */
  resize(width: number, height: number): void;
  /** Has a working context: false while it is lost, after a failed rebuild, and after destroy(). */
  readonly live: boolean;
  /** Frees the GL objects, gives the context back and removes the canvas. */
  destroy(): void;
}

/**
 * Puts a rainy pane of opts.width x opts.height CSS px at the top left of `host`. Returns null when
 * WebGL2 is missing or the renderer cannot be built; the caller then shows stillCity() instead.
 */
export function createRainPane(host: HTMLElement, opts: RainPaneOptions): RainPane | null {
  let W = opts.width;
  let H = opts.height;
  let scale = pixelScale();
  let lights = makeLights(W, H);

  const canvas = document.createElement('canvas');
  const size = (): void => {
    canvas.width = Math.max(1, Math.round(W * scale));
    canvas.height = Math.max(1, Math.round(H * scale));
    place(canvas, W, H);
  };
  size();
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power',
  });
  if (!gl) return null;

  /** Paints the images at the pane's own size and uploads them; throws if the renderer fails. */
  const build = (): RainGl => {
    const [sharp, sx] = canvas2d(W, H, scale * CITY_SCALE);
    const [blur, bx] = canvas2d(W, H, scale * CITY_SCALE);
    paintCity(sx, W, H, lights, false);
    paintCity(bx, W, H, lights, true);
    const microTexels = Math.min(MICRO_TILE, Math.max(canvas.width, canvas.height));
    const micro = paintMicro(scale, Math.min(9000, Math.round(W * H * 0.027)) / (W * H), microTexels);
    try {
      return createRainGl(gl, { width: W, height: H, microTile: microTexels / scale }, { sharp, blur, micro });
    } finally {
      // The textures hold the pixels now; drop the canvases' own copies.
      for (const c of [sharp, blur, micro]) { c.width = 0; c.height = 0; }
    }
  };
  let renderer: RainGl | null;
  try {
    renderer = build();
  } catch (e) {
    console.error(e);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  let sim: RainSim = createRainSim({ width: W, height: H });
  let still: HTMLCanvasElement | null = null; // shown once the context could not be used again
  let gone = false;
  const release = (): void => {
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
    renderer?.dispose();
    renderer = null;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    canvas.remove();
  };
  /** Builds the renderer again and draws once (a stopped loop calls no frame() to repaint it). */
  const rebuild = (): boolean => {
    try {
      renderer = build();
    } catch (e) {
      console.error(e);
      release();
      still = paintStill(host, W, H, scale, lights);
      return false;
    }
    renderer.draw(sim, 0);
    return true;
  };
  function onLost(e: Event): void {
    e.preventDefault(); // allows the browser to restore the context
    renderer = null;
    opts.onLost?.();
  }
  function onRestored(): void {
    if (rebuild()) opts.onRestored?.();
  }
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);
  host.append(canvas);

  return {
    frame(dt) {
      if (!renderer) return;
      sim.step(dt);
      renderer.draw(sim, dt);
    },
    wipe(x, y, radius) { sim.wipe(x, y, radius); },
    resize(width, height) {
      const s = pixelScale();
      if (gone || (width === W && height === H && s === scale)) return;
      W = width; H = height; scale = s;
      lights = makeLights(W, H);
      sim = createRainSim({ width: W, height: H });
      if (still) {
        still.remove();
        still = paintStill(host, W, H, scale, lights);
        return;
      }
      size(); // clears the drawing buffer
      if (!renderer) return; // lost: rebuilt at the new size when the context comes back
      renderer.dispose();
      renderer = null;
      rebuild();
    },
    get live() { return renderer !== null; },
    destroy() {
      if (gone) return;
      gone = true;
      if (still) still.remove(); else release();
    },
  };
}
