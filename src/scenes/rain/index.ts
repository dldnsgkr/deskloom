// Rainy window background in WebGL2: one pane over the whole layer, wiped by the cursor (see pane.ts).
import type { SceneFactory } from '../../lab/scenes/types';
import { createRainPane, stillCity } from './pane';
import { WIPE_RADIUS } from './sim';

export const rainGlScene: SceneFactory = (root, sceneCtx) => {
  const W = root.clientWidth || window.innerWidth;
  const H = root.clientHeight || window.innerHeight;
  const pane = createRainPane(root, { width: W, height: H, onRestored: () => sceneCtx.requestFrames() });
  if (!pane) {
    const still = stillCity(root, W, H);
    return { wantsFrames: () => false, frame() {}, destroy: () => still.remove() };
  }
  return {
    wantsFrames: () => pane.live,
    frame: (dt) => pane.frame(dt),
    pointer(p, local) { if (p.overDesktop) pane.wipe(local.x, local.y, WIPE_RADIUS); },
    destroy: () => pane.destroy(),
  };
};
