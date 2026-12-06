import { describe, it, expect } from 'vitest';
import { createFrameLoop, paceDivisor } from './frame-loop';

/**
 * A fake display with a clock, timers and rAF. tick(t) moves the clock to t, firing the timers due by
 * then at their own times, and then serves the pending rAF callbacks with timestamp t (a refresh).
 * `immediate` models WebKit's UI-side compositing: a rAF requested while no rendering update has run
 * since the last refresh is served at once (right after the task that asked for it), not at the
 * next refresh. Chromium always waits for the next refresh (the default here). `quantum` rounds the
 * clock and the rAF timestamps down to that many ms, as WebKit does (1 ms).
 */
function fakeDisplay(immediate = false, quantum = 0) {
  let nextId = 1;
  let clock = 0;
  let updatedSinceRefresh = false;
  let rafCalls = 0;
  let timersSet = 0;
  const q = (t: number): number => (quantum ? Math.floor(t / quantum) * quantum : t);
  const pending = new Map<number, (t: number) => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const serve = (t: number): void => {
    if (pending.size === 0) return;
    const cbs = [...pending.values()];
    pending.clear();
    updatedSinceRefresh = true;
    rafCalls += cbs.length;
    cbs.forEach((cb) => cb(q(t)));
  };
  /** Fires the timers due by t, each at its own time. */
  const fire = (t: number): void => {
    for (;;) {
      let first: [number, { at: number; cb: () => void }] | undefined;
      for (const e of timers) if (e[1].at <= t && (!first || e[1].at < first[1].at)) first = e;
      if (!first) break;
      timers.delete(first[0]);
      clock = first[1].at;
      first[1].cb();
      if (immediate && !updatedSinceRefresh) serve(clock);
    }
  };
  return {
    raf: (cb: (t: number) => void) => { const id = nextId++; pending.set(id, cb); return id; },
    caf: (id: number) => { pending.delete(id); },
    setTimer: (cb: () => void, ms: number) => { const id = nextId++; timers.set(id, { at: clock + Math.max(0, ms), cb }); timersSet++; return id; },
    clearTimer: (id: number) => { timers.delete(id); },
    now: () => q(clock),
    tick(t: number) {
      fire(t);
      clock = t;
      updatedSinceRefresh = false;
      serve(t);
    },
    /** The page is busy until t: no refresh is served, and timers due meanwhile fire late, at t. */
    busy(t: number) {
      for (const e of timers.values()) if (e.at < t) e.at = t;
      this.tick(t);
    },
    /** A refresh at t while the page is busy until t + late: its rAFs start (and are stamped) then. */
    lateRefresh(t: number, late: number) {
      fire(t);
      for (const e of timers.values()) if (e.at < t + late) e.at = t + late;
      fire(t + late);
      clock = t + late;
      updatedSinceRefresh = false;
      serve(t + late);
    },
    get pending() { return pending.size; },
    get pendingTimers() { return timers.size; },
    get rafCalls() { return rafCalls; },
    get timersSet() { return timersSet; },
  };
}
type Display = ReturnType<typeof fakeDisplay>;
/** Refreshes at `hz` for `ms`, starting at `from`. */
function ticks(r: Display, hz: number, ms: number, from = 0) {
  for (let i = 0; i <= (hz * ms) / 1000; i++) r.tick(from + (i * 1000) / hz);
}
function setup(maxFps: number, immediate = false, quantum = 0) {
  const r = fakeDisplay(immediate, quantum); const dts: number[] = []; const times: number[] = [];
  const loop = createFrameLoop({
    maxFps, onFrame: (dt, now) => { dts.push(dt); times.push(now); },
    raf: r.raf, caf: r.caf, setTimer: r.setTimer, clearTimer: r.clearTimer, now: r.now,
  });
  return { r, dts, times, loop };
}
const gaps = (times: number[]): number[] => times.slice(1).map((t, i) => t - times[i]);
/** Every gap is `refreshes` refresh periods of a `hz` display, within `tol` ms. */
function expectEven(times: number[], hz: number, refreshes: number, tol = 1) {
  const want = (refreshes * 1000) / hz;
  gaps(times).forEach((g) => expect(Math.abs(g - want), `gap ${g} ms, want ${want}`).toBeLessThanOrEqual(tol));
}
const ENGINES = [
  ['an engine that serves rAF at the next refresh (Chromium)', false],
  ['an engine that serves an idle rAF at once (WebKit)', true],
] as const;

