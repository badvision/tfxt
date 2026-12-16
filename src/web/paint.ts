/**
 * Painting hit-testing: buffer pixel (x, y) -> memory write target.
 *
 * Pure functions over AppleIIMemory — no DOM, node-testable. All address
 * math mirrors the engine's video scanner (renderer.ts writers +
 * rowAddressFor) so what you paint is what renderFrame reads:
 *
 *  - The scanner reads PHYSICAL main/aux directly; CPU-side 80STORE/RAMWRT
 *    remapping never affects video. Page selection is videoPage2
 *    (PAGE2 && !80STORE): text/lo-res $0400 vs $0800, hi-res $2000 vs $4000.
 *  - Mode 0 text: main only. Mode 1: aux = even char columns, main = odd.
 *  - Mode 2 lo-res: main only; low nibble = top 4 scanlines of the text
 *    row, high nibble = bottom 4 (two lo-res rows share one text row).
 *  - Mode 3 dlo-res: aux + main at the same address.
 *  - Mode 4 hires: main only, bytes in the non-linear DRAM layout
 *    (hiresOffset); each byte = 7 pixel bits + bit 7 attribute; pixels are
 *    doubled (2 buffer px each) through the HGR_TO_DHGR word stream.
 *  - Modes 5/6 DHGR: aux + main at the same address; each byte supplies 7
 *    contiguous pixels (aux, main, aux, main per byte pair).
 *  - Mode 7: main, linear $0400 + r*80; each byte = two 4-bit pixels.
 *
 * Hires/DHGR pixel indexing inverts the engine's NTSC word packing,
 * including its straddle carry (mode 4: 2 bits, modes 5/6: 3 bits): the
 * first buffer pixels of a 28-px word show the previous word's top bits.
 */

import type { AppleIIMemory } from '../core/index.ts';
import { textOffset, hiresOffset, mode7PixelX } from '../core/index.ts';

export type Bank = 'main' | 'aux';

export interface TextTarget {
  kind: 'text';
  bank: Bank;
  addr: number;
}
export interface LoresTarget {
  kind: 'lores';
  addr: number;
  /** true = high nibble (bottom 4 scanlines of the text row). */
  high: boolean;
}
export interface BitTarget {
  kind: 'bit';
  bank: Bank;
  addr: number;
  /** 0-6 pixel bit, 7 attribute (hires). */
  bit: number;
}
export interface NibbleTarget {
  kind: 'nibble';
  addr: number;
  high: boolean;
}
export type PaintTarget = TextTarget | LoresTarget | BitTarget | NibbleTarget;

/** Video-page bases for the currently selected page. */
export function pageBases(mem: AppleIIMemory): { text: number; hires: number } {
  const p2 = mem.videoPage2;
  return { text: p2 ? 0x0800 : 0x0400, hires: p2 ? 0x4000 : 0x2000 };
}

/** Mode 0/1 text. Cell 14 px (mode 0) or 7 px (mode 1) wide, 16 px tall. */
export function textTarget(mem: AppleIIMemory, mode: 0 | 1, x: number, y: number): TextTarget | null {
  const colW = mode === 0 ? 14 : 7;
  const cols = mode === 0 ? 40 : 80;
  if (x < 0 || y < 0 || x >= 560 || y >= 384) return null;
  const col = Math.floor(x / colW);
  if (col >= cols) return null;
  const trow = Math.floor(y / 16);
  if (trow >= 24) return null;
  const base = pageBases(mem).text;
  if (mode === 0) {
    return { kind: 'text', bank: 'main', addr: base + textOffset(trow) + col };
  }
  // Mode 1: even char columns live in aux, odd in main; one byte per pair.
  return {
    kind: 'text',
    bank: col % 2 === 0 ? 'aux' : 'main',
    addr: base + textOffset(trow) + Math.floor(col / 2),
  };
}

/** Mode 2 lo-res. 40x48 cells of 14x8 px; nibble split per 8-px row. */
export function loresTarget(mem: AppleIIMemory, x: number, y: number): LoresTarget | null {
  if (x < 0 || y < 0 || x >= 560 || y >= 384) return null;
  const col = Math.floor(x / 14);
  const h = Math.floor(y / 8); // 48 half-rows
  if (col >= 40 || h >= 48) return null;
  return {
    kind: 'lores',
    addr: pageBases(mem).text + textOffset(h >> 1) + col,
    high: (h & 1) === 1,
  };
}

/**
 * Mode 4 hi-res. Byte pairs feed a 28-bit word; the stream straddles by 2
 * bits (stream bits 0-1 of each word show the previous word's top 2 bits,
 * i.e. the previous pair's second byte bit 6, doubled into word bits
 * 26-27 by HGR_TO_DHGR).
 */
export function hiresTarget(
  mem: AppleIIMemory,
  x: number,
  y: number,
  attr = false,
): BitTarget | null {
  if (x < 0 || y < 0 || x >= 560 || y >= 384) return null;
  const s = Math.floor(x / 28); // word index 0..19
  if (s >= 20) return null;
  const i = x - s * 28; // pixel within word 0..27
  const addr0 = pageBases(mem).hires + hiresOffset(Math.floor(y / 2)) + s * 2;
  if (i < 2) {
    // Straddle region: shows the PREVIOUS word's top 2 bits (stream bits
    // 0-1), which come from the previous pair's second byte bit 6
    // (HGR_TO_DHGR doubles it into word bits 26-27). One word back.
    return { kind: 'bit', bank: 'main', addr: addr0 - 1, bit: 6 };
  }
  const j = i - 2;
  const byteIdx = Math.floor(j / 14); // 0 = even byte, 1 = odd byte
  if (attr) return { kind: 'bit', bank: 'main', addr: addr0 + byteIdx, bit: 7 };
  return { kind: 'bit', bank: 'main', addr: addr0 + byteIdx, bit: Math.floor((j % 14) / 2) };
}

