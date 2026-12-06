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
/** Gaps in a row between back-to-back rAFs that set the first period: their time over their count of
 *  refreshes. A late rAF inside makes one gap long and the next short, which cancels out; the first and
 *  the last gap must be within END_TOLERANCE_MS of the median (WebKit's 1 ms rounding: 13 and 14 for
 *  13.33), so neither end of the span is late. */
const MEASURE_SAMPLES = 16;
const END_TOLERANCE_MS = 1;
/** A longer gap is a stall (a busy page, a hidden window), not a refresh. */
const MAX_SAMPLE_MS = 50;
/** A gap off the period by more than this share is off; this many off gaps in a row mean the refresh
 *  rate changed (the window went to another display). */
const OFF_SHARE = 0.15;
const OFF_IN_A_ROW = 3;
/** A rAF timestamp further than this share of a period from the refresh grid is out of phase. Checks
 *  out of phase this many times in a row mean the rate changed by less than OFF_SHARE. */
const PHASE_SHARE = 0.4;
const OUT_OF_PHASE_IN_A_ROW = 2;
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
 * 13.33 ms refresh reads 13 or 14, and stamps a rAF with the time its rendering update starts, late on
 * a busy page. So the period is the time over a span of refreshes, not one gap: first over sixteen gaps
 * in a row, counted in refreshes against their median, then over spans that at most double, so the
 * refreshes in a span are never miscounted, each taken from the least late of the rAFs of a check. Frames fall on a grid laid from
 * such a timestamp, so they stay on the refresh phase.
 *
 * When the next frame is more than a refresh away the loop does not ask for a rAF at every refresh
 * only to skip it: each skipped rAF still makes the engine run a rendering update (in WebKit also a
 * layer tree commit to the UI process). It waits on a timer and asks for one rAF. Chromium serves it at
 * the next refresh, so the timer goes off a little early; WebKit serves a rAF asked for while idle at
 * once, so once that is seen the timer goes off when the frame is due. Back-to-back rAFs are then
 * asked for only to check the period: when its span of refreshes could double, at least every 10 s
 * (also after a check out of phase lays the grid anew), after a restart, and when a frame comes late.
 * In WebKit frames on timers show nothing of a changed refresh rate or phase, so there the change is
 * found at the next check. Two checks in a row out of phase mean the rate changed by less than
 * OFF_SHARE, and the period is measured again; where frames on timers are served at once, checks 10 s
 * apart can all fall on the same phase and miss such a change.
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
  let span = 0; // refreshes the period was last taken over; the next check counts up to double
  let outOfPhase = 0; // checks out of phase in a row
  let n = 1; // refreshes per frame
  let prevAligned = -1; // time of the previous rAF if it was served at a refresh, else -1
  const samples = new Float64Array(MEASURE_SAMPLES); // the last gaps in a row, a ring
  const sorted = new Float64Array(MEASURE_SAMPLES);
  let sampleCount = 0;
  let offInARow = 0;
  let checkLeft = 0; // back-to-back rAFs still wanted to check the period
  let nextCheck = 0; // when the next check is due
  let bestLate = Infinity; // the least late rAF of the check under way: how late, when, which refresh
  let bestAt = 0;
  let bestK = 0;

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

  const remeasure = (): void => {
    period = 0; span = 0; sampleCount = 0; offInARow = 0; outOfPhase = 0; bestLate = Infinity;
  };

  /** The period from the gaps in the ring, MEASURE_SAMPLES in a row, unless an end of them is off. */
  const measured = (now: number): boolean => {
    // Insertion sort into a scratch array: runs once a refresh while measuring, allocates nothing.
    for (let i = 0; i < MEASURE_SAMPLES; i++) {
      const v = samples[i];
      let j = i - 1;
      while (j >= 0 && sorted[j] > v) { sorted[j + 1] = sorted[j]; j--; }
      sorted[j + 1] = v;
    }
    const median = (sorted[MEASURE_SAMPLES / 2 - 1] + sorted[MEASURE_SAMPLES / 2]) / 2;
    const newest = samples[(sampleCount - 1) % MEASURE_SAMPLES];
    const oldest = samples[sampleCount % MEASURE_SAMPLES];
    if (Math.abs(newest - median) > END_TOLERANCE_MS || Math.abs(oldest - median) > END_TOLERANCE_MS) return false;
    let total = 0, refreshes = 0;
    for (let i = 0; i < MEASURE_SAMPLES; i++) { total += samples[i]; refreshes += Math.round(samples[i] / median); }
    if (refreshes < MEASURE_SAMPLES) return false;
    setPeriod(total / refreshes, now, refreshes);
    return true;
  };

  /** The check under way is over: act on its least late rAF. */
  const concludeCheck = (): void => {
    const late = bestLate, at = bestAt, k = bestK;
    bestLate = Infinity;
    if (period === 0 || late === Infinity) return;
    const inPhase = Math.abs(late) <= PHASE_SHARE * period;
    outOfPhase = inPhase ? 0 : outOfPhase + 1;
    if (outOfPhase >= OUT_OF_PHASE_IN_A_ROW) { remeasure(); return; }
    if (inPhase && k > span && k <= 2 * span + CHECK_RAFS) {
      // A longer span refines the period. Only up to double the last one: with the period off by at
      // most a ms or two over `span` refreshes, rounding still counts the refreshes right.
      setPeriod((at - ref) / k, ref, k);
    } else if (!inPhase || k > 2 * span + CHECK_RAFS) {
      // Out of phase, or too far to count the refreshes: lay the grid from here. The next check counts
      // from here too, so it must not be more than CHECK_EVERY_MS away however long the span had grown.
      ref = at;
      span = Math.min(span, Math.floor(CHECK_EVERY_MS / 2 / period));
      planCheck();
    }
  };

  /** A rAF asked for back to back was served at `now`, at (or, on a busy page, after) a refresh. */
  const observe = (now: number, inCheck: boolean): void => {
    const gap = prevAligned >= 0 ? now - prevAligned : -1;
    prevAligned = now;
    const valid = gap >= 0 && gap <= MAX_SAMPLE_MS;
    if (period === 0) {
      if (!valid) { sampleCount = 0; return; } // a stall: the gaps in a row start again
      samples[sampleCount++ % MEASURE_SAMPLES] = gap;
      if (sampleCount >= MEASURE_SAMPLES && measured(now)) {
        sampleCount = 0;
        if (last !== null) due = onGrid(last) + n * period;
      }
      return;
    }
    if (valid) {
      offInARow = Math.abs(gap / period - 1) > OFF_SHARE ? offInARow + 1 : 0;
      if (offInARow >= OFF_IN_A_ROW) { remeasure(); return; }
    }
    if (!inCheck) return;
    const k = Math.round((now - ref) / period);
    const late = now - ref - k * period;
    if (late < bestLate) { bestLate = late; bestAt = now; bestK = k; }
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
        const inCheck = checkLeft > 0;
        if (inCheck) checkLeft--;
        observe(now, inCheck);
        if (inCheck && checkLeft === 0) concludeCheck();
      } else {
        prevAligned = -1; // served at once in WebKit: not a refresh
        offInARow = 0; // off gaps count only in a row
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
      bestLate = Infinity;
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
      bestLate = Infinity;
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