describe('paceDivisor', () => {
  it('is the fewest refreshes per frame that keep the rate at or under the cap', () => {
    const cases: [number, number, number][] = [
      [13.33, 60, 2], [13.33, 30, 3], [16.67, 60, 1], [16.67, 30, 2], [6.94, 60, 3],
      [6.94, 30, 5], [8.33, 60, 2], [20, 60, 1], [20, 30, 2],
    ];
    for (const [ms, fps, n] of cases) expect(paceDivisor(ms, fps), `${ms} ms at ${fps}`).toBe(n);
  });
  it('allows for a small error in the measured period', () => {
    expect(paceDivisor(16.9, 60)).toBe(1);
    expect(paceDivisor(16.4, 60)).toBe(1);
    expect(paceDivisor(13.5, 60)).toBe(2);
  });
});

describe.each(ENGINES)('createFrameLoop in %s', (_, immediate) => {
  it('draws on every second refresh of a 75Hz display at a 60 cap (37.5 fps)', () => {
    const { r, times, loop } = setup(60, immediate); loop.start(); ticks(r, 75, 2000);
    expect(times.length).toBeGreaterThanOrEqual(74); expect(times.length).toBeLessThanOrEqual(76);
    expectEven(times, 75, 2);
  });
  it('draws on every third refresh of a 75Hz display at a 30 cap (25 fps)', () => {
    const { r, times, loop } = setup(30, immediate); loop.start(); ticks(r, 75, 2000);
    expect(times.length).toBeGreaterThanOrEqual(49); expect(times.length).toBeLessThanOrEqual(51);
    expectEven(times, 75, 3);
  });
  it('draws on every third refresh of a 144Hz display at a 60 cap (48 fps)', () => {
    const { r, times, loop } = setup(60, immediate); loop.start(); ticks(r, 144, 2000);
    expect(times.length).toBeGreaterThanOrEqual(95); expect(times.length).toBeLessThanOrEqual(97);
    expectEven(times, 144, 3);
  });
  it('draws on every second refresh of a 60Hz display at a 30 cap', () => {
    const { r, times, loop } = setup(30, immediate); loop.start(); ticks(r, 60, 2000);
    expect(times.length).toBeGreaterThanOrEqual(60); expect(times.length).toBeLessThanOrEqual(61);
    expectEven(times, 60, 2);
  });
  it('keeps one rAF per refresh and no timers when the cap matches the display', () => {
    const { r, dts, loop } = setup(60, immediate); loop.start(); ticks(r, 60, 1000);
    expect(dts.length).toBe(61); expect(r.rafCalls).toBe(61); expect(r.timersSet).toBe(0);
  });
  // Re-measuring the refresh period costs a few rAFs every 10 s; otherwise the page is woken only
  // for the frames it draws.
  it('asks for about one rAF per drawn frame once the refresh period is known', () => {
    for (const [hz, cap] of [[60, 30], [75, 60], [75, 30], [144, 60]]) {
      const { r, times, loop } = setup(cap, immediate); loop.start(); ticks(r, hz, 10000);
      const rafs0 = r.rafCalls; const frames0 = times.length;
      ticks(r, hz, 20000, 10000 + 1000 / hz);
      const rafs = r.rafCalls - rafs0; const frames = times.length - frames0;
      expect(rafs, `${hz} Hz at ${cap}`).toBeGreaterThanOrEqual(frames);
      expect(rafs, `${hz} Hz at ${cap}`).toBeLessThanOrEqual(frames + 12);
    }
  });
  it('stays under the cap before the refresh period is known', () => {
    for (const hz of [60, 75, 120, 144]) for (const cap of [30, 60]) {
      const { r, times, loop } = setup(cap, immediate); loop.start(); ticks(r, hz, 150);
      gaps(times).forEach((g) => expect(g, `${hz} Hz at ${cap}`).toBeGreaterThanOrEqual(1000 / cap - 1));
    }
  });
  it('does not count a stall as a refresh period', () => {
    // While the period is being measured, the page stalls for about 500 ms after every two refreshes.
    const { r, times, loop } = setup(60, immediate); loop.start();
    const p = 1000 / 75;
    for (let i = 0; i < 12; i++) { r.busy(i * 40 * p); r.tick((i * 40 + 1) * p); }
    // Twelve gaps of one refresh, none of them in a row: still measuring, so no frame waited on a timer.
    expect(r.timersSet).toBe(0);
    const from = 12 * 40 * p; const n0 = times.length;
    ticks(r, 75, 1000, from);
    expectEven(times.slice(n0 + 1), 75, 2);
    expect(r.timersSet).toBeGreaterThan(0);
  });
  it('does not catch up after a 500 ms stall', () => {
    const { r, times, loop } = setup(60, immediate); loop.start(); ticks(r, 75, 1000);
    const p = 1000 / 75; const resume = 1000 + 38 * p;
    const n0 = times.length;
    r.busy(resume); // busy for about 500 ms
    ticks(r, 75, 1000, resume);
    const after = times.slice(n0);
    expect(after[0]).toBeCloseTo(resume, 5);
    expectEven(after, 75, 2);
  });
  it('keeps the cap and goes back to even frames when the cap changes', () => {
    const { r, times, loop } = setup(60, immediate); loop.start(); ticks(r, 75, 1000);
    const at = 1000 + 1000 / 75; loop.setMaxFps(30); const n0 = times.length;
    ticks(r, 75, 1000, at);
    expectEven(times.slice(n0), 75, 3);
  });
});

