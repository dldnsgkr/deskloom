import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { createVisibilityGate } from './visibility';
import { createFpsCap } from './fps-cap';
import { createFrameLoop } from '../core/frame-loop';
import { onWindow } from './pointer';
import { parseLayerHash } from '../lab/hash';
import '../lab/scenes/index';
import { sceneFactories, type Scene, type DesktopPointer } from '../lab/scenes/types';

const root = document.querySelector<HTMLElement>('#layer')!;
const isTauri = '__TAURI_INTERNALS__' in window;

function showError(msg: string): void {
  root.replaceChildren();
  const box = document.createElement('div');
  box.style.cssText = 'background:#16161a;color:#ff4d4f;font:600 14px sans-serif;padding:12px;width:100%;height:100%;box-sizing:border-box';
  box.textContent = msg;
  root.append(box);
}

function placeholder(name: string): Scene {
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;inset:8px;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
    'background:rgba(20,20,30,.55);color:#fff;font:600 14px sans-serif;border-radius:12px;text-align:center';
  const title = document.createElement('div');
  title.textContent = name;
  const fpsEl = document.createElement('div');
  fpsEl.textContent = '-- fps';
  box.append(title, fpsEl);
  root.append(box);
  let count = 0;
  let since = 0;
  return {
    wantsFrames: () => true,
    frame(_dt, now) {
      if (since === 0) since = now;
      count++;
      if (now - since >= 500) {
        fpsEl.textContent = `${Math.round((count * 1000) / (now - since))} fps`;
        count = 0;
        since = now;
      }
    },
    destroy: () => box.remove(),
  };
}

let parsed;
try {
  parsed = parseLayerHash(location.hash);
} catch (e) {
  const name = e instanceof Error ? e.message.replace(/^unknown scene: /, '') : String(e);
  showError(`알 수 없는 장면: ${name}`);
}

if (parsed) {
  const { scene: sceneName } = parsed;
  // The cap: the hash value first, then the run state's (pulled once, then `fps-cap` events). Without
  // Tauri (dev browser) it stays at the hash value.
  let fps: number = parsed.fps;
  let visible = true;
  let scene: Scene;
  let drawn = false; // scene.frame has run at least once
  let loopFps = fps === 0 ? 60 : fps; // the cap the loop runs at
  const loop = createFrameLoop({
    maxFps: loopFps,
    onFrame: (dt, now) => {
      drawn = true;
      scene.frame(dt, now);
      if (!scene.wantsFrames()) loop.stop();
      else applyCap();
    },
  });
  // The layer's cap, lowered to what the scene needs; that may change while the scene runs, so it is
  // applied after every frame and whenever the scene asks for frames. `scene` is still unset while its
  // factory runs, and a scene may ask for frames from there.
  const applyCap = (): void => {
    const cap = Math.min(fps > 0 ? fps : 60, scene?.maxFps?.() ?? 60);
    if (cap !== loopFps) { loopFps = cap; loop.setMaxFps(cap); }
  };
  const tryStart = (): void => {
    if (fps > 0 && visible && !loop.running) { applyCap(); loop.start(); }
  };
  // A woken part may need a faster rate than the running loop has (a widget starting at 60 while the
  // board runs at 30): raise it now rather than a frame late.
  const requestFrames = (): void => { applyCap(); tryStart(); };
  // fps 0 means "drawn, then stopped": scenes that only draw from frame() need one call to show anything.
  const drawOnce = (): void => {
    if (drawn) return;
    drawn = true;
    scene.frame(0, performance.now());
  };
  const factory = sceneFactories[sceneName];
  const ctx = { requestFrames };
  scene = factory ? factory(root, ctx) : placeholder(sceneName);
  const syncRunning = (): void => scene.setRunning?.(fps > 0 && visible);
  syncRunning();
  if (fps === 0) drawOnce();
  tryStart();

  let winX = 0;
  let winY = 0;
  const toLocal = (p: DesktopPointer) => ({ x: (p.x - winX) / devicePixelRatio, y: (p.y - winY) / devicePixelRatio });

  if (isTauri) {
    const win = getCurrentWindow();
    const refresh = async (): Promise<void> => {
      const pos = await win.outerPosition();
      winX = pos.x;
      winY = pos.y;
    };
    void refresh();
    // On Windows a layer attached under the desktop icons is a child window, and its Moved payload is
    // relative to the parent window, not the screen. Read the screen position again once moves settle.
    let settle: ReturnType<typeof setTimeout> | undefined;
    void win.onMoved(({ payload }) => {
      winX = payload.x;
      winY = payload.y;
      clearTimeout(settle);
      settle = setTimeout(() => { void refresh(); }, 250);
    });
    // The listeners go first, then the page asks for the state it may have missed.
    const capRegistered = listen<{ fps: number }>('fps-cap', ({ payload }) => cap.apply(payload.fps));
    const cap = createFpsCap(fps, async () => {
      await capRegistered;
      return invoke<number>('fps_cap_state');
    });
    cap.onChange((v) => {
      fps = v;
      syncRunning();
      if (fps === 0) { loop.stop(); drawOnce(); return; }
      applyCap();
      tryStart();
    });
    const registered = listen<{ label: string; visible: boolean; reason: string }>('visibility', ({ payload }) => {
      if (payload.label === win.label) gate.apply(payload);
    });
    const gate = createVisibilityGate(async () => {
      await registered;
      return invoke<{ visible: boolean; reason: string }>('visibility_state', { label: win.label });
    });
    gate.onChange((v) => {
      visible = v;
      syncRunning();
      if (!visible) loop.stop(); else tryStart();
    });
    // Only a scene that reacts to the pointer listens: every page with a listener runs each event. The
    // listener names this window, so Rust's filter (backgrounds only) applies to it.
    if (scene.pointer) {
      void win.listen<DesktopPointer>('desktop-pointer', ({ payload }) => {
        const local = toLocal(payload);
        if (onWindow(local, innerWidth, innerHeight)) scene.pointer?.(payload, local);
      });
    }
  } else {
    // Dev browser: synthesize pointer input from DOM events.
    let down = false;
    const send = (e: PointerEvent): void => {
      scene.pointer?.({ x: e.clientX, y: e.clientY, down, overDesktop: true }, { x: e.clientX, y: e.clientY });
    };
    window.addEventListener('pointermove', send);
    window.addEventListener('pointerdown', (e) => { down = true; send(e); });
    window.addEventListener('pointerup', (e) => { down = false; send(e); });
  }
}
