import { describe, it, expect } from 'vitest';
import { createFrameGate, fastestRate } from './frame-gate';

/** Steps the gate with each dt and returns the dts it let through. */
const run = (fps: number, dts: number[]): number[] => {
  const g = createFrameGate(fps);
  return dts.map((dt) => g.step(dt)).filter((d): d is number => d !== null);
};
const repeat = (dt: number, n: number): number[] => Array.from({ length: n }, () => dt);

describe('createFrameGate', () => {
  it('lets every other frame of a 60fps loop through at 30, with the time since the last one', () => {
    const out = run(30, repeat(1000 / 60, 60));
    expect(out.length).toBe(30);
    out.forEach((d) => expect(d).toBeCloseTo(1000 / 30, 5));
  });
  it('lets every frame of a 30fps loop through at 30', () => {
    expect(run(30, repeat(1000 / 30, 30)).length).toBe(30);
  });
  it('lets every frame through when the loop is no faster than the gate', () => {
    expect(run(60, repeat(1000 / 60, 60)).length).toBe(60);
    expect(run(30, repeat(50, 20)).length).toBe(20);
  });
  it('tolerates refresh jitter', () => {
    expect(run(30, [16, 16, 16, 16, 17, 15])).toEqual([32, 32, 32]);
  });
  it('caps the collected time at 100ms, like the loop caps its dt', () => {
    expect(run(30, [20, 100])).toEqual([100]);
  });
  it('reset forgets the collected time', () => {
    const g = createFrameGate(30);
    expect(g.step(1000 / 60)).toBeNull();
    g.reset();
    expect(g.step(1000 / 60)).toBeNull();
    expect(g.step(1000 / 60)).toBeCloseTo(1000 / 30, 5);
  });
});

describe('fastestRate', () => {
  it('is the highest rate among the parts that animate', () => {
    expect(fastestRate([{ animating: true, maxFps: 30 }, { animating: false }])).toBe(30);
    expect(fastestRate([{ animating: true, maxFps: 30 }, { animating: true }])).toBe(60);
  });
  it('is 60 when nothing animates or a part sets no rate', () => {
    expect(fastestRate([{ animating: false, maxFps: 30 }])).toBe(60);
    expect(fastestRate([{ animating: true }])).toBe(60);
  });
});
