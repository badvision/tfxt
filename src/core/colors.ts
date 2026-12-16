/**
 * Shared color computation: the jace-exact byte->word->pixel color math.
 *
 * Extracted verbatim from renderer.ts so the RGB->mode converter (convert.ts)
 * can PREDICT rendered colors (artifact phase, straddle tails, hi-bit gating,
 * aux/main interleave) without full renders, while renderFrame keeps using the
 * exact same code paths. Nothing here may be re-derived elsewhere: convert.ts
 * predicts through `emitScanline` + the WRITERS below.
 *
 * DOM-free: pure typed arrays, no browser imports.
 */

import type { AppleIIMemory } from './memory.ts';
import {
  HGR_TO_DHGR,
  HGR_TO_DHGR_BW,
  textOffset,
  hiresOffset,
} from './tables.ts';
import type { ScanlineModeId, GlyphSource, PaletteSource, SoftSwitchState } from './types.ts';

/** Per-scanline word/mask state (jace VideoNTSC fields). */
export interface ScanlineState {
  words: Int32Array; // 20 x 28-bit words
  colorActive: Uint8Array; // 80 groups
  useColor: Uint8Array; // 80 groups (DHGR hi-bit capture)
  extraHalfBit: boolean; // hi-res carry across byte pairs
}

export interface RenderContext {
  mem: AppleIIMemory;
  glyphs: GlyphSource;
  palette: PaletteSource;
  charMap: Int32Array;
  activePalette: readonly (readonly number[])[];
  black: number;
  white: number;
  /** jace enableVideo7 (default true); gates mode-6 hi-bit rendering. */
  enableVideo7: boolean;
}

// ---- writers (jace VideoDHGR.java ports) --------------------------------------

function showDhgr(st: ScanlineState, byteX: number, word: number): void {
  const pos = byteX >> 1;
  st.colorActive[pos * 4] = 1;
  st.colorActive[pos * 4 + 1] = 1;
  st.colorActive[pos * 4 + 2] = 1;
  st.colorActive[pos * 4 + 3] = 1;
  st.words[pos] = word & 0xfffffff;
}

function showBw(st: ScanlineState, byteX: number, word: number): void {
  const pos = byteX >> 1;
  st.colorActive[pos * 4] = 0;
  st.colorActive[pos * 4 + 1] = 0;
  st.colorActive[pos * 4 + 2] = 0;
  st.colorActive[pos * 4 + 3] = 0;
  st.words[pos] = word;
}

/** jace displayHires — mode 4. Main memory only; HGR_TO_DHGR pair table with
 *  the extraHalfBit attribute carry across byte pairs. */
export function displayHires(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number): void {
  if ((xOffset & 1) === 1 || xOffset < 0 || xOffset > 39) return;
  const b1 = ctx.mem.main[rowAddress + xOffset] & 0xff;
  const b2 = ctx.mem.main[rowAddress + xOffset + 1] & 0xff;
  const dhgrWord = HGR_TO_DHGR[(st.extraHalfBit && xOffset > 0 ? b1 | 0x0100 : b1) * 256 + b2];
  st.extraHalfBit = (dhgrWord & 0x10000000) !== 0;
  showDhgr(st, xOffset, dhgrWord);
}

/** jace displayDoubleHires — modes 5/6. Aux+main at the same address; each
 *  bank's byte supplies 7 contiguous pixels (aux,main,aux,main order).
 *  Byte bit 7 is captured into useColor (hi-bit gating) and discarded from
 *  the color pattern. */
export function displayDoubleHires(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number): void {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const b1 = ctx.mem.aux[rowAddress + xOffset] & 0xff;
  const b2 = ctx.mem.main[rowAddress + xOffset] & 0xff;
  const b3 = ctx.mem.aux[rowAddress + xOffset + 1] & 0xff;
  const b4 = ctx.mem.main[rowAddress + xOffset + 1] & 0xff;
  const useColOffset = xOffset << 1;
  st.useColor[useColOffset] = (b1 & 0x80) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 1] = (b2 & 0x80) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 2] = (b3 & 0x80) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 3] = (b4 & 0x80) !== 0 ? 1 : 0;
  const dhgrWord = (b1 & 0x7f) | ((b2 & 0x7f) << 7) | ((b3 & 0x7f) << 14) | ((b4 & 0x7f) << 21);
  showDhgr(st, xOffset, dhgrWord);
}

function loresNibble(data: number, y: number): number {
  return (y & 7) < 4 ? data & 15 : data >> 4;
}

/** jace displayLores — mode 2. Main memory; low nibble colors the top 4
 *  scanlines of the text row, high nibble the bottom 4. Deposit is the
 *  JACE_NOTES §b nibble packing at absolute bit positions (even byte fills
 *  bits 0-13, odd byte bits 14-27; complementary masks in jace, equivalent
 *  to OR-ing into a zeroed word). Consumed by emitScanline with <<2, a
 *  2-bit straddle from the previous word's bits 26-27, and the next word's
 *  low 3 bits injected at stream bit 9 after pixel 20 (VideoNTSC.java:265-278,
 *  293; hiresMode = !DHIRES is TRUE for lo-res words, VideoDHGR.java:620).
 *  Mirrored in yfetch.ts. */
