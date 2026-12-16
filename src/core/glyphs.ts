/**
 * Glyph sources. The real Apple II character ROM data ships as
 * src/core/data/textrom.json (owned by the data worker; format
 * "apple2-textrom-v1": 256 glyphs x 8 bytes). Semantics (JACE_NOTES §d):
 * 8 bytes per glyph, top scanline first; bit 0 = leftmost of 7 pixels,
 * bit 7 always 0; 1 = ink (inverted //e video-ROM polarity).
 *
 * A provisional structure-only source is shipped so tests and builds work
 * even if the JSON is absent; data-loader.ts picks real vs provisional.
 */

import type { GlyphSource } from './types.ts';

/** Provisional glyph: an outlined box (structure-only placeholder).
 *  Rows: top edge, 6 side rows, bottom edge. 7 px wide, bit 0 = left. */
export const PROVISIONAL_GLYPH_BYTES: readonly number[] = [0x7f, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x7f];

export function provisionalGlyphSource(): GlyphSource {
  return {
    glyph(_charCode: number): readonly number[] {
      return PROVISIONAL_GLYPH_BYTES;
    },
  };
}

/** Validate + wrap a parsed textrom.json payload. Returns null if the shape
 *  is wrong (caller falls back to provisional). */
export function glyphSourceFromJson(json: unknown): GlyphSource | null {
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as Record<string, unknown>;
  if (obj['format'] !== 'apple2-textrom-v1') return null;
  const glyphs = obj['glyphs'];
  if (!Array.isArray(glyphs) || glyphs.length !== 256) return null;
  for (const g of glyphs) {
    if (!Array.isArray(g) || g.length !== 8) return null;
    for (const b of g) {
      if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
    }
  }
  const table = glyphs as readonly (readonly number[])[];
  return {
    glyph(charCode: number): readonly number[] {
      return table[charCode & 0xff];
    },
  };
}