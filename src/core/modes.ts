/** Mode derivation + mixed-mode split helpers (jace configureVideoMode decode).
 *
 *  Lives apart from renderer.ts so yfetch.ts can derive line modes without
 *  importing the renderer (renderer imports the Y fetch simulator for Mode Y
 *  integration; a yfetch -> renderer -> yfetch cycle is not acceptable).
 */

import type { AppleIIMemory } from './memory.ts';
import type { CharMapId, ModeId, ScanlineModeId, SoftSwitchState } from './types.ts';

/**
 * Explicit hybrid mode assignments are separate from the machine's live
 * soft-switch state.  Map a scheduled mode back to the Apple IIe video
 * pins needed to decode it, including the DGR/DHGR aliases AN3/DHIRES and
 * IOUDIS. PAGE2 and RAM-routing switches are preserved from the base state,
 * except 80STORE: it is reset because it aliases PAGE2 and must not inherit
 * stale CPU bank-routing state for video-line decoding.
 */
export function switchesForScanlineMode(
  base: SoftSwitchState,
  mode: ScanlineModeId,
  charMap?: CharMapId,
): SoftSwitchState {
  const sw = { ...base };
  sw.textOn = mode === 0 || mode === 1;
  sw.mixed = false;
  sw.hires = mode === 4 || mode === 5 || mode === 6;
  sw.col80 = mode === 1 || mode === 3 || mode === 5 || mode === 6;
  sw.dhires = mode === 3 || mode === 5 || mode === 6;
  sw.an3 = mode === 3 || mode === 5 || mode === 6;
  sw.ioudis = mode === 1 || mode === 3 || mode === 5 || mode === 6;
  // 80STORE disables the PAGE2 video-page alias.  It is not a DGR/HGR/DHGR
  // mode pin and must not be inherited by mode 3/4/5/6 line state.
  sw.store80 = false;
  if (charMap !== undefined) sw.altCharset = charMap === 'altcharset';
  return sw;
}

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