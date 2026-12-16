/** Mode derivation + mixed-mode split helpers (jace configureVideoMode decode).
 *
 *  Lives apart from renderer.ts so yfetch.ts can derive line modes without
 *  importing the renderer (renderer imports the Y fetch simulator for Mode Y
 *  integration; a yfetch -> renderer -> yfetch cycle is not acceptable).
 */

import type { AppleIIMemory } from './memory.ts';
import type { ModeId, ScanlineModeId } from './types.ts';

export type DerivedMode = ModeId | 'mixed';

/** Derive the render mode from soft switches (jace decode). Mode 6 is never
 *  derived — it is mode 5 plus explicit RGB hi-bit gating; pass it via
 *  options.mode. */
export function deriveMode(mem: AppleIIMemory): DerivedMode {
  const sw = mem.switches;
  if (sw.textOn) return sw.col80 ? 1 : 0;
  if (sw.mixed) return 'mixed';
  if (sw.col80 && sw.dhires && sw.hires) return 5;
  if (sw.col80 && sw.dhires) return 3;
  if (sw.hires) return 4;
  return 2;
}

/** Graphics-side mode of a 'mixed' frame's top half (jace decode). */
export function graphicsModeFor(mem: AppleIIMemory): ScanlineModeId {
  const sw = mem.switches;
  if (sw.col80 && sw.dhires && sw.hires) return 5;
  if (sw.col80 && sw.dhires) return 3;
  if (sw.hires) return 4;
  return 2;
}

/** Text-side mode of a 'mixed' frame's bottom half. */
export function textModeFor(mem: AppleIIMemory): ScanlineModeId {
  return mem.switches.col80 ? 1 : 0;
}