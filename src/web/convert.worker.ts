/**
 * Background full-quality converter for the preview pipeline. The engine's
 * convertImage is synchronous and can take ~1s for some sources (e.g. solid
 * yellow into the hue-optimal leg), so while the provisional 'nearest'
 * render is on screen, this worker produces the selected algorithm's full
 * result (memory image + framebuffer + error stats) off the main thread;
 * preview.ts swaps the canvas in when it posts back. The engine is
 * DOM-free, so the same code runs here unmodified.
 */

import { convertImage, convertErrorOf, memoryFromImage, renderFrame } from '../core/index.ts';
import type {
  ConvertAlgorithm,
  ConvertMode,
  Framebuffer,
  MemoryImage,
  MonitorType,
  Schedule,
  SourceAdjust,
} from '../core/index.ts';

export interface WorkerJob {
  id: number;
  /** Copy-free: postMessage clones the source synchronously. */
  src: Uint8Array;
  opts: {
    mode: ConvertMode;
    algorithm: ConvertAlgorithm;
    monitor: MonitorType;
    adjust?: SourceAdjust;
    mousetext?: boolean;
    /** X1/X2 per-scanline / mid-scanline render schedule (preview.ts). */
    schedule?: Schedule;
  };
}

export interface WorkerResult {
  id: number;
  ok: boolean;
  image?: MemoryImage;
  fb?: Framebuffer;
  err?: { mean: number; max: number } | null;
  ms: number;
  message?: string;
}

// tsconfig.web.json carries the DOM lib only; at runtime `self` is the
// dedicated-worker scope, which is structurally the two members below.
interface WorkerScope {
  onmessage: ((ev: MessageEvent<WorkerJob>) => void) | null;
  postMessage(msg: WorkerResult): void;
}
const ctx = self as unknown as WorkerScope;

ctx.onmessage = (ev) => {
  const { id, src, opts } = ev.data;
  const fbSrc: Framebuffer = { width: 560, height: 384, data: src };
  try {
    const t0 = performance.now();
    const img = convertImage(fbSrc, opts);
    const err = convertErrorOf(fbSrc, img, opts);
    const fb = renderFrame(memoryFromImage(img), {
      mode: opts.mode,
      monitor: opts.monitor,
      charMap: opts.mode <= 1 && opts.mousetext ? 'altcharset' : 'normal',
      schedule: opts.schedule,
    });
    ctx.postMessage({
      id,
      ok: true,
      image: img,
      fb,
      err: { mean: err.mean, max: err.max },
      ms: performance.now() - t0,
    });
  } catch (e) {
    ctx.postMessage({ id, ok: false, ms: 0, message: e instanceof Error ? e.message : String(e) });
  }
};