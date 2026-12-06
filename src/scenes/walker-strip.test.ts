import { describe, it, expect } from 'vitest';
import { nextHitRect } from './walker-strip';
import type { HitRect } from '../core/hit-rect';

const r = (x: number, y: number, w: number, h: number): HitRect => ({ x, y, w, h });

describe('nextHitRect', () => {
  it('sends the first rect padded by HIT_PAD', () => expect(nextHitRect(null, r(100, 64, 96, 96))).toEqual(r(88, 52, 120, 120)));
  it('does not resend while the sprite stays inside the padded rect', () => expect(nextHitRect(r(88, 52, 120, 120), r(108, 64, 96, 96))).toBeNull());
  it('resends once the sprite leaves the padded rect', () => expect(nextHitRect(r(88, 52, 120, 120), r(113, 64, 96, 96))).toEqual(r(101, 52, 120, 120)));
});
