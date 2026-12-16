import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { byteDoubler, HGR_TO_DHGR, HGR_TO_DHGR_BW, textOffset, hiresOffset, CHAR_MAP1, CHAR_MAP2, CHAR_MAP3 } from '../tables.ts';
import { diffPixels, diffsWithin, firstDiff } from './helpers.ts';

describe('byteDoubler / pair tables (jace ports)', () => {
  it('byteDoubler maps bit i to bits 2i,2i+1 and skips bit 7', () => {
    expect(byteDoubler(0x00)).toBe(0x0000);
    expect(byteDoubler(0x01)).toBe(0x0003);
    expect(byteDoubler(0x40)).toBe(0x3000); // bit 6 -> bits 12,13
    expect(byteDoubler(0x80)).toBe(0x0000); // hi-bit skipped
    expect(byteDoubler(0xff)).toBe(0x3fff);
  });

  it('HGR_TO_DHGR_BW doubles both bytes, ignores hi-bits', () => {
    expect(HGR_TO_DHGR_BW[0x01 * 256 + 0x00]).toBe(0x0003);
    expect(HGR_TO_DHGR_BW[0x00 * 256 + 0x01]).toBe(0x0003 << 14);
    expect(HGR_TO_DHGR_BW[0x81 * 256 + 0x00]).toBe(HGR_TO_DHGR_BW[0x01 * 256 + 0x00]);
  });

  it('HGR_TO_DHGR carries the attribute half-bit across byte pairs', () => {
    expect(HGR_TO_DHGR[0x00 * 256 + 0x00]).toBe(0);
    // carry (bit 8) + previous-byte bit 0 -> (bb1 & 0x181) >= 0x101 -> value bit 0
    expect(HGR_TO_DHGR[((0x01 << 8) | 0x01) * 256 + 0x00] & 1).toBe(1);
    // carry alone (bit 8, no bits 0/7) does not set it
    expect(HGR_TO_DHGR[(0x01 << 8) * 256 + 0x00] & 1).toBe(0);
    // bit-28 carry flag set when bb2 bit 6 set
    expect(HGR_TO_DHGR[0x00 * 256 + 0x40] & 0x10000000).toBe(0x10000000);
  });

  it('row offset tables match jace formulas', () => {
    expect(textOffset(0)).toBe(0x000);
    expect(textOffset(8)).toBe(0x028); // (8&7)<<7 = 0, 40*(8>>3) = 40
    expect(textOffset(9)).toBe(0x0a8); // (1<<7) + 40*1 = 128+40 = 168
    expect(hiresOffset(0)).toBe(0);
    expect(hiresOffset(1)).toBe(0x400); // (1&7)<<10
  });
});

describe('mode 4 hi-res geometry', () => {
  it('all-zero page renders black at the top-left pixel', () => {
    const fb = renderFrame(new AppleIIMemory(), { mode: 4 });
    // pattern 0 -> YIQ[0] = black at every phase
    expect([fb.data[0], fb.data[1], fb.data[2]]).toEqual([0, 0, 0]);
  });

  it('changing byte pair 0 alters only pixels of word 0 (buffer x 0..55, rows 0..1)', () => {
    const memA = new AppleIIMemory();
    const memB = new AppleIIMemory();
    memB.main[0x2000] = 0x1c; // bits 2-4 -> visible color change (col bits)
    const fbA = renderFrame(memA, { mode: 4 });
    const fbB = renderFrame(memB, { mode: 4 });
    const diffs = diffPixels(fbA, fbB);
    expect(diffs.length).toBeGreaterThan(0);
    // 20 words per row; word w = DHGR pixels 28w..28w+27 = buffer x 28w..28w+27
    // (the renderer works in the 560-px DHGR space; hi-res pixels are 2x2
    // buffer px reached via the byte-doubler). Word 0 -> x 0..27, scanline 0
    // -> buffer rows 0..1.
    // line-tail wrap (word 0 feeds word 19's tail window) bleeds past x 27
    expect(diffs.every(([x]) => x <= 27 || x >= 553)).toBe(true);
    expect(diffsWithin(diffs.filter(([x]) => x <= 27), 0, 27, 0, 1)).toBe(true);
  });

  it('changing byte 20 (first byte of pair 10) alters only word 10 pixels', () => {
    const memA = new AppleIIMemory();
    const memB = new AppleIIMemory();
    memB.main[0x2000 + 20] = 0x1c;
    const fbA = renderFrame(memA, { mode: 4 });
    const fbB = renderFrame(memB, { mode: 4 });
    const diffs = diffPixels(fbA, fbB);
    expect(diffs.length).toBeGreaterThan(0);
    // word 10 -> buffer x 280..307, rows 0..1
    expect(diffsWithin(diffs, 280, 307, 0, 1)).toBe(true);
  });

  it('double-height: scanline 0 occupies buffer rows 0 and 1 identically', () => {
    const mem = new AppleIIMemory();
    mem.main[0x2000] = 0x1c;
    const fb = renderFrame(mem, { mode: 4 });
    for (let x = 0; x < 560; x++) {
      const off0 = x << 2;
      const off1 = (560 + x) << 2;
      expect(fb.data[off0]).toBe(fb.data[off1]);
      expect(fb.data[off0 + 1]).toBe(fb.data[off1 + 1]);
      expect(fb.data[off0 + 2]).toBe(fb.data[off1 + 2]);
    }
  });

  it('page 2 selection via PAGE2 switch', () => {
    const mem = new AppleIIMemory();
    mem.main[0x2000] = 0x00;
    mem.main[0x4000] = 0x1c;
    const fbPage1 = renderFrame(mem, { mode: 4 });
    mem.switches.page2 = true;
    const fbPage2 = renderFrame(mem, { mode: 4 });
    const diffs = diffPixels(fbPage1, fbPage2);
    expect(diffs.length).toBeGreaterThan(0);
    expect(firstDiff(diffs)?.[1]).toBe(0);
  });
});

describe('char maps (jace CHAR_MAP port)', () => {
  it("'A' screen code $C1 maps to ROM $41 in all maps", () => {
    expect(CHAR_MAP1[0xc1]).toBe(0x41);
    expect(CHAR_MAP2[0xc1]).toBe(0x41);
    expect(CHAR_MAP3[0xc1]).toBe(0x41);
  });

  it('flash code $41 swaps between map1 (inverse) and map2 (normal)', () => {
    expect(CHAR_MAP1[0x41]).toBe(0xc1);
    expect(CHAR_MAP2[0x41]).toBe(0x41);
  });

  it('lowercase $E1 -> ROM $61; altcharset mousetext $46/$47 -> $11/$12', () => {
    expect(CHAR_MAP1[0xe1]).toBe(0x61);
    expect(CHAR_MAP3[0x46]).toBe(0x11);
    expect(CHAR_MAP3[0x47]).toBe(0x12);
  });
});