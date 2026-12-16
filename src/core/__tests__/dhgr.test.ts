import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import { diffPixels, diffsWithin, firstDiff } from './helpers.ts';

// jace DHGR byte order (VideoDHGR.displayDoubleHires, JACE_NOTES §b mode 5):
// per even byte offset x: b1 = aux[x]   -> word bits 0..6   (pixels 0..6)
//                           b2 = main[x]   -> word bits 7..13  (pixels 7..13)
//                           b3 = aux[x+1] -> word bits 14..20 (pixels 14..20)
//                           b4 = main[x+1] -> word bits 21..27 (pixels 21..27)
// NOTE: this is NOT "aux = even columns, main = odd" (docs say that; jace
// source wins — see JACE_NOTES discrepancy log #1).

describe('mode 5 DHGR byte order (jace 28-bit word formula)', () => {
  it('aux byte feeds the FIRST 7 pixels of the group, main the next 7', () => {
    // 0x1C = bits 2-4 -> changes color-clock col bits -> visible color change.
    const memAux = new AppleIIMemory();
    memAux.aux[0x2000] = 0x1c;
    const memMain = new AppleIIMemory();
    memMain.main[0x2000] = 0x1c;
    const blank = renderFrame(new AppleIIMemory(), { mode: 5, glyphs: provisionalGlyphSource() });
    const fbAux = renderFrame(memAux, { mode: 5, glyphs: provisionalGlyphSource() });
    const fbMain = renderFrame(memMain, { mode: 5, glyphs: provisionalGlyphSource() });

    const diffsAux = diffPixels(blank, fbAux);
    const diffsMain = diffPixels(blank, fbMain);
    expect(diffsAux.length).toBeGreaterThan(0);
    expect(diffsMain.length).toBeGreaterThan(0);

    // aux change must appear at pixels 0..6 (buffer x 0..6); main change at
    // pixels 7..13 (buffer x 7..13). First-diff x proves the ordering.
    const firstAux = firstDiff(diffsAux);
    const firstMain = firstDiff(diffsMain);
    expect(firstAux).not.toBeNull();
    expect(firstMain).not.toBeNull();
    expect(firstAux![0]).toBeLessThan(7);
    expect(firstMain![0]).toBeGreaterThanOrEqual(7);
    // line-tail wrap (word 0 feeds word 19's tail window) bleeds past x 13
    expect(diffsAux.every(([x]) => x <= 13 || x >= 553)).toBe(true);
    expect(diffsMain.every(([x]) => x <= 13 || x >= 553)).toBe(true);
    expect(diffsWithin(diffsAux.filter(([x]) => x <= 13), 0, 13, 0, 1)).toBe(true);
    expect(diffsWithin(diffsMain.filter(([x]) => x <= 13), 0, 13, 0, 1)).toBe(true);
  });

  it('byte hi-bit is captured for gating but not part of the color pattern', () => {
    // Same low 7 bits, hi-bit differing -> identical render on NTSC.
    const memA = new AppleIIMemory();
    memA.aux[0x2000] = 0x1c;
    const memB = new AppleIIMemory();
    memB.aux[0x2000] = 0x9c; // 0x1C | 0x80
    const fbA = renderFrame(memA, { mode: 5, glyphs: provisionalGlyphSource() });
    const fbB = renderFrame(memB, { mode: 5, glyphs: provisionalGlyphSource() });
    expect(diffPixels(fbA, fbB).length).toBe(0);
  });

  it('80-byte rows: row 1 data lives at hiresOffset(1) = $2400', () => {
    const mem = new AppleIIMemory();
    mem.main[0x2400] = 0x1c; // scanline 1, byte 0
    const blank = renderFrame(new AppleIIMemory(), { mode: 5, glyphs: provisionalGlyphSource() });
    const fb = renderFrame(mem, { mode: 5, glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(blank, fb);
    expect(diffs.length).toBeGreaterThan(0);
    // scanline 1 -> buffer rows 2..3
    expect(diffsWithin(diffs, 0, 13, 2, 3)).toBe(true);
  });
});

describe('mode 6 hi-bit color/mono gating (rgb monitor)', () => {
  // aux[0] = 0x01: word bit 0 set, hi-bit clear -> group 0 mono, pixel 0
  // white (BW pixel i is white iff word bit i). main[0] = 0x8C: hi-bit set
  // -> group 1 (pixels 7..13) renders in color.
  function gatingMem(): AppleIIMemory {
    const mem = new AppleIIMemory();
    mem.aux.fill(0x01, 0x2000, 0x2028); // row 0, bytes 0..39, hi-bit clear
    mem.main.fill(0x00, 0x2000, 0x2028);
    mem.main[0x2000] = 0x8c;
    return mem;
  }

  it('rgb: hi-bit-clear groups render monochrome (white for pattern bit3)', () => {
    const fb = renderFrame(gatingMem(), { mode: 6, monitor: 'rgb', glyphs: provisionalGlyphSource() });
    // group 0 (aux[0], hi-bit clear) -> BW -> pattern bit 3 set -> WHITE
    expect(fb.data[0]).toBe(255);
    expect(fb.data[1]).toBe(255);
    expect(fb.data[2]).toBe(255);
    // group 1 (main[0], hi-bit set) -> color -> NOT white
    const off1 = 7 << 2; // pixel 7
    const isWhite = fb.data[off1] === 255 && fb.data[off1 + 1] === 255 && fb.data[off1 + 2] === 255;
    expect(isWhite).toBe(false);
  });

  it('ntsc: hi-bit ignored, groups render in color (mode 5 behavior)', () => {
    const fbRgb = renderFrame(gatingMem(), { mode: 6, monitor: 'rgb', glyphs: provisionalGlyphSource() });
    const fbNtsc = renderFrame(gatingMem(), { mode: 6, monitor: 'ntsc', glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(fbRgb, fbNtsc);
    expect(diffs.length).toBeGreaterThan(0);
    // group 0 (bytes 0) differs: white on rgb vs color on ntsc
    expect(diffs.some(([x]) => x < 7)).toBe(true);
  });

  it('mode 5 ignores hi-bit gating even on rgb', () => {
    const fb5 = renderFrame(gatingMem(), { mode: 5, monitor: 'rgb', glyphs: provisionalGlyphSource() });
    const fb6n = renderFrame(gatingMem(), { mode: 6, monitor: 'ntsc', glyphs: provisionalGlyphSource() });
    // mode 5 rgb == mode 6 ntsc (no gating in either)
    expect(diffPixels(fb5, fb6n).length).toBe(0);
  });
});