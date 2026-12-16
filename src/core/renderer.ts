/**
 * The rendering core: a faithful port of jace's VideoNTSC render pipeline
 * (docs/JACE_NOTES.md §b/§c; jace/apple2e/VideoNTSC.java, VideoDHGR.java).
 *
 * Pipeline per native scanline (192 per frame):
 *  1. mode writer packs the line's bytes into 20 x 28-bit words plus
 *     per-7px-group colorActive/useColor masks (jace display* methods);
 *  2. renderScanline converts the whole line: each pixel takes a 7-bit
 *     pattern from a continuous bit stream straddling word boundaries
 *     (3 bits per side; 2 in hi-res mode), color = palette[i%4][pattern],
 *     monochrome groups use bit 3 of the pattern (black/white).
 * Each native scanline occupies 2 buffer rows (double height).
 *
 * Mode 7 is SPEC-ONLY (no jace oracle): 4-bit chunky pixels rendered
 * directly, no NTSC straddle.
 *
 * DOM-free: pure typed arrays, no browser imports.
 */

import { AppleIIMemory } from './memory.ts';
import { CHAR_MAP1, CHAR_MAP2, CHAR_MAP3 } from './tables.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT, NATIVE_LINES, mode7PixelX } from './geometry.ts';
import { setPixel } from './palettes.ts';
import { loadGlyphSource, loadPaletteSource } from './data-loader.ts';
import {
  WRITERS,
  rowAddressFor,
  emitScanline,
  newScanlineState,
  mode7NibbleARGB,
} from './colors.ts';
import type { RenderContext } from './colors.ts';
import type {
  Framebuffer,
  RenderOptions,
  ScanlineModeId,
  CharMapId,
  Schedule,
} from './types.ts';
import {
  validateSchedule,
  scheduleModeForByte,
  scheduleSubScreenForByte,
  schedulePageForScanline,
  schedulePageForByte,
} from './schedule.ts';
import { simulateYFetch } from './yfetch.ts';
import type { YMode, YScanlineOutput } from './yfetch.ts';
import { deriveMode, graphicsModeFor, switchesForScanlineMode, textModeFor } from './modes.ts';

// ---- mode 7 (SPEC-ONLY, no jace oracle) ----------------------------------------

/** Mode 7: 96 data rows x 80 bytes at $0400 + r*80 (linear; spec-only
 *  layout choice). Each byte = two 4-bit pixels, high nibble left. Pixel
 *  width 3.5 via cumulative rounding; 4 buffer rows per data row; flat
 *  16-color palette, no NTSC straddle. */
function renderMode7(ctx: RenderContext, fb: Uint8Array): void {
  const pal = ctx.palette.flatPalette16RGB;
  for (let r = 0; r < 96; r++) {
    const base = 0x0400 + r * 80;
    for (let byteIdx = 0; byteIdx < 80; byteIdx++) {
      const b = ctx.mem.main[base + byteIdx] & 0xff;
      for (const [nib, k] of [
        [(b >> 4) & 0xf, byteIdx * 2],
        [b & 0xf, byteIdx * 2 + 1],
      ] as const) {
        const x0 = mode7PixelX(k);
        const x1 = mode7PixelX(k + 1);
        const argb = mode7NibbleARGB(pal, nib);
        for (let dy = 0; dy < 4; dy++) {
          const rowOff = ((r * 4 + dy) * BUFFER_WIDTH) << 2;
          for (let x = x0; x < x1; x++) {
            setPixel(fb, rowOff + (x << 2), argb);
          }
        }
      }
    }
  }
}

// Mode derivation (deriveMode/DerivedMode) lives in ./modes.ts: yfetch.ts
// imports it there, and renderer.ts imports the Y fetch simulator, so keeping
// the helper in renderer.ts would form an import cycle.

// ---- frame rendering -------------------------------------------------------------

