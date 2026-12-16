import { describe, it, expect } from 'vitest';
import { loadGlyphSource, loadPaletteSource, usingRealGlyphs, usingRealPalettes } from '../data-loader.ts';
import { provisionalGlyphSource, glyphSourceFromJson, PROVISIONAL_GLYPH_BYTES } from '../glyphs.ts';
import { paletteSourceFromJson, provisionalPaletteSource, buildNtscPalettes, yiqToRgb, PROVISIONAL_YIQ } from '../palettes.ts';

describe('data loader (real vs provisional)', () => {
  it('real textrom.json and palettes.json load and validate', () => {
    expect(usingRealGlyphs()).toBe(true);
    expect(usingRealPalettes()).toBe(true);
    const glyphs = loadGlyphSource();
    const pal = loadPaletteSource();
    // real ROM: 'A' at ROM $41 has the documented rows (JACE_NOTES §d spot-check)
    expect(glyphs.glyph(0x41)).toEqual([0x08, 0x14, 0x22, 0x22, 0x3e, 0x22, 0x22, 0x00]);
    expect(pal.solidPaletteARGB.length).toBe(4);
    expect(pal.solidPaletteARGB[0].length).toBe(128);
    expect(pal.blackARGB).toBe(0xff000000);
    expect(pal.whiteARGB).toBe(0xffffffff);
    expect(pal.flatPalette16RGB.length).toBe(16);
  });
  it('malformed payloads fall back to provisional sources', () => {
    expect(glyphSourceFromJson(null)).toBeNull();
    expect(glyphSourceFromJson({ format: 'wrong', glyphs: [] })).toBeNull();
    expect(glyphSourceFromJson({ format: 'apple2-textrom-v1', glyphs: new Array(256).fill([0, 0, 0, 0, 0, 0, 0, 0]) })).not.toBeNull();
    expect(paletteSourceFromJson(null)).toBeNull();
    expect(paletteSourceFromJson({ format: 'wrong' })).toBeNull();
    const prov = provisionalPaletteSource();
    expect(prov.solidPaletteARGB.length).toBe(4);
    expect(prov.textPaletteARGB[3][127]).toBeGreaterThan(0);
  });

  it('provisional glyph is an outlined box', () => {
    expect(provisionalGlyphSource().glyph(0)).toEqual(PROVISIONAL_GLYPH_BYTES);
    expect(PROVISIONAL_GLYPH_BYTES).toEqual([0x7f, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x7f]);
  });
});

describe('NTSC palette algorithm (jace initNtscPalette port)', () => {
  it('yiqToRgb clamps before *255 and truncates', () => {
    expect(yiqToRgb(0, 0, 0)).toEqual([0, 0, 0]);
    expect(yiqToRgb(1, 0, 0)).toEqual([255, 255, 255]);
    // overbright clamps to 1.0
    expect(yiqToRgb(2, 0, 0)).toEqual([255, 255, 255]);
    // YIQ[9] = [0.5, 1.0, 0.0] -> orange-ish (documented lo-res color-3 landing)
    const [y, i, q] = PROVISIONAL_YIQ[9];
    expect(yiqToRgb(y, i * 0.5957, q * 0.5226)).toEqual([255, 86, 0]);
  });

  it('buildNtscPalettes produces 4x128 tables with opaque alpha', () => {
    const { solid, text } = buildNtscPalettes(PROVISIONAL_YIQ);
    expect(solid.length).toBe(4);
    for (const row of solid) {
      expect(row.length).toBe(128);
      for (const v of row) {
        expect((v >>> 24) & 0xff).toBe(0xff);
      }
    }
    // pattern 0, phase 0 -> col 0 -> YIQ[0] black
    expect(solid[0][0]).toBe(0xff000000);
    // TEXT palette uses run-length level for Y: pattern with high level
    // is brighter than pattern 0 at the same col
    expect((text[0][0b0011111] >>> 16) & 0xff).toBeGreaterThanOrEqual((text[0][0] >>> 16) & 0xff);
  });
});