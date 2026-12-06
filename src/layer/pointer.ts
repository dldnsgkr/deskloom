// Which `desktop-pointer` readings a layer page hands to its scene.

/** Whether a point in window CSS px lies on the window (half-open on the right and bottom). Every
 *  background page gets the pointer on every screen; it reacts only on its own, so a point on another
 *  screen does not wipe its pane (or spawn drops there) off the visible area. */
export const onWindow = (local: { x: number; y: number }, width: number, height: number): boolean =>
  local.x >= 0 && local.y >= 0 && local.x < width && local.y < height;
