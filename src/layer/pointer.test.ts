import { describe, it, expect } from 'vitest';
import { onWindow } from './pointer';

describe('onWindow', () => {
  it('takes points on the window, half-open on the right and bottom', () => {
    expect(onWindow({ x: 0, y: 0 }, 1920, 1080)).toBe(true);
    expect(onWindow({ x: 1919.5, y: 1079.5 }, 1920, 1080)).toBe(true);
    expect(onWindow({ x: 1920, y: 10 }, 1920, 1080)).toBe(false);
    expect(onWindow({ x: 10, y: 1080 }, 1920, 1080)).toBe(false);
  });
  it('drops points on another screen', () => {
    // The primary background at the origin; the pointer on the screen to its left.
    expect(onWindow({ x: -300, y: 500 }, 2560, 1080)).toBe(false);
    expect(onWindow({ x: 500, y: -1 }, 2560, 1080)).toBe(false);
  });
});
