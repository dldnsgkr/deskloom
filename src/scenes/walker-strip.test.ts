import { describe, it, expect } from 'vitest';
import { nextHitRect, planLeg, xAt, sweptRect } from './walker-strip';
import type { HitRect } from '../core/hit-rect';

const r = (x: number, y: number, w: number, h: number): HitRect => ({ x, y, w, h });

describe('nextHitRect', () => {
  it('sends the first rect padded by HIT_PAD', () => expect(nextHitRect(null, r(100, 64, 96, 96))).toEqual(r(88, 52, 120, 120)));
  it('does not resend while the sprite stays inside the padded rect', () => expect(nextHitRect(r(88, 52, 120, 120), r(108, 64, 96, 96))).toBeNull());
  it('resends once the sprite leaves the padded rect', () => expect(nextHitRect(r(88, 52, 120, 120), r(113, 64, 96, 96))).toEqual(r(101, 52, 120, 120)));
});

// A 1000 px strip leaves 904 px for the 96 px sprite's left edge.
describe('planLeg', () => {
  it('walks right to the far edge at the given speed', () =>
    expect(planLeg(100, 1, 1000, 40)).toEqual({ fromX: 100, toX: 904, dir: 1, ms: 20100 }));
  it('walks left to 0', () => expect(planLeg(500, -1, 1000, 40)).toEqual({ fromX: 500, toX: 0, dir: -1, ms: 12500 }));
  it('turns first when it already stands on the edge it heads for', () => {
    expect(planLeg(904, 1, 1000, 40)).toEqual({ fromX: 904, toX: 0, dir: -1, ms: 22600 });
    expect(planLeg(0, -1, 1000, 40)).toEqual({ fromX: 0, toX: 904, dir: 1, ms: 22600 });
  });
  it('starts from the strip edge when the strip got narrower than the position', () =>
    expect(planLeg(1500, 1, 1000, 40)).toEqual({ fromX: 904, toX: 0, dir: -1, ms: 22600 }));
  it('stays at 0 on a strip narrower than the sprite', () => expect(planLeg(50, 1, 80, 40)).toEqual({ fromX: 0, toX: 0, dir: 1, ms: 0 }));
});

const right = (): ReturnType<typeof planLeg> => planLeg(100, 1, 1000, 40);

describe('xAt', () => {
  it('moves at the leg speed', () => {
    expect(xAt(right(), 5000)).toBe(300);
    expect(xAt(planLeg(500, -1, 1000, 40), 2500)).toBe(400);
  });
  it('never passes either end of the leg', () => {
    expect(xAt(right(), 60_000)).toBe(904);
    expect(xAt(right(), -50)).toBe(100);
  });
  it('stays at 0 on a strip narrower than the sprite', () => expect(xAt(planLeg(50, 1, 80, 40), 3000)).toBe(0));
});

describe('sweptRect', () => {
  it('covers the grounded sprite now and where it will be aheadMs later', () => {
    expect(sweptRect(right(), 5000, 250, 64)).toEqual(r(300, 64, 106, 96));
    expect(sweptRect(planLeg(500, -1, 1000, 40), 2500, 250, 64)).toEqual(r(390, 64, 106, 96));
  });
  it('stops at the end of the leg', () => expect(sweptRect(right(), 20_000, 250, 64)).toEqual(r(900, 64, 100, 96)));
  it('is the sprite alone with no look-ahead', () => expect(sweptRect(right(), 5000, 0, 64)).toEqual(r(300, 64, 96, 96)));
});
