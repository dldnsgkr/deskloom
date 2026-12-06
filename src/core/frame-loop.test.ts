import { describe, it, expect } from 'vitest';
import { createFrameLoop } from './frame-loop';

/**
 * A fake display with a clock, timers and rAF. tick(t) moves the clock to t, firing the timers due by
 * then at their own times, and then serves the pending rAF callbacks with timestamp t (a refresh).
 * `immediate` models WebKit's UI-side compositing: a rAF requested while no rendering update has run
 * since the last refresh is served at once (right after the task that asked for it), not at the
 * next refresh. Chromium always waits for the next refresh (the default here).
 */
function fakeDisplay(immediate = false) {
  let nextId = 1;
  let clock = 0;
  let updatedSinceRefresh = false;
  let rafCalls = 0;
  let timersSet = 0;
  const pending = new Map<number, (t: number) => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const serve = (t: number): void => {
    if (pending.size === 0) return;
    const cbs = [...pending.values()];
    pending.clear();
    updatedSinceRefresh = true;
    rafCalls += cbs.length;
    cbs.forEach((cb) => cb(t));
  };
  return {
    raf: (cb: (t: number) => void) => { const id = nextId++; pending.set(id, cb); return id; },
    caf: (id: number) => { pending.delete(id); },
    setTimer: (cb: () => void, ms: number) => { const id = nextId++; timers.set(id, { at: clock + Math.max(0, ms), cb }); timersSet++; return id; },
    clearTimer: (id: number) => { timers.delete(id); },
    now: () => clock,
    tick(t: number) {
      for (;;) {
        let first: [number, { at: number; cb: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= t && (!first || e[1].at < first[1].at)) first = e;
        if (!first) break;
        timers.delete(first[0]);
        clock = first[1].at;
        first[1].cb();
        if (immediate && !updatedSinceRefresh) serve(clock);
      }
      clock = t;
      updatedSinceRefresh = false;
      serve(t);
    },
    get pending() { return pending.size; },
    get pendingTimers() { return timers.size; },
    get rafCalls() { return rafCalls; },
    get timersSet() { return timersSet; },
  };
}
type Display = ReturnType<typeof fakeDisplay>;
function ticks(r: Display, hz: number, ms: number, from = 0) {
  for (let i = 0; i <= (hz * ms) / 1000; i++) r.tick(from + (i * 1000) / hz);
}
function setup(maxFps: number, immediate = false) {
  const r = fakeDisplay(immediate); const dts: number[] = []; const times: number[] = [];
  const loop = createFrameLoop({
    maxFps, onFrame: (dt, now) => { dts.push(dt); times.push(now); },
    raf: r.raf, caf: r.caf, setTimer: r.setTimer, clearTimer: r.clearTimer, now: r.now,
  });
  return { r, dts, times, loop };
}

describe('createFrameLoop', () => {
  it('caps at 30fps on a 60Hz display', () => {
    const { r, dts, loop } = setup(30); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(30); expect(dts.length).toBeLessThanOrEqual(31);
  });
  it('never exceeds 60fps on a 120Hz display', () => {
    const { r, dts, loop } = setup(60); loop.start(); ticks(r, 120, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(60); expect(dts.length).toBeLessThanOrEqual(61);
  });
  it('passes dt 0 on the first frame after start', () => {
    const { r, dts, loop } = setup(60); loop.start(); r.tick(0); r.tick(1000 / 60);
    expect(dts[0]).toBe(0); expect(dts[1]).toBeCloseTo(16.67, 1);
  });
  it('stop cancels the pending frame and requests no more', () => {
    const { r, loop } = setup(60); loop.start(); r.tick(0); loop.stop();
    expect(r.pending).toBe(0); expect(r.pendingTimers).toBe(0); expect(loop.running).toBe(false);
  });
  it('dt after a restart excludes the stopped time', () => {
    const { r, dts, loop } = setup(60); loop.start(); r.tick(0); r.tick(16.7); loop.stop();
    loop.start(); r.tick(5000); r.tick(5016.7);
    expect(dts.slice(2)[0]).toBe(0); expect(dts.slice(2)[1]).toBeCloseTo(16.7, 1);
  });
  it('clamps dt to 100ms after a hitch', () => {
    const { r, dts, loop } = setup(60); loop.start(); r.tick(0); r.tick(16.7); r.tick(616.7);
    expect(dts[2]).toBe(100);
  });
  it('setMaxFps applies from the next frame', () => {
    const { r, dts, loop } = setup(60); loop.start(); ticks(r, 60, 500);
    const before = dts.length; loop.setMaxFps(30); ticks(r, 60, 500, 500 + 1000 / 60);
    expect(dts.length - before).toBeGreaterThanOrEqual(14); expect(dts.length - before).toBeLessThanOrEqual(16);
  });

  it('stop then start inside onFrame leaves exactly one pending rAF', () => {
    const r = fakeDisplay(); let calls = 0; let restarted = false;
    const loop = createFrameLoop({
      maxFps: 60, raf: r.raf, caf: r.caf, setTimer: r.setTimer, clearTimer: r.clearTimer, now: r.now,
      onFrame: () => { calls++; if (!restarted) { restarted = true; loop.stop(); loop.start(); } },
    });
    loop.start(); r.tick(0);
    expect(r.pending).toBe(1); expect(loop.running).toBe(true);
    r.tick(16.7); expect(calls).toBe(2); expect(r.pending).toBe(1);
    loop.stop(); expect(r.pending).toBe(0);
  });
  it('a throwing onFrame keeps the loop running with one pending rAF', () => {
    const r = fakeDisplay(); let n = 0;
    const loop = createFrameLoop({
      maxFps: 60, raf: r.raf, caf: r.caf, setTimer: r.setTimer, clearTimer: r.clearTimer, now: r.now,
      onFrame: () => { if (n++ === 0) throw new Error('boom'); },
    });
    loop.start();
    expect(() => r.tick(0)).toThrow('boom');
    expect(loop.running).toBe(true); expect(r.pending).toBe(1);
    r.tick(16.7); expect(n).toBe(2); expect(r.pending).toBe(1);
  });
  it('setMaxFps while stopped applies on the next start', () => {
    const { r, dts, loop } = setup(60); loop.setMaxFps(30); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(30); expect(dts.length).toBeLessThanOrEqual(31);
  });

  // A cap below the display rate: the page is woken for the frames it draws, not at every refresh.
  it('wakes about once per drawn frame at a 30fps cap on a 60Hz display', () => {
    const { r, dts, loop } = setup(30); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(30);
    expect(r.rafCalls).toBeLessThanOrEqual(dts.length + 2);
  });
  it('draws at 30fps with one rendering update per frame where an idle rAF is served at once (WebKit)', () => {
    const { r, dts, times, loop } = setup(30, true); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(30); expect(dts.length).toBeLessThanOrEqual(31);
    expect(r.rafCalls).toBeLessThanOrEqual(dts.length + 2);
    // Evenly paced: after the first two frames every gap is the cap's interval.
    const gaps = times.slice(2).map((t, i) => t - times[i + 1]);
    gaps.forEach((g) => expect(g).toBeCloseTo(1000 / 30, 0));
  });
  it('keeps one rAF per refresh and no timers when the cap matches the display', () => {
    const { r, dts, loop } = setup(60); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBe(61); expect(r.timersSet).toBe(0);
  });
  it('stop cancels a frame waiting on its timer', () => {
    const { r, dts, loop } = setup(30); loop.start(); r.tick(0);
    expect(r.pendingTimers).toBe(1); loop.stop();
    expect(r.pendingTimers).toBe(0); expect(r.pending).toBe(0);
    ticks(r, 60, 500, 1000 / 60); expect(dts.length).toBe(1);
  });
  it('setMaxFps(60) while a frame waits on its timer draws at the next refresh', () => {
    const { r, times, loop } = setup(30); loop.start(); r.tick(0);
    loop.setMaxFps(60); r.tick(1000 / 60);
    expect(times).toEqual([0, 1000 / 60]); expect(r.pendingTimers).toBe(0);
  });
  it('averages the cap on a display whose refresh does not divide it (60fps on 144Hz)', () => {
    const { r, dts, loop } = setup(60); loop.start(); ticks(r, 144, 1000);
    expect(dts.length).toBeGreaterThanOrEqual(59); expect(dts.length).toBeLessThanOrEqual(61);
  });
  it('does not burst to catch up after a stall', () => {
    const { r, times, loop } = setup(30); loop.start(); ticks(r, 60, 100);
    r.tick(400); // the page was busy for 300 ms
    ticks(r, 60, 500, 400 + 1000 / 60);
    const after = times.filter((t) => t >= 400);
    const gaps = after.slice(1).map((t, i) => t - after[i]);
    gaps.forEach((g) => expect(g).toBeGreaterThan(1000 / 30 - 5));
  });
});
