/**
 * Hybrid mode schedules: X1 (per-scanline) and X2 (mid-scanline segments).
 *
 * SPEC-ONLY: jace has no per-scanline mode state machine and no region/
 * minimum-width rule (docs/JACE_NOTES.md §e). These types are pure data +
 * pure functions consumed by renderFrame; the web UI drives playback.
 *
 * X2 minimum region width is 4 bytes (opcode execution time); schedules
 * violating it are rejected by validateSchedule / the constructors below.
 */

import type { Schedule, X1Schedule, X2Schedule, X2Segment, ScanlineModeId, CharMapId } from './types.ts';
import { NATIVE_LINES } from './geometry.ts';

/** Minimum X2 region width in bytes. */
export const X2_MIN_WIDTH = 4;

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

/** Build a validated X1 schedule (per-scanline mode, 192 entries; optional
 *  per-scanline char-map override, same length). */
export function x1Schedule(
  modeByScanline: readonly ScanlineModeId[],
  charMapByScanline?: readonly CharMapId[],
  subScreenByScanline?: readonly number[],
  pageByScanline?: readonly (1 | 2)[],
): X1Schedule {
  if (modeByScanline.length !== NATIVE_LINES) {
    throw new ScheduleError(`X1 schedule must have exactly ${NATIVE_LINES} entries, got ${modeByScanline.length}`);
  }
  for (let y = 0; y < NATIVE_LINES; y++) {
    const m = modeByScanline[y];
    if (!Number.isInteger(m) || m < 0 || m > 6) {
      throw new ScheduleError(`X1 schedule entry ${y} is not a valid scanline mode (0-6): ${m}`);
    }
  }
  const out: X1Schedule = { kind: 'x1', modeByScanline: [...modeByScanline] };
  if (subScreenByScanline !== undefined) {
    if (subScreenByScanline.length !== NATIVE_LINES) {
      throw new ScheduleError(
        `X1 subScreenByScanline must have exactly ${NATIVE_LINES} entries, got ${subScreenByScanline.length}`,
      );
    }
    for (let y = 0; y < NATIVE_LINES; y++) {
      if (!Number.isInteger(subScreenByScanline[y]) || subScreenByScanline[y] < 0) {
        throw new ScheduleError(`X1 subScreenByScanline entry ${y} must be a non-negative integer`);
      }
    }
    out.subScreenByScanline = [...subScreenByScanline];
  }
  if (pageByScanline !== undefined) {
    if (pageByScanline.length !== NATIVE_LINES) {
      throw new ScheduleError(
        `X1 pageByScanline must have exactly ${NATIVE_LINES} entries, got ${pageByScanline.length}`,
      );
    }
    for (let y = 0; y < NATIVE_LINES; y++) {
      if (pageByScanline[y] !== 1 && pageByScanline[y] !== 2) {
        throw new ScheduleError(`X1 pageByScanline entry ${y} must be 1 or 2`);
      }
    }
    out.pageByScanline = [...pageByScanline];
  }
  if (charMapByScanline !== undefined) {
    if (charMapByScanline.length !== NATIVE_LINES) {
      throw new ScheduleError(
        `X1 charMapByScanline must have exactly ${NATIVE_LINES} entries, got ${charMapByScanline.length}`,
      );
    }
    for (let y = 0; y < NATIVE_LINES; y++) {
      const c = charMapByScanline[y];
      if (c !== 'normal' && c !== 'flash' && c !== 'altcharset') {
        throw new ScheduleError(`X1 charMapByScanline entry ${y} is not a CharMapId: ${String(c)}`);
      }
    }
    out.charMapByScanline = [...charMapByScanline];
  }
  return out;
}

