/**
 * Palette sources. The real jace-exact color data ships as
 * src/core/data/palettes.json (format "jace-colors-v1"): precomputed
 * 4-phase x 128-pattern SOLID/TEXT ARGB palettes built from the NTSC YIQ
 * model (docs/JACE_NOTES.md §c), plus monochrome colors and the flat 16-color
 * table (jace Palette.java — fallback renderer / mode 7 only).
 *
 * A provisional source is shipped so tests and builds work even if the JSON
 * is absent. It reproduces jace's documented palette-construction algorithm
 * (initNtscPalette) with the same YIQ constants, so structure (phase
 * rotation, run-length level) is right even if exact RGB values drift.
 * data-loader.ts picks real vs provisional.
 */

import type { PaletteSource } from './types.ts';

// ---- provisional data --------------------------------------------------------

/** jace VideoNTSC.java:310-333 constants. */
export const PROVISIONAL_MAX_I = 0.5957;
export const PROVISIONAL_MAX_Q = 0.5226;
export const PROVISIONAL_MAX_LEVEL = 10;
/** levelWeights for bits 0..5 of the 7-bit pattern. */
export const PROVISIONAL_LEVEL_WEIGHTS: readonly number[] = [1, 1, 2, 4, 2, 1];

/** 16-entry YIQ table (Y, I, Q), jace VideoNTSC.java:310-333. Entries 5 and
 *  10 are identical {0.5, 0, 0} — lo-res grays 5/10 are indistinguishable in
 *  composite (JACE_NOTES §c). */
export const PROVISIONAL_YIQ: readonly (readonly [number, number, number])[] = [
  [0.0, 0.0, 0.0],
  [0.25, 0.5, 0.5],
  [0.25, -0.5, 0.5],
  [0.5, 0.0, 1.0],
  [0.25, -0.5, -0.5],
  [0.5, 0.0, 0.0],
  [0.5, -1.0, 0.0],
  [0.75, -0.5, 0.5],
  [0.25, 0.5, -0.5],
  [0.5, 1.0, 0.0],
  [0.5, 0.0, 0.0],
  [0.75, 0.5, 0.5],
  [0.5, 0.0, -1.0],
  [0.75, 0.5, -0.5],
  [0.75, -0.5, -0.5],
  [1.0, 0.0, 0.0],
];

/** Standard well-known lo-res 16-color table (jace Palette.java values). */
export const PROVISIONAL_FLAT16: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [208, 0, 48],
  [0, 0, 128],
  [255, 0, 255],
  [0, 128, 0],
  [128, 128, 128],
  [0, 0, 255],
  [96, 160, 255],
  [128, 80, 0],
  [255, 128, 0],
  [192, 192, 192],
  [255, 144, 128],
  [0, 255, 0],
  [255, 255, 0],
  [64, 255, 144],
  [255, 255, 255],
];

export const PROVISIONAL_BLACK_ARGB = 0xff000000;
export const PROVISIONAL_WHITE_ARGB = 0xffffffff;

// ---- jace algorithm (provisional synthesis) -----------------------------------

function clamp01(x: number): number {
  return x < 0 ? 0 : Math.min(1, x);
}

/** jace VideoNTSC.yiqToRgbColor — clamp BEFORE *255, truncate. */
export function yiqToRgb(y: number, i: number, q: number): [number, number, number] {
  const r = Math.trunc(clamp01(y + 0.956 * i + 0.621 * q) * 255);
  const g = Math.trunc(clamp01(y - 0.272 * i - 0.647 * q) * 255);
  const b = Math.trunc(clamp01(y - 1.105 * i + 1.702 * q) * 255);
  return [r, g, b];
}

