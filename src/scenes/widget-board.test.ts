import { describe, it, expect } from 'vitest';
import { rectsChanged } from '../core/hit-rect';
import type { HitRect } from '../core/hit-rect';

// widget-board.ts re-exports rectsChanged; it lives in core so tests need no DOM.
const r = (x: number, y: number, w: number, h: number): HitRect => ({ x, y, w, h });

describe('rectsChanged', () => {
  it('treats identical lists as unchanged', () => expect(rectsChanged([r(0, 0, 10, 10), r(20, 0, 10, 10)], [r(0, 0, 10, 10), r(20, 0, 10, 10)])).toBe(false));
  it('sees a different count', () => expect(rectsChanged([r(0, 0, 10, 10)], [])).toBe(true));
  it('ignores a 0.4px difference', () => expect(rectsChanged([r(0, 0, 10, 10)], [r(0.4, 0, 10, 10.4)])).toBe(false));
  it('sees a 2px difference', () => expect(rectsChanged([r(0, 0, 10, 10)], [r(0, 2, 10, 10)])).toBe(true));
});
