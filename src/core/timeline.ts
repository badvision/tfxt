/**
 * Z-mode timelines: ordered frames for pseudo-color animation (switching
 * between modes at 60 FPS to create pseudo-colors).
 *
 * SPEC-ONLY: nothing in jace implements or models Z (docs/JACE_NOTES.md §e).
 * Pure data + pure render functions; the web UI drives playback. The 60 FPS
 * rate is metadata for the UI — the core renders frames on demand. (At 60
 * FPS, alternating [A, B] switches images 30x/sec — NTSC field-rate pairing,
 * which is what produces the pseudo-color.)
 *
 * Frame semantics:
 *  - `image` (keyframe): replaces the whole machine state.
 *  - `patch` (delta): sparse writes applied cumulatively on the previous
 *    frame's state, then `switches` overrides.
 *  - `schedule` / `charMap` override the frame's render options.
 * Frame order is preserved exactly.
 */

import { AppleIIMemory } from './memory.ts';
import { renderFrame } from './renderer.ts';
import type {
  Framebuffer,
  Timeline,
  TimelineFrameSpec,
  RenderOptions,
  MemoryImage,
} from './types.ts';

/** Product-spec playback rate (metadata for the UI). */
export const Z_PLAYBACK_FPS = 60;

function applyFrame(mem: AppleIIMemory, frame: TimelineFrameSpec): void {
  if (frame.image !== undefined) {
    const image: MemoryImage = frame.image;
    mem.main.set(image.main);
    mem.aux.set(image.aux);
    mem.switches = { ...image.switches };
    return;
  }
  if (frame.patch !== undefined) {
    for (const p of frame.patch) {
      mem.applyPatch(p.bank, p.address, p.value);
    }
  }
  if (frame.switches !== undefined) {
    mem.switches = { ...mem.switches, ...frame.switches };
  }
}

/**
 * Render every frame of a timeline, in order. Each frame is an independent
 * 560x384 RGBA framebuffer.
 */
export function renderTimeline(timeline: Timeline, options: RenderOptions = {}): Framebuffer[] {
  const mem = new AppleIIMemory();
  const out: Framebuffer[] = [];
  for (const frame of timeline.frames) {
    applyFrame(mem, frame);
    out.push(
      renderFrame(mem, {
        ...options,
        ...(frame.schedule !== undefined ? { schedule: frame.schedule } : {}),
        ...(frame.charMap !== undefined ? { charMap: frame.charMap } : {}),
        ...(frame.yEvents !== undefined ? { yEvents: frame.yEvents } : {}),
      }),
    );
  }
  return out;
}