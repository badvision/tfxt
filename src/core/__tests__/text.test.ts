import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { provisionalGlyphSource, PROVISIONAL_GLYPH_BYTES } from '../glyphs.ts';
import { CHAR_MAP1 } from '../tables.ts';
import type { GlyphSource } from '../types.ts';

// Provisional glyph = outlined box: rows [0x7F, 0x41 x6, 0x7F].
// bit 0 = leftmost of 7 px; 1 = ink (white in BW render).
const BOX = PROVISIONAL_GLYPH_BYTES;

describe('mode 0 text 40col (provisional font)', () => {
  it('char at $0400 renders its box glyph at the expected buffer cells', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0xc1; // screen code 'A'
    const fb = renderFrame(mem, { mode: 0, glyphs: provisionalGlyphSource() });
    // char 0 occupies buffer x 0..13 (14 px), char 1 x 14..27 (also a box,
    // since provisional glyphs are identical for every code).
    // scanline 0 (glyph row 0 = 0x7F, all ink) -> buffer rows 0..1 all white.
    for (let x = 0; x < 28; x++) {
      const off = x << 2;
      expect(fb.data[off]).toBe(255); // R
      expect(fb.data[off + 1]).toBe(255); // G
      expect(fb.data[off + 2]).toBe(255); // B
    }
    // scanline 1 (glyph row 1 = 0x41: bits 0,6 ink) -> buffer rows 2..3:
    // font pixel 0 -> buffer x 0,1 white; font pixels 1-5 (bits 1-5 = 0)
    // -> x 2..11 black; font pixel 6 (bit 6) -> x 12,13 white.
    const row2 = 2 * 560;
    expect(fb.data[(row2 + 0) << 2]).toBe(255); // x0 white
    expect(fb.data[(row2 + 2) << 2]).toBe(0); // x2 black
    expect(fb.data[(row2 + 12) << 2]).toBe(255); // x12 white
    expect(fb.data[(row2 + 4) << 2]).toBe(0); // x4 black
  });

  it('double height: scanline 0 == buffer rows 0 and 1', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0xc1;
    const fb = renderFrame(mem, { mode: 0, glyphs: provisionalGlyphSource() });
    for (let x = 0; x < 560; x++) {
      expect(fb.data[x << 2]).toBe(fb.data[(560 + x) << 2]);
    }
  });

  it('page 2 via PAGE2 switch reads $0800 instead of $0400', () => {
    // Custom glyph source keyed on ROM index: 'A' (ROM $41, screen code $C1)
    // gets an all-ink top row; everything else is blank.
    const twoGlyphs: GlyphSource = {
      glyph: (c: number) => ((c & 0xff) === 0x41 ? [0x7f, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0]),
    };
    const mem = new AppleIIMemory();
    mem.main[0x0800] = 0xc1; // page 2 cell 0 = 'A'
    mem.switches.page2 = true;
    const fb = renderFrame(mem, { mode: 0, glyphs: twoGlyphs });
    expect(fb.data[0]).toBe(255); // 'A' top row ink -> white at (0,0)
    mem.switches.page2 = false;
    const fbP1 = renderFrame(mem, { mode: 0, glyphs: twoGlyphs });
    expect(fbP1.data[0]).toBe(0); // page 1 cell 0 = screen code $00 -> blank
  });
});

describe('mode 1 text 80col (provisional font)', () => {
  it('aux = left char, main = right char; 7 px per char', () => {
    const mem = new AppleIIMemory();
    mem.aux[0x0400] = 0xc1; // left char of pair 0
    mem.main[0x0400] = 0xc2; // right char of pair 0
    const fb = renderFrame(mem, { mode: 1, glyphs: provisionalGlyphSource() });
    // scanline 0 (box top row, all ink): chars 0 and 1 (x 0..13) all white
    expect(fb.data[0]).toBe(255);
    expect(fb.data[7 << 2]).toBe(255); // all-ink row 0 white across the group
    // scanline 1 (box row 1 = 0x41: bits 0,6): the DHIRES-off consume branch
    // (<<2, VideoNTSC.java:265-269) puts word bit k at pixel k-1, so char 0
    // font px 0 falls out of the window (x0 black) and px 6 lands at x5;
    // char 1 px 0 at x6, px 1 at x7.
    const row2 = 2 * 560;
    expect(fb.data[(row2 + 0) << 2]).toBe(0); // x0 black (char0 px0 clipped)
    expect(fb.data[(row2 + 1) << 2]).toBe(0); // x1 black
    expect(fb.data[(row2 + 5) << 2]).toBe(255); // x5 white (char0 px6)
    expect(fb.data[(row2 + 6) << 2]).toBe(255); // x6 white (char1 px0)
    expect(fb.data[(row2 + 7) << 2]).toBe(0); // x7 black (char1 px1)
  });

  it('glyph row bytes come from the glyph source (bit 0 = leftmost)', () => {
    expect(BOX[1]).toBe(0x41);
    expect(BOX[1] & 0x01).toBe(1);
    expect(BOX[1] & 0x40).toBe(0x40);
  });

describe('BW add-tail inject — DHIRES-off stream bit 9 (jace VideoNTSC.java:293)', () => {
  it('group tail pixel 27 turns white from add bit 0 (<<9)', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0x00; // char 0: blank glyph
    mem.main[0x0401] = 0x00; // char 1: blank -> group 0 word = 0
    mem.main[0x0402] = 0x02; // char 2: inked top row -> group 1 word bit 0 = 1
    const rom1 = CHAR_MAP1[0x02];
    const glyphs: GlyphSource = {
      glyph: (c: number) => ((c & 0xff) === rom1 ? [0x7f, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0]),
    };
    const fb = renderFrame(mem, { mode: 0, glyphs });
    // Group 0 word = 0; group 1 word & 7 has bit 0 set -> add bit 0 = 1.
    // Mode 0 words take the DHIRES-off branch (VideoNTSC.java:265-278,293;
    // hiresMode = !DHIRES, VideoDHGR.java:620): inject add << 9, so add bit 0
    // lands in the BW bit-3 window at pixel 27 -> white. (The DHIRES-on
    // branch add << 10 would leave it black.)
    expect(fb.data[0]).toBe(0); // blank group sanity
    expect(fb.data[14 << 2]).toBe(0); // W0 = 0: pixels 0-19 black
    expect(fb.data[27 << 2]).toBe(255); // <<9 inject reaches the BW window at pixel 27
  });
});
});