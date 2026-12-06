import { describe, it, expect } from 'vitest';
import { createVisibilityGate, type Vis } from './visibility';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const hidden: Vis = { visible: false, reason: 'occluded' };
const shown: Vis = { visible: true, reason: 'visible' };

describe('createVisibilityGate', () => {
  it('asks once at start and applies the answer', async () => {
    let asked = 0;
    const g = createVisibilityGate(async () => { asked++; return hidden; });
    expect(g.visible).toBe(true);
    await tick();
    expect(g.visible).toBe(false);
    expect(asked).toBe(1);
  });
  it('a layer that opens after the announce window still starts hidden', async () => {
    const seen: boolean[] = [];
    const g = createVisibilityGate(async () => hidden);
    g.onChange((v) => seen.push(v));
    await tick();
    expect(seen).toEqual([false]);
  });
  it('an event that arrives before the answer wins over a stale answer', async () => {
    let res!: (v: Vis) => void;
    const g = createVisibilityGate(() => new Promise<Vis>((r) => (res = r)));
    g.apply(hidden);
    res(shown);
    await tick();
    expect(g.visible).toBe(false);
  });
  it('a failed ask leaves it visible', async () => {
    const g = createVisibilityGate(async () => { throw new Error('x'); });
    await tick();
    expect(g.visible).toBe(true);
  });
  it('notifies only on change', () => {
    const g = createVisibilityGate(() => new Promise<Vis>(() => {}));
    const seen: boolean[] = [];
    g.onChange((v) => seen.push(v));
    g.apply(shown);
    g.apply(hidden);
    g.apply(hidden);
    g.apply(shown);
    g.apply(shown);
    expect(seen).toEqual([false, true]);
  });
});