describe('createFrameLoop on a display that changes its refresh rate', () => {
  it('moves to the new divisor within a second (75 to 60 Hz) where rAF waits for the refresh', () => {
    const { r, times, loop } = setup(60); loop.start(); ticks(r, 75, 2000);
    const at = 2000 + 1000 / 60; ticks(r, 60, 2000, at);
    const settled = times.filter((t) => t >= at + 1000);
    expect(settled.length).toBeGreaterThanOrEqual(59);
    expectEven(settled, 60, 1);
    gaps(times).forEach((g) => expect(g).toBeGreaterThanOrEqual(1000 / 60 - 1));
  });
  it('moves to the new divisor at the next re-measure (within 10 s) where an idle rAF is served at once', () => {
    const { r, times, loop } = setup(60, true); loop.start(); ticks(r, 75, 20000);
    const at = 20000 + 1000 / 60; ticks(r, 60, 11000, at);
    const settled = times.filter((t) => t >= at + 10500);
    expect(settled.length).toBeGreaterThanOrEqual(29);
    expectEven(settled, 60, 1);
    gaps(times).forEach((g) => expect(g).toBeGreaterThanOrEqual(1000 / 60 - 1));
  });
});

describe.each(ENGINES)('createFrameLoop after its grid was laid anew, in %s', (_, immediate) => {
  // A check out of phase lays the grid from its rAF. However long the page ran before, the next check
  // still comes within 10 s, so a later change of refresh rate is found as soon as on a fresh page.
  it('follows a rate change within 10.5 s after five minutes and a phase shift', () => {
    const { r, times, loop } = setup(60, immediate, immediate ? 1 : 0); loop.start();
    const p = 1000 / 75; ticks(r, 75, 300000);
    const shift = 300000 + p * 1.5; ticks(r, 75, 30000, shift);
    const at = shift + 30000 + 1000 / 60; ticks(r, 60, 12500, at);
    const settled = times.filter((t) => t >= at + 10500);
    expect(settled.length).toBeGreaterThanOrEqual(110);
    expectEven(settled, 60, 1);
  });
});

