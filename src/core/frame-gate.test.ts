import { describe, it, expect } from 'vitest';
import { createFrameGate, fastestRate } from './frame-gate';
import { createFrameLoop } from './frame-loop';

/** Steps a gate at `fps` with each dt; returns the dts it let through and the loop times they passed at. */
const run = (fps: number, dts: number[]) => {
  const g = createFrameGate(); let t = 0;
  const out: number[] = []; const at: number[] = [];
  for (const dt of dts) { t += dt; const d = g.step(dt, fps); if (d !== null) { out.push(d); at.push(t); } }
  return { out, at, elapsed: t };
};
const gaps = (at: number[]): number[] => at.slice(1).map((t, i) => t - at[i]);
const repeat = (dt: number, n: number): number[] => Array.from({ length: n }, () => dt);
/** The dts of a frame loop capped at `cap` on a `hz` display that serves rAF at its refreshes. */
function loopDts(cap: number, hz: number, ms: number): number[] {
  let clock = 0; let cb = null as ((t: number) => void) | null; const dts: number[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  const loop = createFrameLoop({
    maxFps: cap, onFrame: (dt) => dts.push(dt),
    raf: (f) => { cb = f; return 1; }, caf: () => { cb = null; },
    setTimer: (fn, wait) => { timers.push({ at: clock + wait, fn }); return timers.length; }, clearTimer: () => {},
    now: () => clock,
  });
  loop.start();
  for (let k = 0; k * (1000 / hz) <= ms; k++) {
    const v = k * (1000 / hz);
    for (let i = 0; i < timers.length; i++) if (timers[i].at <= v) { clock = timers[i].at; const { fn } = timers[i]; timers.splice(i--, 1); fn(); }
    clock = v;
    const f = cb; cb = null; f?.(v);
  }
  return dts.slice(1); // the first frame after start has dt 0
}

describe('createFrameGate', () => {
  it('lets every other frame of a 60fps loop through at 30, with the time since the last one', () => {
    const { out } = run(30, repeat(1000 / 60, 60));
    expect(out.length).toBe(30);
    out.forEach((d) => expect(d).toBeCloseTo(1000 / 30, 5));
  });
  it('lets every frame of a 30fps loop through at 30', () => {
    expect(run(30, repeat(1000 / 30, 30)).out.length).toBe(30);
  });
  it('lets every frame through when the loop is no faster than the gate', () => {
    expect(run(60, repeat(1000 / 60, 60)).out.length).toBe(60);
    expect(run(30, repeat(50, 20)).out.length).toBe(20);
  });
  it('tolerates refresh jitter', () => {
    expect(run(30, [16, 16, 16, 16, 17, 15]).out).toEqual([32, 32, 32]);
  });
  it('passes every frame of a loop at the same cap whose frames jitter by several ms', () => {
    const dts = Array.from({ length: 90 }, (_, i) => 25 + ((i * 7) % 13)); // 25 to 37 ms
    const { out } = run(30, dts);
    expect(out).toEqual(dts);
  });
  it('never passes two frames in a row of a loop twice as fast, even with jitter', () => {
    const dts = Array.from({ length: 120 }, (_, i) => 1000 / 60 - 4 + ((i * 5) % 9)); // 12.7 to 20.7 ms
    const { at, out } = run(30, dts);
    expect(out.length).toBeGreaterThanOrEqual(56); expect(out.length).toBeLessThanOrEqual(61);
    gaps(at).forEach((g) => expect(g).toBeGreaterThan(22));
  });
  it('averages its rate evenly behind a 60fps loop on a 144Hz display', () => {
    const dts = loopDts(60, 144, 2000);
    expect(new Set(dts.map((d) => Math.round(d * 10))).size).toBe(2); // 13.9 and 20.8 ms steps
    const { out, at } = run(30, dts);
    expect(out.length).toBeGreaterThanOrEqual(58); expect(out.length).toBeLessThanOrEqual(61);
    gaps(at).forEach((g) => expect(g).toBeLessThanOrEqual(42));
  });
  it('hands over dts that add up to the time that passed', () => {
    const { out, at } = run(30, loopDts(60, 144, 2000));
    expect(out.reduce((a, b) => a + b, 0)).toBeCloseTo(at[at.length - 1], 6);
  });
  it('caps the collected time at 100ms, like the loop caps its dt', () => {
    expect(run(30, [20, 100]).out).toEqual([100]);
  });
  it('reset forgets the collected time', () => {
    const g = createFrameGate();
    expect(g.step(1000 / 60, 30)).toBeNull();
    g.reset();
    expect(g.step(1000 / 60, 30)).toBeNull();
    expect(g.step(1000 / 60, 30)).toBeCloseTo(1000 / 30, 5);
  });
  it('follows a rate that changes between frames', () => {
    const g = createFrameGate();
    expect(g.step(1000 / 60, 30)).toBeNull();
    expect(g.step(1000 / 60, 60)).toBeCloseTo(1000 / 30, 5);
    expect(g.step(1000 / 60, 60)).toBeCloseTo(1000 / 60, 5);
  });
});

describe('fastestRate', () => {
  const part = (animating: boolean, maxFps?: number) => ({ wantsFrames: () => animating, ...(maxFps ? { maxFps: () => maxFps } : {}) });
  it('is the highest rate among the parts that animate or were asked to draw', () => {
    expect(fastestRate([part(true, 30), part(false)], [false, false])).toBe(30);
    expect(fastestRate([part(true, 30), part(true)], [false, false])).toBe(60);
    expect(fastestRate([part(true, 30), part(false)], [false, true])).toBe(60);
  });
  it('is 60 when nothing animates or a part sets no rate', () => {
    expect(fastestRate([part(false, 30)], [false])).toBe(60);
    expect(fastestRate([part(true)], [false])).toBe(60);
  });
});
