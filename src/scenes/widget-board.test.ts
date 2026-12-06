import { describe, it, expect, vi } from 'vitest';
import type { HitRect } from '../core/hit-rect';

// The widget modules read `window` when imported; the node test environment has none.
vi.hoisted(() => { (globalThis as { window?: unknown }).window = { devicePixelRatio: 1 }; });
const { rectsChanged } = await import('./widget-board');
const r = (x: number, y: number, w: number, h: number): HitRect => ({ x, y, w, h });

describe('rectsChanged', () => {
  it('treats identical lists as unchanged', () => expect(rectsChanged([r(0, 0, 10, 10), r(20, 0, 10, 10)], [r(0, 0, 10, 10), r(20, 0, 10, 10)])).toBe(false));
  it('sees a different count', () => expect(rectsChanged([r(0, 0, 10, 10)], [])).toBe(true));
  it('ignores a 0.4px difference', () => expect(rectsChanged([r(0, 0, 10, 10)], [r(0.4, 0, 10, 10.4)])).toBe(false));
  it('sees a 2px difference', () => expect(rectsChanged([r(0, 0, 10, 10)], [r(0, 2, 10, 10)])).toBe(true));
});
