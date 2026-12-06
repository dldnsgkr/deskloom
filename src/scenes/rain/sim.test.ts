import { describe, it, expect } from 'vitest';
import { createRainSim, type RainSim } from './sim';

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

describe('createRainSim', () => {
  it('never exceeds the instance buffer', () => { const s = mk(); for (let i = 0; i < 6000; i++) s.step(16); expect(s.count).toBeLessThanOrEqual(512); });
  it('wipe removes drops inside the radius', () => { const s = mk(); s.step(16); s.wipe(400, 300, 60); expect(inside(s, 400, 300, 60)).toBe(0); expect(s.wipes).toHaveLength(1); });
  it('a wipe is forgotten after REFILL_MS', () => { const s = mk(); s.wipe(400, 300, 60); for (let t = 0; t < 3100; t += 100) s.step(100); expect(s.wipes).toHaveLength(0); });
  it('wipes near the last one move it instead of adding', () => { const s = mk(); s.wipe(400, 300, 60); s.wipe(405, 300, 60); expect(s.wipes).toHaveLength(1); });
  it('keeps at most 40 wipes', () => { const s = mk(); for (let i = 0; i < 60; i++) s.wipe(i * 40, 300, 60); expect(s.wipes.length).toBeLessThanOrEqual(40); });
  it('a huge dt does not explode', () => { const s = mk(); s.step(100); expect(Number.isFinite(s.drops[1])).toBe(true); });
  it('flash decays to zero', () => { const s = mk(); s.flash = 1; for (let i = 0; i < 60; i++) s.step(16); expect(s.flash).toBe(0); });
});
