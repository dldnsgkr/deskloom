export interface FrameLoopOptions {
  maxFps: number; // 60 on AC power, 30 on battery
  onFrame: (dtMs: number, nowMs: number) => void;
  raf?: (cb: (now: number) => void) => number;
  caf?: (id: number) => void;
  setTimer?: (cb: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
  now?: () => number; // the clock rAF timestamps use
}
export interface FrameLoop {
  start(): void;
  stop(): void;
  setMaxFps(fps: number): void;
  readonly running: boolean;
}

export const MAX_FRAME_DT_MS = 100;
/** While the refresh period is unknown, frames follow the cap alone and may come this share of the
 *  cap's interval early (refresh timestamps jitter): too little to draw on two refreshes in a row of a
 *  display faster than the cap. */
const EARLY_SHARE = 0.05;
/** Slack for a measured refresh period that is a little off (a 16.4 ms period still draws every
 *  refresh at a 60 cap). */
const PACE_EPSILON = 0.02;
/** A frame waiting on a timer asks for its rAF this long before it is due (at most 0.3 of a refresh),
 *  ahead of the refresh it is due at, for engines that serve a rAF only at the next refresh. */
const TIMER_LEAD_MS = 3;
/** A rAF served this soon after a timer asked for it, while its frame is still ahead, was served at
 *  once rather than at a refresh. */
const SERVED_AT_ONCE_MS = 1;
/** Gaps in a row between back-to-back rAFs taken before the refresh period is known. */
const MEASURE_SAMPLES = 8;
/** A longer gap is a stall (a busy page, a hidden window), not a refresh. */
const MAX_SAMPLE_MS = 50;
/** A gap off the period by more than this share is off; this many off gaps in a row mean the refresh
 *  rate changed (the window went to another display). */
const OFF_SHARE = 0.15;
const OFF_IN_A_ROW = 3;
/** A rAF timestamp further than this share of a period from the refresh grid is out of phase. */
const PHASE_SHARE = 0.4;
/** Back-to-back rAFs asked for to check the refresh period while frames wait on timers: enough for
 *  OFF_IN_A_ROW gaps. Checked when the span of refreshes the period was taken over could double, and
 *  at least this often. */
const CHECK_RAFS = OFF_IN_A_ROW + 1;
const CHECK_EVERY_MS = 10_000;

/** How many display refreshes go by per frame: the fewest that keep the frame rate at or under
 *  maxFps. A refresh rate the cap does not divide (75 Hz at 60) gets a lower, even rate (37.5). */
export function paceDivisor(refreshMs: number, maxFps: number): number {
  return Math.max(1, Math.ceil(1000 / maxFps / refreshMs - PACE_EPSILON));
}

/**
 * Calls onFrame at most maxFps times a second, on rAF, on every n-th display refresh, where n is
 * paceDivisor of the measured refresh period: frames stay evenly spaced on a display whose rate the
 * cap does not divide. A late frame moves the grid instead of being caught up with a burst.
 *
 * The refresh period comes from back-to-back rAFs (one asked for from the callback of the one before;
 * in WebKit only those are served at a refresh). WebKit rounds timestamps to 1 ms, so a single gap of a
 * 13.33 ms refresh reads 13 or 14: the period is the time over a span of refreshes, not one gap. It
 * starts from eight gaps in a row, each counted in refreshes by rounding against their median, and is
 * then taken over spans that at most double, so the refreshes in the span are never miscounted. Frames
 * fall on a grid laid from a refresh timestamp, so they stay on the refresh phase.
 *
 * When the next frame is more than a refresh away the loop does not ask for a rAF at every refresh
 * only to skip it: each skipped rAF still makes the engine run a rendering update (in WebKit also a
 * layer tree commit to the UI process). It waits on a timer and asks for one rAF. Chromium serves it at
 * the next refresh, so the timer goes off a little early; WebKit serves a rAF asked for while idle at
 * once, so once that is seen the timer goes off when the frame is due. Back-to-back rAFs are then
 * asked for only to check the period: when its span of refreshes could double, at least every 10 s,
 * after a restart, and when a frame comes late. In WebKit frames on timers show nothing of a changed
 * refresh rate or phase, so there the change is found at the next check.
 */
export function createFrameLoop(opts: FrameLoopOptions): FrameLoop {
  const raf = opts.raf ?? ((cb) => requestAnimationFrame(cb));
  const caf = opts.caf ?? ((id) => cancelAnimationFrame(id));
  const setTimer = opts.setTimer ?? ((cb, ms) => window.setTimeout(cb, ms));
  const clearTimer = opts.clearTimer ?? ((id) => window.clearTimeout(id));
  const clock = opts.now ?? (() => performance.now());
  let maxFps = opts.maxFps;
  let running = false;
  let handle = 0; // pending rAF
  let timer = 0; // pending timer, 0 when none
  let gen = 0; // bumped on every start/stop so a restart inside onFrame is noticed
  let last: number | null = null; // time of the last drawn frame
  let due = 0; // when the next frame is due (once the period is known)
  // The pending rAF: asked for from a rAF callback (back to back), or by a timer at askedAt.
  let backToBack = false;
  let byTimer = false;
  let askedAt = 0;
  let servedAtOnce = false; // the engine serves a rAF asked for while idle at once (WebKit)
  // Refresh period.
  let period = 0; // ms; 0 while unknown
  let ref = 0; // a refresh-aligned rAF time the frame grid is laid from
  let span = 0; // refreshes between ref and the timestamp `period` was last taken from
  let n = 1; // refreshes per frame
  let prevAligned = -1; // time of the previous rAF if it was served at a refresh, else -1
  const samples = new Float64Array(MEASURE_SAMPLES);
  let sampleCount = 0;
  let offInARow = 0;
  let checkLeft = 0; // back-to-back rAFs still wanted to check the period
  let nextCheck = 0; // when the next check is due

  const interval = (): number => 1000 / maxFps;
  const onGrid = (t: number): number => ref + Math.round((t - ref) / period) * period;
  const planCheck = (): void => {
    nextCheck = ref + Math.min(2 * span, span + CHECK_EVERY_MS / period) * period;
  };
  const setPeriod = (p: number, from: number, refreshes: number): void => {
    period = p; ref = from; span = refreshes;
    n = paceDivisor(period, maxFps);
    planCheck();
  };

  const medianOfSamples = (): number => {
    // Insertion sort in place: runs once per measurement and allocates nothing.
    for (let i = 1; i < MEASURE_SAMPLES; i++) {
      const v = samples[i];
      let j = i - 1;
      while (j >= 0 && samples[j] > v) { samples[j + 1] = samples[j]; j--; }
      samples[j + 1] = v;
    }
    return (samples[MEASURE_SAMPLES / 2 - 1] + samples[MEASURE_SAMPLES / 2]) / 2;
  };

  const remeasure = (): void => {
    period = 0; span = 0; sampleCount = 0; offInARow = 0;
  };

  /** A rAF asked for back to back was served at `now`, a refresh. */
  const observe = (now: number): void => {
    const gap = prevAligned >= 0 ? now - prevAligned : -1;
    prevAligned = now;
    const valid = gap >= 0 && gap <= MAX_SAMPLE_MS;
    if (period === 0 && !valid) { sampleCount = 0; return; } // a stall: the gaps in a row start again
    if (valid) {
      if (period === 0) {
        samples[sampleCount++] = gap;
        if (sampleCount < MEASURE_SAMPLES) return;
        // The gaps cover the time since the first of them. Each, rounded against the median, is a
        // whole number of refreshes (a dropped frame two; a late one and the early one after it add up).
        const rough = medianOfSamples();
        let total = 0;
        let refreshes = 0;
        for (let i = 0; i < MEASURE_SAMPLES; i++) { total += samples[i]; refreshes += Math.round(samples[i] / rough); }
        sampleCount = 0;
        setPeriod(refreshes > 0 ? total / refreshes : rough, now, Math.max(refreshes, 1));
        if (last !== null) due = onGrid(last) + n * period;
        return;
      } else {
        offInARow = Math.abs(gap / period - 1) > OFF_SHARE ? offInARow + 1 : 0;
        if (offInARow >= OFF_IN_A_ROW) remeasure();
      }
    }
    if (period === 0) return;
    const k = Math.round((now - ref) / period);
    const inPhase = Math.abs(now - ref - k * period) <= PHASE_SHARE * period;
    if (inPhase && k > span && k <= 2 * span + CHECK_RAFS) {
      // A longer span refines the period. Only up to double the last one: with the period off by at
      // most a ms over `span` refreshes, rounding still counts the refreshes right.
      setPeriod((now - ref) / k, ref, k);
    } else if (!inPhase || k > 2 * span + CHECK_RAFS) {
      // Out of phase, or too far to count the refreshes: lay the grid from here, check again in reach.
      ref = now;
      planCheck();
    }
  };

  const draw = (now: number): void => {
    const dt = last === null ? 0 : Math.min(now - last, MAX_FRAME_DT_MS);
    last = now;
    if (period > 0) {
      due = onGrid(now) + n * period;
      // The check refines the period or lays the grid anew; either plans the next one.
      if (checkLeft === 0 && now >= nextCheck) checkLeft = CHECK_RAFS;
    }
    opts.onFrame(dt, now);
  };

  const requestFrame = (fromCallback: boolean, fromTimer: boolean): void => {
    backToBack = fromCallback;
    byTimer = fromTimer;
    handle = raf(tick);
  };

  const onTimer = (): void => {
    timer = 0;
    if (!running) return;
    askedAt = clock();
    requestFrame(false, true);
  };

  const schedule = (fromCallback: boolean): void => {
    if (period > 0 && checkLeft === 0 && last !== null) {
      const lead = servedAtOnce ? 0 : Math.min(TIMER_LEAD_MS, 0.3 * period);
      const wait = due - lead - clock();
      if (wait > period) { timer = setTimer(onTimer, wait); return; }
    }
    requestFrame(fromCallback, false);
  };

  function tick(now: number): void {
    if (!running) return;
    const myGen = gen;
    const wasTimer = byTimer;
    try {
      if (backToBack) {
        if (checkLeft > 0) checkLeft--;
        observe(now);
      } else {
        prevAligned = -1; // served at once in WebKit: not a refresh
      }
      if (last === null) {
        draw(now);
      } else if (period > 0) {
        if (wasTimer && !servedAtOnce && now - askedAt <= SERVED_AT_ONCE_MS && now < due - SERVED_AT_ONCE_MS) {
          // Served at once, ahead of its refresh: from now on the timer goes off when the frame is due,
          // and this frame is drawn at the next refresh.
          servedAtOnce = true;
        } else if (now >= due - period / 2) {
          if (wasTimer && now > due + PHASE_SHARE * period) {
            // Late: the rAF waited for a refresh after all, or the refresh rate changed. Check it.
            if (now - askedAt > period / 2) servedAtOnce = false;
            checkLeft = CHECK_RAFS;
          }
          draw(now);
        }
      } else if (now - last >= interval() * (1 - EARLY_SHARE)) {
        draw(now);
      }
    } finally {
      // Keep the loop alive even if onFrame throws (the error still propagates).
      // Skip if onFrame stopped or restarted the loop: that already handled scheduling.
      if (running && myGen === gen) schedule(true);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      gen++;
      last = null;
      prevAligned = -1;
      if (period === 0) sampleCount = 0;
      else checkLeft = CHECK_RAFS; // the window may have moved to another display while stopped
      schedule(false);
    },
    stop() {
      if (!running) return;
      running = false;
      gen++;
      caf(handle);
      if (timer) { clearTimer(timer); timer = 0; }
      checkLeft = 0;
    },
    setMaxFps(fps: number) {
      if (fps === maxFps) return;
      maxFps = fps;
      if (period > 0) {
        n = paceDivisor(period, maxFps);
        if (last !== null) due = onGrid(last) + n * period;
      }
      // A frame waiting on a timer set for the old rate is due at another time now.
      if (timer) { clearTimer(timer); timer = 0; schedule(false); }
    },
    get running() { return running; },
  };
}
