/**
 * Live preview pipeline for the workflow area:
 *   state.rgb  -> convertImage -> memoryFromImage -> renderFrame -> canvas
 *
 * Memory is NEVER touched by previewing; "Apply to memory" (applyPreview)
 * is the single commit path (one undo point).
 *
 * Scheduling: every source edit schedules a debounced preview ~110ms after
 * the last edit; adjustment sliders debounce in workflow.ts. All preview
 * conversions run asynchronously in convert.worker.ts with epoch
 * cancellation and single-pending-job coalescing so the main thread never
 * blocks (even in slow modes like Mode 4).
 */

import { convertImage, convertErrorOf, memoryFromImage, renderFrame, Z_PLAYBACK_FPS } from '../core/index.ts';
import type { ConvertAlgorithm, Framebuffer, MemoryImage, Schedule, SourceAdjust } from '../core/index.ts';
import type { WorkerJob, WorkerResult } from './convert.worker.ts';
import { state, notify, onChange, pushUndo, xRenderSchedule } from './state.ts';
import { blit, timelineFrameBuffer } from './render.ts';
import { errorChipColor } from './dom.ts';

export interface PreviewState {
  fb: Framebuffer | null;
  image: MemoryImage | null;
  err: { mean: number; max: number } | null;
  errMsg: string | null;
  warnMsg: string | null;
  algoUsed: ConvertAlgorithm;
  fallback: boolean;
  convertMs: number;
  statsNote: string | null;
}

export const preview: PreviewState = {
  fb: null,
  image: null,
  err: null,
  errMsg: null,
  warnMsg: null,
  algoUsed: 'nearest',
  fallback: false,
  convertMs: 0,
  statsNote: null,
};
const DEBOUNCE_MS = 110;

let resultCanvas: HTMLCanvasElement | null = null;
let errline: HTMLElement | null = null;
let dirty = false;
let sourceVersion = 0;
let knobsSig = '';
let computedSig = '';
// Epoch guard for debounced sourceEdited() timer.
let debEpoch = 0;

// Background full-quality conversion (convert.worker.ts): every runPreview
// bumps workerEpoch so results from superseded jobs are dropped.
// At most one job runs in the worker at a time; newer requests coalesce into
// pendingJob so stale intermediate edits never pile up in the worker.
let worker: Worker | null = null;
let workerEpoch = 0;
let workerBusy = false;
let activeJobMeta: { id: number; sig: string; algo: ConvertAlgorithm } | null = null;
let pendingJob: { id: number; sig: string; algo: ConvertAlgorithm } | null = null;
function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./convert.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<WorkerResult>) => {
    workerBusy = false;
    const res = ev.data;
    if (res.id === workerEpoch) {
      if (!res.ok || !res.image || !res.fb) {
        if (res.message) {
          preview.errMsg = res.message;
          renderErrline();
        }
      } else if (!state.freezeRender) {
        const meta = activeJobMeta;
        preview.fb = res.fb;
        preview.image = res.image;
        preview.algoUsed = meta?.algo ?? state.convertAlgorithm;
        preview.fallback = false;
        preview.convertMs = res.ms;
        preview.err = res.err ?? null;
        preview.errMsg = null;
        preview.warnMsg = ditherWarning(meta?.algo ?? state.convertAlgorithm);
        preview.statsNote = null;
        computedSig = meta?.sig ?? '';
        // Playback owns the result canvas while a temporal mode is running.
        if (resultCanvas && !playing) blit(resultCanvas, res.fb);
        renderErrline();
      }
    }
    flushPendingJob();
  };
  worker.onerror = (ev: ErrorEvent) => {
    workerBusy = false;
    preview.errMsg = ev.message || 'Worker conversion failed';
    renderErrline();
    flushPendingJob();
  };
  return worker;
}

function flushPendingJob(): void {
  if (!pendingJob || workerBusy) return;
  const next = pendingJob;
  pendingJob = null;
  postToWorker(next.id, next.sig, next.algo);
}

function postToWorker(id: number, sig: string, algo: ConvertAlgorithm): void {
  const w = ensureWorker();
  workerBusy = true;
  activeJobMeta = { id, sig, algo };
  w.postMessage({ id, src: state.rgb.data, opts: opts(algo) });
}

function dispatchWorkerJob(id: number, sig: string, algo: ConvertAlgorithm): void {
  if (workerBusy) {
    pendingJob = { id, sig, algo };
    return;
  }
  postToWorker(id, sig, algo);
}

