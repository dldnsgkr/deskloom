// Rain on a window pane, without drawing: drops form, grow, slide and merge; a wipe clears a spot
// that refills over REFILL_MS; lightning flashes now and then. Port of the rules in the lab's rain.ts.

export const REFILL_MS = 3000;
export const WIPE_RADIUS = 60; // CSS px cleared around the cursor
export const MAX_DROPS = 160;
export const MAX_INSTANCES = 512;
export const MAX_WIPES = 40;

/** Bits of `RainSim.flags`. */
export const SLIDE = 1, TRAIL = 2;
const DEAD = 4;
/** Drops at or above this radius are drawn as lenses, smaller ones as tiny dots. */
const LENS_MIN_R = 1.3;

export interface Wipe { x: number; y: number; r: number; age: number }
export interface RainSim {
  drops: Float32Array; // x, y, r, kind per drop; kind 0 = tiny, 1 = lens
  flags: Uint8Array; // per drop: SLIDE while it runs down the pane, TRAIL for a bead left behind one
  vy: Float32Array; // per drop: speed down the pane in CSS px/s
  born: Float64Array; // per drop: order of creation, unique and increasing
  count: number;
  flash: number; // lightning, 0..1
  wipes: Wipe[]; // oldest first
  step(dtMs: number): void;
  wipe(x: number, y: number, radius: number): void;
}

interface Region extends Wipe { dropAcc: number }

