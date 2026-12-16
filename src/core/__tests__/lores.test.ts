import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import { diffPixels, diffsWithin } from './helpers.ts';
import { loadPaletteSource } from '../data-loader.ts';

describe('mode 2 lo-res', () => {
  it('uniform nibble fill: every group renders the same flat color', () => {
    // Fill the whole page with 0x33. Uniform memory makes every 28-px group
    // word identical, so straddle/add contents repeat and each group renders
    // the same pixels (the per-4-px phase rotation cancels across the
    // nibble repetition, per docs/JACE_NOTES.md §c).
    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800);
    const fb = renderFrame(mem, { mode: 2, glyphs: provisionalGlyphSource() });
    const pix = (x: number) => [fb.data[x << 2], fb.data[(x << 2) + 1], fb.data[(x << 2) + 2]];
    // every group identical: under the line-continuous fetch model the head
    // straddle and tail add of each group come from the same tiled word
    for (let g = 2; g < 20; g++) {
      const span = 28;
      for (let i = 0; i < span; i++) {
        // the last word's tail inject uses add 0 in jace's per-line render
        if (g === 19 && i >= 25) continue;
        expect(pix(g * 28 + i)).toEqual(pix(28 + i));
      }
    }
    // ...and it is not black (color 3 is a real color)
    expect(pix(280)).not.toEqual([0, 0, 0]);
  });

  it('low nibble colors top 4 scanlines, high nibble bottom 4', () => {
    const memA = new AppleIIMemory(); // all zero
    const memB = new AppleIIMemory();
    memB.main[0x0400] = 0xe3; // low nibble 3, high nibble e
    const fbA = renderFrame(memA, { mode: 2, glyphs: provisionalGlyphSource() });
    const fbB = renderFrame(memB, { mode: 2, glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(fbA, fbB);
    expect(diffs.length).toBeGreaterThan(0);
    // byte 0 -> cell 0 = pixels 0..13 -> buffer x 0..27.
    // scanlines 0-3 (low nibble) -> buffer rows 0..7; rows 8..15 use high
    // nibble (0xe) and also differ, so bound rows to 0..15 (one text row).
    // line-tail columns carry word 0's bits through the continuous-fetch
    // add (jace bleed); the cell region itself stays confined
    expect(diffs.every(([x]) => x <= 27 || x >= 553)).toBe(true);
    expect(diffsWithin(diffs.filter(([x]) => x <= 27), 0, 27, 0, 15)).toBe(true);
    // and the difference reaches beyond row 7 (high nibble also colored)
    const beyondHalfRow = diffs.some(([, y]) => y >= 8);
    expect(beyondHalfRow).toBe(true);
  });

  it('changing byte 20 affects only pixels 272..307 (word 10 + straddle tail)', () => {
    const memA = new AppleIIMemory();
    const memB = new AppleIIMemory();
    memB.main[0x0400 + 20] = 0x33;
    const fbA = renderFrame(memA, { mode: 2, glyphs: provisionalGlyphSource() });
    const fbB = renderFrame(memB, { mode: 2, glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(fbA, fbB);
    expect(diffs.length).toBeGreaterThan(0);
    // byte 20 -> word 10 (bytes 20-21) -> pixels 280..307, plus the
    // straddle-injected tail into word 9 (pixels 272..279), rows 0..15
    expect(diffsWithin(diffs, 272, 307, 0, 15)).toBe(true);
  });
});

describe('mode 3 double lo-res', () => {
  it('aux + main interleave: distinct fills give distinct colors', () => {
    const mem = new AppleIIMemory();
    mem.aux.fill(0x33, 0x0400, 0x0800);
    mem.main.fill(0x00, 0x0400, 0x0800);
    const fb = renderFrame(mem, { mode: 3, glyphs: provisionalGlyphSource() });
    // c1 (aux) nonzero, c2 (main) zero -> pattern nonzero -> not black
    expect([fb.data[0], fb.data[1], fb.data[2]]).not.toEqual([0, 0, 0]);
  });

  it('swapping aux/main fills changes the render (both banks feed cells)', () => {
    const memA = new AppleIIMemory();
    memA.aux.fill(0x33, 0x0400, 0x0800);
    const memB = new AppleIIMemory();
    memB.aux.fill(0x00, 0x0400, 0x0800);
    memB.main.fill(0x33, 0x0400, 0x0800);
    const fbA = renderFrame(memA, { mode: 3, glyphs: provisionalGlyphSource() });
    const fbB = renderFrame(memB, { mode: 3, glyphs: provisionalGlyphSource() });
    const diffs = diffPixels(fbA, fbB);
    expect(diffs.length).toBeGreaterThan(0);
  });

describe('lo-res add-tail inject — DHIRES-off stream bit 9 (jace VideoNTSC.java:293)', () => {
  it('group 0 tail pixels carry add<<9 pattern bits', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0x00; // group 0 word = 0
    mem.main[0x0401] = 0x00;
    mem.main[0x0402] = 0x33; // group 1 word = 0x3333333 -> add = 3
    mem.main[0x0403] = 0x33;
    const fb = renderFrame(mem, { mode: 2, glyphs: provisionalGlyphSource() });
    const pal = loadPaletteSource().solidPaletteARGB;
    const rgb = (x: number) => {
      const o = x << 2;
      return [fb.data[o], fb.data[o + 1], fb.data[o + 2]];
    };
    const argb = (phase: number, idx: number) => {
      const v = pal[phase][idx]; // 0xAARRGGBB
      return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
    };
    // Source formula (VideoNTSC.java:265-278,293; hiresMode = !DHIRES is TRUE
    // for lo-res words, VideoDHGR.java:620): bits_21 = add << 9; pixel i
    // (i>=21) sees add << (9-(i-21)) through the bits & 0x7f window: pixel 25
    // -> 0x60 (96) phase 1, pixel 26 -> 0x30 (48) phase 2, pixel 27 -> 0x18
    // (24) phase 3. The DHIRES-on branch (add << 10) would give 96/48/24 at
    // pixels 26/27/28 instead.
    expect(rgb(25)).toEqual(argb(1, 96));
    expect(rgb(26)).toEqual(argb(2, 48));
    expect(rgb(27)).toEqual(argb(3, 24));
  });
});
});