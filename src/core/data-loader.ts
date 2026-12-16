/**
 * Data loader: chooses real vs provisional glyph/palette sources.
 *
 * The real files (src/core/data/textrom.json, src/core/data/palettes.json)
 * are owned by the data worker. They are imported statically (they are part
 * of the package) but validated at runtime; if a payload is missing or
 * malformed we fall back to the provisional sources so the engine (and its
 * tests) still build and run. Swapping in different real data is a
 * one-file change here.
 */

import type { GlyphSource, PaletteSource } from './types.ts';
import { glyphSourceFromJson, provisionalGlyphSource } from './glyphs.ts';
import { paletteSourceFromJson, provisionalPaletteSource } from './palettes.ts';
import textromJson from './data/textrom.json' with { type: 'json' };
import palettesJson from './data/palettes.json' with { type: 'json' };

let glyphSource: GlyphSource | null = null;
let paletteSource: PaletteSource | null = null;

/** Real character ROM source if textrom.json is valid, else provisional. */
export function loadGlyphSource(): GlyphSource {
  glyphSource ??= glyphSourceFromJson(textromJson) ?? provisionalGlyphSource();
  return glyphSource;
}

/** Real jace color data if palettes.json is valid, else provisional. */
export function loadPaletteSource(): PaletteSource {
  paletteSource ??= paletteSourceFromJson(palettesJson) ?? provisionalPaletteSource();
  return paletteSource;
}

/** True if the real textrom.json payload loaded (for tests/diagnostics). */
export function usingRealGlyphs(): boolean {
  return glyphSourceFromJson(textromJson) !== null;
}

/** True if the real palettes.json payload loaded (for tests/diagnostics). */
export function usingRealPalettes(): boolean {
  return paletteSourceFromJson(palettesJson) !== null;
}