function ditherWarning(algo: ConvertAlgorithm): string | null {
  if (algo === 'nearest') return null;
  const sched = xRenderSchedule();
  if (sched) {
    const text = sched.kind === 'x1'
      ? sched.modeByScanline.some((m) => m === 0 || m === 1)
      : sched.segments.some((seg) => seg.mode === 0 || seg.mode === 1);
    if (!text) return null;
    const graphics = sched.kind === 'x1'
      ? sched.modeByScanline.some((m) => m >= 2)
      : sched.segments.some((seg) => seg.mode >= 2);
    return graphics
      ? `warning: dither '${algo}' is ignored for text sub-screens; text uses nearest/glyph-matched conversion. Graphics sub-screens use '${algo}'.`
      : `warning: dither '${algo}' is ignored for text; text sub-screens use nearest/glyph-matched conversion.`;
  }
  return state.convertMode === 0 || state.convertMode === 1
    ? `warning: dither '${algo}' is ignored for text mode ${state.convertMode}; conversion uses nearest/glyph-matched text.`
    : null;
}

function src(): Framebuffer {
  // RGBImage uses number width/height; the engine's Framebuffer wants the
  // literal 560x384. The surface is always that size, so rewrap (no copy).
  return { width: 560, height: 384, data: state.rgb.data };
}

/** Current adjustment, or undefined when neutral — the byte-identical path. */
export function currentAdjust(): SourceAdjust | undefined {
  const a = state.convertAdjust;
  const adj: SourceAdjust = {};
  let any = false;
  for (const k of ['brightness', 'contrast', 'saturation', 'hue'] as const) {
    const v = a[k];
    if (v !== undefined && v !== 0) {
      adj[k] = v;
      any = true;
    }
  }
  return any ? adj : undefined;
}

function opts(algo: ConvertAlgorithm): WorkerJob['opts'] {
  const adj = currentAdjust();
  const sched = xRenderSchedule();
  return {
    mode: state.convertMode,
    algorithm: algo,
    monitor: state.convertMonitor,
    ...(adj ? { adjust: adj } : {}),
    ...(state.convertMode <= 1 && state.convertMousetext ? { mousetext: true } : {}),
    ...(sched ? { schedule: sched } : {}),
  };
}

/** Wire the result canvas + error line; converts immediately once. */
export function initPreview(canvas: HTMLCanvasElement, errlineEl: HTMLElement): void {
  resultCanvas = canvas;
  errline = errlineEl;
  // Initial kick: convert + render the current mode once at load. The first
  // runPreview() call always passes the knobs-signature guard (knobsSig starts
  // empty), so this is the only conversion that happens without a user edit.
    dirty = true;
    runPreview();
  }
  // Hybrid schedule edits (X strip paint/fill/clear, sub-screen mode changes,
  // optimize commits) only call notify(); re-run the preview so the result
  // canvas picks up the new per-scanline schedule. runPreview() no-ops when
  // neither the knobs signature nor dirty changed.
  onChange(() => runPreview());

/** Bumped on every source edit; the auto-optimize loop uses it to skip
 *  re-runs when nothing changed. */
export function sourceVersionOf(): number {
  return sourceVersion;
}

/** Call on every source edit (stroke stamp, fill, clear, import, undo/redo).
 *  When freezeRender is off, schedules the debounced conversion; freezeRender
 *  and the scanline optimizer are independent controls. */
export function sourceEdited(): void {
  dirty = true;
  sourceVersion++;
  if (state.freezeRender) return;
  const d = ++debEpoch;
  setTimeout(() => {
    if (d === debEpoch) runPreview();
  }, DEBOUNCE_MS);
}

/** Convert now, bypassing the live-convert gate (hybrid schedule/box edits,
 *  knob changes made outside the workflow selects). Debounced like a source
 *  edit so a burst of overlay edits coalesces into one conversion. */
export function requestLiveConvert(): void {
  dirty = true;
  if (state.freezeRender) return;
  const d = ++debEpoch;
  setTimeout(() => {
    if (d === debEpoch) runPreview();
  }, DEBOUNCE_MS);
}

/** Re-convert immediately (mode/monitor/algorithm select changes). */
export function refreshPreview(): void {
  if (state.freezeRender) return;
  dirty = true;
  runPreview();
}

function currentKnobsSig(): string {
  const sched = xRenderSchedule();
  return `${state.mode}|${state.convertMode}|${state.convertAlgorithm}|${state.convertMonitor}|${state.convertMousetext ? 1 : 0}|${JSON.stringify(state.convertAdjust)}|${sched ? JSON.stringify(sched) : ''}`;
}

function fullSig(kSig: string): string {
  return `${sourceVersion}|${kSig}`;
}

function runPreview(): void {
  if (state.freezeRender) return;
  const kSig = currentKnobsSig();
  const knobsChanged = kSig !== knobsSig;
  knobsSig = kSig;
  if (!knobsChanged && !dirty) return;
  dirty = false;

  const sig = fullSig(kSig);
  const jobEpoch = ++workerEpoch;
  const algo = state.convertAlgorithm;

  if (typeof Worker !== 'undefined') {
    dispatchWorkerJob(jobEpoch, sig, algo);
    return;
  }

  // Synchronous fallback only when Web Workers are unavailable (e.g. Node tests).
  runSyncPreview(sig, algo);
}

