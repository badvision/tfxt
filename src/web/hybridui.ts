/**
 * Hybrid right panel: the feature toolbar for the X1/X2/Y/Z modes that the
 * mode dropdown mounts next to the source/result canvases.
 *
 * Owns:
 *  - the submode list (A/B/C/…, max 4, each with its own mode + color),
 *  - Mode X: scanline -> submode picking on a 192-row mini strip (plus
 *    setScanlineSub(), the helper the canvas overlay worker calls),
 *  - Mode Y: region boxes (add / select / move / resize / delete) over a
 *    560x384 overlay,
 *  - Mode Z: the 2-4 frame carousel list + play,
 *  - the auto-optimize checkbox: debounced re-convert/re-optimize after any
 *    draw, import or slider change (state.autoOptimize).
 *
 * The conversion itself stays in preview.ts; this module only feeds it.
 */

import { state, notify, onChange, hybridKind, HYBRID_X_SCANLINES } from './state.ts';
import type { HybridKind, SubMode } from './state.ts';
import type { ModeId, MemoryImage } from '../core/index.ts';
import {
  optimizeX1,
  optimizeX2,
  optimizeY,
  optimizeZTemporal,
  convertImage,
  memoryFromImage,
  renderFrame,
  swapEvenMemoryRows,
} from '../core/index.ts';
import { invalidateTimelineCache } from './render.ts';
import { sourceVersionOf } from './preview.ts';
import { setYBoxTool, yBoxToolActive } from './canvas.ts';
import type { OptimizeJob, OptimizeWorkerResult } from './optimize.worker.ts';
import { el, row } from './dom.ts';

const MAX_SUBMODES = 4;
const AUTO_DEBOUNCE_MS = 250;

let panel: HTMLElement | null = null;
let titleEl: HTMLElement;
let autoBox: HTMLInputElement;
let barsBox: HTMLInputElement;
let subListEl: HTMLElement;
let xSection: HTMLElement;
let ySection: HTMLElement;
let zSection: HTMLElement;
let stripCanvas: HTMLCanvasElement;
let yOverlay: HTMLElement;
let yProps: HTMLElement;
let zListEl: HTMLElement;
let errEl: HTMLElement;

/** Currently picked submode index (X strip + new Y boxes). */
let picked = 0;
let selectedBox = -1;

// ---- helpers ---------------------------------------------------------------------

export function hybridActive(): boolean {
  return hybridKind(state.mode) !== null;
}

/** Canvas-overlay helper: assign a submode to one native scanline. */
export function setScanlineSub(scanline: number, sub: number): void {
  if (scanline < 0 || scanline >= HYBRID_X_SCANLINES) return;
  state.hybridX[scanline] = sub;
}

function subColor(i: number): string {
  return state.submodes[i]?.color ?? '#888';
}

function clampSub(i: number): number {
  return Math.max(0, Math.min(state.submodes.length - 1, i));
}

// ---- submodes ---------------------------------------------------------------------

function rebuildSubmodes(): void {
  subListEl.textContent = '';
  state.submodes.forEach((sm, i) => {
    const color = el('input', { type: 'color', value: sm.color, title: 'Overlay color' });
    color.addEventListener('input', () => {
      sm.color = color.value;
      drawStrip();
      rebuildYOverlay();
      notify();
    });
    const modeSel = el('select', { title: `Render mode for sub-screen ${sm.id}` });
    for (let m = 0 as ModeId; m <= 7; m = (m + 1) as ModeId) {
      modeSel.append(el('option', { text: `mode ${m}`, value: m }));
    }
    modeSel.value = String(sm.mode);
    modeSel.addEventListener('change', () => {
      sm.mode = Number(modeSel.value) as ModeId;
      regenerateZ();
      notify();
    });
    const pick = el('button', {
      text: sm.id,
      title: `Paint with ${sm.id}`,
      onclick: () => {
        picked = i;
        syncPicked();
      },
    });
    pick.dataset.sub = String(i);
    const rm = el('button', {
      text: '✕',
      title: `Remove ${sm.id}`,
      onclick: () => {
        if (state.submodes.length <= 1) return;
        state.submodes.splice(i, 1);
        picked = clampSub(picked);
        for (const b of state.hybridY) b.sub = clampSub(b.sub);
        for (let s = 0; s < state.hybridX.length; s++) state.hybridX[s] = clampSub(state.hybridX[s]);
        rebuildSubmodes();
        drawStrip();
        rebuildYOverlay();
        regenerateZ();
        notify();
      },
    });
    subListEl.append(row(pick, el('label', { title: 'sub-screen' }, color), modeSel, rm));
  });
  const add = el('button', {
    text: '+ sub-screen',
    title: state.submodes.length >= MAX_SUBMODES ? 'Maximum of 4 sub-screens' : 'Add the next letter',
    onclick: () => {
      if (state.submodes.length >= MAX_SUBMODES) return;
      const id = String.fromCharCode(65 + state.submodes.length);
      state.submodes.push({ id, mode: 4, color: ['#ff3b30', '#34c759', '#0a84ff', '#ffcc00'][state.submodes.length] });
      picked = state.submodes.length - 1;
      rebuildSubmodes();
      drawStrip();
      regenerateZ();
      notify();
    },
  });
  add.disabled = state.submodes.length >= MAX_SUBMODES;
  subListEl.append(add);
  syncPicked();
}