export function displayLores(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number, y: number): void {
  if (xOffset < 0) return;
  const data = loresNibble(ctx.mem.main[rowAddress + xOffset] & 0xff, y);
  const pos = xOffset >> 1;
  st.colorActive[xOffset * 2] = 1;
  st.colorActive[xOffset * 2 + 1] = 1;
  if ((xOffset & 1) === 0) {
    st.words[pos] |= data | (data << 4) | (data << 8) | ((data & 3) << 12);
  } else {
    st.words[pos] |= ((data & 12) << 12) | (data << 16) | (data << 20) | (data << 24);
  }
}

/** jace displayDoubleLores — mode 3. Aux (c1) + main (c2) at the same
 *  address; each bank contributes one 4-bit color per 4-px cell. Deposit is
 *  the JACE_NOTES §b packing at absolute bit positions (see displayLores). */
export function displayDoubleLores(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number, y: number): void {
  if (xOffset < 0) return;
  const pos = xOffset >> 1;
  st.colorActive[xOffset * 2] = 1;
  st.colorActive[xOffset * 2 + 1] = 1;
  const c1 = loresNibble(ctx.mem.aux[rowAddress + xOffset] & 0xff, y);
  const c2 = loresNibble(ctx.mem.main[rowAddress + xOffset] & 0xff, y);
  if ((xOffset & 1) === 0) {
    let pat = c1 | ((c1 & 7) << 4);
    pat |= c2 << 7 | ((c2 & 7) << 11);
    st.words[pos] = pat;
  } else {
    let extra = ((c1 & 12) << 12) | (c1 << 16) | ((c1 & 1) << 20);
    extra |= ((c2 & 12) << 19) | (c2 << 23) | ((c2 & 1) << 27);
    st.words[pos] |= extra;
  }
}

/** jace displayText — mode 0. Char map -> ROM glyph, HGR_TO_DHGR_BW doubling
 *  (14 px per char), monochrome. The deposited word is the RAW table word:
 *  jace's source path has no shift anywhere (VideoDHGR.java:569-570 passes
 *  HGR_TO_DHGR_BW[b1][b2] straight to showBW; VideoNTSC.java:143-151 stores
 *  it raw; VideoDHGR.java:122-123 builds it raw). Mirrored in yfetch.ts
 *  decodeByte. */
export function displayText(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number, y: number): void {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const yOffset = y & 7;
  const c1 = ctx.charMap[ctx.mem.main[rowAddress + xOffset] & 0xff];
  const c2 = ctx.charMap[ctx.mem.main[rowAddress + xOffset + 1] & 0xff];
  const b1 = ctx.glyphs.glyph(c1)[yOffset];
  const b2 = ctx.glyphs.glyph(c2)[yOffset];
  showBw(st, xOffset, HGR_TO_DHGR_BW[(b1 & 0xff) * 256 + (b2 & 0xff)]);
}

/** jace displayText80 — mode 1. Aux = left char of each pair, main = right;
 *  raw (undoubled) 7-bit glyph rows, 7 px per char, monochrome. */
export function displayText80(ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number, y: number): void {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const yOffset = y & 7;
  const c1 = ctx.charMap[ctx.mem.aux[rowAddress + xOffset] & 0xff];
  const c2 = ctx.charMap[ctx.mem.main[rowAddress + xOffset] & 0xff];
  const c3 = ctx.charMap[ctx.mem.aux[rowAddress + xOffset + 1] & 0xff];
  const c4 = ctx.charMap[ctx.mem.main[rowAddress + xOffset + 1] & 0xff];
  const bits =
    (ctx.glyphs.glyph(c1)[yOffset] & 0x7f) |
    ((ctx.glyphs.glyph(c2)[yOffset] & 0x7f) << 7) |
    ((ctx.glyphs.glyph(c3)[yOffset] & 0x7f) << 14) |
    ((ctx.glyphs.glyph(c4)[yOffset] & 0x7f) << 21);
  showBw(st, xOffset, bits);
}

export type Writer = (ctx: RenderContext, st: ScanlineState, rowAddress: number, xOffset: number, y: number) => void;

export const WRITERS: Record<ScanlineModeId, Writer> = {
  0: displayText,
  1: displayText80,
  2: displayLores,
  3: displayDoubleLores,
  4: displayHires,
  5: displayDoubleHires,
  6: displayDoubleHires,
};

/** Row address for a mode's writer at native scanline y. */
export function rowAddressFor(
  mem: AppleIIMemory,
  mode: ScanlineModeId,
  y: number,
  switches: SoftSwitchState = mem.switches,
  page?: 1 | 2,
): number {
  if (mode <= 3) {
    const page2 = page === 2 || (page === undefined && switches.page2 && !switches.store80);
    return textOffset(y >> 3) + (page2 ? 0x0800 : 0x0400);
  }
  const hiresPage2 = page === 2 || (page === undefined && switches.page2 && !switches.store80);
  return hiresOffset(y) + (hiresPage2 ? 0x4000 : 0x2000);
}