function buildContext(mem: AppleIIMemory, options: RenderOptions): RenderContext {
  const glyphs = options.glyphs ?? loadGlyphSource();
  const palette = options.palette ?? loadPaletteSource();
  const charMap: CharMapId = options.charMap ?? (mem.switches.altCharset ? 'altcharset' : 'normal');
  return {
    mem,
    glyphs,
    palette,
    charMap: charMap === 'normal' ? CHAR_MAP1 : charMap === 'flash' ? CHAR_MAP2 : CHAR_MAP3,
    activePalette: options.textPalette ? palette.textPaletteARGB : palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true,
  };
}

/**
 * Render one frame. Always returns a 560x384 RGBA framebuffer regardless of
 * mode. See API.md for the full option surface.
 */
export function renderFrame(mem: AppleIIMemory, options: RenderOptions = {}): Framebuffer {
  const ctx = buildContext(mem, options);
  const fb = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  const schedule = options.schedule;
  if (schedule !== undefined) validateSchedule(schedule);

  const derived = options.mode === undefined || options.mode === 'auto' ? deriveMode(mem) : options.mode;
  const monitor = options.monitor ?? 'ntsc';

  if (derived === 7) {
    renderMode7(ctx, fb);
    return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: fb };
  }
  // After the mode-7 early return, `derived` is ModeId(0-6) | 'mixed'.
  const scanlineBase: ScanlineModeId = derived === 'mixed' ? 0 : derived;

  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  // X2 (spec-only): per-word packing flag — DHIRES-off segment words (modes
  // 0-2, 4) use the 2-bit straddle stream, DHIRES-on words (modes 3, 5/6)
  // the 3-bit one. Segments are validated >= 4 bytes; word-aligned (even) segment
  // starts pack cleanly, odd starts take the first byte's packing (documented
  // approximation).
  let wordHires: Uint8Array | undefined;
  if (schedule !== undefined && schedule.kind === 'x2') {
    wordHires = new Uint8Array(20);
    for (let s = 0; s < 20; s++) {
      const m = scheduleModeForByte(schedule, s * 2);
      wordHires[s] = m === 3 || m === 5 || m === 6 ? 0 : 1;
    }
  }

  // Mode Y: mid-scanline event stream. One simulation per frame (the simulator
  // copies memory internally); its per-scanline word state replaces the static
  // writer loop. Empty/absent yEvents = byte-identical static path.
  const yEvents = options.yEvents;
  let yLines: readonly YScanlineOutput[] | undefined;
  if (yEvents !== undefined && yEvents.length > 0) {
    // mode 7 already returned above; deriveMode never yields 7, so options.mode
    // is a YMode here.
    const yMode: YMode | 'auto' =
      options.mode === undefined || options.mode === 'auto' ? 'auto' : (options.mode as YMode);
    yLines = simulateYFetch(mem, yEvents, {
      mode: yMode,
      schedule,
      charMap: options.charMap ?? 'normal',
      glyphs: ctx.glyphs,
    });
  }

  for (let y = 0; y < NATIVE_LINES; y++) {
    st.words.fill(0);
    st.colorActive.fill(0);
    st.useColor.fill(0);
    st.extraHalfBit = false;

    // Effective mode + byte-range override for this scanline (X1/X2).
    let mode: ScanlineModeId;
    let lineWordHires: Uint8Array | undefined;
    if (yLines !== undefined) {
      // Mode Y path: word state comes from the fetch simulator.
      const line = yLines[y];
      st.words.set(line.words);
      st.colorActive.set(line.colorActive);
      st.useColor.set(line.useColor);
      mode = line.mode;
      lineWordHires = line.wordHires;
    } else if (schedule !== undefined && schedule.kind === 'x1') {
      mode = schedule.modeByScanline[y];
    } else if (derived === 'mixed') {
      mode = y < 160 ? graphicsModeFor(mem) : textModeFor(mem);
    } else {
      mode = scanlineBase;
    }

    if (yLines === undefined) {
      let lineCharMap: CharMapId | undefined;
      if (schedule !== undefined && schedule.kind === 'x1' && schedule.charMapByScanline !== undefined) {
        const cm = schedule.charMapByScanline[y];
        lineCharMap = cm;
        ctx.charMap = cm === 'flash' ? CHAR_MAP2 : cm === 'altcharset' ? CHAR_MAP3 : CHAR_MAP1;
      }
      if (schedule !== undefined && schedule.kind === 'x2') {
        // Per-byte writer selection; uncovered bytes stay black. Lo-res modes
        // (2/3) are per-byte writers; pair writers skip odd x internally.
        for (let x = 0; x < 40; x++) {
            const segMode = scheduleModeForByte(schedule, x);
            if (segMode !== undefined) {
              const segSwitches = switchesForScanlineMode(mem.switches, segMode);
              const segSub = scheduleSubScreenForByte(schedule, x);
              const explicitPage = schedulePageForByte(schedule, x);
              const page = explicitPage ?? (segSub !== undefined
                ? (segSub > 0 ? 2 : 1)
                : undefined);
              WRITERS[segMode](ctx, st, rowAddressFor(mem, segMode, y, segSwitches, page), x, y);
            }
        }
      } else if (schedule !== undefined && schedule.kind === 'x1') {
        const lineSwitches = switchesForScanlineMode(mem.switches, mode, lineCharMap);
        const subScreen = schedule !== undefined && schedule.kind === 'x1'
          ? schedule.subScreenByScanline?.[y]
          : undefined;
        const explicitPage = schedule !== undefined && schedule.kind === 'x1'
          ? schedulePageForScanline(schedule, y)
          : undefined;
        const page = explicitPage ?? (subScreen !== undefined
          ? (subScreen > 0 ? 2 : 1)
          : undefined);
        const rowAddress = rowAddressFor(mem, mode, y, lineSwitches, page);
        const writer = WRITERS[mode];
        // Modes 2/3 pack one byte per call (even AND odd offsets); every other
        // mode consumes byte pairs and ignores odd x.
        const step = mode === 2 || mode === 3 ? 1 : 2;
        for (let x = 0; x < 40; x += step) {
          writer(ctx, st, rowAddress, x, y);
        }
      } else {
        // Plain/mixed rendering derives the pin state for the effective mode.
        // This is required for explicit mode 3/4 rendering when the caller's
        // live switches came from a stale DHGR/DGR setup; those switches must
        // not leak into the selected line.
        const lineSwitches = switchesForScanlineMode(mem.switches, mode);
        const rowAddress = rowAddressFor(mem, mode, y, lineSwitches);
        const writer = WRITERS[mode];
        // Modes 2/3 pack one byte per call (even AND odd offsets); every other
        // mode consumes byte pairs and ignores odd x.
        const step = mode === 2 || mode === 3 ? 1 : 2;
        for (let x = 0; x < 40; x += step) {
          writer(ctx, st, rowAddress, x, y);
        }
      }
    }

    // jace hiresMode = !DHIRES (VideoDHGR.java:620): false for the DHIRES-on
    // modes 3/5/6 (dlores dispatch requires DHIRES on, VideoDHGR.java:604-615),
    // true for the DHIRES-off modes 0-2, 4.
    const hiresMode = mode !== 3 && mode !== 5 && mode !== 6;
    const hiBitGating = ctx.enableVideo7 && monitor === 'rgb' && mode === 6;
    emitScanline(
      ctx.activePalette,
      ctx.black,
      ctx.white,
      st,
      row,
      hiresMode,
      hiBitGating,
      yLines !== undefined ? lineWordHires : wordHires,
    );

    // Double height: each native scanline occupies 2 buffer rows.
    for (let dy = 0; dy < 2; dy++) {
      const rowOff = ((y * 2 + dy) * BUFFER_WIDTH) << 2;
      for (let x = 0; x < BUFFER_WIDTH; x++) {
        setPixel(fb, rowOff + (x << 2), row[x]);
      }
    }
  }

  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: fb };
}


/** Convenience: read a pixel as [r, g, b, a]. */
export function getPixel(fb: Framebuffer, x: number, y: number): [number, number, number, number] {
  const off = (y * fb.width + x) << 2;
  return [fb.data[off], fb.data[off + 1], fb.data[off + 2], fb.data[off + 3]];
}