// A rate change under OFF_SHARE shows in no single gap; the grid drifts off the refreshes instead.
describe('createFrameLoop on a display whose rate changes a little (75 to 72 Hz)', () => {
  it('re-measures after two checks out of phase where rAF waits for the refresh', () => {
    const { r, times, loop } = setup(60); loop.start();
    ticks(r, 75, 20000);
    const at = 20000 + 1000 / 72; ticks(r, 72, 4000, at);
    const settled = times.filter((t) => t >= at + 2000);
    expect(settled.length).toBeGreaterThanOrEqual(70);
    expectEven(settled, 72, 2);
  });
  // Where an idle rAF is served at once, checks 10 s apart on whole-Hz displays all fall on about the
  // same phase, so they can stay in phase with the old period: frames keep its spacing, not the
  // display's. They still never come closer than the cap allows.
  it('keeps the cap where an idle rAF is served at once', () => {
    const { r, times, loop } = setup(60, true, 1); loop.start();
    ticks(r, 75, 20000);
    const n0 = times.length;
    ticks(r, 72, 60000, 20000 + 1000 / 72);
    gaps(times.slice(n0)).forEach((g) => expect(g).toBeGreaterThanOrEqual(1000 / 60 - 1));
  });
});

describe.each(ENGINES)('createFrameLoop on a display whose refresh phase moves, in %s', (_, immediate) => {
  // Another display with the same rate: the refreshes come half a period later than before. Where an
  // idle rAF is served at once, frames on timers show nothing of it until the next check (10 s).
  it('follows the new phase and goes back to checking the period only now and then', () => {
    const { r, times, loop } = setup(60, immediate); loop.start(); ticks(r, 75, 20000);
    const p = 1000 / 75; const at = 20000 + p * 1.5;
    const rafs0 = r.rafCalls; const frames0 = times.length;
    ticks(r, 75, 30000, at);
    const settled = times.filter((t) => t >= at + (immediate ? 10500 : 1000));
    settled.forEach((t) => expect(Math.abs(t - at - Math.round((t - at) / p) * p)).toBeLessThan(1e-6));
    expectEven(settled, 75, 2);
    expect(r.rafCalls - rafs0).toBeLessThanOrEqual(times.length - frames0 + 20);
  });
});