/** jace VideoNTSC.initNtscPalette — builds [phase][pattern] ARGB tables. */
export function buildNtscPalettes(
  yiq: readonly (readonly [number, number, number])[],
  maxI = PROVISIONAL_MAX_I,
  maxQ = PROVISIONAL_MAX_Q,
  maxLevel = PROVISIONAL_MAX_LEVEL,
): { solid: number[][]; text: number[][] } {
  const solid: number[][] = [];
  const text: number[][] = [];
  for (let offset = 0; offset < 4; offset++) {
    const solidRow: number[] = [];
    const textRow: number[] = [];
    for (let pattern = 0; pattern < 128; pattern++) {
      let level = 0;
      for (let b = 0; b < 6; b++) {
        level += ((pattern >> b) & 1) * PROVISIONAL_LEVEL_WEIGHTS[b];
      }
      let col = (pattern >> 2) & 0x0f;
      for (let rot = 0; rot < offset; rot++) {
        col = ((col & 8) >> 3) | ((col << 1) & 0x0f);
      }
      const [yr, yi, yq] = yiq[col];
      const [sr, sg, sb] = yiqToRgb(yr, yi * maxI, yq * maxQ);
      const [tr, tg, tb] = yiqToRgb(level / maxLevel, yi * maxI, yq * maxQ);
      solidRow.push((((0xff << 24) | (sr << 16) | (sg << 8) | sb)) >>> 0);
      textRow.push((((0xff << 24) | (tr << 16) | (tg << 8) | tb)) >>> 0);
    }
    solid.push(solidRow);
    text.push(textRow);
  }
  return { solid, text };
}

export function provisionalPaletteSource(): PaletteSource {
  const { solid, text } = buildNtscPalettes(PROVISIONAL_YIQ);
  return {
    solidPaletteARGB: solid,
    textPaletteARGB: text,
    blackARGB: PROVISIONAL_BLACK_ARGB,
    whiteARGB: PROVISIONAL_WHITE_ARGB,
    flatPalette16RGB: PROVISIONAL_FLAT16,
  };
}

// ---- real-data wrapping -------------------------------------------------------

function toArgb(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v >>> 0;
  if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,8}$/.test(v)) return parseInt(v, 16) >>> 0;
  return null;
}

function toNumberTable(v: unknown, rows: number, cols: number): number[][] | null {
  if (!Array.isArray(v) || v.length !== rows) return null;
  const out: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const row = v[r];
    if (!Array.isArray(row) || row.length !== cols) return null;
    const nums: number[] = [];
    for (let c = 0; c < cols; c++) {
      const n = toArgb(row[c]);
      if (n === null) return null;
      nums.push(n);
    }
    out.push(nums);
  }
  return out;
}

/** Validate + wrap a parsed palettes.json payload. Returns null if the shape
 *  is wrong (caller falls back to provisional). */
export function paletteSourceFromJson(json: unknown): PaletteSource | null {
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as Record<string, unknown>;
  if (obj['format'] !== 'jace-colors-v1') return null;
  const ntsc = obj['ntscModel'] as Record<string, unknown> | undefined;
  if (ntsc === undefined) return null;
  const solid = toNumberTable(ntsc['solidPaletteARGB'], 4, 128);
  const text = toNumberTable(ntsc['textPaletteARGB'], 4, 128);
  if (solid === null || text === null) return null;
  const mono = obj['monochrome'] as Record<string, unknown> | undefined;
  const black = mono !== undefined ? toArgb(mono['blackARGB']) : null;
  const white = mono !== undefined ? toArgb(mono['whiteARGB']) : null;
  if (black === null || white === null) return null;
  const flat = obj['flatPalette16'] as Record<string, unknown> | undefined;
  const flatRgb = flat?.['rgb'];
  if (!Array.isArray(flatRgb) || flatRgb.length !== 16) return null;
  const flat16: [number, number, number][] = [];
  for (const entry of flatRgb) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    if (entry.some((c) => typeof c !== 'number')) return null;
    flat16.push([entry[0], entry[1], entry[2]]);
  }
  return {
    solidPaletteARGB: solid,
    textPaletteARGB: text,
    blackARGB: black,
    whiteARGB: white,
    flatPalette16RGB: flat16,
  };
}

// ---- framebuffer helpers ------------------------------------------------------

/** Write an ARGB int into an RGBA framebuffer at byte offset. */
export function setPixel(data: Uint8Array, offset: number, argb: number): void {
  data[offset] = (argb >>> 16) & 0xff;
  data[offset + 1] = (argb >>> 8) & 0xff;
  data[offset + 2] = argb & 0xff;
  data[offset + 3] = (argb >>> 24) & 0xff;
}