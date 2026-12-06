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
/** How early a frame may come and still be drawn: refresh timestamps jitter by a few ms. */
export const FRAME_TOLERANCE_MS = 4;
/** The longest display refresh period planned for (60 Hz). A frame due later than one such period
 *  after now cannot be drawn at the next refresh, so it waits on a timer instead. */
const REFRESH_MS = 1000 / 60;
/** A frame waiting on a timer asks for its rAF this long before it is due: inside the tolerance, so a
 *  timer or a coarse clock running a little early still draws, and ahead of the refresh the frame is
 *  due at, for engines that serve a rAF only at the next refresh. */
const TIMER_LEAD_MS = 3;

/**
 * Calls onFrame at most maxFps times a second, on rAF. Frames are due on a fixed grid of 1000/maxFps
 * ms, so a refresh rate that does not divide the cap still averages it; a frame late by more than the
 * tolerance moves the grid instead of being caught up with a burst.
 *
 * When the next frame is due more than a refresh away (a 30 fps cap on a 60 Hz display), the loop does
 * not ask for a rAF at every refresh only to skip it: each skipped rAF still makes the engine run a
 * rendering update (in WebKit also a layer tree commit to the UI process). It waits on a timer until
 * just before the frame is due and asks for one rAF then. Chromium serves that rAF at the next refresh;
 * WebKit serves a rAF asked for after an idle refresh at once, so there the timer paces the frames.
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
  let last: number | null = null; // time of the last drawn frame
  let due = 0; // when the next frame is due (once a frame was drawn)
  let gen = 0; // bumped on every start/stop so stale chains die

  const interval = (): number => 1000 / maxFps;

  const requestFrame = (): void => {
    const myGen = gen;
    handle = raf((now) => tick(now, myGen));
  };

  const schedule = (): void => {
    const wait = last === null ? 0 : due - TIMER_LEAD_MS - clock();
    if (wait <= REFRESH_MS) { requestFrame(); return; }
    const myGen = gen;
    timer = setTimer(() => {
      timer = 0;
      if (running && myGen === gen) requestFrame();
    }, wait);
  };

  const tick = (now: number, myGen: number): void => {
    if (!running || myGen !== gen) return;
    try {
      if (last === null) {
        last = now;
        due = now + interval();
        opts.onFrame(0, now);
      } else if (now >= due - FRAME_TOLERANCE_MS) {
        const dt = Math.min(now - last, MAX_FRAME_DT_MS);
        last = now;
        due = Math.max(due + interval(), now + interval() - FRAME_TOLERANCE_MS);
        opts.onFrame(dt, now);
      }
    } finally {
      // Keep the loop alive even if onFrame throws (the error still propagates).
      // Skip if onFrame stopped or restarted the loop: that already handled scheduling.
      if (running && myGen === gen) schedule();
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      gen++;
      last = null;
      schedule();
    },
    stop() {
      if (!running) return;
      running = false;
      gen++;
      caf(handle);
      if (timer) { clearTimer(timer); timer = 0; }
    },
    setMaxFps(fps: number) {
      if (fps === maxFps) return;
      maxFps = fps;
      if (last !== null) due = last + interval();
      // A frame waiting on a timer set for the old rate is due at another time now.
      if (timer) { clearTimer(timer); timer = 0; schedule(); }
    },
    get running() { return running; },
  };
}
