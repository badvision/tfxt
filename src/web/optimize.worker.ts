/**
 * Background auto-optimizer: the four temporal representations (X1, X2, Y, Z)
 * are found by the engine synchronously and can take hundreds of ms, so the
 * debounced auto-optimize path posts them here instead of stalling the main
 * thread. Same pattern as convert.worker.ts: the engine is DOM-free, so the
 * identical code runs in the worker scope.
 */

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
import type {
  Framebuffer,
  Schedule,
  YEvent,
  Timeline,
  ScanlineModeId,
  ConvertMode,
  ConvertAlgorithm,
  MonitorType,
  SourceAdjust,
  MemoryImage,
  ModeId,
} from '../core/index.ts';

export interface OptimizeJob {
  id: number;
  kind: 'x1' | 'x2' | 'y' | 'z';
  /** Copy-free source surface (postMessage clones). */
  src: Uint8Array;
  opts: {
    candidateModes?: readonly ScanlineModeId[];
    maxSegmentsPerScanline?: number;
    baseMode?: 2 | 3;
    maxEvents?: number;
    mode?: ConvertMode;
    algorithm?: ConvertAlgorithm;
    monitor?: MonitorType;
    mousetext?: boolean;
    adjust?: SourceAdjust;
    interleave?: boolean;
    /** One carousel frame per sub-screen: frame k renders in frameModes[k].
     *  When present (and >= 2) it replaces the single-mode optimizeZTemporal
     *  pair so the carousel alternates the sub-screens. */
    frameModes?: readonly (ModeId | undefined)[];
    /** Native-scanline sub-screen identity for explicit X1 assignments. */
    subScreenByScanline?: readonly number[];
    /** Sub-screen index -> mode mapping for explicit X1 assignments. */
    subScreenModes?: readonly (ScanlineModeId | undefined)[];
  };
}

export interface OptimizeWorkerResult {
  id: number;
  kind: OptimizeJob['kind'];
  ok: boolean;
  schedule?: Schedule;
  yEvents?: readonly YEvent[];
  frames?: readonly Timeline['frames'][number][];
  error?: { mean: number; max: number };
  cost?: { writes: number; events?: number; segments?: number; frames?: number };
  ms: number;
  message?: string;
}

interface WorkerScope {
  onmessage: ((ev: MessageEvent<OptimizeJob>) => void) | null;
  postMessage(msg: OptimizeWorkerResult): void;
}
const ctx = self as unknown as WorkerScope;

ctx.onmessage = (ev) => {
  const { id, kind, src, opts } = ev.data;
  const fb: Framebuffer = { width: 560, height: 384, data: src };
  try {
    const t0 = performance.now();
    if (kind === 'x1') {
      const r = optimizeX1(fb, {
        candidateModes: opts.candidateModes,
        subScreenByScanline: opts.subScreenByScanline,
        subScreenModes: opts.subScreenModes,
      });
      ctx.postMessage({ id, kind, ok: true, schedule: r.result, error: r.error, cost: r.cost, ms: performance.now() - t0 });
    } else if (kind === 'x2') {
      const r = optimizeX2(fb, {
        candidateModes: opts.candidateModes,
        maxSegmentsPerScanline: opts.maxSegmentsPerScanline,
      });
      ctx.postMessage({ id, kind, ok: true, schedule: r.result, error: r.error, cost: r.cost, ms: performance.now() - t0 });
    } else if (kind === 'y') {
      const r = optimizeY(fb, { baseMode: opts.baseMode, maxEvents: opts.maxEvents });
      ctx.postMessage({ id, kind, ok: true, yEvents: r.result, error: r.error, cost: r.cost, ms: performance.now() - t0 });
    } else {
      const modes = opts.frameModes;
      if (modes && modes.length >= 1) {
        // Carousel = one screen per sub-screen, in submode order, with
        // error feedback: each frame's source is the previous frame's source
        // minus that frame's rendered pixels, so consecutive frames cancel
        // instead of repeating the same pixel data.
        const frames: MemoryImage[] = [];
        let cur: Uint8Array = fb.data;
        for (let k = 0; k < modes.length; k++) {
          const mode = (modes[k] ?? opts.mode) as ConvertMode;
          const img = convertImage({ width: 560, height: 384, data: cur }, { ...opts, mode });
          frames.push(img);
          if (k < modes.length - 1) {
            const rendered = renderFrame(memoryFromImage(img), { mode, monitor: opts.monitor }).data;
            const next = new Uint8Array(cur.length);
            for (let p = 0; p < cur.length; p += 4) {
              for (let ch = 0; ch < 3; ch++) {
                // Complement feedback (as optimizeZTemporal): 2S - render, so B carries
                // what A could not represent instead of clipping to black.
                const v = 2 * cur[p + ch] - rendered[p + ch];
                next[p + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
              }
              next[p + 3] = 255;
            }
            cur = next;
          }
        }
        // Interleave swaps even memory rows between consecutive frames; the
        // frameModes path never reaches optimizeZTemporal, so do it here.
        if (opts.interleave) {
          for (let k = 0; k + 1 < frames.length; k++) swapEvenMemoryRows(frames[k], frames[k + 1], opts.mode);
        }
        ctx.postMessage({
          id,
          kind,
          ok: true,
          frames: frames.map((image) => ({ image })),
          cost: { writes: 0, frames: frames.length },
          ms: performance.now() - t0,
        });
      } else {
        const r = optimizeZTemporal(fb, {
          mode: opts.mode,
          algorithm: opts.algorithm,
          monitor: opts.monitor,
          mousetext: opts.mousetext,
          adjust: opts.adjust,
          interleave: opts.interleave,
        });
        ctx.postMessage({ id, kind, ok: true, frames: r.result.frames, error: r.error, cost: r.cost, ms: performance.now() - t0 });
      }
    }
  } catch (e) {
    ctx.postMessage({ id, kind, ok: false, ms: 0, message: e instanceof Error ? e.message : String(e) });
  }
};