/**
 * Modes 5/6 DHGR. Bytes aux[2s], main[2s], aux[2s+1], main[2s+1] each feed
 * 7 contiguous pixels of a 28-bit word; straddle carry is 3 bits.
 */
export function dhgrTarget(mem: AppleIIMemory, x: number, y: number): BitTarget | null {
  if (x < 0 || y < 0 || x >= 560 || y >= 384) return null;
  const s = Math.floor(x / 28);
  if (s >= 20) return null;
  const i = x - s * 28;
  const addr0 = pageBases(mem).hires + hiresOffset(Math.floor(y / 2)) + s * 2;
  if (i < 3) {
    if (s === 0) {
      // Word 0 has no straddle source (emitScanline guards s > 0); its
      // first 3 pixels are fed by byte 1's low bits — the same bit the
      // word's pixel 3 writes.
      return { kind: 'bit', bank: 'aux', addr: addr0, bit: 0 };
    }
    // Straddle: previous word's main byte (bits 4..6 = its word bits
    // 25..27), one word back. Writing the CURRENT word's main byte here
    // put the ink at pixels 22-27 of the current word instead.
    return { kind: 'bit', bank: 'main', addr: addr0 - 1, bit: 4 + i };
  }
  const j = i - 3;
  const byteIdx = Math.floor(j / 7); // 0:aux 1:main 2:aux 3:main
  const bank: Bank = byteIdx % 2 === 0 ? 'aux' : 'main';
  return { kind: 'bit', bank, addr: addr0 + (byteIdx >> 1), bit: j % 7 };
}

/** Mode-7 pixel column -> mode pixel k (0..159), exact via engine rounding. */
const MODE7_LUT: Uint8Array = buildMode7Lut();
function buildMode7Lut(): Uint8Array {
  const lut = new Uint8Array(560);
  let k = 0;
  for (let x = 0; x < 560; x++) {
    while (k < 159 && mode7PixelX(k + 1) <= x) k++;
    lut[x] = k;
  }
  return lut;
}

/** Mode 7 chunky. 96 rows of 80 bytes at $0400 + r*80, main only. */
export function mode7Target(x: number, y: number): NibbleTarget | null {
  if (x < 0 || y < 0 || x >= 560 || y >= 384) return null;
  const r = Math.floor(y / 4);
  if (r >= 96) return null;
  const k = MODE7_LUT[x];
  return { kind: 'nibble', addr: 0x0400 + r * 80 + Math.floor(k / 2), high: (k & 1) === 0 };
}

export interface PaintOptions {
  /** lo-res / mode-7 color index 0..15. */
  color: number;
  /** text char code 0..255 (already hi-bit adjusted). */
  charCode: number;
}

/** Apply one paint operation. Returns true if memory changed. */
export function applyPaint(
  mem: AppleIIMemory,
  target: PaintTarget,
  erasing: boolean,
  opts: PaintOptions,
): boolean {
  const bank = target.kind === 'bit' || target.kind === 'text' ? target.bank : 'main';
  const arr = bank === 'main' ? mem.main : mem.aux;
  const old = arr[target.addr] & 0xff;
  let value = old;
  switch (target.kind) {
    case 'text':
      value = erasing ? 0x20 : opts.charCode & 0xff;
      break;
    case 'lores':
    case 'nibble': {
      const v = erasing ? 0 : opts.color & 0xf;
      value = target.high ? (old & 0x0f) | (v << 4) : (old & 0xf0) | v;
      break;
    }
    case 'bit':
      value = erasing ? old & ~(1 << target.bit) : old | (1 << target.bit);
      break;
  }
  if (value === old) return false;
  arr[target.addr] = value;
  return true;
}

/** Target for a buffer pixel under the given paint mode, or null. */
export function targetFor(
  mem: AppleIIMemory,
  paintMode: number,
  x: number,
  y: number,
  attr: boolean,
): PaintTarget | null {
  switch (paintMode) {
    case 0:
      return textTarget(mem, 0, x, y);
    case 1:
      return textTarget(mem, 1, x, y);
    case 2:
      return loresTarget(mem, x, y);
    case 3:
      return loresTarget(mem, x, y); // aux + main handled by clearPage/bank note
    case 4:
      return hiresTarget(mem, x, y, attr);
    case 5:
    case 6:
      return dhgrTarget(mem, x, y);
    case 7:
      return mode7Target(x, y);
    default:
      return null;
  }
}

/** Zero the video region(s) the given mode reads. Mode 1/3/5/6 also clear
 *  aux (the scanner reads both banks there). Mode 7 clears its 96x80 block. */
export function clearPage(mem: AppleIIMemory, paintMode: number): void {
  const bases = pageBases(mem);
  if (paintMode === 7) {
    mem.main.fill(0, 0x0400, 0x0400 + 96 * 80);
    return;
  }
  const clearRange = (arr: Uint8Array, start: number, len: number) => arr.fill(0, start, start + len);
  if (paintMode <= 1 || paintMode <= 3) {
    clearRange(mem.main, bases.text, 0x400);
    if (paintMode === 1 || paintMode === 3) clearRange(mem.aux, bases.text, 0x400);
  } else {
    clearRange(mem.main, bases.hires, 0x2000);
    if (paintMode === 5 || paintMode === 6) clearRange(mem.aux, bases.hires, 0x2000);
  }
}