function syncPicked(): void {
  for (const btn of Array.from(subListEl.querySelectorAll('button[data-sub]'))) {
    btn.classList.toggle('active', Number((btn as HTMLElement).dataset.sub) === picked);
  }
}

// ---- mode X: scanline strip ---------------------------------------------------------

function drawStrip(): void {
  const ctx = stripCanvas.getContext('2d');
  if (!ctx) return;
  const h = stripCanvas.height;
  ctx.clearRect(0, 0, stripCanvas.width, h);
  for (let s = 0; s < HYBRID_X_SCANLINES; s++) {
    const sub = state.hybridX[s];
    ctx.fillStyle = sub < 0 ? '#222' : subColor(sub);
    ctx.fillRect(0, Math.floor((s / HYBRID_X_SCANLINES) * h), stripCanvas.width, Math.ceil(h / HYBRID_X_SCANLINES) + 1);
  }
}

function stripPaint(ev: PointerEvent): void {
  const rect = stripCanvas.getBoundingClientRect();
  const s = Math.floor(((ev.clientY - rect.top) / rect.height) * HYBRID_X_SCANLINES);
  setScanlineSub(s, picked);
  drawStrip();
  notify();
}

let stripDown = false;

// ---- mode Y: region boxes -------------------------------------------------------------

function rebuildYOverlay(): void {
  yOverlay.textContent = '';
  const scale = 100 / 560;
  state.hybridY.forEach((box, i) => {
    const d = el('div', { class: 'hyb-box' });
    d.style.left = `${box.x * scale}%`;
    d.style.top = `${(box.y / 384) * 100}%`;
    d.style.width = `${box.w * scale}%`;
    d.style.height = `${(box.h / 384) * 100}%`;
    d.style.borderColor = subColor(box.sub);
    d.style.background = `${subColor(box.sub)}33`;
    if (i === selectedBox) d.classList.add('selected');
    d.dataset.box = String(i);
    d.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      selectedBox = i;
      dragBox(i, ev);
      rebuildYOverlay();
      syncYProps();
    });
    yOverlay.append(d);
  });
}