function runSyncPreview(sig: string, algo: ConvertAlgorithm): void {
  try {
    const t0 = performance.now();
    const o = opts(algo);
    const img = convertImage(src(), o);
    const ms = performance.now() - t0;
    const fb = renderFrame(memoryFromImage(img), {
      mode: state.convertMode,
      monitor: state.convertMonitor,
      charMap: o.mode <= 1 && o.mousetext ? 'altcharset' : 'normal',
      schedule: o.schedule,
    });
    const e = convertErrorOf(src(), img, o);
    preview.fb = fb;
    preview.image = img;
    preview.algoUsed = algo;
    preview.fallback = false;
    preview.convertMs = ms;
    preview.errMsg = null;
    preview.warnMsg = ditherWarning(algo);
    preview.err = { mean: e.mean, max: e.max };
    preview.statsNote = null;
    computedSig = sig;
    if (resultCanvas) blit(resultCanvas, fb);
    renderErrline();
  } catch (e) {
    preview.errMsg = e instanceof Error ? e.message : String(e);
    renderErrline();
  }
}

/** Surface an inline error on the workflow error line (no conversion state
 *  change; the next successful preview clears it). */
export function showPreviewError(message: string): void {
  preview.errMsg = message;
  preview.warnMsg = null;
  renderErrline();
}

function renderErrline(): void {
  if (!errline) return;
  errline.textContent = '';
  if (preview.errMsg) {
    errline.textContent = preview.errMsg;
    errline.style.color = '';
    return;
  }
  errline.style.color = '';
  if (!preview.fb) {
    errline.textContent = 'converting…';
    return;
  }
  if (preview.warnMsg) {
    errline.append(document.createTextNode(`${preview.warnMsg} · `));
  }
  const chip = document.createElement('span');
  chip.textContent = preview.err
    ? `error: mean ${preview.err.mean.toFixed(2)} · max ${preview.err.max}`
    : preview.statsNote
      ? `error: ${preview.statsNote}`
      : 'error: n/a';
  chip.style.color = preview.err ? errorChipColor(preview.err.mean) : '';
  errline.append(chip);
  errline.append(
    document.createTextNode(
      ` · ${preview.algoUsed} ${preview.convertMs.toFixed(0)}ms` +
        (preview.fallback ? ` · preview: nearest — full: ${state.convertAlgorithm}` : ''),
    ),
  );
}

// ---- result-panel playback (temporal modes) ----------------------------------

/** Vsync-aligned frame source: requestVideoFrameCallback when the element
 *  supports it, else rAF. Both fire on the display refresh, so a swap never
 *  lands mid-refresh (the flicker an off-vsync setInterval produces). */
interface VfcElement extends HTMLCanvasElement {
  requestVideoFrameCallback?(cb: (now: number, meta: unknown) => void): number;
  cancelVideoFrameCallback?(handle: number): void;
}

let playing = false;
let playHandle = 0;
let playViaVfc = false;
let vsyncTicks = 0;

/** Playback is relevant when the active mode is the Z carousel with 2+ frames. */
export function playbackRelevant(): boolean {
  return state.mode === 'z' && state.timelineFrames.length >= 2;
}

export function isPlaying(): boolean {
  return playing;
}

function playVsync(): void {
  if (!playing) return;
  // Advance on every other vsync tick: 60Hz display -> 30 swaps/sec.
  if (vsyncTicks++ % 2 === 0) {
    const n = state.timelineFrames.length;
    state.timelineCursor = (state.timelineCursor + 1) % n;
    const fb = timelineFrameBuffer(state.timelineCursor);
    if (resultCanvas && fb) blit(resultCanvas, fb);
  }
  if (!resultCanvas) return;
  const el = resultCanvas as VfcElement;
  if (playViaVfc && el.requestVideoFrameCallback) {
    playHandle = el.requestVideoFrameCallback(playVsync);
  } else {
    playHandle = requestAnimationFrame(playVsync);
  }
}

export function setPlaying(on: boolean): void {
  if (on === playing) return;
  playing = on;
  if (!on) {
    if (resultCanvas) {
      const el = resultCanvas as VfcElement;
      if (playViaVfc && el.cancelVideoFrameCallback) el.cancelVideoFrameCallback(playHandle);
      else cancelAnimationFrame(playHandle);
    }
    playHandle = 0;
    state.timelineCursor = -1;
    if (resultCanvas && preview.fb) blit(resultCanvas, preview.fb);
    return;
  }
  if (!playbackRelevant() || !resultCanvas) return;
  vsyncTicks = 0;
  const el = resultCanvas as VfcElement;
  playViaVfc = typeof el.requestVideoFrameCallback === 'function';
  playVsync();
}

