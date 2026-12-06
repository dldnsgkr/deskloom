import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getAllWindows } from '@tauri-apps/api/window';

type Kind = 'background' | 'widget' | 'character';
const app = document.querySelector<HTMLElement>('#app')!;
let fps: 0 | 30 | 60 = 60;
let host: 'bottom' | 'desktop-child' = 'bottom';
let bgScene: 'rain-gl' | 'rain-window' = 'rain-gl';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.textContent = text;
  parent?.append(e);
  return e;
}

const status = el('pre');
function setStatus(msg: string): void { status.textContent = msg; }

async function guarded(fn: () => Promise<unknown>): Promise<void> {
  try { await fn(); } catch (e) { setStatus(`오류: ${String(e)}`); }
  // Opening a layer set closes the old one first, so the window list can change on any action.
  await dropClosed();
}

function section(title: string): HTMLElement {
  const s = el('section', '', app);
  el('h2', title, s);
  return s;
}
function button(parent: HTMLElement, label: string, onClick: () => Promise<unknown> | void): HTMLButtonElement {
  const b = el('button', label, parent);
  b.addEventListener('click', () => { void guarded(async () => { await onClick(); }); });
  return b;
}
const open = (kind: Kind, widgets: 'per-window' | 'one-window' = 'per-window') =>
  invoke<string[]>('lab_open', { spec: { kind, widgets, winWidgetHost: host, fps, bgScene } })
    .then((names) => setStatus(`열린 창: ${names.join(', ')}`));
const close = (prefix: string) => invoke('lab_close', { prefix }).then(() => forget((label) => label.startsWith(prefix)));

const bg = section('배경 층');
button(bg, '열기', () => open('background'));
button(bg, '닫기', () => close('bg-'));
const bgRow = el('div', '', bg);
el('span', '배경 그리는 방식 ', bgRow);
const bgSel = el('select', '', bgRow);
for (const [label, v] of [['WebGL', 'rain-gl'], ['캔버스 2D', 'rain-window']] as const) el('option', label, bgSel).value = v;
bgSel.addEventListener('change', () => { bgScene = bgSel.value as typeof bgScene; });

const wd = section('위젯 층');
button(wd, '창 4개로 열기', () => open('widget', 'per-window'));
button(wd, '큰 창 하나로 열기', () => open('widget', 'one-window'));
button(wd, '닫기', () => close('w-'));
const hostRow = el('div', '', wd);
hostRow.hidden = true;
el('span', '붙이는 방식 ', hostRow);
const hostSel = el('select', '', hostRow);
for (const v of ['bottom', 'desktop-child']) el('option', v, hostSel).value = v;
hostSel.addEventListener('change', () => { host = hostSel.value as typeof host; });

const ch = section('캐릭터 층');
button(ch, '열기', () => open('character'));
button(ch, '닫기', () => close('ch'));

const gl = section('시안과 글래스');
for (const [label, name] of [['2차 시안 A 열기', 'mockup-a'], ['2차 시안 B 열기', 'mockup-b'], ['2차 시안 C 열기', 'mockup-c']] as const) {
  button(gl, label, () => invoke('lab_open_special', { name }));
}
button(gl, '시안 닫기', () => close('mockup'));
button(gl, '글래스 시험 열기', () => invoke('lab_open_special', { name: 'glass', winWidgetHost: host })
  .then(() => setStatus('글래스 시험: 배경 still + 위젯 층 w-glass')));

const fp = section('초당 횟수');
for (const [label, v] of [['60', 60], ['30', 30], ['멈춤', 0]] as const) {
  button(fp, label, async () => { fps = v; await emit('lab-fps', { fps: v }); setStatus(`초당 횟수: ${label}`); });
}

const st = section('상태');
const vis = new Map<string, string>();
let lastPointer = '-';
const stBody = el('pre', '', st);
function renderState(): void {
  stBody.textContent = [...vis].map(([k, v]) => `${k}: ${v}`).join('\n') + `\n포인터: ${lastPointer}`;
}
/** Removes the status lines of windows that match `gone` (closed windows send no more visibility events). */
function forget(gone: (label: string) => boolean): void {
  for (const label of [...vis.keys()]) if (gone(label)) vis.delete(label);
  renderState();
}
async function dropClosed(): Promise<void> {
  try {
    const alive = new Set((await getAllWindows()).map((w) => w.label));
    forget((label) => !alive.has(label));
  } catch { /* keep the list as it is */ }
}
void listen<{ label: string; visible: boolean; reason: string }>('visibility', ({ payload }) => {
  vis.set(payload.label, `${payload.visible ? '보임' : '숨김'} (${payload.reason})`);
  renderState();
});
void listen<unknown>('desktop-pointer', ({ payload }) => { lastPointer = JSON.stringify(payload); renderState(); });
renderState();

const dg = section('진단 정보');
const area = el('textarea', '', dg);
area.rows = 12;
area.readOnly = true;
button(dg, '진단 정보', async () => {
  area.value = JSON.stringify(await invoke('diag_report'), null, 2);
  area.focus();
  area.select();
});

app.append(status);

void invoke<{ os: string }>('diag_report').then((r) => { hostRow.hidden = r.os !== 'windows'; }).catch(() => {});