export function newScanlineState(): ScanlineState {
  return {
    words: new Int32Array(20),
    colorActive: new Uint8Array(80),
    useColor: new Uint8Array(80),
    extraHalfBit: false,
  };
}

/**
 * Convert word-buffer state into 560 ARGB pixels for one native scanline
 * (jace VideoNTSC.java:249-308 port).
 *
 * @param hiresMode true for DHIRES-off words (modes 0-2, 4): 2-bit straddle and
 *   <<9 tail inject; false for DHIRES-on words (modes 3, 5/6): 3-bit straddle
 *   and <<10 (VideoNTSC.java:265-278,293; VideoDHGR.java:620).
 * @param hiBitGating mode-6 RGB gating: groups whose source byte hi-bit is 0
 *   render monochrome (jace `mixed && !hiresMode && !useColor[]`).
 * @param wordHires X2 (spec-only): per-word packing flag; 1 for DHIRES-off
 *   segment words, 0 for DHIRES-on. Undefined outside X2.
 * @param sFrom/sTo word range to emit (default whole line); straddle/add
 *   context reads neighboring words regardless of range.
 * @param colFrom/colTo column range within the emitted words (default 0-28);
 *   lets callers score a single 7px group without emitting the whole line.
 */
export function emitScanline(
  activePalette: readonly (readonly number[])[],
  black: number,
  white: number,
  st: ScanlineState,
  row: Int32Array,
  hiresMode: boolean,
  hiBitGating: boolean,
  wordHires?: Uint8Array,
  sFrom = 0,
  sTo = 20,
  colFrom = 0,
  colTo = 28,
): void {
  const { words, colorActive, useColor } = st;
  let isBW = false; // persists across the 7 pixels of a group (jace semantics)
  for (let s = sFrom; s < sTo; s++) {
    const hm = wordHires !== undefined ? wordHires[s] === 1 : hiresMode;
    // Per-line fetch, jace-exact: add = (s < 19) ? scanline[s+1] & 7 : 0
    // (VideoNTSC.java); the last word's tail inject uses add 0.
    // Adjudicated 2026-12-13: on solid fills this add=0 tail is what makes
    // x=558/559 dark (black for a blue fill). It is jace-faithful, not a
    // defect: a jace capture of the same convert-produced solid-blue memory
    // (tools/refshots/engm5blueconv.png) renders the identical black edge,
    // full-frame diff 0. The yellow-ish edge line in engm5yellow.png is the
    // same tail over different word-19 bytes, i.e. content-dependent.
    const add = s < 19 ? words[s + 1] & 7 : 0;
    const c0 = s === sFrom ? colFrom : 0;
    const c1 = s === sTo - 1 ? colTo : 28;
    // Windowed emit: a window starting mid-word must begin with the bit
    // state the full-row emit would have at that column (straddle bits in,
    // next-word `add` injected past pixel 20), or every pixel in the window
    // scores against the wrong 7-bit color.
    // jace's per-line render leaves the straddle-only head columns
    // unwritten (no scanline[-1]); the zero-straddle window reproduces
    // that: captures show background there, and on solid white the
    // convert-side row choice keeps the head white.
    const prevWord = s > 0 ? words[s - 1] : 0;
    const full = hm
      ? (words[s] << 2) | ((prevWord >> 26) & 3)
      : (words[s] << 3) | ((prevWord >> 25) & 7);
    const inj = add << (hm ? 9 : 10);
    let bits: number = c0 <= 20
      ? full >>> c0
      : ((full >>> 21) | inj) >>> (c0 - 21);
    let bc = s * 4 + ((c0 / 7) | 0);
    for (let i = c0; i < c1; i++) {
      if (i % 7 === 0) {
        isBW = !colorActive[bc] || (hiBitGating && !useColor[bc]);
        bc++;
      }
      const argb = isBW
        ? (bits & 0x8) === 0
          ? black
          : white
        : activePalette[i % 4][bits & 0x7f];
      row[s * 28 + i] = argb;
      bits >>= 1;
      // Straddle tail: past pixel 20 the color window takes the next
      // word's 3 add bits into the stream (shift 9 DHIRES-off modes 0-2/4,
      // shift 10 DHIRES-on modes 3/5/6; VideoNTSC.java:293).
      if (i === 20) bits |= inj;
    }
  }
}

/** Mode 7 pixel color: flat 16-color palette entry as opaque ARGB (shared by
 *  renderMode7 and the converter's mode-7 prediction). */
export function mode7NibbleARGB(pal: readonly (readonly [number, number, number])[], nib: number): number {
  const [pr, pg, pb] = pal[nib];
  return (0xff << 24) | (pr << 16) | (pg << 8) | pb;
}