function dragBox(i: number, ev: PointerEvent): void {
  const box = state.hybridY[i];
  if (!box) return;
  const rect = yOverlay.getBoundingClientRect();
  const startX = ev.clientX;
  const startY = ev.clientY;
  const ox = box.x;
  const oy = box.y;
  const move = (e: PointerEvent) => {
    box.x = Math.max(0, Math.min(560 - box.w, Math.round(ox + ((e.clientX - startX) / rect.width) * 560)));
    box.y = Math.max(0, Math.min(384 - box.h, Math.round(oy + ((e.clientY - startY) / rect.height) * 384)));
    rebuildYOverlay();
    syncYProps();
    notify();
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

const Y_NUMS: ('x' | 'y' | 'w' | 'h')[] = ['x', 'y', 'w', 'h'];
const yNums = {} as Record<'x' | 'y' | 'w' | 'h', HTMLInputElement>;

function syncYProps(): void {
  const box = state.hybridY[selectedBox];
  for (const k of Y_NUMS) {
    yNums[k].value = String(box ? box[k] : 0);
    yNums[k].disabled = !box;
  }
  ySubSel.disabled = !box;
  if (box) ySubSel.value = String(box.sub);
}

let ySubSel: HTMLSelectElement;

// ---- mode Z: carousel ------------------------------------------------------------------

function rebuildZList(): void {
  zListEl.textContent = '';
  state.timelineFrames.forEach((f, i) => {
    const sub = state.submodes[i];
    const label = el('span', {
      class: 'frame-label',
      text: sub ? `frame ${i + 1} — ${sub.id} (mode ${sub.mode})` : `frame ${i + 1}`,
    });
    const rm = el('button', {
      text: '✕',
      title: 'Remove frame',
      onclick: () => {
        state.timelineFrames.splice(i, 1);
        state.timelineCursor = -1;
        rebuildZList();
        notify();
      },
    });
    zListEl.append(row(label, rm));
  });
  const add = el('button', {
    text: '+ frame',
    title: 'Capture the current memory as a keyframe (2-4 frames)',
    onclick: () => {
      if (state.timelineFrames.length >= 4) return;
      const snap = state.mem.snapshot();
      state.timelineFrames.push({ image: { main: snap.main, aux: snap.aux, switches: { ...snap.switches } } });
      rebuildZList();
      notify();
    },
  });
  add.disabled = state.timelineFrames.length >= 4;
  zListEl.append(add);
}


// ---- auto-optimize ---------------------------------------------------------------------

/** Adding/removing a sub-screen or changing its mode regenerates the Z
 *  carousel (frames are per sub-screen). */
function regenerateZ(): void {
  if (state.mode === 'z') postOptimize('z', true);
}

function runAutoOptimize(): void {
  const kind = state.mode;
  if (!hybridKind(kind)) return;
  postOptimize(kind);
}

// ---- off-thread optimize (optimize.worker.ts) ---------------------------------

function showHybridError(message: string): void {
  if (errEl) errEl.textContent = message;
}

let optWorker: Worker | null = null;
let optEpoch = 0;
/** Signature of the last committed auto-run: skips re-runs when neither the
 *  source nor the knobs changed (stops the notify -> optimize -> notify loop). */
let lastAutoSig = '';

function optimizeOpts(kind: OptimizeJob['kind']): OptimizeJob['opts'] {
  return {
    candidateModes: state.optCandidates as OptimizeJob['opts']['candidateModes'],
    maxSegmentsPerScanline: state.optMaxSegments,
    baseMode: state.optYBaseMode,
    maxEvents: state.optYMaxEvents,
    mode: state.convertMode,
    algorithm: state.convertAlgorithm,
    monitor: state.convertMonitor,
    mousetext: state.convertMousetext,
    adjust: state.convertAdjust,
    interleave: state.optZInterleave,
    // Z carousel: one frame per sub-screen, each in that sub-screen's mode.
    ...(kind === 'z' ? { frameModes: state.submodes.map((s) => s.mode) } : {}),
  };
}

function ensureOptWorker(): Worker {
  if (optWorker) return optWorker;
  optWorker = new Worker(new URL('./optimize.worker.ts', import.meta.url), { type: 'module' });
  optWorker.onmessage = (ev: MessageEvent<OptimizeWorkerResult>) => commitOptimize(ev.data);
  optWorker.onerror = (ev: ErrorEvent) => {
    optWorker = null;
    showHybridError(ev.message || 'optimize worker failed');
  };
  return optWorker;
}

function postOptimize(kind: OptimizeJob['kind'], force = false): void {
  const sig = `${sourceVersionOf()}|${kind}|${JSON.stringify(optimizeOpts(kind))}`;
  if (!force && sig === lastAutoSig) return;
  lastAutoSig = sig;
  const job: OptimizeJob = { id: ++optEpoch, kind, src: state.rgb.data, opts: optimizeOpts(kind) };
  if (typeof Worker === 'undefined') {
    commitOptimize(syncOptimize(job));
    return;
  }
  ensureOptWorker().postMessage(job);
}

/** Synchronous fallback (no Worker support, e.g. Node). */
function syncOptimize(job: OptimizeJob): OptimizeWorkerResult {
  const fb = { width: 560 as const, height: 384 as const, data: job.src };
  try {
    if (job.kind === 'x1') {
      const r = optimizeX1(fb, { candidateModes: job.opts.candidateModes });
      return { id: job.id, kind: job.kind, ok: true, schedule: r.result, error: r.error, cost: r.cost, ms: 0 };
    }
    if (job.kind === 'x2') {
      const r = optimizeX2(fb, {
        candidateModes: job.opts.candidateModes,
        maxSegmentsPerScanline: job.opts.maxSegmentsPerScanline,
      });
      return { id: job.id, kind: job.kind, ok: true, schedule: r.result, error: r.error, cost: r.cost, ms: 0 };
    }
    if (job.kind === 'y') {
      const r = optimizeY(fb, { baseMode: job.opts.baseMode, maxEvents: job.opts.maxEvents });
      return { id: job.id, kind: job.kind, ok: true, yEvents: r.result, error: r.error, cost: r.cost, ms: 0 };
    }
    const modes = job.opts.frameModes;
    if (modes && modes.length >= 1) {
      // Mirror of the worker: complement feedback (2S - render) per frame.
      const frames: { image: MemoryImage }[] = [];
      let cur = fb.data;
      for (let k = 0; k < modes.length; k++) {
        const mode = (modes[k] ?? job.opts.mode) as ModeId;
        const img = convertImage({ width: 560, height: 384, data: cur }, { ...job.opts, mode });
        frames.push({ image: img });
        if (k < modes.length - 1) {
          const rendered = renderFrame(memoryFromImage(img), { mode, monitor: job.opts.monitor }).data;
          const next = new Uint8Array(cur.length);
          for (let p = 0; p < cur.length; p += 4) {
            for (let ch = 0; ch < 3; ch++) {
              const v = 2 * cur[p + ch] - rendered[p + ch];
              next[p + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
            }
            next[p + 3] = 255;
          }
          cur = next;
        }
      }
      if (job.opts.interleave) {
        for (let k = 0; k + 1 < frames.length; k++) {
          swapEvenMemoryRows(frames[k].image, frames[k + 1].image, job.opts.mode);
        }
      }
      return { id: job.id, kind: job.kind, ok: true, frames, cost: { writes: 0, frames: frames.length }, ms: 0 };
    }
    const r = optimizeZTemporal(fb, job.opts);
    return { id: job.id, kind: job.kind, ok: true, frames: r.result.frames, error: r.error, cost: r.cost, ms: 0 };
  } catch (e) {
    return { id: job.id, kind: job.kind, ok: false, ms: 0, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Commit a worker result: always REPLACES the representation state. */
function commitOptimize(res: OptimizeWorkerResult): void {
  if (!res.ok) {
    showHybridError(res.message ?? 'optimize failed');
    return;
  }
  showHybridError('');
  if (res.kind === 'x1' || res.kind === 'x2') {
    if (res.schedule) {
      state.schedule = res.schedule;
      state.scheduleEnabled = true;
    }
  } else if (res.kind === 'y') {
    state.yEvents = [...(res.yEvents ?? [])];
    state.yEnabled = true;
  } else {
    // Z: replace the whole carousel (no manual deletion needed) and drop the
    // rendered-frame cache, which is keyed only by frame count.
    state.timelineFrames = [...(res.frames ?? [])];
    invalidateTimelineCache();
    state.timelineCursor = -1;
    rebuildZList();
  }
  notify();
}

let autoTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAutoOptimize(): void {
  if (!state.autoOptimize) return;
  clearTimeout(autoTimer ?? undefined);
  autoTimer = setTimeout(() => {
    autoTimer = null;
    runAutoOptimize();
  }, AUTO_DEBOUNCE_MS);
}

// ---- build ------------------------------------------------------------------------------

export function buildHybridPanel(): HTMLElement {
  titleEl = el('h2', { text: 'HYBRID' });
  autoBox = el('input', { type: 'checkbox', title: 'Re-convert (and re-optimize) after every draw, import or slider change' });
  autoBox.id = 'hyb-auto';
  autoBox.checked = state.autoOptimize;
  autoBox.addEventListener('change', () => {
    state.autoOptimize = autoBox.checked;
    if (autoBox.checked) scheduleAutoOptimize();
    notify();
  });
  barsBox = el('input', { type: 'checkbox', title: 'Show the X submode bars on the left of the canvas (solid + blended)' });
  barsBox.checked = state.overlayBars;
  barsBox.addEventListener('change', () => {
    state.overlayBars = barsBox.checked;
    notify();
  });

  errEl = el('div', { class: 'err' });
  subListEl = el('div', { class: 'row' });
  rebuildSubmodes();

  // X
  stripCanvas = el('canvas', { class: 'hyb-strip', title: 'Click or drag to assign sub-screens per scanline' });
  stripCanvas.width = 24;
  stripCanvas.height = HYBRID_X_SCANLINES;
  stripCanvas.addEventListener('pointerdown', (ev) => {
    stripDown = true;
    stripCanvas.setPointerCapture(ev.pointerId);
    stripPaint(ev);
  });
  stripCanvas.addEventListener('pointermove', (ev) => {
    if (stripDown) stripPaint(ev);
  });
  stripCanvas.addEventListener('pointerup', () => {
    stripDown = false;
  });
  drawStrip();
  xSection = el(
    'div',
    { class: 'hyb-sec' },
    el('h3', { text: 'X — scanlines' }),
    stripCanvas,
    row(
      el('button', {
        text: 'clear',
        title: 'Drop every scanline assignment',
        onclick: () => {
          state.hybridX.fill(-1);
          drawStrip();
          notify();
        },
      }),
      el('button', {
        text: 'fill',
        title: 'Assign the whole screen to the picked sub-screen',
        onclick: () => {
          state.hybridX.fill(picked);
          drawStrip();
          notify();
        },
      }),
    ),
  );

  // Y
  yOverlay = el('div', { class: 'hyb-overlay' });
  yOverlay.addEventListener('pointerdown', () => {
    selectedBox = -1;
    rebuildYOverlay();
    syncYProps();
  });
  for (const k of Y_NUMS) {
    const inp = el('input', { type: 'number', title: `${k} in 560x384 screen coords` });
    inp.addEventListener('change', () => {
      const box = state.hybridY[selectedBox];
      if (!box) return;
      box[k] = Math.round(Number(inp.value) || 0);
      rebuildYOverlay();
      notify();
    });
    yNums[k] = inp;
  }
  ySubSel = el('select', { title: 'Sub-screen this region belongs to' });
  ySubSel.addEventListener('change', () => {
    const box = state.hybridY[selectedBox];
    if (box) box.sub = Number(ySubSel.value);
    rebuildYOverlay();
    notify();
  });
  yProps = row(
    ...Y_NUMS.map((k) => el('label', {}, k, yNums[k])),
    el('label', {}, 'sub ', ySubSel),
    el('button', {
      text: 'delete',
      onclick: () => {
        if (selectedBox < 0) return;
        state.hybridY.splice(selectedBox, 1);
        selectedBox = -1;
        rebuildYOverlay();
        syncYProps();
        notify();
      },
    }),
  );
  ySection = el(
    'div',
    { class: 'hyb-sec' },
    el('h3', { text: 'Y — regions' }),
    yOverlay,
    yProps,
    row(
      (() => {
        const boxTool = el('input', { type: 'checkbox', title: 'Drag on the source canvas to create a region' });
        boxTool.checked = yBoxToolActive();
        boxTool.addEventListener('change', () => setYBoxTool(boxTool.checked));
        return el('label', { title: boxTool.title }, boxTool, ' box tool');
      })(),
      el('button', {
        text: '+ box',
        title: 'Add a region with the picked sub-screen',
        onclick: () => {
          state.hybridY.push({ x: 40, y: 40, w: 200, h: 120, sub: picked });
          selectedBox = state.hybridY.length - 1;
          rebuildYOverlay();
          syncYProps();
          notify();
        },
      }),
    ),
  );
  syncYProps();

  // Z
  zListEl = el('div', { class: 'frame-list' });
  rebuildZList();
  const interBox = el('input', {
    type: 'checkbox',
    title: 'Swap even memory rows between the two Z frames (state.optZInterleave)',
  });
  interBox.checked = state.optZInterleave;
  interBox.addEventListener('change', () => {
    state.optZInterleave = interBox.checked;
    postOptimize('z', true);
    notify();
  });
  zSection = el(
    'div',
    { class: 'hyb-sec' },
    el('h3', { text: 'Z — carousel' }),
    zListEl,
    row(
      el('label', { title: interBox.title }, interBox, ' Z interleave'),
      el('button', { text: 'optimize Z', title: 'Engine-found Z timeline (replaces the carousel)', onclick: () => postOptimize('z', true) }),
    ),
  );

  panel = el(
    'div',
    { class: 'wf-card hyb-panel' },
    titleEl,
    row(el('label', { title: autoBox.title }, autoBox, ' auto-optimize'), el('label', { title: barsBox.title }, barsBox, ' overlay bars')),
    el('h3', { text: 'sub-screens' }),
    subListEl,
    xSection,
    ySection,
    zSection,
    errEl,
  );

  onChange(() => {
    syncHybridPanel();
    scheduleAutoOptimize();
  });
  syncHybridPanel();
  return panel;
}

/** Show the section matching the current hybrid mode; hide the panel otherwise. */
export function syncHybridPanel(): void {
  if (!panel) return;
  const kind: HybridKind | null = hybridKind(state.mode) ? state.mode : null;
  panel.style.display = kind ? '' : 'none';
  if (!kind) return;
  titleEl.textContent = `HYBRID — mode ${kind.toUpperCase()}`;
  xSection.style.display = kind === 'x1' || kind === 'x2' ? '' : 'none';
  ySection.style.display = kind === 'y' ? '' : 'none';
  zSection.style.display = kind === 'z' ? '' : 'none';
  if (kind === 'x1' || kind === 'x2') drawStrip();
  if (kind === 'y') {
    rebuildYOverlay();
    syncYProps();
  }
  if (kind === 'z') rebuildZList();
}