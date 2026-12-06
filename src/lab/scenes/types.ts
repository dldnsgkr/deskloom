import type { SceneName } from '../hash';

export interface DesktopPointer { x: number; y: number; down: boolean; overDesktop: boolean }
export interface SceneContext { requestFrames(): void } // called when a paused scene must draw again
export interface Scene {
  wantsFrames(): boolean; // false: stop the loop and draw only on change
  frame(dtMs: number, nowMs: number): void;
  // Frames per second the scene needs at most (default 60); the layer's cap still applies. May change between
  // frames: the layer and the widget board read it again on every frame.
  maxFps?(): number;
  pointer?(p: DesktopPointer, local: { x: number; y: number }): void; // local is in window CSS px
  // For scenes that animate without frame(): false while the layer is paused (fps cap 0) or hidden.
  // Called once after the scene is made and again whenever either changes; may repeat a value.
  setRunning?(running: boolean): void;
  destroy(): void;
}
export type SceneFactory = (root: HTMLElement, ctx: SceneContext) => Scene;
// Filled in by later tasks (5, 9, 10).
export const sceneFactories: Partial<Record<SceneName, SceneFactory>> = {};