export function createRainSim(opts: { width: number; height: number; random?: () => number }): RainSim {
  const W = opts.width;
  const H = opts.height;
  const random = opts.random ?? Math.random;
  const rand = (a: number, b: number): number => a + random() * (b - a);
  const area = W * H;
  const maxDrops = Math.min(MAX_DROPS, Math.max(48, Math.round(area / 700)));
  const dropDensity = maxDrops / area;

  // Per drop: x, y, r, kind live in `drops`; the rest of the state sits in parallel arrays.
  const drops = new Float32Array(MAX_INSTANCES * 4);
  const vy = new Float32Array(MAX_INSTANCES);
  const trailT = new Float32Array(MAX_INSTANCES);
  const wob = new Float32Array(MAX_INSTANCES);
  const flags = new Uint8Array(MAX_INSTANCES);
  const born = new Float64Array(MAX_INSTANCES);
  let births = 0;
  const regions: Region[] = [];

  const sim: RainSim = { drops, flags, vy, born, count: 0, flash: 0, wipes: regions, step, wipe };

  const put = (i: number, x: number, y: number, r: number, trail: boolean): void => {
    drops[i * 4] = x; drops[i * 4 + 1] = y; drops[i * 4 + 2] = r; drops[i * 4 + 3] = r < LENS_MIN_R ? 0 : 1;
    vy[i] = 0; trailT[i] = 0; wob[i] = trail ? 0 : rand(0, 6); flags[i] = trail ? TRAIL : 0; born[i] = births++;
  };
  /**
   * Adds a drop. When the buffer is full it takes a dead drop's slot, else the oldest resting trail
   * bead's, so sliding drops keep leaving beads. Without beads the smallest drop goes, maybe the new one.
   */
  const add = (x: number, y: number, r: number, trail: boolean): void => {
    if (sim.count < MAX_INSTANCES) { put(sim.count++, x, y, r, trail); return; }
    let bead = -1, small = -1, smallR = r;
    for (let i = 0; i < sim.count; i++) {
      const f = flags[i];
      if (f & DEAD) { put(i, x, y, r, trail); return; }
      if ((f & (TRAIL | SLIDE)) === TRAIL) { if (bead < 0 || born[i] < born[bead]) bead = i; }
      else if (drops[i * 4 + 2] < smallR) { smallR = drops[i * 4 + 2]; small = i; }
    }
    const k = bead >= 0 ? bead : small;
    if (k >= 0) put(k, x, y, r, trail);
  };
  const spawn = (x = rand(0, W), y = rand(-4, H * 0.9)): void => {
    add(x, y, random() < 0.16 ? rand(4.2, 6.2) : rand(1.6, 3.8), false);
  };
  const spawnIn = (g: Region): void => {
    const a = rand(0, Math.PI * 2), d = g.r * Math.sqrt(random());
    spawn(g.x + Math.cos(a) * d, g.y + Math.sin(a) * d);
  };
  /** Removes dead and off-screen drops, keeping the order, and refreshes each drop's kind. */
  const compact = (): void => {
    let n = 0;
    for (let i = 0; i < sim.count; i++) {
      if (flags[i] & DEAD || drops[i * 4 + 1] >= H + 12) continue;
      if (n !== i) {
        drops.copyWithin(n * 4, i * 4, i * 4 + 4);
        vy[n] = vy[i]; trailT[n] = trailT[i]; wob[n] = wob[i]; flags[n] = flags[i]; born[n] = born[i];
      }
      drops[n * 4 + 3] = drops[n * 4 + 2] < LENS_MIN_R ? 0 : 1;
      n++;
    }
    sim.count = n;
  };

  for (let i = 0; i < maxDrops * 0.75; i++) spawn();

  let t = 0;
  let nextFlash = rand(5000, 9000);
  let flick = 0;

  function step(dtMs: number): void {
    const dt = dtMs / 1000;
    if (sim.count < maxDrops && random() < dt * 14) spawn();
    // Drops added during the loop (trails) are visited too, as in the original.
    for (let i = 0; i < sim.count; i++) {
      const f = flags[i];
      if (f & DEAD) continue;
      const o = i * 4;
      if (!(f & SLIDE)) {
        if (drops[o + 2] > 4.1 && random() < dt * 0.9) flags[i] = f | SLIDE;
        else if (random() < dt * 0.05) drops[o + 2] += 0.15;
        continue;
      }
      let r = drops[o + 2];
      vy[i] = Math.min(vy[i] + dt * rand(40, 120), 70 + r * 10);
      const y = drops[o + 1] + vy[i] * dt;
      const x = drops[o] + Math.sin(y * 0.08 + wob[i]) * 0.12;
      drops[o] = x; drops[o + 1] = y;
      trailT[i] -= dt;
      if (trailT[i] <= 0) {
        trailT[i] = rand(0.05, 0.15);
        if (random() < 0.6) add(x + rand(-0.5, 0.5), y - r * 1.2, rand(0.8, 1.8), true);
        r = Math.max(3.2, r - 0.04);
      }
      // A sliding drop swallows the resting drops it touches, but not its own trail behind it.
      for (let j = 0; j < sim.count; j++) {
        const g = flags[j];
        if (j === i || g & (SLIDE | DEAD)) continue;
        const q = j * 4, oy = drops[q + 1];
        if (g & TRAIL && oy < y) continue;
        const or = drops[q + 2], dx = drops[q] - x, dy = oy - y, reach = r + or * 0.6;
        if (dx * dx + dy * dy < reach * reach) { flags[j] = g | DEAD; r = Math.min(7, Math.sqrt(r * r + or * or * 0.5)); }
      }
      drops[o + 2] = r;
    }
    compact();
    // Drops come back into wiped spots, spread over REFILL_MS.
    let kept = 0;
    for (let i = 0; i < regions.length; i++) {
      const g = regions[i];
      const share = Math.min(dtMs, REFILL_MS - g.age) / REFILL_MS;
      g.age += dtMs;
      g.dropAcc += dropDensity * Math.PI * g.r * g.r * share;
      const n = Math.floor(g.dropAcc);
      g.dropAcc -= n;
      for (let k = 0; k < n; k++) spawnIn(g);
      if (g.age < REFILL_MS) regions[kept++] = g;
    }
    regions.length = kept;

    t += dtMs;
    if (t > nextFlash) { sim.flash = 1; flick = t + 140; nextFlash = t + rand(9000, 16000); }
    if (flick && t > flick) { sim.flash = Math.max(sim.flash, 0.75); flick = 0; }
    sim.flash = Math.max(0, sim.flash - dt * 2.8);
  }

  function wipe(x: number, y: number, radius: number): void {
    for (let i = 0; i < sim.count; i++) {
      const o = i * 4, dx = drops[o] - x, dy = drops[o + 1] - y, reach = radius + drops[o + 2];
      if (dx * dx + dy * dy <= reach * reach) flags[i] |= DEAD;
    }
    compact();
    const last = regions[regions.length - 1];
    if (last && Math.hypot(last.x - x, last.y - y) < radius / 4) { last.x = x; last.y = y; last.age = 0; return; }
    // At the limit the oldest spot is forgotten and its object reused.
    const g = regions.length >= MAX_WIPES ? regions.shift()! : ({} as Region);
    g.x = x; g.y = y; g.r = radius; g.age = 0; g.dropAcc = 0;
    regions.push(g);
  }

  return sim;
}
