import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import { loadPaletteSource } from '../data-loader.ts';
import { diffPixels, diffsWithin } from './helpers.ts';

// Mode 7 is SPEC-ONLY (no jace oracle): 96 data rows x 80 bytes linear from
// $0400; each byte = two 4-bit pixels, high nibble left; pixel 3.5x2 buffer
// px (4 buffer rows per data row); flat 16-color palette, no artifact color.

describe('mode 7 chunky pixels', () => {
  it('byte 0x3C at $0400: high nibble left (magenta), low nibble right (green)', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0x3c;
    const fb = renderFrame(mem, { mode: 7, glyphs: provisionalGlyphSource() });
    const [lr, lg, lb] = loadPaletteSource().flatPalette16RGB[0x3]; // magenta
    const [rr, rg, rb] = loadPaletteSource().flatPalette16RGB[0xc]; // green
    // pixel 0: x 0..3 (width 4), data row 0 -> buffer rows 0..3
    expect([fb.data[0], fb.data[1], fb.data[2]]).toEqual([lr, lg, lb]);
    expect(fb.data[3]).toBe(255); // alpha
    // pixel 1: x 4..6 (width 3)
    const off = 4 << 2;
    expect([fb.data[off], fb.data[off + 1], fb.data[off + 2]]).toEqual([rr, rg, rb]);
    // rows 0..3 identical (4 buffer rows per data row), row 4 = next data
    // row ($0450 = 0) -> black
    for (let r = 0; r < 4; r++) {
      const o = (r * 560 << 2);
      expect(fb.data[o]).toBe(lr);
    }
    const row4 = 4 * 560 << 2;
    expect([fb.data[row4], fb.data[row4 + 1], fb.data[row4 + 2]]).toEqual([0, 0, 0]);
  });

  it('fills 560 wide: last pixel ends at x 559', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0xff, 0x0400, 0x0400 + 80); // row 0 all white pixels
    const fb = renderFrame(mem, { mode: 7, glyphs: provisionalGlyphSource() });
    const [wr, wg, wb] = loadPaletteSource().flatPalette16RGB[0xf];
    const last = (559 << 2);
    expect([fb.data[last], fb.data[last + 1], fb.data[last + 2]]).toEqual([wr, wg, wb]);
    const first = 0;
    expect([fb.data[first], fb.data[first + 1], fb.data[first + 2]]).toEqual([wr, wg, wb]);
  });

  it('row 95 lives at $0400 + 95*80 and maps to buffer rows 380..383', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400 + 95 * 80] = 0xf0;
    const fb = renderFrame(mem, { mode: 7, glyphs: provisionalGlyphSource() });
    const blank = renderFrame(new AppleIIMemory(), { mode: 7, glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(blank, fb);
    expect(diffs.length).toBeGreaterThan(0);
    expect(diffsWithin(diffs, 0, 7, 380, 383)).toBe(true);
  });

  it('no artifact color: adjacent differing nibbles keep flat colors', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0x3c; // two different flat colors side by side
    const fb = renderFrame(mem, { mode: 7, glyphs: provisionalGlyphSource() });
    const [ar, ag, ab] = loadPaletteSource().flatPalette16RGB[0x3];
    const [br, bg, bb] = loadPaletteSource().flatPalette16RGB[0xc];
    // every pixel in x 0..3 is exactly color 3 (no blending/striping)
    for (let x = 0; x < 4; x++) {
      const o = (x << 2);
      expect([fb.data[o], fb.data[o + 1], fb.data[o + 2]]).toEqual([ar, ag, ab]);
    }
    for (let x = 4; x < 7; x++) {
      const o = (x << 2);
      expect([fb.data[o], fb.data[o + 1], fb.data[o + 2]]).toEqual([br, bg, bb]);
    }
  });
});