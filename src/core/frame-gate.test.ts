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
    // Once the gate has seen a few of the loop's frames: the spacing it goes by is theirs.
    const dts = Array.from({ length: 90 }, (_, i) => 25 + ((i * 7) % 13)); // 25 to 37 ms
    const { out } = run(30, [...repeat(1000 / 30, 8), ...dts]);
    expect(out.slice(8)).toEqual(dts);
  });
  it('passes the short frame that follows a late one of a loop at its own rate', () => {
    // A loop at 30 on a 60 Hz display in WebKit (1 ms timestamps): a timer goes off 5 ms late, and the
    // next frame, back on the grid, comes 5 ms short.
    const steady = [33, 34, 33, 33, 34, 33, 34, 33];
    const dts = [...steady, 39, 28, 33, 34, 33, ...steady, 38, 29, 34, 33];
    expect(run(30, dts).out).toEqual(dts);
  });
  it('follows the loop when it slows to the rate of the part', () => {
    // The page's fastest part stopped: the loop goes from 60 to 30 and the part draws on every frame.
    const { at } = run(30, [...repeat(1000 / 60, 30), ...repeat(1000 / 30, 30)]);
    const g = gaps(at.filter((t) => t >= 500 + 6 * 1000 / 30));
    g.forEach((x) => expect(x).toBeCloseTo(1000 / 30, 6));
  });
  it('does not draw on every frame of a loop that just sped up', () => {
    // A part at 60 woke: the loop goes from 30 to 60 before the gate has seen its new spacing.
    const { at } = run(30, [...repeat(1000 / 30, 30), ...repeat(1000 / 60, 30)]);
    gaps(at).forEach((x) => expect(x).toBeGreaterThan(1000 / 30 * 0.6));
  });
  it('never passes two frames in a row of a loop twice as fast, even with jitter', () => {
    const dts = Array.from({ length: 120 }, (_, i) => 1000 / 60 - 4 + ((i * 5) % 9)); // 12.7 to 20.7 ms
    const { at, out } = run(30, dts);
    expect(out.length).toBeGreaterThanOrEqual(56); expect(out.length).toBeLessThanOrEqual(61);
    gaps(at).forEach((g) => expect(g).toBeGreaterThan(22));
  });
  // Behind a frame loop, which draws on every n-th display refresh: the gate passes every k-th loop
  // frame, the fewest that keep it at or under its rate, so its frames stay evenly spaced too.
  it.each([
    // display Hz, loop cap, loop fps, gate fps behind it
    [60, 60, 60, 30], [60, 30, 30, 30],
    [75, 60, 37.5, 18.75], [75, 30, 25, 25],
    [120, 60, 60, 30], [120, 30, 30, 30],
    [144, 60, 48, 24], [144, 30, 28.8, 28.8],
  ])('on a %iHz display behind a loop capped at %i (%f fps) draws at %f fps, evenly', (hz, cap, loopFps, gateFps) => {
    const dts = loopDts(cap, hz, 4000).slice(20); // past the loop's measuring of the refresh period
    dts.forEach((d) => expect(d).toBeCloseTo(1000 / loopFps, 6));
    const { out, at, elapsed } = run(30, dts);
    expect(out.length / (elapsed / 1000)).toBeCloseTo(gateFps, 0);
    gaps(at).forEach((g) => expect(g).toBeCloseTo(1000 / gateFps, 6));
  });
  it('never passes frames closer than its interval less the jitter allowance', () => {
    for (const fps of [30, 37.5, 45, 48, 50, 55, 60]) {
      const { at } = run(30, repeat(1000 / fps, 120));
      gaps(at).forEach((g) => expect(g, `loop at ${fps}`).toBeGreaterThanOrEqual(1000 / 30 - 4));
    }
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
