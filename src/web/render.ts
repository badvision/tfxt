/**
 * Framebuffer -> canvas plumbing and the frame source (live memory or the
 * Z-timeline cache).
 */

import { renderFrame, renderTimeline } from '../core/index.ts';
import type { Framebuffer } from '../core/index.ts';
import { BUFFER_HEIGHT, BUFFER_WIDTH, Z_PLAYBACK_FPS } from '../core/index.ts';
import { state, currentRenderOptions } from './state.ts';

export { BUFFER_WIDTH, BUFFER_HEIGHT };

let timelineCache: { sig: string; buffers: Framebuffer[] } | null = null;

export function invalidateTimelineCache(): void {
  timelineCache = null;
}

function timelineFrames(): Framebuffer[] {
  const { monitor, charMap, textPalette } = state;
  const sig = `${monitor}|${charMap}|${textPalette}|${state.timelineFrames.length}`;
  if (timelineCache === null || timelineCache.sig !== sig) {
    timelineCache = {
      sig,
      buffers: renderTimeline({ fps: Z_PLAYBACK_FPS, frames: state.timelineFrames }, { monitor, charMap, textPalette }),
    };
  }
  return timelineCache.buffers;
}

/** One rendered timeline frame (result-panel playback); null when empty. */
export function timelineFrameBuffer(index: number): Framebuffer | null {
  const buffers = timelineFrames();
  if (buffers.length === 0) return null;
  return buffers[Math.min(Math.max(0, index), buffers.length - 1)];
}

/** The framebuffer currently shown: timeline frame when scrubbing/playing,
 *  otherwise a live render of memory. */
export function currentFramebuffer(): Framebuffer {
  if (state.timelineCursor >= 0) {
    const buffers = timelineFrames();
    const idx = Math.min(state.timelineCursor, buffers.length - 1);
    if (idx >= 0) return buffers[idx];
  }
  return renderFrame(state.mem, currentRenderOptions());
}

const imageDataCache = new WeakMap<HTMLCanvasElement, ImageData>();

/** Blit a framebuffer into a 560x384 canvas. */
export function blit(canvas: HTMLCanvasElement, fb: Framebuffer): void {
  if (canvas.width !== BUFFER_WIDTH) canvas.width = BUFFER_WIDTH;
  if (canvas.height !== BUFFER_HEIGHT) canvas.height = BUFFER_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let img = imageDataCache.get(canvas);
  if (!img) {
    img = ctx.createImageData(BUFFER_WIDTH, BUFFER_HEIGHT);
    imageDataCache.set(canvas, img);
  }
  img.data.set(fb.data);
  ctx.putImageData(img, 0, 0);
}