describe('createFrameLoop with timestamps rounded down to 1 ms (WebKit)', () => {
  it('stays on the refresh phase for a minute: the period is not taken as the rounded 13 or 14 ms', () => {
    const { r, times, loop } = setup(60, true, 1); loop.start(); ticks(r, 75, 60000);
    const p = 1000 / 75;
    for (const t of times) {
      const off = t - Math.round(t / p) * p;
      expect(Math.abs(off), `frame at ${t} is ${off} ms off the refresh`).toBeLessThanOrEqual(2);
    }
    expectEven(times, 75, 2, 2);
    expect(times.length).toBeGreaterThanOrEqual(2240);
  });
  it('does not take a wrong period when stalls break up the first measurement', () => {
    // While the period is being measured the page loads: five refreshes, then busy for about 300 ms.
    const { r, times, loop } = setup(30, true, 1); loop.start();
    const p = 1000 / 75; let i = 0;
    for (let b = 0; b < 6; b++) { for (let j = 0; j < 5; j++) r.tick((i + j) * p); i += 5 + 22; r.busy(i * p); }
    const from = (i + 1) * p; ticks(r, 75, 30000, from);
    const settled = times.filter((t) => t >= from + 2000);
    for (const t of settled) {
      const off = t - Math.round(t / p) * p;
      expect(Math.abs(off), `frame at ${t} is ${off} ms off the refresh`).toBeLessThanOrEqual(2);
    }
    expectEven(settled, 75, 3, 2);
  });
  it('does not let a refresh dropped during the first measurement skew the period', () => {
    const { r, times, loop } = setup(60, true, 1); loop.start();
    const p = 1000 / 75;
    for (let i = 0; i <= 4; i++) r.tick(i * p);
    r.busy(6 * p); // the refresh at 5 is missed: a gap of two refreshes among the first eight
    ticks(r, 75, 10000, 7 * p);
    const settled = times.filter((t) => t >= 1000);
    for (const t of settled) expect(Math.abs(t - Math.round(t / p) * p)).toBeLessThanOrEqual(2);
    expectEven(settled, 75, 2, 2);
  });
  it('keeps the refresh phase when frames come late soon after the first measurement', () => {
    // A late frame starts a check at once, whatever span of refreshes it falls on.
    const p = 1000 / 75;
    for (let at = 10; at < 60; at++) {
      const { r, times, loop } = setup(30, true, 1); loop.start();
      ticks(r, 75, at * p);
      r.busy((at + 4) * p);
      ticks(r, 75, 10000, (at + 5) * p);
      const settled = times.filter((t) => t >= 1000);
      // 2.5 ms: the grid and the frame's own timestamp are each rounded down by up to 1 ms.
      for (const t of settled) expect(Math.abs(t - Math.round(t / p) * p), `late at ${at}: frame at ${t}`).toBeLessThanOrEqual(2.5);
    }
  });
  // WebKit stamps a rAF with the time its rendering update starts: on a busy page that is late.
  it('does not take a wrong period from a refresh served late during the first measurement', () => {
    const { r, times, loop } = setup(30, true, 1); loop.start();
    const p = 1000 / 75;
    for (let i = 0; i <= 8; i++) r.tick(i * p);
    r.lateRefresh(9 * p, 4); // the ninth back-to-back rAF starts 4 ms after its refresh
    ticks(r, 75, 30000, 10 * p);
    const settled = times.filter((t) => t >= 2000);
    for (const t of settled) expect(Math.abs(t - Math.round(t / p) * p), `frame at ${t}`).toBeLessThanOrEqual(2);
    expectEven(settled, 75, 3, 2);
  });
  it('keeps the period when refreshes are often served late', () => {
    // Every seventh refresh is served 4 ms late, checks included.
    const { r, times, loop } = setup(60, true, 1); loop.start();
    const p = 1000 / 75;
    for (let i = 0; i <= 75 * 60; i++) { if (i % 7 === 3) r.lateRefresh(i * p, 4); else r.tick(i * p); }
    // A frame on a busy refresh is late with it; the others stay on the phase.
    const settled = times.filter((t) => t >= 2000);
    for (const t of settled) {
      if (Math.round(t / p) % 7 === 3) continue;
      expect(Math.abs(t - Math.round(t / p) * p), `frame at ${t}`).toBeLessThanOrEqual(2.5);
    }
    const g = gaps(settled);
    // 7 ms: 4 ms late plus the rounding of the frame before; still far from one or three refreshes.
    expect(g.filter((x) => Math.abs(x - 2 * p) > 7).length, 'gaps not two refreshes').toBe(0);
  });
  it('re-measures only now and then while doing so', () => {
    const { r, times, loop } = setup(60, true, 1); loop.start(); ticks(r, 75, 10000);
    const rafs0 = r.rafCalls; const frames0 = times.length;
    ticks(r, 75, 50000, 10000 + 1000 / 75);
    expect(r.rafCalls - rafs0).toBeLessThanOrEqual(times.length - frames0 + 15);
  });
});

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

  // The two below need the refresh period known first: until then the loop asks for a rAF at every
  // refresh to measure it, and a frame never waits on a timer.
  it('stop cancels a frame waiting on its timer', () => {
    const { r, dts, loop } = setup(30); loop.start(); ticks(r, 60, 500);
    expect(r.pendingTimers).toBe(1); const n0 = dts.length; loop.stop();
    expect(r.pendingTimers).toBe(0); expect(r.pending).toBe(0);
    ticks(r, 60, 500, 500 + 1000 / 60); expect(dts.length).toBe(n0);
  });
  it('setMaxFps(60) while a frame waits on its timer draws at the next refresh', () => {
    const { r, times, loop } = setup(30); loop.start(); ticks(r, 60, 500);
    expect(r.pendingTimers).toBe(1); expect(times[times.length - 1]).toBeCloseTo(500, 5);
    loop.setMaxFps(60); r.tick(500 + 1000 / 60);
    expect(times[times.length - 1]).toBeCloseTo(500 + 1000 / 60, 5); expect(r.pendingTimers).toBe(0);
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