/** Build a validated X2 schedule (mid-scanline segments, >= 4 bytes each). */
export function x2Schedule(segments: readonly X2Segment[]): X2Schedule {
  for (const seg of segments) {
    if (!Number.isInteger(seg.width) || seg.width < X2_MIN_WIDTH) {
      throw new ScheduleError(
        `X2 segment at byte ${seg.startByte} is ${seg.width} bytes wide; minimum is ${X2_MIN_WIDTH} (opcode execution time)`,
      );
    }
    if (!Number.isInteger(seg.startByte) || seg.startByte < 0 || seg.startByte >= 40) {
      throw new ScheduleError(`X2 segment startByte out of line range (0..39): ${seg.startByte}`);
    }
    if (!Number.isInteger(seg.mode) || seg.mode < 0 || seg.mode > 6) {
      throw new ScheduleError(`X2 segment mode out of range (0-6): ${seg.mode}`);
    }
    if (seg.subScreen !== undefined && (!Number.isInteger(seg.subScreen) || seg.subScreen < 0)) {
      throw new ScheduleError(`X2 segment subScreen must be a non-negative integer: ${seg.subScreen}`);
    }
    if (seg.page !== undefined && seg.page !== 1 && seg.page !== 2) {
      throw new ScheduleError(`X2 segment page must be 1 or 2: ${seg.page}`);
    }
  }
  return { kind: 'x2', segments: segments.map((s) => ({ ...s })) };
}

/** Validate a schedule (throws ScheduleError). Called by renderFrame. */
export function validateSchedule(schedule: Schedule): void {
  if (schedule.kind === 'x1') {
    x1Schedule(
      schedule.modeByScanline,
      schedule.charMapByScanline,
      schedule.subScreenByScanline,
      schedule.pageByScanline,
    );
  } else if (schedule.kind === 'x2') {
    x2Schedule(schedule.segments);
  } else {
    throw new ScheduleError('Unknown schedule kind');
  }
}

/** X1: mode for a native scanline. */
export function scheduleModeForScanline(schedule: Schedule, y: number): ScanlineModeId | undefined {
  if (schedule.kind !== 'x1') return undefined;
  return y >= 0 && y < NATIVE_LINES ? schedule.modeByScanline[y] : undefined;
}

/**
 * X2: mode governing byte offset x in a line (pairs are attributed by their
 * first byte). Later overlapping segments win. Returns undefined when no
 * segment covers the byte (uncovered bytes render black).
 */
/** X1 explicit page choice for a native scanline. */
export function schedulePageForScanline(schedule: Schedule, y: number): 1 | 2 | undefined {
  if (schedule.kind !== 'x1') return undefined;
  return y >= 0 && y < NATIVE_LINES ? schedule.pageByScanline?.[y] : undefined;
}

/** X2 explicit page choice for a byte offset. */
export function schedulePageForByte(schedule: Schedule, x: number): 1 | 2 | undefined {
  if (schedule.kind !== 'x2') return undefined;
  for (const seg of schedule.segments) {
    if (x >= seg.startByte && x < seg.startByte + seg.width) return seg.page;
  }
  return undefined;
}

export function scheduleSubScreenForByte(schedule: Schedule, x: number): number | undefined {
  if (schedule.kind !== 'x2') return undefined;
  if (!Number.isInteger(x) || x < 0 || x >= 40) return undefined;
  const family = (mode: ScanlineModeId): 'text' | 'gr' | 'hi' =>
    mode <= 1 ? 'text' : mode <= 3 ? 'gr' : 'hi';
  let segmentIndex = 0;
  for (const seg of schedule.segments) {
    if (x >= seg.startByte && x < seg.startByte + seg.width) {
      if (seg.subScreen !== undefined) return seg.subScreen;
      if (schedule.segments.length === 2) {
        const other = schedule.segments[segmentIndex === 0 ? 1 : 0];
        if (family(seg.mode) === family(other.mode)) return segmentIndex;
      }
      return undefined;
    }
    segmentIndex++;
  }
  return undefined;
}

export function scheduleModeForByte(schedule: Schedule, x: number): ScanlineModeId | undefined {
  if (schedule.kind !== 'x2') return undefined;
  let mode: ScanlineModeId | undefined;
  for (const seg of schedule.segments) {
    if (x >= seg.startByte && x < seg.startByte + seg.width) {
      mode = seg.mode;
    }
  }
  return mode;
}