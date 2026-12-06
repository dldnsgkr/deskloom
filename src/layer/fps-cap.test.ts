import { describe, it, expect } from 'vitest';
import { createFpsCap } from './fps-cap';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('createFpsCap', () => {
  it('starts at the value from the hash and takes the answer', async () => {
    const c = createFpsCap(60, async () => 30);
    expect(c.fps).toBe(60);
    await tick();
    expect(c.fps).toBe(30);
  });
  it('an event that arrives before the answer wins over a stale answer', async () => {
    let res!: (v: number) => void;
    const c = createFpsCap(60, () => new Promise<number>((r) => (res = r)));
    c.apply(0);
    res(60);
    await tick();
    expect(c.fps).toBe(0);
  });
  it('a failed ask keeps the hash value', async () => {
    const c = createFpsCap(30, async () => { throw new Error('x'); });
    await tick();
    expect(c.fps).toBe(30);
  });
  it('notifies only on change', () => {
    const c = createFpsCap(60, () => new Promise<number>(() => {}));
    const seen: number[] = [];
    c.onChange((v) => seen.push(v));
    c.apply(60);
    c.apply(0);
    c.apply(0);
    c.apply(30);
    expect(seen).toEqual([0, 30]);
  });
});
