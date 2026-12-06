/** What the backend says about a layer: the `visibility` event payload minus the label. */
export type Vis = { visible: boolean; reason: string };

/**
 * Tracks whether a layer page may draw. `ask` fetches the current state once, at creation (an event
 * sent before the page listened is lost); an event applied before that answer arrives is newer and wins.
 * A failed ask leaves the layer visible.
 */
export function createVisibilityGate(ask: () => Promise<Vis>): {
  apply(v: Vis): void;
  readonly visible: boolean;
  onChange(f: (visible: boolean) => void): void;
} {
  let visible = true;
  let heard = false; // an event has been applied, so the answer is stale
  const listeners: Array<(visible: boolean) => void> = [];
  const set = (v: boolean): void => {
    if (v === visible) return;
    visible = v;
    for (const f of listeners) f(v);
  };
  ask().then((v) => { if (!heard) set(v.visible); }, () => {});
  return {
    apply(v) { heard = true; set(v.visible); },
    get visible() { return visible; },
    onChange(f) { listeners.push(f); },
  };
}
