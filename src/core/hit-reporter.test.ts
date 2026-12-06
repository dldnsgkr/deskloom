import { describe, it, expect, vi } from 'vitest';
import { createHitReporter } from './hit-reporter';
import type { HitRect } from './hit-rect';

const r = (x: number, y: number, w: number, h: number): HitRect => ({ x, y, w, h });
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function setup(origin = { x: 100, y: 50 }, dpr = 2) {
  const state = { origin, dpr };
  const sends: HitRect[][] = [];
  const control = { fail: false, hold: null as null | (() => void) };
  const reporter = createHitReporter({
    send: (rects) => {
      sends.push(rects);
      if (control.fail) return Promise.reject(new Error('boom'));
      if (control.hold) return new Promise<void>((res) => { control.hold = res; });
      return Promise.resolve();
    },
    readOrigin: async () => ({ ...state.origin }),
    dpr: () => state.dpr,
  });
  return { state, sends, control, reporter };
}

describe('createHitReporter', () => {
  it('sends CSS rects as physical screen px with origin and dpr', async () => {
    const { sends, reporter } = setup();
    await reporter.refreshOrigin();
    reporter.set([r(10, 20, 30.4, 40)]);
    expect(sends).toEqual([[r(120, 90, 61, 80)]]);
  });

  it('waits for the origin, then sends the stored rects', async () => {
    const { sends, reporter } = setup();
    reporter.set([r(1, 1, 2, 2)]);
    expect(sends).toEqual([]);
    await reporter.refreshOrigin();
    expect(sends).toHaveLength(1);
  });

  it('does not resend identical rects or an unmoved origin', async () => {
    const { sends, reporter } = setup();
    await reporter.refreshOrigin();
    reporter.set([r(10, 20, 30, 40)]);
    reporter.set([r(10, 20, 30, 40)]);
    await reporter.refreshOrigin();
    await flush();
    expect(sends).toHaveLength(1);
  });

  it('does not retry a failed send until the rects change', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sends, control, reporter } = setup();
    await reporter.refreshOrigin();
    control.fail = true;
    reporter.set([r(10, 20, 30, 40)]);
    await flush();
    reporter.set([r(10, 20, 30, 40)]);
    await flush();
    expect(sends).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    reporter.set([r(15, 20, 30, 40)]);
    expect(sends).toHaveLength(2);
    warn.mockRestore();
  });

  it('resends with the new origin when it moves during a send', async () => {
    const { state, sends, control, reporter } = setup();
    await reporter.refreshOrigin();
    control.hold = () => {};
    reporter.set([r(10, 20, 30, 40)]);
    state.origin = { x: 500, y: 50 };
    await reporter.refreshOrigin();
    expect(sends).toHaveLength(1);
    control.hold!();
    control.hold = null;
    await flush();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual([r(520, 90, 60, 80)]);
  });

  it('resends after a dpr change', async () => {
    const { state, sends, reporter } = setup();
    await reporter.refreshOrigin();
    reporter.set([r(10, 20, 30, 40)]);
    await flush();
    state.dpr = 1;
    reporter.dprChanged();
    await flush();
    expect(sends[1]).toEqual([r(110, 70, 30, 40)]);
  });

  it('sends [] on dispose and nothing afterwards', async () => {
    const { sends, reporter } = setup();
    await reporter.refreshOrigin();
    reporter.set([r(10, 20, 30, 40)]);
    reporter.dispose();
    reporter.set([r(0, 0, 5, 5)]);
    reporter.dprChanged();
    await reporter.refreshOrigin();
    reporter.dispose();
    expect(sends).toEqual([[r(120, 90, 60, 80)], []]);
  });
});
