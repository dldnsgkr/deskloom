import { describe, it, expect } from 'vitest';
import { createRainSim, MAX_INSTANCES, SLIDE, TRAIL, type RainSim } from './sim';

/** Deterministic random in [0, 1) (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mk = (): RainSim => createRainSim({ width: 800, height: 600, random: seeded(1) });

/** Number of drops whose centre lies within `radius` of (x, y). */
function inside(s: RainSim, x: number, y: number, radius: number): number {
  let n = 0;
  for (let i = 0; i < s.count; i++) {
    if (Math.hypot(s.drops[i * 4] - x, s.drops[i * 4 + 1] - y) < radius) n++;
  }
  return n;
}

interface Drop { x: number; y: number; r: number; flags: number; vy: number }
/** The drops by their birth number, which follows a drop through the sim's compaction. */
function snapshot(s: RainSim): Map<number, Drop> {
  const m = new Map<number, Drop>();
  for (let i = 0; i < s.count; i++) {
    m.set(s.born[i], { x: s.drops[i * 4], y: s.drops[i * 4 + 1], r: s.drops[i * 4 + 2], flags: s.flags[i], vy: s.vy[i] });
  }
  return m;
}
const resting = (d: Drop): boolean => (d.flags & (TRAIL | SLIDE)) === TRAIL;
/** A sliding drop passed close enough in one 16 ms step to have swallowed `d`. */
const nearSlider = (d: Drop, sliders: Drop[], reach: number): boolean =>
  sliders.some((o) => Math.hypot(o.x - d.x, o.y - d.y) < reach);
/** A sim stepped until its drop buffer is full. */
function full(): RainSim {
  const s = mk();
  for (let i = 0; i < 5000 && s.count < MAX_INSTANCES; i++) s.step(16);
  expect(s.count).toBe(MAX_INSTANCES);
  return s;
}

describe('createRainSim', () => {
  it('never exceeds the instance buffer', () => { const s = mk(); for (let i = 0; i < 6000; i++) s.step(16); expect(s.count).toBeLessThanOrEqual(512); });
  it('wipe removes drops inside the radius', () => { const s = mk(); s.step(16); s.wipe(400, 300, 60); expect(inside(s, 400, 300, 60)).toBe(0); expect(s.wipes).toHaveLength(1); });
  it('a wipe is forgotten after REFILL_MS', () => { const s = mk(); s.wipe(400, 300, 60); for (let t = 0; t < 3100; t += 100) s.step(100); expect(s.wipes).toHaveLength(0); });
  it('wipes near the last one move it instead of adding', () => { const s = mk(); s.wipe(400, 300, 60); s.wipe(405, 300, 60); expect(s.wipes).toHaveLength(1); });
  it('keeps at most 40 wipes', () => { const s = mk(); for (let i = 0; i < 60; i++) s.wipe(i * 40, 300, 60); expect(s.wipes.length).toBeLessThanOrEqual(40); });
  it('a huge dt does not explode', () => { const s = mk(); s.step(100); expect(Number.isFinite(s.drops[1])).toBe(true); });
  it('flash decays to zero', () => { const s = mk(); s.flash = 1; for (let i = 0; i < 60; i++) s.step(16); expect(s.flash).toBe(0); });

  it('a widget-sized pane keeps its glass mostly clear', () => {
    // The weather widget's glass, 200x212: drop counts scale with the area, drop sizes do not. About 6%
    // is covered at worst; the full-screen count (MAX_DROPS) would cover about 12%.
    const W = 200, H = 212;
    const s = createRainSim({ width: W, height: H, random: seeded(1) });
    let worst = 0;
    for (let i = 0; i < 60 * 120; i++) {
      s.step(16);
      let covered = 0;
      for (let k = 0; k < s.count; k++) covered += Math.PI * s.drops[k * 4 + 2] ** 2 * 1.12; // r x 1.12r ellipse
      worst = Math.max(worst, covered / (W * H));
    }
    expect(worst).toBeLessThan(0.09);
  });

  it('keeps the same drop buffer', () => {
    const s = mk();
    const drops = s.drops;
    for (let i = 0; i < 3000; i++) s.step(16);
    expect(s.drops).toBe(drops);
  });

  it('marks sliding drops and their speed', () => {
    const s = mk();
    let slid = 0;
    for (let k = 0; k < 400; k++) {
      const before = snapshot(s);
      s.step(16);
      for (const [id, a] of snapshot(s)) {
        const b = before.get(id);
        if (!b) continue;
        if (b.flags & SLIDE) { expect(a.y - b.y).toBeCloseTo(a.vy * 0.016, 3); slid++; }
        if (!(a.flags & SLIDE)) expect(a.y).toBe(b.y);
      }
    }
    expect(slid).toBeGreaterThan(0);
  });

  it('at the cap a new trail bead replaces the oldest resting bead', () => {
    const s = full();
    let evicted = 0, entered = 0;
    for (let k = 0; k < 600; k++) {
      const before = snapshot(s);
      const beads = [...before].filter(([, d]) => resting(d)).sort((a, b) => a[0] - b[0]);
      const sliders = [...before.values()].filter((d) => d.flags & SLIDE);
      const newest = Math.max(...before.keys());
      s.step(16);
      const after = snapshot(s);
      const gone = beads.filter(([id]) => !after.has(id));
      for (const [id, d] of gone) {
        if (nearSlider(d, sliders, 12)) continue; // swallowed
        // Not swallowed, so pushed out by a newer drop: it must be among the oldest beads.
        expect(beads.findIndex(([b]) => b === id)).toBeLessThan(gone.length);
        evicted++;
      }
      entered += [...after].filter(([id, d]) => id > newest && d.flags & TRAIL).length;
    }
    expect(evicted).toBeGreaterThan(0);
    expect(entered).toBeGreaterThan(100); // sliding drops keep leaving beads at the cap
    expect(s.count).toBeLessThanOrEqual(MAX_INSTANCES);
  });

  it('spawned and sliding drops are not evicted while resting beads exist', () => {
    const s = full();
    let checked = 0;
    for (let k = 0; k < 600; k++) {
      const before = snapshot(s);
      const hasBeads = [...before.values()].some(resting);
      const sliders = [...before.values()].filter((d) => d.flags & SLIDE);
      s.step(16);
      const after = snapshot(s);
      if (!hasBeads) continue;
      for (const [id, d] of before) {
        if (after.has(id) || resting(d)) continue;
        if (d.flags & SLIDE) expect(d.y).toBeGreaterThan(600 + 12 - 3); // only leaves at the bottom
        else expect(nearSlider(d, sliders, 16)).toBe(true); // only swallowed
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
