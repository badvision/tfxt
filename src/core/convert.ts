declare const globalThis: any;
/**
 * RGB -> Apple II mode conversion.
 *
 * The editor draws in natural RGB; convert.ts maps that image onto a target
 * graphics mode "as well as possible" with greedy or dithering algorithms, so
 * the UI never has to push algorithm choice + application onto the user.
 *
 * Design:
 * - Every algorithm runs the SAME greedy per-byte state machine that
 *   renderFrame uses: candidate memory bytes are applied in place and the
 *   scanline state re-deposited through the shared WRITERS (colors.ts), then
 *   scored against the exact shared prediction math (emitScanline /
 *   mode7NibbleARGB) restricted to the unit's own buffer columns. Straddle
 *   and add tails of neighbouring words are visible to prediction because the
 *   deposit re-reads memory; the search scores only the unit's columns. The
 *   final error metric (convertErrorOf) is exact and independent of the search.
 * - Dithering diffuses quantization error per pixel:
 *     floydsteinberg : 7/16 right; 3/16, 5/16, 1/16 down-left/down/down-right
 *     atkinson       : 1/8 each to right, right+2, down-left, down, down-right,
 *                      down+2-left (6/8 distributed, 2/8 discarded)
 *     bayer4/bayer8  : ordered dither; no diffusion, per-column bias from the
 *                      standard Bayer matrix ((v+0.5)/N^2 - 0.5) * amplitude
 *   Error rows wrap right-edge to left-edge of the same buffer row; down
 *   diffusion targets the next buffer row; out-of-range taps are dropped.
 *   Error is per channel on 0-255 values.
 * - Mode 7 is quantization-only: its 4-bit chunky pixels have no artifact
 *   coupling, so per-pixel nearest-neighbour selection over the flat 16-color
 *   palette (with the same dither/ordered treatment) is already optimal-ish.
 * - Output is a MemoryImage (new main/aux banks + switch state), so the result
 *   is exactly what renderFrame displays, and it can be saved / edited /
 *   re-rendered. Switches are set so renderFrame(mem) auto-derives the target
 *   mode, except mode 7 (not derivable; pass { mode: 7 } explicitly).
 */

import { AppleIIMemory } from './memory.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT, NATIVE_LINES, mode7PixelX } from './geometry.ts';
import { srgbToOklab, adjustSource, type SourceAdjust } from './color.ts';
import { blurTiledDistance } from './blur.ts';
import {
  WRITERS,
  rowAddressFor,
  newScanlineState,
  emitScanline,
  mode7NibbleARGB,
} from './colors.ts';
import type { RenderContext, ScanlineState } from './colors.ts';
import { HGR_TO_DHGR, HGR_TO_DHGR_BW, CHAR_MAP1, hiresOffset, textOffset } from './tables.ts';
import {
  validateSchedule,
  scheduleModeForByte,
  scheduleSubScreenForByte,
  schedulePageForScanline,
  schedulePageForByte,
} from './schedule.ts';
import { loadGlyphSource, loadPaletteSource } from './data-loader.ts';
import { renderFrame } from './renderer.ts';
import type {
  Framebuffer,
  MemoryImage,
  ModeId,
  MonitorType,
  SoftSwitchState,
  PaletteSource,
  GlyphSource,
  Schedule,
} from './types.ts';

/** CONV_DEBUG tracing flag: true only when the environment actually defines
 *  CONV_DEBUG (Node under CONV_DEBUG=1). Guarded so the module
 *  loads in the browser, where `process` does not exist. */
const CONV_DEBUG: boolean =
  typeof process !== 'undefined' && !!process.env && !!process.env.CONV_DEBUG;

/** Quantization strategy; see the header comment. */
export type ConvertAlgorithm =
  | 'nearest'
  | 'floydsteinberg'
  | 'atkinson'
  | 'bayer4'
  | 'bayer8';

/** Convertible modes. Text modes 0/1 use the two-stage per-cell greedy
 *  (glyph fit + fg pick); graphics modes 2-7 use quantization/dither. */
export type ConvertMode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Report from the constant-region isotropic policy (see convertImage). */
export interface PolicyReport {
  /** Constant blocks replaced with a measured isotropic pattern. */
  isotropic: number;
  /** Constant blocks kept uniform: their banding is hardware-faithful
   *  (jace renders uniform memory banded at the fetch period) and no
   *  isotropic candidate matched the source within tolerance. */
  banded: number;
  /** Spec of adopted isotropic patterns (checker scale + rep pair), if any. */
  isoSpec?: string;
  /** Lowest phase-averaged OKLab deltaE over evaluated isotropic candidates. */
  isoBestDE?: number;
  /** Lowest column-modulation amplitude among candidates inside the phase tolerance. */
  isoBestMod?: number;
  /** Constant blocks with no in-tolerance isotropic candidate replaced by
   *  the least-modulated candidate: stripes suppressed at the cost of some
   *  colour accuracy. */
  fallback?: number;
}

export interface ConvertOptions {
  /** Target mode. Default 4. */
  mode?: ConvertMode;
  /** Quantization strategy. Default 'nearest'. */
  algorithm?: ConvertAlgorithm;
  /** Monitor type; only affects mode-6 hi-bit gating. Default 'ntsc'. */
  monitor?: MonitorType;
  /** Palette override (defaults to the loaded palette source). */
  palette?: PaletteSource;
  /** Glyph override (unused by graphics modes; kept for API symmetry). */
  glyphs?: GlyphSource;
  /** Optional sink for the constant-region isotropic policy report
   *  (modes 2-6). Filled by convertImage when provided. */
  policyOut?: PolicyReport;
  /** Skip the constant-region isotropic policy (A/B evidence renders). Default true. */
  constantRegionPolicy?: boolean;
  /** Optional pre-conversion source adjustment (OutlawEditor ColorAdjust
   *  port, docs/OUTLAW_NOTES.md §4), applied to the source pixels before
   *  any scoring or diffusion. Omit for byte-identical default behavior. */
  adjust?: SourceAdjust;

  /** Optional output sink for mode 0/1 stage-2 foreground colors (ARGB per
   *  char cell, row-major, cols*24 entries). Filled by convertImage for text
   *  modes; ignored otherwise. The jace-faithful text render is monochrome,
   *  so fg is an editor-layer annotation value, not a pixel property. */
  fgOut?: Int32Array;
  /** Text-mode (0/1) error-metric configuration; see TextErrorOptions. */
  textError?: TextErrorOptions;
  /** Use MouseText (altcharset) glyphs in text modes 0/1 (codes 0x40-0x5F). Default false. */
  mousetext?: boolean;
  /** Hybrid schedule; conversion writes each scheduled line/segment in that
   *  submode's native Apple II memory layout instead of only the base mode. */
  schedule?: Schedule;
}

/** Exact per-pixel error of a converted image against its RGB source. */
export interface ConvertError {
  /** Mean per-channel absolute error over the whole image (0-255). */
  mean: number;
  /** Largest single-channel absolute error at any pixel (0-255). */
  max: number;
  /** Per-buffer-row mean error, 384 entries. */
  perRow: number[];
  /** Mean combined text metric (asymmetric pixel + structural + coverage),
   *  0-255-like, per char cell; present only for text modes 0/1. */
  textMean?: number;
}

/** Text-mode (0/1) error-metric configuration. The combined cell error is
 *  pixelTerm + structuralMissPenalty? + cellWeight * coverageTerm, where
 *  pixelTerm weights missing ink (source inked, render paper) by
 *  underWeight and extra ink (source paper, render inked) by overWeight:
 *  missing ink is a structural failure, extra ink is texture. The coverage
 *  term compares ink coverage (fraction of cell inked) so sub-cell structure
 *  (shifted strokes) scores even when pixel alignment is imperfect. */
export interface TextErrorOptions {
  /** Weight for rendered-paper where source is inked. Default 2. */
  underWeight?: number;
  /** Weight for rendered-ink where source is paper. Default 1. */
  overWeight?: number;
  /** Weight of the coverage term. Default 0.5. */
  cellWeight?: number;
  /** Penalty for a zero-ink render of an inked source cell. Default 255. */
  structuralMissPenalty?: number;
  /** Coverage granularity: whole cell or mean of four quadrants. */
  coverageGranularity?: 'cell' | 'quadrant';
  /** Cell-grid error diffusion, default false: a Floyd-Steinberg residual
   *  (clamped +/-64) deposited across cell boundaries in raster order so
   *  neighbouring cells compensate each other's ink overshoot/undershoot.
   *  Empirically off: the text cell is the minimum renderable unit, and the
   *  coverage term already dithers tonal sources by choosing density-matching
   *  glyphs per cell; probe-measured cost on a horizontal gradient is +1.3
   *  mean error (m1) against no gain elsewhere, while band ink balance on
   *  stripe sources is handled by the coverage-mix post-pass instead. Kept
   *  as an experimental knob for the UI layer. */
  diffuse?: boolean;
  /** Coverage tolerance (luma scale), default 0 (deadband disabled): the
   *  coverage term charges max(0, |renderedFrac - sourceFrac| * 255 -
   *  coverageTolerance). Acceptance harness: a deadband of 24 worsened
   *  stroke-art mode-1 textMean 2.28 -> 2.30 with no gain elsewhere, and the
   *  shape-tolerance pins pass without it, so the default keeps the deadband
   *  off; the knob remains for experimentation. */
  coverageTolerance?: number;
  /** Band ink-balance post-pass, default true: for gap cells (no mask within
   *  GAP_EPS of the source coverage) the post-pass mixes low/high-coverage
   *  masks across the column-parity band so band ink tracks the source. It is
   *  scoped to sources with a substantial gap-cell share (>= 25% of cells,
   *  e.g. stripe/checker patterns); sparse or blocky sources skip it because
   *  their few gap cells shift band ink the wrong way (stroke-art mode-1 even
   *  band 132 -> 78 px, color-blocks textMean +1.9). bandBalance=false forces
   *  pure per-cell greedy selection everywhere. */
  bandBalance?: boolean;
}

interface ResolvedTextError {
  underWeight: number;
  overWeight: number;
  cellWeight: number;
  structuralMissPenalty: number;
  coverageGranularity: 'cell' | 'quadrant';
  diffuse: boolean;
  coverageTolerance: number;
  bandBalance: boolean;
}

function resolveTextError(o: TextErrorOptions | undefined): ResolvedTextError {
  const t: ResolvedTextError = {
    underWeight: o?.underWeight ?? 2,
    overWeight: o?.overWeight ?? 1,
    cellWeight: o?.cellWeight ?? 0.5,
    structuralMissPenalty: o?.structuralMissPenalty ?? 255,
    coverageGranularity: o?.coverageGranularity ?? 'cell',
    diffuse: o?.diffuse ?? false,
    coverageTolerance: o?.coverageTolerance ?? 0,
    bandBalance: o?.bandBalance ?? true,
  };
  const nums: Array<[string, number]> = [
    ['underWeight', t.underWeight],
    ['overWeight', t.overWeight],
    ['cellWeight', t.cellWeight],
    ['structuralMissPenalty', t.structuralMissPenalty],
    ['coverageTolerance', t.coverageTolerance],
  ];
  for (const [k, v] of nums) {
    if (!Number.isFinite(v) || v < 0) {
      throw new ConvertValidationError(`convertImage: textError.${k} must be a finite number >= 0, got ${v}`);
    }
  }
  if (t.coverageGranularity !== 'cell' && t.coverageGranularity !== 'quadrant') {
    throw new ConvertValidationError(
      `convertImage: textError.coverageGranularity must be 'cell' or 'quadrant', got ${t.coverageGranularity}`,
    );
  }
  return t;
}

/** Combined text cell error: asymmetric pixel term (against pixLuma, the raw
 *  source) + structural-miss penalty + cellWeight * coverage term (against
 *  covLuma, which carries diffusion error) with a deadband so small coverage
 *  mismatches are free. Arrays are cell-local (cw columns, ch rows);
 *  luma 0-255 with ink < 128. */
function textCellError(
  mask: Uint8Array,
  moff: number,
  covLuma: Int32Array,
  pixLuma: Int32Array,
  cw: number,
  ch: number,
  t: ResolvedTextError,
): number {
  const cellPx = cw * ch;
  let darkCount = 0;
  let minLuma = 255;
  let maxLuma = 0;
  for (let i = 0; i < cellPx; i++) {
    const v = covLuma[i];
    if (v < 128) darkCount++;
    if (v < minLuma) minLuma = v;
    if (v > maxLuma) maxLuma = v;
  }
  const lightOnDark = darkCount >= (cellPx * 3) >> 2;
  const adaptive = lightOnDark
    ? maxLuma < 128 && maxLuma - minLuma >= 32
    : minLuma >= 128 && maxLuma - minLuma >= 32;
  const thresh = adaptive ? (minLuma + maxLuma) >> 1 : 128;
  let pix = 0;
  let srcInk = 0;
  let rendInk = 0;
  for (let i = 0; i < cellPx; i++) {
    const m = mask[moff + i];
    const sInk = lightOnDark ? covLuma[i] >= thresh : covLuma[i] < thresh;
    const mInk = lightOnDark ? m >= 128 : m < 128;
    if (sInk) srcInk++;
    if (mInk) rendInk++;
    const w = sInk !== mInk ? (sInk ? t.underWeight : t.overWeight) : 1;
    pix += w * Math.abs(pixLuma[i] - m);
  }
  if (rendInk === 0 && srcInk > 0) pix += t.structuralMissPenalty;
  const covErr = (n: number, si: number, ri: number): number =>
    Math.max(0, Math.abs(ri / n - si / n) * 255 - t.coverageTolerance);
  let cov: number;
  if (t.coverageGranularity === 'cell') {
    cov = covErr(cellPx, srcInk, rendInk);
  } else {
    const qh = ch >> 1;
    const qw = cw >> 1;
    cov = 0;
    for (const [r0, c0] of [
      [0, 0],
      [0, qw],
      [qh, 0],
      [qh, qw],
    ]) {
      let n = 0;
      let si = 0;
      let ri = 0;
      for (let y = r0; y < Math.min(ch, r0 + qh); y++) {
        for (let x = c0; x < Math.min(cw, c0 + qw); x++) {
          const i = y * cw + x;
          n++;
          if (lightOnDark ? covLuma[i] >= thresh : covLuma[i] < thresh) si++;
          if (lightOnDark ? mask[moff + i] >= 128 : mask[moff + i] < 128) ri++;
        }
      }
      cov += covErr(n, si, ri);
    }
    cov /= 4;
  }
  return pix + t.cellWeight * cov;
}

const ALGORITHMS: readonly ConvertAlgorithm[] = [
  'nearest',
  'floydsteinberg',
  'atkinson',
  'bayer4',
  'bayer8',
];

/** Typed conversion-validation failure (e.g. an algorithm a mode cannot
 *  honor). The UI should disable invalid combos up front, not rely on this. */
export class ConvertValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConvertValidationError';
  }
}

/** Standard Bayer matrices (0..N^2-1), row-major. */
// t42: tolerance for constant-block detection. Blocks carrying sub-perceptual
// (antialias / PNG-import) noise still classify as constant and snap to
// their dominant colour; genuinely-mixed edge/gradient blocks stay patterned.
const CONST_TOL = 16;
// Smooth-ramp chip thresholds (modes 5/6). A block whose pixels all sit
// within GRAD_SMOOTH_TOL of its first pixel is a gentle ramp rather than
// patterned content: it takes a chip winner for its mean colour instead of
// the per-unit searched render (see the policy loop). GRAD_CHROMA_MIN splits
// the winners -- at or above it the block is chromatic and takes the
// column-uniform best-blur candidate; below it the block is neutral and takes
// the constant leg's texture-preferred selection.
const GRAD_SMOOTH_TOL = 20;
const GRAD_CHROMA_MIN = 40;
const BAYER4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];
const BAYER8 = [
  0, 32, 8, 40, 2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44, 4, 36, 14, 46, 6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47, 7, 39, 5, 37, 13, 45,
  63, 31, 55, 23, 61, 29, 53, 21,
];

/** Ordered-dither bias amplitude on 0-255 channel values (documented guess). */
const DITHER_AMPLITUDE = 48;

type Diffuse = (
  errCur: Float32Array,
  errNext: Float32Array,
  errNN: Float32Array,
  x: number,
  e0: number,
  e1: number,
  e2: number,
) => void;

const addAt = (
  arr: Float32Array,
  i: number,
  w: number,
  e0: number,
  e1: number,
  e2: number,
): void => {
  const j = i * 3;
  arr[j] = clampErr(arr[j] + w * e0);
  arr[j + 1] = clampErr(arr[j + 1] + w * e1);
  arr[j + 2] = clampErr(arr[j + 2] + w * e2);
};

/** Max per-component residual deposited by diffusion (see floydsteinberg).
 *  Deposition happens in OKLab (0-1 scale), so the historical 64/255
 *  channel-space clip rescales to 0.25 perceptual units; unclamped Lab
 *  error re-opens the FS blot class on dark fields. */
const DITHER_CLIP = 0.25;
const clipErr = (e0: number, e1: number, e2: number): [number, number, number] => [
  e0 < -DITHER_CLIP ? -DITHER_CLIP : e0 > DITHER_CLIP ? DITHER_CLIP : e0,
  e1 < -DITHER_CLIP ? -DITHER_CLIP : e1 > DITHER_CLIP ? DITHER_CLIP : e1,
  e2 < -DITHER_CLIP ? -DITHER_CLIP : e2 > DITHER_CLIP ? DITHER_CLIP : e2,
];

const clampErr = (v: number): number =>
  v < -DITHER_CLIP ? -DITHER_CLIP : v > DITHER_CLIP ? DITHER_CLIP : v;

/** Floyd-Steinberg taps. The residual is clamped before deposit (classic
 *  FS clipping): unit-granular decisions cannot absorb a mixed unit's
 *  residual intra-unit, so unclamped error piles up along row edges and
 *  flips downstream black regions white (blotches on stroke art). */
const floydsteinberg: Diffuse = (cur, next, _nn, x, e0, e1, e2) => {
  const [c0, c1, c2] = clipErr(e0, e1, e2);
  addAt(cur, (x + 1) % BUFFER_WIDTH, 7 / 16, c0, c1, c2);
  addAt(next, x - 1, 3 / 16, c0, c1, c2);
  addAt(next, x, 5 / 16, c0, c1, c2);
  addAt(next, x + 1, 1 / 16, c0, c1, c2);
};

const atkinson: Diffuse = (cur, next, nn, x, e0, e1, e2) => {
  const [c0, c1, c2] = clipErr(e0, e1, e2);
  addAt(cur, x + 1, 1 / 8, c0, c1, c2);
  addAt(cur, x + 2, 1 / 8, c0, c1, c2);
  addAt(next, x - 1, 1 / 8, c0, c1, c2);
  addAt(next, x, 1 / 8, c0, c1, c2);
  addAt(next, x + 1, 1 / 8, c0, c1, c2);
  addAt(nn, x, 1 / 8, c0, c1, c2);
};

/** Switch state that makes renderFrame(mem) auto-derive `mode` (mode 7 needs
 *  an explicit { mode: 7 }; it is not derivable from soft switches). */
function switchesForMode(mode: ConvertMode, mousetext = false): SoftSwitchState {
  const base: Partial<SoftSwitchState> = {};
  if (mode === 0) Object.assign(base, { textOn: true, store80: false, col80: false, dhires: false, an3: false, ioudis: false });
  if (mode === 1) Object.assign(base, { textOn: true, col80: true, store80: true, dhires: false, an3: false, ioudis: true });
  if (mousetext && (mode === 0 || mode === 1)) Object.assign(base, { altCharset: true });
  if (mode === 2) Object.assign(base, { store80: false, col80: false, dhires: false, an3: false, ioudis: false, hires: false });
  if (mode === 3) Object.assign(base, { col80: true, dhires: true, an3: true, ioudis: true, hires: false, store80: false });
  if (mode === 4) Object.assign(base, { hires: true, dhires: false, an3: false, ioudis: false, col80: false, store80: false });
  if (mode === 5 || mode === 6) {
    Object.assign(base, { col80: true, dhires: true, an3: true, ioudis: true, hires: true, store80: false });
  }
  return { ...defaultSwitchState(), ...base };
}

function defaultSwitchState(): SoftSwitchState {
  return new AppleIIMemory().switches;
}

/** Load a MemoryImage into a live AppleIIMemory (banks + switch state). */
export function memoryFromImage(img: MemoryImage): AppleIIMemory {
  return new AppleIIMemory(img.main, img.aux, img.switches);
}

/** Candidate codes: 0x20-0x7F (normal) plus 0xA0-0xFF (inverse video — the
 *  classic Apple II high-bit mechanism: stored code | 0x80 swaps ink/paper,
 *  so the inverse half supplies dense-ink cells the normal half lacks;
 *  0xA0 = inverse space renders 100% ink). */
const TEXT_GLYPH_CODES: readonly number[] = [
  ...Array.from({ length: 0x60 }, (_v, i) => 0x20 + i),
  ...Array.from({ length: 0x60 }, (_v, i) => 0xa0 + i),
];

const glyphMaskCache = new Map<GlyphSource, Map<number, Uint8Array>>();

/**
 * Empirical render masks for text conversion: every candidate code is rendered
 * once through the REAL text path (renderFrame with the mode's switches and
 * CHAR_MAP1) as a uniform screen, and each cell's rendered luma becomes that
 * code's mask. Deriving masks from the render (not the raw ROM bitmap) makes
 * the fit immune to char-map inverse conventions: whatever polarity CHAR_MAP1
 * and the writers apply, the mask is exactly what a cell with that code draws.
 * Cached per (glyph source, mode): <= 0x60 codes x one text render each.
 */
function glyphMasks(glyphs: GlyphSource, mode: 0 | 1, mousetext = false): Uint8Array {
  let byMode = glyphMaskCache.get(glyphs);
  if (!byMode) {
    byMode = new Map();
    glyphMaskCache.set(glyphs, byMode);
  }
  const key = mode + (mousetext ? 2 : 0);
  const hit = byMode.get(key);
  if (hit) return hit;
  const cols = mode === 0 ? 40 : 80;
  const cw = mode === 0 ? 14 : 7;
  const ch = 16;
  const masks = new Uint8Array(TEXT_GLYPH_CODES.length * ch * cw);
  for (let gi = 0; gi < TEXT_GLYPH_CODES.length; gi++) {
    const code = TEXT_GLYPH_CODES[gi];
    const mem = new AppleIIMemory();
    for (let r = 0; r < 24; r++) {
      const ra = textOffset(r) + 0x0400;
      for (let c = 0; c < cols; c++) {
        if (mode === 0) mem.main[ra + c] = code;
        else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
        else mem.main[ra + (c >> 1)] = code;
      }
    }
    Object.assign(mem.switches, switchesForMode(mode));
    const fb = renderFrame(mem, { mode, glyphs, charMap: mousetext ? 'altcharset' : 'normal' });
    // Uniform screen: every cell renders identically, so cell (0,0) stands in
    // for all cells (its edge straddle carry comes from the same code).
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = (y * BUFFER_WIDTH + x) * 4;
        const luma = (fb.data[i] * 77 + fb.data[i + 1] * 150 + fb.data[i + 2] * 29) >> 8;
        masks[gi * ch * cw + y * cw + x] = luma;
      }
    }
  }
  byMode.set(key, masks);
  return masks;
}
/**
 * Text-mode (0/1) conversion: two-stage per-cell greedy.
 * Stage 1 picks the candidate code whose RENDERED cell luma (derived
 * empirically via glyphMasks, so char-map inverse conventions cannot invert
 * the fit) minimizes per-pixel luma error against the source (luma =
 * 77r+150g+29b >> 8; ties go to the lowest code). Stage 2 picks fg = nearest
 * text-palette color to the source mean over the chosen glyph's inked pixels;
 * bg is the fixed white paper by construction. Because the jace-faithful text
 * render is monochrome, fg has no pixel effect; it is exposed via
 * options.fgOut as an editor-layer annotation value.
 */
function convertText(src: Framebuffer, mode: 0 | 1, options: ConvertOptions): MemoryImage {
  const glyphs = options.glyphs ?? loadGlyphSource();
  const pal = options.palette ?? loadPaletteSource();
  const cols = mode === 0 ? 40 : 80;
  const cw = mode === 0 ? 14 : 7;
  const ch = 16;
  const nCodes = TEXT_GLYPH_CODES.length;
  const cellPx = ch * cw;
  const mousetext = options.mousetext ?? false;
  const masks = glyphMasks(glyphs, mode, mousetext);
  const mem = new AppleIIMemory();
  const srcData = src.data;
  const eff = new Int32Array(cellPx);
  const raw = new Int32Array(cellPx);
  const textPal = pal.textPaletteARGB[0];
  if (options.fgOut !== undefined && options.fgOut.length !== cols * 24) {
    throw new ConvertValidationError(
      `convertImage: fgOut must have ${cols * 24} entries (cols*24), got ${options.fgOut.length}`,
    );
  }
  const tErr = resolveTextError(options.textError);
  const F = tErr.diffuse ? new Float32Array(BUFFER_WIDTH * BUFFER_HEIGHT) : null;
  const codeInk = new Float64Array(nCodes);
  for (let gi = 0; gi < nCodes; gi++) {
    let k = 0;
    const off = gi * cellPx;
    for (let i = 0; i < cellPx; i++) if (masks[off + i] < 128) k++;
    codeInk[gi] = k / cellPx;
  }
  const srcFrac = new Float64Array(cols * 24);
  const chosen = new Int32Array(cols * 24);
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < cols; c++) {
      let bi = 0;
      let rawInk = 0;
      for (let br = 0; br < ch; br++) {
        const py = r * ch + br;
        for (let bc = 0; bc < cw; bc++, bi++) {
          const base = (py * BUFFER_WIDTH + c * cw + bc) << 2;
          const l = (srcData[base] * 77 + srcData[base + 1] * 150 + srcData[base + 2] * 29) >> 8;
          if (l < 128) rawInk++;
          raw[bi] = l;
          eff[bi] =
            F === null
              ? l
              : Math.min(255, Math.max(0, l + F[py * BUFFER_WIDTH + c * cw + bc]));
        }
      }
      srcFrac[r * cols + c] = rawInk / cellPx;
      // Stage 1: combined text metric (asymmetric pixel + structural +
      // coverage); ties -> lowest code.
      let best = 0;
      let bestErr = Infinity;
      for (let gi = 0; gi < nCodes; gi++) {
        const e = textCellError(masks, gi * cellPx, eff, raw, cw, ch, tErr);
        if (e < bestErr) {
          bestErr = e;
          best = gi;
        }
      }      // Stage 2: fg = nearest text-palette color to the mean over inked px.
      let fg = 0xff000000; // opaque black when nothing is inked
      let n = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      const moff = best * cellPx;
      if (F !== null) {
        let di = 0;
        for (let br = 0; br < ch; br++) {
          const py = r * ch + br;
          for (let bc = 0; bc < cw; bc++, di++) {
            const px = c * cw + bc;
            let e = eff[di] - masks[moff + di];
            if (e > 64) e = 64;
            else if (e < -64) e = -64;
            if (e === 0) continue;
            const put = (xx: number, yy: number, f: number): void => {
              if (xx >= 0 && xx < BUFFER_WIDTH && yy < BUFFER_HEIGHT) {
                F[yy * BUFFER_WIDTH + xx] += e * f;
              }
            };
            put(px + 1, py, 7 / 16);
            put(px - 1, py + 1, 3 / 16);
            put(px, py + 1, 5 / 16);
            put(px + 1, py + 1, 1 / 16);
          }
        }
      }
      for (let i = 0; i < cellPx; i++) {
        if (masks[moff + i] < 128) {
          const base = ((r * ch + Math.floor(i / cw)) * BUFFER_WIDTH + c * cw + (i % cw)) * 4;
          sr += srcData[base];
          sg += srcData[base + 1];
          sb += srcData[base + 2];
          n++;
        }
      }
      if (n > 0 && options.fgOut !== undefined) {
        const mr = sr / n;
        const mg = sg / n;
        const mb = sb / n;
        let bd = Infinity;
        for (let p = 0; p < 128; p++) {
          const a = textPal[p];
          const dr = ((a >> 16) & 255) - mr;
          const dg = ((a >> 8) & 255) - mg;
          const db = (a & 255) - mb;
          const d = dr * dr + dg * dg + db * db;
          if (d < bd) {
            bd = d;
            fg = a;
          }
        }
      }
      if (options.fgOut !== undefined) options.fgOut[r * cols + c] = fg;
      // Store the char code in the text page (page 1 layout).
      chosen[r * cols + c] = best;
      const code = TEXT_GLYPH_CODES[best];
      const ra = textOffset(r) + 0x0400;
      if (mode === 0) mem.main[ra + c] = code;
      else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
      else mem.main[ra + (c >> 1)] = code;
    }
  }
  // Band ink-balance post-pass. The glyph ink-fraction set has a gap
  // (~0.37-0.63: normal codes cap at 0.36, their inverses start at 0.64),
  // so stripe-like sources whose per-cell coverage lands in the gap cannot
  // be matched by any single mask; per-cell greedy then overshoots ink
  // asymmetrically and the paper complement amplifies the split into the
  // aux/main bands. For gap cells (no mask within GAP_EPS of the source
  // coverage), mix the best low-coverage and high-coverage masks across the
  // column-parity band so band coverage tracks the source; the mix
  // fraction is Bresenham-spread in raster order (deterministic).
  const GAP_EPS = 0.06;
  const gapCells: number[] = [];
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < cols; c++) {
      const f = srcFrac[r * cols + c];
      let nearest = Infinity;
      for (let gi = 0; gi < nCodes; gi++) {
        const d = Math.abs(codeInk[gi] - f);
        if (d < nearest) nearest = d;
      }
      if (nearest > GAP_EPS) gapCells.push(r * cols + c);
    }
  }
  // Scope gate: the post-pass only helps when a substantial share of cells
  // fall in the mask ink-fraction gap (stripe/checker sources: ~100%); sparse
  // or blocky sources (stroke-art 0%, color-blocks ~3%) have too few gap cells
  // and the mix shifts band ink the wrong way there, so skip them.
  if (tErr.bandBalance && gapCells.length >= 0.25 * (24 * cols)) {
    const bands = mode === 1 ? 2 : 1;
    for (let band = 0; band < bands; band++) {
      let bandPx = 0;
      let bandRend = 0;
      let gapRend = 0;
      const cells: number[] = [];
      for (let r = 0; r < 24; r++) {
        for (let c = 0; c < cols; c++) {
          if (c % bands !== band) continue;
          bandPx += cellPx;
          bandRend += codeInk[chosen[r * cols + c]] * cellPx;
          const i = r * cols + c;
          if (gapCells.includes(i)) {
            cells.push(i);
            gapRend += codeInk[chosen[i]] * cellPx;
          }
        }
      }
      if (cells.length === 0) continue;
      // Source coverage of the whole band; gap cells must supply whatever
      // the non-gap cells leave over so band ink tracks the source.
      let srcBand = 0;
      for (let r = 0; r < 24; r++) {
        for (let c = 0; c < cols; c++) {
          if (c % bands === band) srcBand += srcFrac[r * cols + c];
        }
      }
      const nCells = bandPx / cellPx;
      const nonGap = nCells - cells.length;
      const nonGapRend = nonGap > 0 ? (bandRend - gapRend) / (nonGap * cellPx) : 0;
      // Required average ink fraction of gap cells so band ink tracks source.
      const fNeed = Math.min(1, Math.max(0, (srcBand - nonGapRend * nonGap) / cells.length));
      // lo/hi candidates per gap cell + average fracs for the mix solve.
      const loF: number[] = [];
      const hiF: number[] = [];
      const picks: number[] = [];
      for (const i of cells) {
        const cf = srcFrac[i];
        const r = Math.floor(i / cols);
        const c = i % cols;
        const L = new Int32Array(cellPx);
        let bi = 0;
        for (let br = 0; br < ch; br++) {
          const py = r * ch + br;
          for (let bc = 0; bc < cw; bc++, bi++) {
            const base = (py * BUFFER_WIDTH + c * cw + bc) << 2;
            L[bi] = (srcData[base] * 77 + srcData[base + 1] * 150 + srcData[base + 2] * 29) >> 8;
          }
        }
        let lo = -1;
        let loE = Infinity;
        let hi = -1;
        let hiE = Infinity;
        for (let gi = 0; gi < nCodes; gi++) {
          const e = textCellError(masks, gi * cellPx, L, L, cw, ch, tErr);
          if (codeInk[gi] <= cf && e < loE) {
            loE = e;
            lo = gi;
          }
          if (codeInk[gi] >= cf && e < hiE) {
            hiE = e;
            hi = gi;
          }
        }
        picks.push(lo, hi);
        loF.push(codeInk[lo]);
        hiF.push(codeInk[hi]);
      }
      let avgLo = 0;
      let avgHi = 0;
      for (let k = 0; k < cells.length; k++) {
        avgLo += loF[k];
        avgHi += hiF[k];
      }
      avgLo /= cells.length;
      avgHi /= cells.length;
      const f = avgHi > avgLo ? Math.min(1, Math.max(0, (fNeed - avgLo) / (avgHi - avgLo))) : 0;
      let acc = 0;
      for (let k = 0; k < cells.length; k++) {
        const i = cells[k];
        const r = Math.floor(i / cols);
        const c = i % cols;
        acc += f;
        let pick = picks[k * 2];
        if (acc >= 1) {
          acc -= 1;
          pick = picks[k * 2 + 1];
        }
        chosen[i] = pick;
        const code = TEXT_GLYPH_CODES[pick];
        const ra = textOffset(r) + 0x0400;
        if (mode === 0) mem.main[ra + c] = code;
        else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
        else mem.main[ra + (c >> 1)] = code;
        if (options.fgOut !== undefined) {
          const mo = pick * cellPx;
          let n2 = 0;
          let sr2 = 0;
          let sg2 = 0;
          let sb2 = 0;
          for (let y = 0; y < ch; y++) {
            for (let x = 0; x < cw; x++) {
              if (masks[mo + y * cw + x] < 128) {
                const base = ((r * ch + y) * BUFFER_WIDTH + c * cw + x) << 2;
                sr2 += srcData[base];
                sg2 += srcData[base + 1];
                sb2 += srcData[base + 2];
                n2++;
              }
            }
          }
          let fg2 = 0xff000000;
          if (n2 > 0) {
            const mr = sr2 / n2;
            const mg = sg2 / n2;
            const mb = sb2 / n2;
            let bd = Infinity;
            for (let p = 0; p < 128; p++) {
              const a = textPal[p];
              const dr = ((a >> 16) & 255) - mr;
              const dg = ((a >> 8) & 255) - mg;
              const db = (a & 255) - mb;
              const d = dr * dr + dg * dg + db * db;
              if (d < bd) {
                bd = d;
                fg2 = a;
              }
            }
          }
          options.fgOut[r * cols + c] = fg2;
        }
      }
    }
  }
  return { main: mem.main, aux: mem.aux, switches: switchesForMode(mode, mousetext) };
}

// ---- mode 5/6 word-pattern solver ---------------------------------------
// m5/m6 emit reads a per-pixel 7-bit sliding window from a continuous bit
// stream (colors.ts emitScanline), so one deposited byte also decides the
// neighbour pixels' windows. The old candidate set (first palette index per
// color at phase 0, plus solid-stable single-byte tilings) could not express
// per-phase values inside one emit word, so solid fills rendered as hue
// noise and photo edges aliased vertically. For each palette color this
// solver searches one 28-bit emit word (four 7-bit fields = aux/main bytes
// of two addresses) by coordinate descent against the real emitScanline,
// and caches the result module-wide (the search is deterministic).
type DhgrWord = number[];
let dhgrSolCache: Map<number, DhgrWord> | null = null;

// t40 (2026-12-13): the hue-faithful solid-fill policy (HUE_FAITHFUL_SOLID_FILL
// / hueFaithfulWordFor / setHueFaithfulSolidFill) is retired. Constant m5/m6
// blocks of ANY colour now go through the blur-metric chip search (chipSelect,
// winner map keyed on the block's own colour), so a field block beside a logo
// gets the same class as a whole-frame chip of that colour. The policy's banded
// hue-matched words were the rainbow-field defect the blur metric exists to
// exclude; hue faithfulness is no longer a gate for artifact modes.

/** Mode 4 unit-search candidate lists, precomputed once per process.
 *  The greedy loop's per-unit Map dedupe depends only on (fixed byte,
 *  carry-into-word): by1[cur2 * 2 + big] lists the first-seen b1
 *  (ascending) per distinct rendered word of
 *  HGR_TO_DHGR[(b1 | (big ? 0x100 : 0)) * 256 + cur2]; by2[chosen1 * 2 +
 *  big] likewise over b2 with the first byte fixed. Same candidate bytes,
 *  same order as the Maps they replace (Map iterates insertion order). */
let m4DedupeCache: { by1: Uint8Array[]; by2: Uint8Array[] } | null = null;
function mode4Dedupe(): { by1: Uint8Array[]; by2: Uint8Array[] } {
  if (m4DedupeCache) return m4DedupeCache;
  const by1: Uint8Array[] = new Array(512);
  const by2: Uint8Array[] = new Array(512);
  for (let big = 0; big < 2; big++) {
    const off = big ? 0x100 : 0;
    for (let key = 0; key < 256; key++) {
      const seen1 = new Set<number>();
      const l1: number[] = [];
      for (let b = 0; b < 256; b++) {
        const w = HGR_TO_DHGR[(b + off) * 256 + key];
        if (!seen1.has(w)) { seen1.add(w); l1.push(b); }
      }
      by1[key * 2 + big] = Uint8Array.from(l1);
      const seen2 = new Set<number>();
      const l2: number[] = [];
      for (let b = 0; b < 256; b++) {
        const w = HGR_TO_DHGR[(key + off) * 256 + b];
        if (!seen2.has(w)) { seen2.add(w); l2.push(b); }
      }
      by2[key * 2 + big] = Uint8Array.from(l2);
    }
  }
  m4DedupeCache = { by1, by2 };
  return m4DedupeCache;
}

/** Perceptual HSV hue angle in degrees; -1 for unsaturated colors. */
export function hsvHuePerceptual(r: number, g: number, b: number): number {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  if (mx - mn < 1) return -1;
  let h: number;
  if (mx === r) h = ((g - b) / (mx - mn)) % 6;
  else if (mx === g) h = (b - r) / (mx - mn) + 2;
  else h = (r - g) / (mx - mn) + 4;
  h *= 60;
  if (h < 0) h += 360;
  return h;
}

/** Replicated emit window value for pixel i of a uniform repeated word.
 *  Mirrors emitScanline (colors.ts:250-273): stream = word<<3 | 3 straddle
 *  bits, per-pixel >>1, next-word add bits OR-ed in past pixel 20. Verified
 *  pixel-exact against emitScanline over 200 random words. */
function dhgrSimWindow(i: number, f: DhgrWord, straddle: number, add: number): number {
  const word = (f[0] | (f[1] << 7) | (f[2] << 14) | (f[3] << 21)) & 0xfffffff;
  let bits = (((word << 3) | straddle) & 0xffffffff) >>> 0;
  const inj = ((add & 7) << 10) >>> 0;
  for (let k = 0; k < i; k++) {
    bits = bits >>> 1;
    if (k === 20) bits = (bits | inj) >>> 0;
  }
  return bits & 0x7f;
}

function dhgrSolveWord(
  pal: readonly (readonly number[])[],
  black: number,
  white: number,
  argb: number,
): DhgrWord {
  const wordOf = (f: DhgrWord): number =>
    (f[0] | (f[1] << 7) | (f[2] << 14) | (f[3] << 21)) & 0xfffffff;
  const straddleOf = (f: DhgrWord): number => (wordOf(f) >> 25) & 7;
  // Interior flatness spans words 0..18: word 0 emits with zero straddle
  // (no previous word), words 1..18 with straddle S = word bits 25-27. The
  // last word's add-0 tail only reaches boundary columns (skipped by the
  // constant-region policy and by edge-excluding measurements).
  const addOf = (f: DhgrWord): number => wordOf(f) & 7;
  const okCtx = (f: DhgrWord, straddle: number): boolean => {
    const add = addOf(f);
    for (let i = 0; i < 28; i++) {
      if (pal[i % 4][dhgrSimWindow(i, f, straddle, add)] !== argb) return false;
    }
    return true;
  };
  const okAll = (f: DhgrWord): boolean => okCtx(f, straddleOf(f));
  // Exact search: window values depend on at most two fields, so pairwise
  // compatibility over the 4-field cycle is exhaustive for one emit word.
  if (CONV_DEBUG) {
    console.error('  solver called for argb', argb.toString(16), 'rgb', [(argb>>16)&255, (argb>>8)&255, argb&255]);
  }
  if (CONV_DEBUG && argb === ((255 << 24) | (255 << 16) | (128 << 8) | 0) >>> 0) {
    for (let i = 0; i < 28; i++) {
      const base = [0, 0, 0, 0] as DhgrWord;
      const w0b = dhgrSimWindow(i, base, straddleOf(base), addOf(base));
      const out: number[] = [];
      for (let j = 0; j < 4; j++) {
        let touched = false;
        for (const v of [1, 2, 4, 8, 16, 32, 64]) {
          const f = base.slice();
          f[j] = v;
          if (dhgrSimWindow(i, f, straddleOf(f), addOf(f)) !== w0b) { touched = true; break; }
        }
        if (touched) out.push(j);
      }
      console.error('  col', i, 'deps', out.join(','));
    }
  }
  const deps = (i: number): number[] => {
    const base = [0, 0, 0, 0] as DhgrWord;
    const w0b = dhgrSimWindow(i, base, straddleOf(base), addOf(base));
    const out: number[] = [];
    for (let j = 0; j < 4; j++) {
      let touched = false;
      for (const v of [1, 2, 4, 8, 16, 32, 64]) {
        const f = base.slice();
        f[j] = v;
      if (dhgrSimWindow(i, f, straddleOf(f), addOf(f)) !== w0b) { touched = true; break; }
      }
      if (touched) out.push(j);
    }
    return out;
  };
  const groups = new Map<string, number[]>();
  for (let i = 0; i < 28; i++) {
    const d = deps(i);
    if (d.length > 2) break;
    const key = d.join(',');
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(i);
  }
  if (groups.size > 0) {
    const pairKeys = [...groups.keys()].filter((k) => k.includes(','));
    const compat = new Map<string, Uint8Array>();
    for (const key of pairKeys) {
      const [j, k] = key.split(',').map(Number);
      const arr = new Uint8Array(128 * 128);
      for (let a = 0; a < 128; a++) {
        for (let b = 0; b < 128; b++) {
          const f = [0, 0, 0, 0] as DhgrWord;
          f[j] = a; f[k] = b;
          let ok = true;
          for (const i of groups.get(key)!) {
            if (pal[i % 4][dhgrSimWindow(i, f, straddleOf(f), addOf(f))] !== argb) {
              ok = false; break;
            }
          }
          if (ok) arr[a * 128 + b] = 1;
        }
      }
      compat.set(key, arr);
    }
    const single = new Map<number, Uint8Array>();
    for (const key of groups.keys()) {
      if (key.includes(',')) continue;
      const j = Number(key);
      const arr = new Uint8Array(128);
      for (let a = 0; a < 128; a++) {
        const f = [0, 0, 0, 0] as DhgrWord;
        f[j] = a;
        let ok = true;
        for (const i of groups.get(key)!) {
          if (pal[i % 4][dhgrSimWindow(i, f, straddleOf(f), addOf(f))] !== argb) {
            ok = false; break;
          }
        }
        arr[a] = ok ? 1 : 0;
      }
      single.set(j, arr);
    }
    const bit = (key: string, a: number, b: number): boolean => {
      const arr = compat.get(key);
      if (!arr) return true;
      return arr[a * 128 + b] !== 0;
    };
    for (let f0 = 0; f0 < 128; f0++) {
      if (single.get(0) && !single.get(0)![f0]) continue;
      for (let f1 = 0; f1 < 128; f1++) {
        if (single.get(1) && !single.get(1)![f1]) continue;
        if (!bit('0,1', f0, f1)) continue;
        for (let f2 = 0; f2 < 128; f2++) {
          if (single.get(2) && !single.get(2)![f2]) continue;
          if (!bit('1,2', f1, f2)) continue;
          for (let f3 = 0; f3 < 128; f3++) {
            if (single.get(3) && !single.get(3)![f3]) continue;
            if (!bit('2,3', f2, f3)) continue;
            if (!bit('0,3', f0, f3)) continue;
            const f = [f0, f1, f2, f3] as DhgrWord;
            if (okAll(f)) {
              if (CONV_DEBUG) {
                console.error('  EXACT WORD for', argb.toString(16), '->', f.map(x => x.toString(16).padStart(2,'0')).join(''));
              }
              return f;
            }
          }
        }
      }
    }
  }
  const desc = dhgrDescentWord(pal, black, white, argb);
  if (CONV_DEBUG && (argb === ((255 << 24) | (255 << 16) | (86 << 8) | 0) >>> 0 || argb === ((255 << 24) | (210 << 16) | (41 << 8) | 255) >>> 0 || argb === ((255 << 24) | (160 << 16) | (168 << 8) | 255) >>> 0)) {
    console.error('  DESCENT WORD for', argb.toString(16), ':', desc.map(x => x.toString(16).padStart(2,'0')).join(''));
  }
  return desc;
}

/** Coordinate-descent approx when no exact emit word exists. */
function dhgrDescentWord(
  pal: readonly (readonly number[])[],
  black: number,
  white: number,
  argb: number,
): DhgrWord {
  const src = new Float64Array(3);
  srgbToOklab((argb >> 16) & 255, (argb >> 8) & 255, argb & 255, src, 0);
  const tmp = new Float64Array(3);
  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  const cost = (f: DhgrWord): number => {
    const w = (f[0] | (f[1] << 7) | (f[2] << 14) | (f[3] << 21)) & 0xfffffff;
    for (let s = 0; s < 20; s++) st.words[s] = w;
    emitScanline(pal, black, white, st, row, false, false);
    let sum = 0;
    for (let i = 0; i < 28; i++) {
      const a = row[i] >>> 0;
      srgbToOklab((a >> 16) & 255, (a >> 8) & 255, a & 255, tmp, 0);
      const dl = src[0] - tmp[0], da = src[1] - tmp[1], db = src[2] - tmp[2];
      sum += dl * dl + da * da + db * db;
    }
    return sum;
  };
  let best: DhgrWord = [0, 0, 0, 0];
  let bestC = cost(best);
  for (let p = 0; p < 128; p++) {
    const f: DhgrWord = [p, p, p, p];
    const c = cost(f);
    if (c < bestC) { bestC = c; best = f; }
  }
  for (const seed of [[0, 0, 0, 0] as DhgrWord, best.slice()]) {
    let f = seed;
    let c = cost(f);
    for (let pass = 0; pass < 3; pass++) {
      let improved = false;
      for (let j = 0; j < 4; j++) {
        for (let v = 0; v < 128; v++) {
          if (f[j] === v) continue;
          const g = f.slice();
          g[j] = v;
          const gc = cost(g);
          if (gc < c - 1e-9) { c = gc; f = g; improved = true; }
        }
      }
      if (!improved) break;
    }
    if (c < bestC) { bestC = c; best = f; }
  }
  return best;
}

/** Per-palette-color mode 5/6 emit word, cached for the process lifetime. */
function dhgrSolutionsFor(palette: PaletteSource): Map<number, DhgrWord> {
  if (dhgrSolCache) return dhgrSolCache;
  const pal = palette.solidPaletteARGB;
  const map = new Map<number, DhgrWord>();
  const seen = new Set<number>();
  for (let p = 0; p < 128; p++) {
    const argb = pal[0][p] >>> 0;
    if (seen.has(argb)) continue;
    seen.add(argb);
    map.set(argb, dhgrSolveWord(pal, palette.blackARGB, palette.whiteARGB, argb));
  }
  dhgrSolCache = map;
  return map;
}

function solveMode4ScanlineViterbi(
  memMain: Uint8Array,
  ra: number,
  baseLab: Float64Array,
  palLabFlat: Float64Array,
): void {
  const K1 = 12;
  const K2 = 12;
  const M = 16;
  const candsB1 = new Array<Uint8Array>(40);
  const candsB2 = new Array<Uint8Array>(40);
  const candsW = new Array<Int32Array>(40);
  const candsCo = new Array<Uint8Array>(40);
  const candsInt = new Array<Float64Array>(40);
  const candsLen = new Int32Array(40);
  const topB1_0 = new Uint8Array(K1);
  const topB1_1 = new Uint8Array(K1);
  const topE1_0 = new Float64Array(K1);
  const topE1_1 = new Float64Array(K1);
  const topB2 = new Uint8Array(K2);
  const topE2 = new Float64Array(K2);
  for (let u = 0; u < 20; u++) {
    const x0 = u * 28;
    topE1_0.fill(Infinity);
    topE1_1.fill(Infinity);
    const maxCarry = u === 0 ? 1 : 2;
    for (let carry = 0; carry < maxCarry; carry++) {
      const off = (carry ? 0x100 : 0) << 8;
      const tb = carry === 0 ? topB1_0 : topB1_1;
      const te = carry === 0 ? topE1_0 : topE1_1;
      for (let b1 = 0; b1 < 256; b1++) {
        const w = HGR_TO_DHGR[off + (b1 << 8)] & 0xfffffff;
        let bits = w >>> 2;
        let e = 0;
        for (let c = 4; c < 10; c++) {
          const pOff = (((c & 3) << 7) | (bits & 0x7f)) * 3;
          const i = (x0 + c - 2) * 3;
          const dl = baseLab[i] - palLabFlat[pOff];
          const da = baseLab[i + 1] - palLabFlat[pOff + 1];
          const db = baseLab[i + 2] - palLabFlat[pOff + 2];
          e += Math.sqrt(dl * dl + da * da + db * db);
          bits >>>= 1;
        }
        if (e < te[K1 - 1]) {
          let pos = K1 - 1;
          while (pos > 0 && e < te[pos - 1]) {
            te[pos] = te[pos - 1];
            tb[pos] = tb[pos - 1];
            pos--;
          }
          te[pos] = e;
          tb[pos] = b1;
        }
      }
    }
    topE2.fill(Infinity);
    for (let b2 = 0; b2 < 256; b2++) {
      const w = HGR_TO_DHGR[b2] & 0xfffffff;
      let bits = w >>> 14;
      let e = 0;
      for (let c = 16; c < 21; c++) {
        const pOff = (((c & 3) << 7) | (bits & 0x7f)) * 3;
        const i = (x0 + c - 2) * 3;
        const dl = baseLab[i] - palLabFlat[pOff];
        const da = baseLab[i + 1] - palLabFlat[pOff + 1];
        const db = baseLab[i + 2] - palLabFlat[pOff + 2];
        e += Math.sqrt(dl * dl + da * da + db * db);
        bits >>>= 1;
      }
      if (e < topE2[K2 - 1]) {
        let pos = K2 - 1;
        while (pos > 0 && e < topE2[pos - 1]) {
          topE2[pos] = topE2[pos - 1];
          topB2[pos] = topB2[pos - 1];
          pos--;
        }
        topE2[pos] = e;
        topB2[pos] = b2;
      }
    }
    for (let carry = 0; carry < maxCarry; carry++) {
      const slot = u * 2 + carry;
      const cb1 = new Uint8Array(M);
      const cb2 = new Uint8Array(M);
      const cw = new Int32Array(M);
      const cco = new Uint8Array(M);
      const cint = new Float64Array(M);
      cint.fill(Infinity);
      const off = (carry ? 0x100 : 0) << 8;
      const tb1 = carry === 0 ? topB1_0 : topB1_1;
      for (let i1 = 0; i1 < K1; i1++) {
        const b1 = tb1[i1];
        for (let i2 = 0; i2 < K2; i2++) {
          const b2 = topB2[i2];
          const dw = HGR_TO_DHGR[off + (b1 << 8) + b2];
          const w = dw & 0xfffffff;
          const co = (dw & 0x10000000) !== 0 ? 1 : 0;
          let bits = w >>> 2;
          let e = 0;
          for (let c = 4; c < 24; c++) {
            const pOff = (((c & 3) << 7) | (bits & 0x7f)) * 3;
            const i = (x0 + c - 2) * 3;
            const dl = baseLab[i] - palLabFlat[pOff];
            const da = baseLab[i + 1] - palLabFlat[pOff + 1];
            const db = baseLab[i + 2] - palLabFlat[pOff + 2];
            e += Math.sqrt(dl * dl + da * da + db * db);
            bits >>>= 1;
          }
          if (e < cint[M - 1]) {
            let pos = M - 1;
            while (pos > 0 && e < cint[pos - 1]) {
              cint[pos] = cint[pos - 1];
              cb1[pos] = cb1[pos - 1];
              cb2[pos] = cb2[pos - 1];
              cw[pos] = cw[pos - 1];
              cco[pos] = cco[pos - 1];
              pos--;
            }
            cint[pos] = e;
            cb1[pos] = b1;
            cb2[pos] = b2;
            cw[pos] = w;
            cco[pos] = co;
          }
        }
      }
      candsB1[slot] = cb1;
      candsB2[slot] = cb2;
      candsW[slot] = cw;
      candsCo[slot] = cco;
      candsInt[slot] = cint;
      candsLen[slot] = M;
    }
  }
  const dpCost = new Float64Array(40 * M);
  const dpPrev = new Int32Array(40 * M);
  dpCost.fill(Infinity);
  dpPrev.fill(-1);
  for (let c = 0; c < candsLen[0]; c++) {
    const w = candsW[0][c];
    let bits = w;
    let headE = 0;
    for (let col = 2; col < 4; col++) {
      const pOff = (((col & 3) << 7) | (bits & 0x7f)) * 3;
      const i = (col - 2) * 3;
      const dl = baseLab[i] - palLabFlat[pOff];
      const da = baseLab[i + 1] - palLabFlat[pOff + 1];
      const db = baseLab[i + 2] - palLabFlat[pOff + 2];
      headE += Math.sqrt(dl * dl + da * da + db * db);
      bits >>>= 1;
    }
    dpCost[c] = candsInt[0][c] + headE;
  }
  for (let u = 1; u < 20; u++) {
    const px0 = (u - 1) * 28;
    const cx0 = u * 28;
    const pMaxCarry = u - 1 === 0 ? 1 : 2;
    for (let pCarry = 0; pCarry < pMaxCarry; pCarry++) {
      const pSlot = (u - 1) * 2 + pCarry;
      const pLen = candsLen[pSlot];
      for (let pc = 0; pc < pLen; pc++) {
        const pCost = dpCost[pSlot * M + pc];
        if (!Number.isFinite(pCost)) continue;
        const pw = candsW[pSlot][pc];
        const co = candsCo[pSlot][pc];
        const straddle = (pw >>> 26) & 3;
        const cSlot = u * 2 + co;
        const cLen = candsLen[cSlot];
        for (let cc = 0; cc < cLen; cc++) {
          const cw = candsW[cSlot][cc];
          let bErr = candsInt[cSlot][cc];
          let tbits = (pw >>> 22) | ((cw & 7) << 6);
          for (let col = 24; col < 28; col++) {
            const pOff = (((col & 3) << 7) | (tbits & 0x7f)) * 3;
            const i = (px0 + col - 2) * 3;
            const dl = baseLab[i] - palLabFlat[pOff];
            const da = baseLab[i + 1] - palLabFlat[pOff + 1];
            const db = baseLab[i + 2] - palLabFlat[pOff + 2];
            bErr += Math.sqrt(dl * dl + da * da + db * db);
            tbits >>>= 1;
          }
          let hbits = (cw << 2) | straddle;
          for (let col = 0; col < 4; col++) {
            const pOff = (((col & 3) << 7) | (hbits & 0x7f)) * 3;
            const i = (cx0 + col - 2) * 3;
            const dl = baseLab[i] - palLabFlat[pOff];
            const da = baseLab[i + 1] - palLabFlat[pOff + 1];
            const db = baseLab[i + 2] - palLabFlat[pOff + 2];
            bErr += Math.sqrt(dl * dl + da * da + db * db);
            hbits >>>= 1;
          }
          const total = pCost + bErr;
          const dstIdx = cSlot * M + cc;
          if (total < dpCost[dstIdx]) {
            dpCost[dstIdx] = total;
            dpPrev[dstIdx] = pSlot * M + pc;
          }
        }
      }
    }
  }
  let bestEndIdx = -1;
  let bestEndCost = Infinity;
  for (let carry = 0; carry < 2; carry++) {
    const slot = 19 * 2 + carry;
    for (let cc = 0; cc < candsLen[slot]; cc++) {
      let cost = dpCost[slot * M + cc];
      if (!Number.isFinite(cost)) continue;
      const w = candsW[slot][cc];
      let tbits = w >>> 22;
      for (let col = 24; col < 28; col++) {
        const pOff = (((col & 3) << 7) | (tbits & 0x7f)) * 3;
        const i = (19 * 28 + col - 2) * 3;
        const dl = baseLab[i] - palLabFlat[pOff];
        const da = baseLab[i + 1] - palLabFlat[pOff + 1];
        const db = baseLab[i + 2] - palLabFlat[pOff + 2];
        cost += Math.sqrt(dl * dl + da * da + db * db);
        tbits >>>= 1;
      }
      if (cost < bestEndCost) {
        bestEndCost = cost;
        bestEndIdx = slot * M + cc;
      }
    }
  }
  let curIdx = bestEndIdx;
  for (let u = 19; u >= 0; u--) {
    const slot = Math.floor(curIdx / M);
    const cc = curIdx % M;
    memMain[ra + u * 2] = candsB1[slot][cc];
    memMain[ra + u * 2 + 1] = candsB2[slot][cc];
    curIdx = dpPrev[curIdx];
  }
}
function solveDhgrScanlineViterbi(
  memAux: Uint8Array,
  memMain: Uint8Array,
  ra: number,
  targetLab: Float64Array,
  palLabFlat: Float64Array,
  hiBitGating: boolean,
  bLab: number[],
  wLab: number[],
  rowBlack: Uint8Array,
  preserveBlackStrokes: boolean,
): void {
  const K_COLOR = 16;
  // Fine-edge stroke candidates (same set as the m5/m6 slotCands table):
  // single/double dark-bit bytes and their complements. Without them the
  // best-2-per-bot3 prune cannot express a 1-px dark edge — darkening pixel
  // x0+dx needs b's bits dx..dx+3 low AND a low straddle from the previous
  // unit — so every 1-px line inside one 4-px phase group collapsed to the
  // same 4-px-wide bright compromise (the 140x192 nibble-shortcut symptom).
  const STROKE_BYTES: number[] = [];
  for (let b = 0; b < 7; b++) STROKE_BYTES.push(1 << b, 0x7f ^ (1 << b));
  for (let b = 0; b < 6; b++) STROKE_BYTES.push(3 << b, 0x7f ^ (3 << b));
  const MAX_K =
    K_COLOR + STROKE_BYTES.length + (hiBitGating ? 1 : 0) + (preserveBlackStrokes ? 1 : 0);
  const candsB = new Uint8Array(80 * MAX_K);
  const candsBW = new Uint8Array(80 * MAX_K);
  const candsCenter = new Float64Array(80 * MAX_K);
  const candsLen = new Int32Array(80);
  const best1B = new Uint8Array(8);
  const best2B = new Uint8Array(8);
  const best1E = new Float64Array(8);
  const best2E = new Float64Array(8);

  for (let u = 0; u < 80; u++) {
    const x0 = u * 7;
    best1E.fill(Infinity);
    best2E.fill(Infinity);
    for (let b = 0; b < 128; b++) {
      const prevTop3 = (b >> 4) & 7;
      const nextBot3 = b & 7;
      let e = 0;
      for (let dx = 0; dx < 7; dx++) {
        const x = x0 + dx;
        const win =
          dx === 0 ? ((b << 3) | prevTop3) & 0x7f :
          dx === 1 ? ((b << 2) | (prevTop3 >> 1)) & 0x7f :
          dx === 2 ? ((b << 1) | (prevTop3 >> 2)) & 0x7f :
          dx === 3 ? b :
          dx === 4 ? (b >> 1) | ((nextBot3 & 1) << 6) :
          dx === 5 ? (b >> 2) | ((nextBot3 & 3) << 5) :
          (b >> 3) | (nextBot3 << 4);
        const pOff = (((x & 3) << 7) | win) * 3;
        const i = x * 3;
        const dl = targetLab[i] - palLabFlat[pOff];
        const da = targetLab[i + 1] - palLabFlat[pOff + 1];
        const db = targetLab[i + 2] - palLabFlat[pOff + 2];
        const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (preserveBlackStrokes && rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
        e += d;
      }
      if (e < best1E[nextBot3]) {
        best2E[nextBot3] = best1E[nextBot3];
        best2B[nextBot3] = best1B[nextBot3];
        best1E[nextBot3] = e;
        best1B[nextBot3] = b;
      } else if (e < best2E[nextBot3]) {
        best2E[nextBot3] = e;
        best2B[nextBot3] = b;
      }
    }
    const baseK = u * MAX_K;
    let k = 0;
    for (let bot3 = 0; bot3 < 8; bot3++) {
      for (const b of [best1B[bot3], best2B[bot3]]) {
        candsB[baseK + k] = b;
        candsBW[baseK + k] = 0;
        const x = x0 + 3;
        const pOff = (((x & 3) << 7) | b) * 3;
        const i = x * 3;
        const dl = targetLab[i] - palLabFlat[pOff];
        const da = targetLab[i + 1] - palLabFlat[pOff + 1];
        const db = targetLab[i + 2] - palLabFlat[pOff + 2];
        const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (preserveBlackStrokes && rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
        candsCenter[baseK + k] = d;
        k++;
      }
    }
    if (preserveBlackStrokes) {
      let blkMask = 0;
      let blkCnt = 0;
      for (let dx = 0; dx < 7; dx++) {
        if (targetLab[(x0 + dx) * 3] < 0.65) {
          blkMask |= 1 << dx;
          blkCnt++;
        }
      }
      if (blkCnt >= 1 && blkCnt <= 5) {
        const sb = 0x7f ^ blkMask;
        candsB[baseK + k] = sb;
        candsBW[baseK + k] = 0;
        const x = x0 + 3;
        const pOff = (((x & 3) << 7) | sb) * 3;
        const i = x * 3;
        const dl = targetLab[i] - palLabFlat[pOff];
        const da = targetLab[i + 1] - palLabFlat[pOff + 1];
        const db = targetLab[i + 2] - palLabFlat[pOff + 2];
        const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
        candsCenter[baseK + k] = d;
        k++;
      }
    }
    if (hiBitGating) {
      let bwByte = 0;
      let bwErr = 0;
      for (let dx = 0; dx < 7; dx++) {
        const x = x0 + dx;
        const i = x * 3;
        const tL = targetLab[i], tA = targetLab[i + 1], tB = targetLab[i + 2];
        const dB = (tL - bLab[0]) ** 2 + (tA - bLab[1]) ** 2 + (tB - bLab[2]) ** 2;
        const dW = (tL - wLab[0]) ** 2 + (tA - wLab[1]) ** 2 + (tB - wLab[2]) ** 2;
        if (dW < dB) {
          bwByte |= 1 << dx;
          bwErr += Math.sqrt(dW);
        } else {
          bwErr += Math.sqrt(dB);
        }
      }
      candsB[baseK + k] = bwByte;
      candsBW[baseK + k] = 1;
      candsCenter[baseK + k] = bwErr;
      k++;
    }
    for (const sb of STROKE_BYTES) {
      candsB[baseK + k] = sb;
      candsBW[baseK + k] = 0;
      const x = x0 + 3;
      const pOff = (((x & 3) << 7) | sb) * 3;
      const i = x * 3;
      const dl = targetLab[i] - palLabFlat[pOff];
      const da = targetLab[i + 1] - palLabFlat[pOff + 1];
      const db = targetLab[i + 2] - palLabFlat[pOff + 2];
      const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
      let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
      if (preserveBlackStrokes && targetLab[i] < 0.65 && palLabFlat[pOff] > 0.5) d *= 6;
      candsCenter[baseK + k] = d;
      k++;
    }
    candsLen[u] = k;
  }

  const dpCost = new Float64Array(80 * MAX_K);
  const dpPrev = new Int32Array(80 * MAX_K);
  dpCost.fill(Infinity);
  dpPrev.fill(-1);

  for (let c = 0; c < candsLen[0]; c++) {
    if (candsBW[c] === 1) {
      dpCost[c] = candsCenter[c];
    } else {
      const b = candsB[c];
      let e = candsCenter[c];
      for (let dx = 0; dx < 3; dx++) {
        const win = dx === 0 ? (b << 3) & 0x7f : dx === 1 ? (b << 2) & 0x7f : (b << 1) & 0x7f;
        const pOff = (((dx & 3) << 7) | win) * 3;
        const i = dx * 3;
        const dl = targetLab[i] - palLabFlat[pOff];
        const da = targetLab[i + 1] - palLabFlat[pOff + 1];
        const db = targetLab[i + 2] - palLabFlat[pOff + 2];
        const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (preserveBlackStrokes && rowBlack[dx] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
        e += d;
      }
      dpCost[c] = e;
    }
  }

  for (let u = 1; u < 80; u++) {
    const px0 = (u - 1) * 7;
    const cx0 = u * 7;
    const pBase = (u - 1) * MAX_K;
    const cBase = u * MAX_K;
    const pLen = candsLen[u - 1];
    const cLen = candsLen[u];
    for (let pc = 0; pc < pLen; pc++) {
      const pCost = dpCost[pBase + pc];
      if (!Number.isFinite(pCost)) continue;
      const pb = candsB[pBase + pc];
      const pBW = candsBW[pBase + pc] === 1;
      const prevTop3 = (pb >> 4) & 7;
      for (let cc = 0; cc < cLen; cc++) {
        const cb = candsB[cBase + cc];
        const cBW = candsBW[cBase + cc] === 1;
        const nextBot3 = cb & 7;
        let bErr = candsCenter[cBase + cc];
        if (!pBW) {
          for (let dx = 4; dx < 7; dx++) {
            const x = px0 + dx;
            const win =
              dx === 4 ? (pb >> 1) | ((nextBot3 & 1) << 6) :
              dx === 5 ? (pb >> 2) | ((nextBot3 & 3) << 5) :
              (pb >> 3) | (nextBot3 << 4);
            const pOff = (((x & 3) << 7) | win) * 3;
            const i = x * 3;
            const dl = targetLab[i] - palLabFlat[pOff];
            const da = targetLab[i + 1] - palLabFlat[pOff + 1];
            const db = targetLab[i + 2] - palLabFlat[pOff + 2];
            const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
            let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
            if (preserveBlackStrokes && rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
            bErr += d;
          }
        }
        if (!cBW) {
          for (let dx = 0; dx < 3; dx++) {
            const x = cx0 + dx;
            const win =
              dx === 0 ? ((cb << 3) | prevTop3) & 0x7f :
              dx === 1 ? ((cb << 2) | (prevTop3 >> 1)) & 0x7f :
              ((cb << 1) | (prevTop3 >> 2)) & 0x7f;
            const pOff = (((x & 3) << 7) | win) * 3;
            const i = x * 3;
            const dl = targetLab[i] - palLabFlat[pOff];
            const da = targetLab[i + 1] - palLabFlat[pOff + 1];
            const db = targetLab[i + 2] - palLabFlat[pOff + 2];
            const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
            let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
            if (preserveBlackStrokes && rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
            bErr += d;
          }
        }
        const total = pCost + bErr;
        const dstIdx = cBase + cc;
        if (total < dpCost[dstIdx] || (total === dpCost[dstIdx] && cBW)) {
          dpCost[dstIdx] = total;
          dpPrev[dstIdx] = pBase + pc;
        }
      }
    }
  }

  let bestEndIdx = -1;
  let bestEndCost = Infinity;
  const endBase = 79 * MAX_K;
  const px0 = 79 * 7;
  for (let cc = 0; cc < candsLen[79]; cc++) {
    let cost = dpCost[endBase + cc];
    if (!Number.isFinite(cost)) continue;
    if (candsBW[endBase + cc] === 0) {
      const b = candsB[endBase + cc];
      for (let dx = 4; dx < 7; dx++) {
        const x = px0 + dx;
        const win = dx === 4 ? b >> 1 : dx === 5 ? b >> 2 : b >> 3;
        const pOff = (((x & 3) << 7) | win) * 3;
        const i = x * 3;
        const dl = targetLab[i] - palLabFlat[pOff];
        const da = targetLab[i + 1] - palLabFlat[pOff + 1];
        const db = targetLab[i + 2] - palLabFlat[pOff + 2];
        const cw = targetLab[i + 1] * targetLab[i + 1] + targetLab[i + 2] * targetLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (preserveBlackStrokes && rowBlack[x] === 1 && palLabFlat[pOff] > 0.5) d *= 6;
        cost += d;
      }
    }
    if (cost < bestEndCost) {
      bestEndCost = cost;
      bestEndIdx = endBase + cc;
    }
  }

  let curIdx = bestEndIdx;
  for (let u = 79; u >= 0; u--) {
    const sl = u & 3;
    const s = u >> 2;
    const bank = sl === 0 || sl === 2 ? memAux : memMain;
    const addr = ra + s * 2 + (sl >= 2 ? 1 : 0);
    const b = candsB[curIdx];
    const isBW = candsBW[curIdx] === 1;
    bank[addr] = isBW ? b : (b | (hiBitGating ? 0x80 : 0));
    curIdx = dpPrev[curIdx];
  }
}


/** Complement-feedback pair used by Z and by X1 alternating lo-res subpages.
 *  Convert A once, render A, feed 2S-render(A) to conversion B.  For lo-res
 *  modes the resulting main/aux nibbles are kept separate by the X1 merge,
 *  giving the pair independent temporal representations rather than one
 *  shared identical mode conversion. */
export function complementFeedbackPair(
  src: Framebuffer,
  options: ConvertOptions,
  modeA: ConvertMode,
  modeB: ConvertMode = modeA,
): { a: MemoryImage; b: MemoryImage } {
  const targetData = options.adjust ? adjustSource(src.data, options.adjust) : src.data;
  const targetSrc: Framebuffer = { width: src.width, height: src.height, data: targetData };
  const a = convertImage(targetSrc, {
    ...options,
    mode: modeA,
    adjust: undefined,
    schedule: undefined,
    policyOut: undefined,
  });
  const fbA = renderFrame(memoryFromImage(a), {
    mode: modeA,
    monitor: options.monitor,
    palette: options.palette,
    glyphs: options.glyphs,
    charMap: a.switches.altCharset ? 'altcharset' : 'normal',
  });
  const s2Data = new Uint8Array(targetData.length);
  for (let p = 0; p < targetData.length; p += 4) {
    for (let ch = 0; ch < 3; ch++) {
      const v = 2 * targetData[p + ch] - fbA.data[p + ch];
      s2Data[p + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    s2Data[p + 3] = 255;
  }
  const s2: Framebuffer = { width: src.width, height: src.height, data: s2Data };
  const b = convertImage(s2, {
    ...options,
    mode: modeB,
    adjust: undefined,
    schedule: undefined,
    policyOut: undefined,
  });
  return { a, b };
}

/** Convert an RGBA source image into a MemoryImage targeting options.mode. */
export function convertImage(src: Framebuffer, options: ConvertOptions = {}): MemoryImage {
  const mode = options.mode ?? 4;
  if (![0, 1, 2, 3, 4, 5, 6, 7].includes(mode)) {
    throw new ConvertValidationError(`convertImage: mode ${mode} is not a graphics or text mode (0-7)`);
  }
  const algorithm = options.algorithm ?? 'nearest';
  if (!ALGORITHMS.includes(algorithm)) {
    throw new Error(`convertImage: unknown algorithm ${String(algorithm)}`);
  }
  if (src.width !== BUFFER_WIDTH || src.height !== BUFFER_HEIGHT) {
    throw new Error(`convertImage: source must be ${BUFFER_WIDTH}x${BUFFER_HEIGHT}`);
  }

  // A hybrid schedule names the memory layout for every scanline/segment.
  // Convert once per scheduled submode, then merge those native layouts into
  // one MemoryImage.  This is deliberately here rather than in preview.ts:
  // convertImage() is also the public API and the Worker must not return base-
  // mode bytes that a scheduled DGR/HGR/DHGR renderer would read in the wrong
  // bank/layout.
  if (options.schedule !== undefined) {
    validateSchedule(options.schedule);
    const modes = new Set<ConvertMode>();
    if (options.schedule.kind === 'x1') {
      for (const m of options.schedule.modeByScanline) modes.add(m);
    } else {
      for (const seg of options.schedule.segments) modes.add(seg.mode);
    }

    const subLine = options.schedule.kind === 'x1' ? options.schedule.subScreenByScanline : undefined;
    type ComplementPair = {
      family: 'text' | 'gr' | 'hi';
      aId: number;
      bId: number;
      aMode: ConvertMode;
      bMode: ConvertMode;
      a: MemoryImage;
      b: MemoryImage;
    };
    const complementPairs: ComplementPair[] = [];
    if (options.schedule.kind === 'x1' && subLine !== undefined && subLine.length === NATIVE_LINES) {
      const subModes = new Map<number, Set<ConvertMode>>();
      for (let y = 0; y < NATIVE_LINES; y++) {
        const id = subLine[y];
        const m = options.schedule.modeByScanline[y];
        let set = subModes.get(id);
        if (set === undefined) {
          set = new Set<ConvertMode>();
          subModes.set(id, set);
        }
        set.add(m);
      }
      const familyOf = (m: ConvertMode): 'text' | 'gr' | 'hi' =>
        m <= 1 ? 'text' : m <= 3 ? 'gr' : 'hi';
      const families = new Map<'text' | 'gr' | 'hi', number[]>();
      for (const [id, set] of subModes) {
        const mode = [...set][0];
        if (set.size !== 1) continue;
        const family = familyOf(mode);
        let ids = families.get(family);
        if (ids === undefined) { ids = []; families.set(family, ids); }
        ids.push(id);
      }
      for (const [family, ids] of families) {
        for (let i = 0; i + 1 < ids.length; i += 2) {
          const aId = ids[i];
          const bId = ids[i + 1];
          const aMode = [...subModes.get(aId)!][0];
          const bMode = [...subModes.get(bId)!][0];
          if (familyOf(aMode) !== family || familyOf(bMode) !== family) continue;
          const pair = complementFeedbackPair(src, options, aMode, bMode);
          complementPairs.push({ family, aId, bId, aMode, bMode, a: pair.a, b: pair.b });
        }
      }
    } else if (options.schedule.kind === 'x2') {
      const subModes = new Map<number, Set<ConvertMode>>();
      let inferredSub = 0;
      for (const seg of options.schedule.segments) {
        const id = seg.subScreen ?? (inferredSub++);
        let set = subModes.get(id);
        if (set === undefined) {
          set = new Set<ConvertMode>();
          subModes.set(id, set);
        }
        set.add(seg.mode);
      }
      const familyOf = (m: ConvertMode): 'text' | 'gr' | 'hi' =>
        m <= 1 ? 'text' : m <= 3 ? 'gr' : 'hi';
      const families = new Map<'text' | 'gr' | 'hi', number[]>();
      for (const [id, set] of subModes) {
        const mode = [...set][0];
        if (set.size !== 1) continue;
        const family = familyOf(mode);
        let ids = families.get(family);
        if (ids === undefined) { ids = []; families.set(family, ids); }
        ids.push(id);
      }
      for (const [family, ids] of families) {
        for (let i = 0; i + 1 < ids.length; i += 2) {
          const aId = ids[i];
          const bId = ids[i + 1];
          const aMode = [...subModes.get(aId)!][0];
          const bMode = [...subModes.get(bId)!][0];
          if (familyOf(aMode) !== family || familyOf(bMode) !== family) continue;
          const pair = complementFeedbackPair(src, options, aMode, bMode);
          complementPairs.push({ family, aId, bId, aMode, bMode, a: pair.a, b: pair.b });
        }
      }
    }

    const converted = new Map<ConvertMode, MemoryImage>();
    for (const m of modes) {
      if (complementPairs.some((pair) => pair.aMode === m || pair.bMode === m)) continue;
      converted.set(m, convertImage(src, { ...options, mode: m, schedule: undefined, policyOut: undefined }));
    }

    const mem = new AppleIIMemory();
    for (const pair of complementPairs) {
      if (pair.family === 'text' || pair.family === 'gr') {
        for (let r = 0; r < 24; r++) {
          const offset = textOffset(r);
          const raA = 0x0400 + offset;
          const raB = 0x0800 + offset;
          for (let x = 0; x < 40; x++) {
            mem.main[raA + x] = pair.a.main[raA + x];
            mem.main[raB + x] = pair.b.main[raA + x];
            if (pair.aMode === 1 || pair.aMode === 3) {
              mem.aux[raA + x] = pair.a.aux[raA + x];
            }
            if (pair.bMode === 1 || pair.bMode === 3) {
              mem.aux[raB + x] = pair.b.aux[raA + x];
            }
          }
        }
      } else {
        for (let y = 0; y < NATIVE_LINES; y++) {
          const raA = 0x2000 + hiresOffset(y);
          const raB = 0x4000 + hiresOffset(y);
          const sourceRa = 0x2000 + hiresOffset(y);
          for (let x = 0; x < 40; x++) {
            mem.main[raA + x] = pair.a.main[sourceRa + x];
            mem.main[raB + x] = pair.b.main[sourceRa + x];
            if (pair.aMode === 5 || pair.aMode === 6) {
              mem.aux[raA + x] = pair.a.aux[sourceRa + x];
            }
            if (pair.bMode === 5 || pair.bMode === 6) {
              mem.aux[raB + x] = pair.b.aux[sourceRa + x];
            }
          }
        }
      }
    }
    const pairedIds = new Set<number>();
    for (const pair of complementPairs) {
      pairedIds.add(pair.aId);
      pairedIds.add(pair.bId);
    }
    if (options.schedule.kind === 'x1') {
      for (let y = 0; y < NATIVE_LINES; y++) {
        const sub = subLine?.[y] ?? 0;
        if (pairedIds.has(sub)) continue;
        const m = options.schedule.modeByScanline[y];
        const part = converted.get(m);
        if (part === undefined) continue;
        const explicitPage = schedulePageForScanline(options.schedule, y);
        const page = explicitPage ?? (sub > 0 ? 2 : 1);
        if (m <= 3) {
          const ra = (page === 2 ? 0x0800 : 0x0400) + textOffset(y >> 3);
          const sourceRa = 0x0400 + textOffset(y >> 3);
          mem.main.set(part.main.subarray(sourceRa, sourceRa + 40), ra);
          if (m === 1 || m === 3) {
            mem.aux.set(part.aux.subarray(sourceRa, sourceRa + 40), ra);
          }
        } else {
          const ra = (page === 2 ? 0x4000 : 0x2000) + hiresOffset(y);
          const sourceRa = 0x2000 + hiresOffset(y);
          mem.main.set(part.main.subarray(sourceRa, sourceRa + 40), ra);
          if (m === 5 || m === 6) {
            mem.aux.set(part.aux.subarray(sourceRa, sourceRa + 40), ra);
          }
        }
      }
    } else {
      for (let y = 0; y < NATIVE_LINES; y++) {
        for (let x = 0; x < 40; x++) {
          const m = scheduleModeForByte(options.schedule, x);
          if (m === undefined) continue;
          const subScreen = scheduleSubScreenForByte(options.schedule, x);
          if (subScreen !== undefined && pairedIds.has(subScreen)) continue;
          const part = converted.get(m);
          if (part === undefined) continue;
          const explicitPage = schedulePageForByte(options.schedule, x);
          const page = explicitPage ?? (subScreen !== undefined && subScreen > 0 ? 2 : 1);
          if (m <= 3) {
            const ra = (page === 2 ? 0x0800 : 0x0400) + textOffset(y >> 3);
            const sourceRa = 0x0400 + textOffset(y >> 3);
            mem.main[ra + x] = part.main[sourceRa + x];
            if (m === 1 || m === 3) mem.aux[ra + x] = part.aux[sourceRa + x];
          } else {
            const ra = (page === 2 ? 0x4000 : 0x2000) + hiresOffset(y);
            const sourceRa = 0x2000 + hiresOffset(y);
            mem.main[ra + x] = part.main[sourceRa + x];
            if (m === 5 || m === 6) mem.aux[ra + x] = part.aux[sourceRa + x];
          }
        }
      }
    }

    mem.switches = switchesForMode(mode);
    return { main: mem.main, aux: mem.aux, switches: mem.switches };
  }

  const palette = options.palette ?? loadPaletteSource();
  const mem = new AppleIIMemory();
  // Optional source adjustment pre-pass: identity (same bytes) when absent.
  // Text modes do not use dithering: glyph fitting/foreground quantization
  // is always the nearest, glyph-matched text path.  Other algorithms are
  // accepted here for public/API and mixed-X-schedule compatibility and are
  // ignored only for text sub-screens; graphics sub-screens still apply them.
  const adjData = options.adjust ? adjustSource(src.data, options.adjust) : null;
  if (mode === 0 || mode === 1) {
    return convertText(
      adjData ? { width: src.width, height: src.height, data: adjData } : src,
      mode,
      options,
    );
  }
  const ctx: RenderContext = {
    mem,
    glyphs: options.glyphs ?? loadGlyphSource(),
    palette,
    charMap: CHAR_MAP1,
    activePalette: palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true,
  };
  const hiresMode = mode !== 3 && mode !== 5 && mode !== 6;
  const hiBitGating = mode === 6 && (options.monitor ?? 'ntsc') === 'rgb';
  const dhgrSol = mode === 5 || mode === 6 ? dhgrSolutionsFor(palette) : null;
  const scanMode = (mode === 7 ? 4 : mode) as 2 | 3 | 4 | 5 | 6;

  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  const srcData = adjData ?? src.data;

  // ---- shared scanline helpers (identical math to renderer.ts) ------------
  const depositWord = (y: number, s: number, carry?: boolean): void => {
    const ra = rowAddressFor(mem, scanMode, y);
    st.words[s] = 0;
    if (carry !== undefined) st.extraHalfBit = carry;
    const writer = WRITERS[scanMode];
    if (scanMode === 2 || scanMode === 3) {
      writer(ctx, st, ra, s * 2, y);
      writer(ctx, st, ra, s * 2 + 1, y);
    } else {
      writer(ctx, st, ra, s * 2, y);
    }
  };
  const depositLine = (y: number): void => {
    st.words.fill(0);
    st.colorActive.fill(0);
    st.useColor.fill(0);
    st.extraHalfBit = false;
    const ra = rowAddressFor(mem, scanMode, y);
    const writer = WRITERS[scanMode];
    const step = scanMode === 2 || scanMode === 3 ? 1 : 2;
    for (let x = 0; x < 40; x += step) writer(ctx, st, ra, x, y);
  };
  /** Shared scratch state for carry replay (allocation-free per call). */
  const tmpCarry = newScanlineState();
  /** Mode 4: extraHalfBit entering word s after depositing words 0..s-1. */
  const replayCarry = (y: number, s: number): boolean => {
    const ra = rowAddressFor(mem, scanMode, y);
    let carry = false;
    for (let i = 0; i < s; i++) {
      tmpCarry.extraHalfBit = carry;
      WRITERS[4](ctx, tmpCarry, ra, i * 2, y);
      carry = tmpCarry.extraHalfBit;
    }
    return carry;
  };
  /** Mode 4: extraHalfBit leaving word w given the carry entering it. */
  const stepCarry = (y: number, w: number, carryIn: boolean): boolean => {
    tmpCarry.extraHalfBit = carryIn;
    WRITERS[4](ctx, tmpCarry, rowAddressFor(mem, scanMode, y), w * 2, y);
    return tmpCarry.extraHalfBit;
  };
  const emitRange = (word: number, colFrom: number, colTo: number): void => {
    emitScanline(
      ctx.activePalette,
      ctx.black,
      ctx.white,
      st,
      row,
      hiresMode,
      hiBitGating,
      undefined,
      word,
      word + 1,
      colFrom,
      colTo,
    );
  };
  /** Emit the full rendered row from the deposited scanline state.
   *  colFrom/colTo are word-relative (0-28), so each word emits its own
   *  28-pixel window. */
  const emitRow = (): void => {
    for (let s = 0; s < 20; s++) emitRange(s, 0, 28);
  };


  // ---- error diffusion state (per buffer row) -----------------------------
  const diffuse: Diffuse | null =
    algorithm === 'floydsteinberg' ? floydsteinberg : algorithm === 'atkinson' ? atkinson : null;
  const bayer = algorithm === 'bayer4' ? BAYER4 : algorithm === 'bayer8' ? BAYER8 : null;
  const bayerN = bayer === BAYER4 ? 4 : bayer === BAYER8 ? 8 : 0;
  const errCur = new Float32Array(BUFFER_WIDTH * 3);
  const errNext = new Float32Array(BUFFER_WIDTH * 3);
  const errNN = new Float32Array(BUFFER_WIDTH * 3);
  // Per-buffer-row source-black flags for the diffusion black stop.
  const rowBlack = new Uint8Array(BUFFER_WIDTH);
  const base = new Float32Array(BUFFER_WIDTH * 3);
  const baseLab = new Float64Array(BUFFER_WIDTH * 3);
  // Per-candidate rendered-color OKLab cache: palette entries repeat across
  // units, so each distinct ARGB converts once per convert call.
  const labCache = new Map<number, number[]>();
  const labOf = (argb: number): number[] => {
    let v = labCache.get(argb);
    if (v === undefined) {
      const o = new Float64Array(3);
      srgbToOklab((argb >> 16) & 255, (argb >> 8) & 255, argb & 255, o, 0);
      v = [o[0], o[1], o[2]];
      labCache.set(argb, v);
    }
    return v;
  };
  const palLabFlat = new Float64Array(4 * 128 * 3);
  for (let ph = 0; ph < 4; ph++) {
    for (let p = 0; p < 128; p++) {
      const pl = labOf(palette.solidPaletteARGB[ph][p]);
      const o = ((ph << 7) | p) * 3;
      palLabFlat[o] = pl[0];
      palLabFlat[o + 1] = pl[1];
      palLabFlat[o + 2] = pl[2];
    }
  }

  // Mode 5/6 candidate patterns: one representative per distinct color at
  // phase 0 (plus a hi-bit-set variant when mode-6 RGB gating is active).
  let reps: number[] = [];
  const repsSolid: number[] = [];
  if (mode === 5 || mode === 6) {
    const pal = palette.solidPaletteARGB;
    const seen = new Set<number>();
    for (let p = 0; p < 128; p++) {
      const c = pal[0][p];
      if (!seen.has(c)) {
        seen.add(c);
        reps.push(p);
      }
    }
    if (hiBitGating) {
      const withHi: number[] = [];
      for (const r of reps) withHi.push(r, r | 0x80);
      reps = withHi;
    }
    // Solid-stable patterns: the emit window is per-pixel shifted with a
    // straddle tail, so a group renders as its assumed color at EVERY pixel
    // only when every shifted window (including the injected straddle bits)
    // resolves to that palette entry (0x7f for white, 0x00 for black). The
    // first-index-per-color dedupe above misses those (white's first index
    // 0x3c staircases), so solid fills in modes 5/6 rendered partially dark.
    for (let p = 0; p < 128; p++) {
      const c = pal[0][p];
      let tiled = 0;
      for (let g = 0; g < 4; g++) tiled |= p << (g * 7);
      const solidFor = (stream: number, hasBit33: boolean): boolean => {
        for (let j = 0; j < 28; j++) {
          const idx =
            j === 27 && hasBit33
              ? // stream bit 32 is lost to 32-bit shifts: rebuild window
                // positions 5-6 from the add nibble (stream bits 32-33)
                ((stream >>> 27) & 0x1f) | (((tiled & 7) << 5) & 0x60)
              : (stream >>> j) & 0x7f;
          if (pal[0][idx] !== c) return false;
        }
        return true;
      };
      // Uniform content meets one stream shape everywhere (head straddle and
      // tail add both come from the same tiled word under the line-continuous
      // fetch model), so one solid check covers all word positions.
      const interior = (tiled << 3) | ((tiled >> 25) & 7) | ((tiled & 7) << 31);
      if (!solidFor(interior, true)) continue;
      reps.push(p);
      repsSolid.push(p);
    }
  }
  // Per-slot candidate bytes: reps plus every solution's field byte for
  // that slot, so per-unit search can express per-phase values (m5/m6).
  let slotCands: number[][] | null = null;
  if (dhgrSol) {
    const pal = palette.solidPaletteARGB;
    const phaseReps: number[] = [];
    for (let ph = 0; ph < 4; ph++) {
      const seenPh = new Set<number>();
      for (let p = 0; p < 128; p++) {
        const c = pal[ph][p];
        if (!seenPh.has(c)) {
          seenPh.add(c);
          phaseReps.push(p);
        }
      }
    }
    const strokeBytes: number[] = [];
    for (let b = 0; b < 7; b++) {
      strokeBytes.push(1 << b, 0x7f ^ (1 << b));
    }
    for (let b = 0; b < 6; b++) {
      strokeBytes.push(3 << b, 0x7f ^ (3 << b));
    }
    slotCands = [0, 1, 2, 3].map((slot) => {
      const set = new Set<number>();
      for (const r of reps) set.add(r & 0x7f);
      for (const r of phaseReps) set.add(r);
      for (const sb of strokeBytes) set.add(sb);
      for (const f of dhgrSol.values()) set.add(f[slot]);
      return [...set];
    });
  }
  // Per-unit nearest-rep estimate (modes 5/6): right-neighbour context for
  // tail-pixel scoring so a unit is never scored against a zeroed neighbour
  // byte. Recomputed for each buffer row's own source rows: a fixed
  // rows-0-7 average reflects the image top and mispredicts vertically
  // varying content (diagonals, photos). The neighbour is re-decided on its
  // own turn, so the estimate is provisional by design (hgrtool disables
  // smoothness across byte boundaries instead; the outlaw prelim-pass costs
  // 3x the work).
  let estRep: Int32Array | null = null;
  let computeEstRep: ((base: number) => void) | null = null;
  if (mode === 5 || mode === 6) {
    const solEntries = dhgrSol ? [...dhgrSol.entries()] : [];
    const solLabs = solEntries.map(([argb]) => labOf(argb));
    const pal = palette.solidPaletteARGB;
    const repLab = repsSolid.map((r) => {
      let r0 = 0, g0 = 0, b0 = 0;
      for (let ph = 0; ph < 4; ph++) {
        const a = pal[ph][r & 0x7f];
        r0 += (a >> 16) & 255; g0 += (a >> 8) & 255; b0 += a & 255;
      }
      const o = new Float64Array(3);
      srgbToOklab(r0 / 4, g0 / 4, b0 / 4, o, 0);
      return o;
    });
    estRep = new Int32Array(80);
    const est = estRep;
    computeEstRep = (base: number): void => {
      const yEnd = Math.min(base + 2, BUFFER_HEIGHT);
      const nPix = (yEnd - base) * 7;
      for (let u = 0; u < 80; u++) {
        let sr = 0, sg = 0, sb = 0;
        for (let yy = base; yy < yEnd; yy++) {
          for (let xx = u * 7; xx < u * 7 + 7; xx++) {
            const o = (yy * BUFFER_WIDTH + xx) * 4;
            sr += srcData[o]; sg += srcData[o + 1]; sb += srcData[o + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(sr / nPix, sg / nPix, sb / nPix, o, 0);
        if (solEntries.length > 0) {
          let best = 0, bestD = Infinity;
          for (let r = 0; r < solLabs.length; r++) {
            const sl = solLabs[r];
            const dl = o[0] - sl[0], da = o[1] - sl[1], db = o[2] - sl[2];
            const d = dl * dl + da * da + db * db;
            if (d < bestD) { bestD = d; best = r; }
          }
          est[u] = solEntries[best][1][u & 3];
        } else {
          let best = -1, bestD = Infinity;
          for (let r = 0; r < repLab.length; r++) {
            const dl = o[0] - repLab[r][0], da = o[1] - repLab[r][1], db = o[2] - repLab[r][2];
            const d = dl * dl + da * da + db * db;
            if (d < bestD) { bestD = d; best = r; }
          }
          est[u] = best >= 0 ? repsSolid[best] : 0;
        }
      }
    };
  }

  // Per-unit source estimates (nearest palette entry by OKLab deltaE): the
  // emit window's tail pixels read the next word's bits, which are zero
  // until that word's turn, so a unit scored against them sees phantom
  // black and can pick the wrong entry (solid green rendered near-black
  // without the seed). Seed the next word with the estimate before the
  // search; the word re-decides on its own turn. Recomputed per buffer row
  // from that row's own source rows (a fixed rows-0-7 window mispredicts
  // vertically varying content).
  let est4: Int32Array | null = null;
  let computeEst4: ((base: number) => void) | null = null;
  if (mode === 4) {
    const pal = palette.solidPaletteARGB;
    const palLab: number[][] = [];
    for (let p = 0; p < 128; p++) palLab.push(labOf(pal[0][p]));
    est4 = new Int32Array(20);
    const est = est4;
    computeEst4 = (base: number): void => {
      const yEnd = Math.min(base + 2, BUFFER_HEIGHT);
      const nPix = (yEnd - base) * 28;
      for (let u = 0; u < 20; u++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let yy = base; yy < yEnd; yy++) {
          for (let x = u * 28; x < u * 28 + 28; x++) {
            const o = (yy * BUFFER_WIDTH + x) * 4;
            r0 += srcData[o]; g0 += srcData[o + 1]; b0 += srcData[o + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(r0 / nPix, g0 / nPix, b0 / nPix, o, 0);
        let bi = 0, bd = Infinity;
        for (let p = 0; p < 128; p++) {
          const dl = o[0] - palLab[p][0], da = o[1] - palLab[p][1], db = o[2] - palLab[p][2];
          const d = dl * dl + da * da + db * db;
          if (d < bd) { bd = d; bi = p; }
        }
        est[u] = bi;
      }
    };
  }

  // Per-cell source estimate for lo-res neighbour seeding: m2/m3 have no
  // persistent seed, so the emit window's tail context seeds the next cell
  // for scoring and restores it after. Recomputed per buffer row from that
  // row's own source rows (see est4).
  let est23: Int32Array | null = null;
  let computeEst23: ((base: number) => void) | null = null;
  if (mode === 2 || mode === 3) {
    const pal0 = palette.solidPaletteARGB[0];
    const flatLab: number[][] = [];
    for (let n = 0; n < 16; n++) {
      const pat = (n | (n << 4) | (n << 8) | ((n & 3) << 12)) << 2;
      flatLab.push(labOf(pal0[pat & 0x7f]));
    }
    const unitCols = mode === 2 ? 14 : 7;
    const unitCount2 = mode === 2 ? 40 : 80;
    est23 = new Int32Array(unitCount2);
    const est = est23;
    computeEst23 = (base: number): void => {
      const yEnd = Math.min(base + 8, BUFFER_HEIGHT);
      const nPix = (yEnd - base) * unitCols;
      for (let u = 0; u < unitCount2; u++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let yy = base; yy < yEnd; yy++) {
          for (let xx = u * unitCols; xx < u * unitCols + unitCols; xx++) {
            const o = (yy * BUFFER_WIDTH + xx) * 4;
            r0 += srcData[o]; g0 += srcData[o + 1]; b0 += srcData[o + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(r0 / nPix, g0 / nPix, b0 / nPix, o, 0);
        let best = 0, bestD = Infinity;
        for (let n = 0; n < 16; n++) {
          const pl = flatLab[n];
          const dl = o[0] - pl[0], da = o[1] - pl[1], db = o[2] - pl[2];
          const d = dl * dl + da * da + db * db;
          if (d < bestD) { bestD = d; best = n; }
        }
        est[u] = mode === 3 && (u & 1) === 0 ? ((best >> 1) | ((best & 1) << 3)) & 0xf : best;
      }
    };
  }

  // Exact-constant-row gate: on a buffer row whose source is a single color
  // the mode renders exactly (deltaE ~= 0), dithering adds nothing, and the
  // residual it deposits only perturbs units that should take the exact word
  // (the 4096-px solid-blue + Floyd-Steinberg class in m5/m6: the dark
  // x=558/559 emit columns deposit a residual that diffuses into clean
  // regions and staircases word boundaries). Skip diffusion deposits on such
  // rows entirely, so every algorithm renders the exact fill; non-constant
  // rows and colors with no exact fill keep the classic diffusion path.
  const rowExactGate = new Uint8Array(BUFFER_HEIGHT);
  const pal0 = palette.solidPaletteARGB[0];
  const argbOf = (r: number, g: number, b: number): number =>
    ((255 << 24) | (r << 16) | (g << 8) | b) >>> 0;
  const exactFor = (r: number, g: number, b: number): boolean => {
    const argb = argbOf(r, g, b);
    if (mode === 5 || mode === 6) {
      // Exact fill = the mode's solved DHGR word for this color renders it
      // at every pixel phase of every interior straddle context (the same
      // simulation dhgrSolveWord scores candidates with).
      const sol = dhgrSol?.get(argb);
      if (!sol) return false;
      const word = ((sol[0] | (sol[1] << 7) | (sol[2] << 14) | (sol[3] << 21)) & 0xfffffff) >>> 0;
      const pal = palette.solidPaletteARGB;
      const straddle = (word >> 25) & 7;
      for (let i = 0; i < 28; i++) {
        if (pal[i % 4][dhgrSimWindow(i, sol, straddle, word & 7)] !== argb) return false;
      }
      return true;
    }
    if (mode === 2 || mode === 3) {
      // Uniform lo-res cell: every pixel resolves to YIQ index f, so the
      // renderable color set is the 16-entry image of the nibble-repeat
      // pattern through the phase-0 palette column.
      for (let f = 0; f < 16; f++) {
        const pat = (f | (f << 4) | (f << 8) | ((f & 3) << 12)) << 2;
        if (pal0[pat & 0x7f] === argb) return true;
      }
      return false;
    }
    if (mode === 4) {
      // Only black/white have exact (artifact-free) fills in hi-res.
      return argb === argbOf(255, 255, 255) || argb === argbOf(0, 0, 0);
    }
    if (mode === 7) {
      for (const c of palette.flatPalette16RGB) {
        if (c[0] === r && c[1] === g && c[2] === b) return true;
      }
      return false;
    }
    return false;
  };
  if (diffuse) {
    for (let gy = 0; gy < BUFFER_HEIGHT; gy++) {
      let o = (gy * BUFFER_WIDTH) * 4;
      const r0 = srcData[o];
      const g0 = srcData[o + 1];
      const b0 = srcData[o + 2];
      let constant = true;
      for (let x = 1; x < BUFFER_WIDTH; x++) {
        o += 4;
        if (srcData[o] !== r0 || srcData[o + 1] !== g0 || srcData[o + 2] !== b0) {
          constant = false;
          break;
        }
      }
      if (!constant) continue;
      if (exactFor(r0, g0, b0)) rowExactGate[gy] = 1;
    }
    if (mode === 2 || mode === 3) {
      // A lo-res nibble serves one 4-native-scanline band, not an isolated
      // 2-row source window.  Only gate diffusion when the entire 8-buffer-row
      // band (4 native scanlines) is one exact representable solid color.
      for (let band = 0; band < BUFFER_HEIGHT; band += 8) {
        let uniform = true;
        let r0 = 0, g0 = 0, b0 = 0;
        for (let yy = band; yy < Math.min(band + 8, BUFFER_HEIGHT) && uniform; yy++) {
          for (let xx = 0; xx < BUFFER_WIDTH; xx++) {
            const o = (yy * BUFFER_WIDTH + xx) * 4;
            if (yy === band && xx === 0) {
              r0 = srcData[o]; g0 = srcData[o + 1]; b0 = srcData[o + 2];
            } else if (srcData[o] !== r0 || srcData[o + 1] !== g0 || srcData[o + 2] !== b0) {
              uniform = false;
              break;
            }
          }
        }
        rowExactGate[band] = uniform && exactFor(r0, g0, b0) ? 1 : 0;
      }
    }
  }

  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    const y = mode === 7 ? by >> 2 : by >> 1;
    if (mode === 7 && (by & 3) !== 0) continue;
    if ((mode === 2 || mode === 3) && (by & 7) !== 0) continue;
    if ((mode === 4 || mode === 5 || mode === 6) && (by & 1) !== 0) continue;
    if (mode !== 7 && (by & 1) === 0) depositLine(y);
    if (computeEstRep) computeEstRep(by);
    else if (computeEst4) computeEst4(by);
    else if (computeEst23) computeEst23(by);

    // Per-row target = source + ordered-dither bias (clamped to 0-255),
    // converted to OKLab once per pixel. For Mode 4 (2 buffer rows) and
    // Modes 2/3 (8 buffer rows), average the native row's source rows.
    const rowSpan = mode === 4 || mode === 5 || mode === 6 ? 2 : mode === 2 || mode === 3 ? 8 : 1;
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const i = x * 3;
      const bx = mode === 4 ? x >> 2 : x;
      const byIdx = mode === 4 || mode === 5 || mode === 6 ? y : by;
      const bAmp = mode === 4 ? 104 : mode === 5 || mode === 6 ? 72 : DITHER_AMPLITUDE;
      const bias = bayer
        ? (bayer[(byIdx % bayerN) * bayerN + ((bx + byIdx) % bayerN)] / (bayerN * bayerN) - 0.5) *
          bAmp
        : 0;
      if (rowSpan === 1) {
        const srcOff = (by * BUFFER_WIDTH + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const v = Math.round(srcData[srcOff + ch] + bias);
          base[i + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
        }
      } else {
        let rSum = 0, gSum = 0, bSum = 0;
        const yMax = Math.min(by + rowSpan, BUFFER_HEIGHT);
        const cnt = yMax - by;
        for (let yy = by; yy < yMax; yy++) {
          const srcOff = (yy * BUFFER_WIDTH + x) * 4;
          rSum += srcData[srcOff];
          gSum += srcData[srcOff + 1];
          bSum += srcData[srcOff + 2];
        }
        const cr = Math.round(rSum / cnt + bias);
        const cg = Math.round(gSum / cnt + bias);
        const cb = Math.round(bSum / cnt + bias);
        base[i] = cr < 0 ? 0 : cr > 255 ? 255 : cr;
        base[i + 1] = cg < 0 ? 0 : cg > 255 ? 255 : cg;
        base[i + 2] = cb < 0 ? 0 : cb > 255 ? 255 : cb;
      }
      srgbToOklab(base[i], base[i + 1], base[i + 2], baseLab, i);
      rowBlack[x] = ((base[i] * 77 + base[i + 1] * 150 + base[i + 2] * 29) >> 8) < 16 ? 1 : 0;
    }
    // rowOffset: modes 5/6 render each unit's pixels 3 columns right of the
    // word-relative unit index (3-bit head straddle), so the score must read
    // row[x + rowOffset] while comparing to the source at x.
    const score = (x0: number, x1: number, rowOffset = 0): number => {
      let e = 0;
      const isLoRes = mode === 2 || mode === 3;
      const isDhgr = mode === 5 || mode === 6;
      let lastA = -1;
      let lastPl = labOf(0);
      for (let x = x0; x < x1; x++) {
        const a = row[x + rowOffset];
        if (a !== lastA) { lastA = a; lastPl = labOf(a); }
        const pl = lastPl;
        const i = x * 3;
        const dl = baseLab[i] + errCur[i] - pl[0];
        const da = baseLab[i + 1] + errCur[i + 1] - pl[1];
        const db = baseLab[i + 2] + errCur[i + 2] - pl[2];
        const cw = isLoRes && baseLab[i + 1] * baseLab[i + 1] + baseLab[i + 2] * baseLab[i + 2] < 0.0009 ? 16 : 1;
        let d = Math.sqrt(dl * dl + (da * da + db * db) * cw);
        if (isDhgr && rowBlack[x] === 1 && pl[0] > 0.5) d *= 6;
        e += d;
      }
      return e;
    };

    let bestErr = Infinity;
    let bestApply: (() => void) | null = null;

    if (mode === 7) {
      // 96 data rows x 80 bytes at $0400; byte = two 4-bit pixels, high left.
      // One decision per 96-row: the row's four buffer rows share a single
      // byte, so deciding per buffer row let the LAST buffer row's source
      // override the rows above (a color boundary inside the mode row
      // blotted the rows above it). Score all four rows jointly.
      const r = by >> 2;
      const pageBase = 0x0400 + r * 80;
      const pal = palette.flatPalette16RGB;
      const cl = (v: number): number => Math.min(255, Math.max(0, Math.round(v)));
      const lab4 = new Float64Array(4 * BUFFER_WIDTH * 3);
      const predLab7: number[][] = [];
      for (let n = 0; n < 16; n++) predLab7.push(labOf(mode7NibbleARGB(pal, n)));
      for (let k = 0; k < 160; k++) {
        const addr = pageBase + (k >> 1);
        const x0 = mode7PixelX(k);
        const x1 = mode7PixelX(k + 1);
        const keep = mem.main[addr];
        for (let yy = by; yy < by + 4; yy++) {
          const li = ((yy - by) * BUFFER_WIDTH) * 3;
          for (let x = x0; x < x1; x++) {
            const bias = bayer
              ? (bayer[(yy % bayerN) * bayerN + (x % bayerN)] / (bayerN * bayerN) -
                  0.5) * DITHER_AMPLITUDE
              : 0;
            const i = x * 3;
            const so = (yy * BUFFER_WIDTH + x) * 4;
            const cr = cl(srcData[so] + bias);
            const cg = cl(srcData[so + 1] + bias);
            const cb = cl(srcData[so + 2] + bias);
            srgbToOklab(cr, cg, cb, lab4, li + i);
          }
        }
        // Bimodal-nibble guard: when a nibble's source px split between
        // black-majority and bright, the L1-optimal pick is a mid color
        // that lights every source-black px in the nibble (the blot class).
        // Restrict black-majority nibbles to luma <=128 candidates so a
        // nibble never trades its black px for a bright one; uniform and
        // gradient nibbles are unrestricted.
        let blk = 0;
        let brt = 0;
        for (let yy = by; yy < by + 4; yy++) {
          for (let x = x0; x < x1; x++) {
            const o = (yy * BUFFER_WIDTH + x) * 4;
            const l = (srcData[o] * 77 + srcData[o + 1] * 150 + srcData[o + 2] * 29) >> 8;
            if (l < 64) blk++;
            else if (l > 192) brt++;
          }
        }
        // tie goes to the black side: an equal split nibble still must not
        // trade its black px for a bright one
        const guardBlack = blk > 0 && blk >= brt;
        // thin black minority inside a bright-majority nibble (a 1-px cell
        // boundary column): no single 4-bit color represents it without
        // lighting the black px, so keep the nibble on the dark side.
        const guardThin = blk > 0 && brt > blk && blk * 4 <= blk + brt;
        for (let n = 0; n < 16; n++) {
          const nLuma = (pal[n][0] * 77 + pal[n][1] * 150 + pal[n][2] * 29) >> 8;
          if ((guardBlack || guardThin) && nLuma > 128) continue;
          const value = (k & 1) === 0 ? (keep & 0x0f) | (n << 4) : (keep & 0xf0) | n;
          const pl = predLab7[n];
          let e = 0;
          for (let yy = by; yy < by + 4; yy++) {
            const carry = yy === by ? 1 : 0;
            const li = ((yy - by) * BUFFER_WIDTH) * 3;
            for (let x = x0; x < x1; x++) {
              const i = x * 3;
              const dl = lab4[li + i] + errCur[i] * carry - pl[0];
              const da = lab4[li + i + 1] + errCur[i + 1] * carry - pl[1];
              const db = lab4[li + i + 2] + errCur[i + 2] * carry - pl[2];
              e += Math.sqrt(dl * dl + da * da + db * db);
            }
          }
          if (e < bestErr) {
            bestErr = e;
            bestApply = () => {
              mem.main[addr] = value;
            };
          }
        }
        if (bestApply) {
          bestApply();
          bestApply = null;
          if (diffuse && rowExactGate[by] === 0) {
            const pl = predLab7[(mem.main[addr] >> ((k & 1) === 0 ? 4 : 0)) & 0xf];
            for (let x = x0; x < x1; x++) {
              const i = x * 3;
              let d0 = 0;
              let d1 = 0;
              let d2 = 0;
              for (let yy = by; yy < by + 4; yy++) {
                const li = ((yy - by) * BUFFER_WIDTH) * 3;
                d0 += lab4[li + i] - pl[0];
                d1 += lab4[li + i + 1] - pl[1];
                d2 += lab4[li + i + 2] - pl[2];
              }
              diffuse(errCur, errNext, errNN, x, d0 + errCur[i], d1 + errCur[i + 1], d2 + errCur[i + 2]);
            }
          }
        }
        bestErr = Infinity;
      }
    } else if (mode === 4) {
      const ra = rowAddressFor(mem, scanMode, y);
      let targetLab = baseLab;
      if (diffuse) {
        // Respect black-stop on fully-black 28px units
        targetLab = new Float64Array(BUFFER_WIDTH * 3);
        for (let u = 0; u < 20; u++) {
          const x0 = u * 28;
          let black = true;
          for (let x = x0; x < x0 + 28; x++) {
            if (!rowBlack[x]) { black = false; break; }
          }
          if (black) {
            for (let x = x0; x < x0 + 28; x++) {
              const i = x * 3;
              targetLab[i] = baseLab[i];
              targetLab[i + 1] = baseLab[i + 1];
              targetLab[i + 2] = baseLab[i + 2];
            }
          } else {
            for (let x = x0; x < x0 + 28; x++) {
              const i = x * 3;
              targetLab[i] = baseLab[i] + errCur[i];
              targetLab[i + 1] = baseLab[i + 1] + errCur[i + 1];
              targetLab[i + 2] = baseLab[i + 2] + errCur[i + 2];
            }
          }
        }
      }
      solveMode4ScanlineViterbi(mem.main, ra, targetLab, palLabFlat);
      if (diffuse && rowExactGate[by] === 0) {
        depositLine(y);
        emitRow();
        const isAtk = algorithm === 'atkinson';
        for (let u = 0; u < 20; u++) {
          const x0 = u * 28;
          let black = true;
          for (let x = x0; x < x0 + 28; x++) {
            if (!rowBlack[x]) { black = false; break; }
          }
          if (black) continue;
          for (let x = x0; x < x0 + 28; x++) {
            const pl = labOf(row[x]);
            const i = x * 3;
            const e0 = clampErr(targetLab[i] - pl[0]);
            const e1 = clampErr(targetLab[i + 1] - pl[1]);
            const e2 = clampErr(targetLab[i + 2] - pl[2]);
            if (isAtk) {
              addAt(errNext, x - 1 >= 0 ? x - 1 : 0, 1 / 8, e0, e1, e2);
              addAt(errNext, x, 3 / 8, e0, e1, e2);
              addAt(errNext, x + 1 < BUFFER_WIDTH ? x + 1 : BUFFER_WIDTH - 1, 1 / 8, e0, e1, e2);
              addAt(errNN, x, 1 / 8, e0, e1, e2);
            } else {
              addAt(errNext, x - 1 >= 0 ? x - 1 : 0, 3 / 16, e0, e1, e2);
              addAt(errNext, x, 10 / 16, e0, e1, e2);
              addAt(errNext, x + 1 < BUFFER_WIDTH ? x + 1 : BUFFER_WIDTH - 1, 3 / 16, e0, e1, e2);
            }
          }
        }
      }
    } else if (mode === 5 || mode === 6) {
      const ra = rowAddressFor(mem, scanMode, y);
      let targetLab = baseLab;
      if (diffuse) {
        targetLab = new Float64Array(BUFFER_WIDTH * 3);
        for (let u = 0; u < 80; u++) {
          const x0 = u * 7;
          let black = true;
          for (let x = x0; x < x0 + 7; x++) {
            if (!rowBlack[x]) { black = false; break; }
          }
          if (black) {
            for (let x = x0; x < x0 + 7; x++) {
              const i = x * 3;
              targetLab[i] = baseLab[i];
              targetLab[i + 1] = baseLab[i + 1];
              targetLab[i + 2] = baseLab[i + 2];
            }
          } else {
            for (let x = x0; x < x0 + 7; x++) {
              const i = x * 3;
              targetLab[i] = baseLab[i] + errCur[i];
              targetLab[i + 1] = baseLab[i + 1] + errCur[i + 1];
              targetLab[i + 2] = baseLab[i + 2] + errCur[i + 2];
            }
          }
        }
      }
      solveDhgrScanlineViterbi(
        mem.aux, mem.main, ra, targetLab, palLabFlat, hiBitGating,
        labOf(palette.blackARGB), labOf(palette.whiteARGB), rowBlack, true,
      );
      if (diffuse && rowExactGate[by] === 0) {
        depositLine(y);
        emitRow();
        const isAtk = algorithm === 'atkinson';
        for (let u = 0; u < 80; u++) {
          const x0 = u * 7;
          let black = true;
          for (let x = x0; x < x0 + 7; x++) {
            if (!rowBlack[x]) { black = false; break; }
          }
          if (black) continue;
          for (let x = x0; x < x0 + 7; x++) {
            const pl = labOf(row[x]);
            const i = x * 3;
            const cw = baseLab[i + 1] * baseLab[i + 1] + baseLab[i + 2] * baseLab[i + 2] < 0.0009 ? 0 : 1;
            const e0 = clampErr(targetLab[i] - pl[0]);
            const e1 = clampErr((targetLab[i + 1] - pl[1]) * cw);
            const e2 = clampErr((targetLab[i + 2] - pl[2]) * cw);
            if (isAtk) {
              addAt(errNext, x - 1 >= 0 ? x - 1 : 0, 1 / 8, e0, e1, e2);
              addAt(errNext, x, 3 / 8, e0, e1, e2);
              addAt(errNext, x + 1 < BUFFER_WIDTH ? x + 1 : BUFFER_WIDTH - 1, 1 / 8, e0, e1, e2);
              addAt(errNN, x, 1 / 8, e0, e1, e2);
            } else {
              addAt(errNext, x - 1 >= 0 ? x - 1 : 0, 3 / 16, e0, e1, e2);
              addAt(errNext, x, 10 / 16, e0, e1, e2);
              addAt(errNext, x + 1 < BUFFER_WIDTH ? x + 1 : BUFFER_WIDTH - 1, 3 / 16, e0, e1, e2);
            }
          }
        }
      }
    } else {
      const ra = rowAddressFor(mem, scanMode, y);
      const unitCount = mode === 2 ? 40 : 80;
      const cols = mode === 2 ? 14 : 7;
      const passes = !diffuse || rowExactGate[by] === 1 ? 2 : 1;
      for (let pass = 0; pass < passes; pass++) {
        if (pass > 0) depositLine(y);
      for (let u = 0; u < unitCount; u++) {
        // Independent per-unit search: reset the running minimum every unit.
        // (Carrying bestErr across units froze every unit after the first
        // at whatever the scanline-wide minimum had been.)
        bestErr = Infinity;
        bestApply = null;
        const x0 = u * cols;
        const x1 = x0 + cols;
        const word = mode === 2 ? u >> 1 : u >> 2;
        const colIn = (u & (mode === 2 ? 1 : 3)) * cols;
        // Black stop: a unit whose source is fully black renders black and
        // absorbs the diffusion residual instead of forwarding it. Without
        // this, error arriving from a bright neighbour dithers the black
        // region into a dark sparkle field (radial FS: black-region mean
        // luma 26-30 against a <24 gate) and keeps propagating into further
        // black downstream.
        if (diffuse) {
          let black = true;
          for (let x = x0; x < x1; x++) {
            if (!rowBlack[x]) { black = false; break; }
          }
          if (black) {
            if (mode === 2) {
              mem.main[ra + u] = 0;
            } else {
              const bank = (u & 1) === 0 ? mem.aux : mem.main;
              bank[ra + (u >> 1)] &= (y & 7) < 4 ? 0xf0 : 0x0f;
            }
            depositWord(y, word);
            continue;
          }
        }
        // Widened scoring window: three pixels of context on each side so a
        // unit is judged on its rendered neighbourhood, not its own pixels
        // alone. The right context needs a deposited neighbour word: lo-res
        // seeds the next cell for scoring and restores it afterwards, hi-res
        // and DHGR deposit the seeded neighbour with its true carry.
        const xw0 = x0 >= 3 ? x0 - 3 : 0;
        let xw1 = x1 + 3 < BUFFER_WIDTH ? x1 + 3 : BUFFER_WIDTH;
        const seedSave: Array<[Uint8Array, number, number]> = [];
        if ((mode === 2 || mode === 3) && u + 1 < unitCount) {
          if (pass === 0 && est23) {
            const n = est23[u + 1];
            const par = y & 7;
            const keep = par < 4 ? 0xf0 : 0x0f;
            const nib = par < 4 ? n : n << 4;
            if (mode === 3) {
              const rBank = ((u + 1) & 1) === 0 ? mem.aux : mem.main;
              const rAddr = ra + ((u + 1) >> 1);
              seedSave.push([rBank, rAddr, rBank[rAddr]]);
              rBank[rAddr] = (rBank[rAddr] & keep) | nib;
              depositWord(y, (u + 1) >> 2);
            } else {
              seedSave.push([mem.main, ra + u + 1, mem.main[ra + u + 1]]);
              mem.main[ra + u + 1] = (mem.main[ra + u + 1] & keep) | nib;
              depositWord(y, (u + 1) >> 1);
            }
          } else if (pass === 0) {
            xw1 = x1;
          } else {
            depositWord(y, mode === 3 ? (u + 1) >> 2 : (u + 1) >> 1);
          }
        }
        // (Neighbour-word carry is candidate-dependent: scored inline.)
        let carryIn = false;
        const evalCand = (apply: () => void): number => {
          apply();
          // Modes 5/6 render each unit's pixels 3 columns right of the
          // word-relative unit index (3-bit head straddle). Render the
          // window where the unit's pixels actually land, and score the
          // rendered row against the source with the same 3-col offset.
          // Modes 2/4 use the 2-bit straddle (word bit k -> col k+2); modes 3/5/6
          // use the 3-bit straddle (word bit k -> col k+3). The scoring window
          // renders the cols where the unit's pixels actually land, and the
          // score reads row[x + straddleOff] against the source at x.
          const straddleOff = mode === 2 ? 2 : 3;
          // B1 fix, two coupled word-boundary issues:
          // (1) Overshoot: units ending on a word boundary (m4 every word,
          //     m2/m3 odd cells, m5/m6 slot 3) would emit
          //     [colIn+straddleOff, colIn+straddleOff+cols), spilling past
          //     col 27 into the NEXT word's head columns from THIS word's
          //     stream -- wrong pixels, since those columns physically render
          //     from the next word's bits plus this word's straddle. Clamp the
          //     window to col 27; the right-context emit below covers the
          //     spillover from the seeded next word instead.
          // (2) Left-context visibility: a unit's low bits bleed into the
          //     windows of the columns left of its own span (word bit k shows
          //     at cols k-straddleOff..k+straddleOff). For a boundary unit
          //     those columns are the previous slot's tail; emitting from
          //     colIn+straddleOff leaves them stale across candidates, so the
          //     candidate's effect on them is invisible and the boundary
          //     columns go unoptimized (the black gaps at word boundaries).
          //     Emit from colIn for boundary units so those columns are fresh
          //     per candidate.
          const winEnd = colIn + straddleOff + cols;
          const over = winEnd > 28 ? winEnd - 28 : 0;
          // B4 (ghost class): the main emit's tail-straddle columns (22-27)
          // render the NEXT word's low 3 bits (add), read from st.words[word+1].
          // That slot was stale for the FIRST candidate of a unit -- it held
          // the previous unit/pass's right-context deposit -- while later
          // candidates saw the freshly deposited seed, so per-candidate errors
          // were order-dependent and a ghost byte could win a later pass (the
          // m4 one-word-left duplicate of a thin line). Deposit the current
          // next-word state before the main emit so every candidate is scored
          // against the same add bits. The right-context emits below are
          // unchanged (their deposits are now redundant and removed).
          if (xw1 > x1 && word + 1 < 20) {
            depositWord(y, word + 1);
          }
          // B5 (word-boundary sibling of the HGR word-0 bug): first-of-word
          // units (colIn === 0, over === 0) must also emit their head columns.
          // Those columns render the PREVIOUS word's deferred tail
          // ([x1-over, x1), skipped by the score below as "re-judged when
          // word+1 is decided"), but with the emit starting at
          // colIn + straddleOff they were never refreshed -- the next word's
          // left-context score read stale row values with zero gradient, so
          // the deferred source columns (m5/m6 25-27, m2/m3 26-27) were
          // scored by nobody and rendered blind at every word boundary
          // (tools/banding-audit visibility probe; docs/BANDING_AUDIT.md).
          const emitFrom = over > 0 || colIn === 0 ? colIn : colIn + straddleOff;
          emitRange(word, emitFrom, winEnd > 28 ? 28 : winEnd);
          if (xw1 > x1) {
            const extra = xw1 - x1;
            if (mode === 2) {
              if ((u & 1) === 0) emitRange(word, colIn + straddleOff + cols, colIn + straddleOff + cols + extra);
              else emitRange(word + 1, 0, straddleOff + extra);
            } else if ((u & 3) < 3) {
              emitRange(word, colIn + straddleOff + cols, colIn + straddleOff + cols + extra);
            } else {
              emitRange(word + 1, 0, straddleOff + extra);
            }
          }
          // Score only the columns this word actually renders: the unit's own
          // tail [x1-over, x1) renders into word+1's head (unreachable from
          // this word's stream; re-judged when word+1 is decided), so score
          // the left-context + own head [xw0, x1-over) and the right-context
          // [x1, xw1) (emitted above from the seeded next word).
          const e = over > 0
            ? score(xw0, x1 - over, straddleOff) + score(x1, xw1, straddleOff)
            : score(xw0, xw1, straddleOff);
          return e;
        };

        // Boundary-context seed for the mode-4 straddle tail (see est4).
        if (est4 && u + 1 < 20) {
          const e4 = est4[u + 1];
          mem.main[ra + (u + 1) * 2] = e4;
          mem.main[ra + (u + 1) * 2 + 1] = e4;
        }
        // Word 0 has no predecessor iteration whose u+1 seed covers it (the
        // seed below only writes words 1..19), so its b1 pass would run
        // against a zeroed right byte and the all-on byte could tie with
        // corrupted variants the scoring window cannot see (the head/tail
        // columns are outside the straddle window). Seed word 0 with its
        // own estimate, exactly like every other word gets.
        if (est4 && u === 0) {
          mem.main[ra] = est4[0];
          mem.main[ra + 1] = est4[0];
        }
        if (mode === 2) {
          // Bisect verdict (t24): the canonical (n<<4)|n nibble pair plus the
          // m2/m3 boundary-context seed were the culprit set for the five
          // characterize failures (color-blocks m2/m3 blot 888-972 vs gate
          // <400; radial m3 fs 24.92 vs gate <24). The seed only appeared to
          // fix radial m2 fs under the canonical pair; under the split pair
          // it broke it (35.00 vs gate 24). Both reverted: the row-parity
          // split pair with no m2/m3 seed scores 41/41 and keeps every other
          // win (suite 183/183, compare 8/8, policy probe unchanged). The m4
          // seed is kept: without it solid green collapses to luma ~15.5.
          const parity = y & 7;
          const addr = ra + u;
          const keep = mem.main[addr];
          for (let n = 0; n < 16; n++) {
            const value = parity < 4 ? (keep & 0xf0) | n : (keep & 0x0f) | (n << 4);
            const e = evalCand(() => {
              mem.main[addr] = value;
              depositWord(y, word);
            });
            if (e < bestErr) {
              bestErr = e;
              bestApply = () => {
                mem.main[addr] = value;
                depositWord(y, word);
              };
            }
          }
        } else {
          const bank = (u & 1) === 0 ? mem.aux : mem.main;
          const addr = ra + (u >> 1);
          const parity = y & 7;
          const keep = bank[addr];
          for (let n = 0; n < 16; n++) {
            const value = parity < 4 ? (keep & 0xf0) | n : (keep & 0x0f) | (n << 4);
            const e = evalCand(() => {
              bank[addr] = value;
              depositWord(y, word);
            });
            if (e < bestErr) {
              bestErr = e;
              bestApply = () => {
                bank[addr] = value;
                depositWord(y, word);
              };
            }
          }
        }

        for (const [bank, addr, v] of seedSave) bank[addr] = v;
        if (bestApply) {
          bestApply();
          bestApply = null;
        }
        if (diffuse && rowExactGate[by] === 0) {
          const al = mode === 3 ? 0.35 : 1;
          const to = mode === 3 ? 3 : 0;
          emitRange(word, colIn + to, Math.min(28, colIn + to + cols));
          if (colIn + to + cols > 28 && word + 1 < 20) {
            emitRange(word + 1, 0, colIn + to + cols - 28);
          }
          for (let x = x0; x < x1; x++) {
            const pl = labOf(row[Math.min(x + to, BUFFER_WIDTH - 1)]);
            const i2 = x * 3;
            const chroma = Math.hypot(baseLab[i2 + 1], baseLab[i2 + 2]);
            const cw = chroma < 0.03 ? 0 : chroma < 0.08 ? (chroma - 0.03) / 0.05 : 1;
            diffuse(errCur, errNext, errNN, x,
              (baseLab[i2] + errCur[i2] - pl[0]) * al,
              (baseLab[i2 + 1] + errCur[i2 + 1] - pl[1]) * cw * al,
              (baseLab[i2 + 2] + errCur[i2 + 2] - pl[2]) * cw * al);
          }
        }
      }
      }
    }

    // Mode 7 decides once per 96-row: rotate the error state only on
    // decision rows so the four skipped buffer rows cannot discard it.
    if (
      (mode !== 7 || (by & 3) === 0) &&
      ((mode !== 2 && mode !== 3) || (by & 7) === 0) &&
      ((mode !== 4 && mode !== 5 && mode !== 6) || (by & 1) === 0)
    ) {
      errCur.set(errNext);
      errNext.set(errNN);
      errNN.fill(0);
    }
  }

  // ---- constant-region isotropic policy (modes 2-6) ------------------------
  // refshots jace gated captures: jace renders uniform memory BANDED at the
  // 28-px fetch period for phase-emissive bytes (modes 3/4/5/6), so a
  // uniform rep of a constant mid-tone is hardware-faithful but visually
  // striped. For every constant-colour block (28 px wide, one memory row
  // tall) we measure the column modulation of the searched memory through
  // the real emit model. When it bands we replace the block with the
  // min-error isotropic pattern - a unit-scale checker between the two
  // candidate colours bracketing the source luma, split by row parity where
  // the mode stores per-row data so column phase-averages cancel - whose
  // phase-averaged rendered colour matches the source within TOL in OKLab.
  // Regions with no isotropic candidate inside tolerance keep the uniform
  // rep and are reported as hardware-faithful banding (policyOut).
  if (mode >= 2 && mode <= 6 && options.constantRegionPolicy !== false && !(mode === 4 && (diffuse || bayer))) {
    // Same straddle offset as the greedy scoring window: modes 2/4 use the
    // 2-bit straddle (word bit k -> col k+2); modes 3/5/6 use the 3-bit
    // straddle (word bit k -> col k+3). The block's pixels render at cols
    // x0+straddleOff..x0+straddleOff+BW-1 of the ROW, so the blur metric
    // and the measureBlock read must offset the same way.
    const straddleOff = mode === 2 || mode === 4 ? 2 : mode === 3 || mode === 5 || mode === 6 ? 3 : 0;
    // m4 bands at the two-word (56 px) artifact-phase period, so its
    // constant-region blocks span two words; other modes band per word.
    const BW = mode === 4 ? 56 : 28;
    const BH = mode === 2 || mode === 3 ? 16 : 8;
    const TOL = 0.12;
    // Phase tolerance for isotropic texture adoption: a checker or ordered
    // texture only has to land the phase mean close (and hue-faithful); the
    // strict TOL stays reserved for exact words and flat hardware colours.
    const TOL_TEX = 0.3;
    const uPerBlock = mode === 2 || mode === 3 ? 2 : mode === 4 ? 2 : 4;
    const pxPerUnit = mode === 2 || mode === 3 ? 14 : mode === 4 ? 28 : 7;
    // Diagonal offset tiles: every column and row carries the same v1
    // fraction, so column phase means stay flat at any density.
    const TILES: Array<{ S: number; off: number }> = [
      { S: 4, off: 1 }, { S: 4, off: 3 }, { S: 8, off: 2 }, { S: 8, off: 6 },
    ];
    // Clean window of each 28-px emit word: the head straddle (first ~3 px,
    // previous word's bits) and tail straddle (px 20-27, next word's bits)
    // show neighbour colours, so phase means and modulation must skip them.
    const clean = (c: number): boolean => {
      const w = c % 28;
      return w >= 4 && w < 20;
    };

    // Linear-light helpers: phase-averaged emitted light (what the eye and
    // the palette actually integrate) must be averaged in linear space.
    const lin = (v: number): number => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const invLin = (l: number): number => {
      const s = l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
      return s * 255 < 0 ? 0 : s * 255 > 255 ? 255 : s * 255;
    };
    const labLin = (l: number[]): number[] => {
      const o = new Float64Array(3);
      srgbToOklab(invLin(l[0]), invLin(l[1]), invLin(l[2]), o, 0);
      return [o[0], o[1], o[2]];
    };
    // Candidate colours per mode with their phase-averaged linear-light RGB:
    // a 50/50 checker's phase-averaged emitted light is the linear mean of
    // the two reps, which is what must land on the source.
    const candColors: number[] = [];
    const candLin: number[][] = [];
    // OKLab of each candidate's phase-averaged rendered colour.
    const candLab: number[][] = [];
    if (mode === 2 || mode === 3) {
      // Predict from the colour the renderer actually emits for each index:
      // the flatPalette16RGB table is the RGB-monitor decode, while this
      // conversion is scored against the live (NTSC by default) emit model.
      // Probing one rendered row per index keeps flat/pair predictions on
      // the same table the emit model draws from, so a uniform byte that
      // renders inside tolerance is recognised instead of being replaced.
      const raProbe = rowAddressFor(mem, scanMode, 0);
      const savedProbe = mem.main.slice(raProbe, raProbe + 40);
      const savedProbeAux = mem.aux.slice(raProbe, raProbe + 40);
      const probeRow = new Uint8Array(40);
      for (let n = 0; n < 16; n++) {
        candColors.push(n);
        probeRow.fill(n);
        mem.main.set(probeRow, raProbe);
        if (mode === 3) {
          probeRow.fill(((n >> 1) | ((n & 1) << 3)) & 0xf);
        }
        mem.aux.set(probeRow, raProbe);
        depositLine(0);
        emitRow();
        const argb = row[14] >>> 0;
        candLin.push([
          lin(argb >> 16 & 255), lin(argb >> 8 & 255), lin(argb & 255),
        ]);
        candLab.push(labLin(candLin[candLin.length - 1]));
      }
      mem.main.set(savedProbe, raProbe);
      mem.aux.set(savedProbeAux, raProbe);
    } else if (mode === 4) {
      // Solid-stable hi-res bytes: tile p across row 0 and require every
      // pixel of every unit to render one colour (m4 artifact colours still
      // vary per phase pair; a stable byte renders flat within the 28-px
      // word, which is exactly the jace 28-px banding unit).
      const ra0 = rowAddressFor(mem, scanMode, 0);
      const savedRow = mem.main.slice(ra0, ra0 + 40);
      for (let p = 0; p < 128; p++) {
        for (let i = 0; i < 40; i++) mem.main[ra0 + i] = p;
        depositLine(0);
        emitRow();
        // Flat within the clean window: word-0 head and word-19 tail
        // straddle always differ and are not content banding.
        let flat = true;
        const c0 = row[4];
        for (let x = 0; x < BUFFER_WIDTH; x++) {
          if (clean(x) && row[x] !== c0) { flat = false; break; }
        }
        if (flat) {
          candColors.push(p);
          candLin.push([lin(c0 >> 16 & 255), lin(c0 >> 8 & 255), lin(c0 & 255)]);
          candLab.push(labLin(candLin[candLin.length - 1]));
        }
      }
      mem.main.set(savedRow, ra0);
    } else {
      const pal = palette.solidPaletteARGB;
      // All 128 reps, not just solid-stable ones: phase-banded reps still
      // carry the right hue family as a texture component (e.g. the
      // yellow-ish DHGR rep whose flat render bands).
      for (let r = 0; r < 128; r++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let ph = 0; ph < 4; ph++) {
          const a = pal[ph][r & 0x7f];
          r0 += (a >> 16) & 255; g0 += (a >> 8) & 255; b0 += a & 255;
        }
        candColors.push(r);
        candLin.push([lin(r0 / 4), lin(g0 / 4), lin(b0 / 4)]);
        candLab.push(labLin(candLin[candLin.length - 1]));
      }
    }
    // Block byte addresses + saved values (for restore).
    const blockAddrs: Array<[Uint8Array, number, number]> = [];
    const collectBlock = (y0: number, x0: number): void => {
      blockAddrs.length = 0;
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        const ra = rowAddressFor(mem, scanMode, y);
        for (let i = 0; i < uPerBlock; i++) {
          const u = u0 + i;
          if (mode === 2 || mode === 3) {
            blockAddrs.push([mem.main, ra + u, mem.main[ra + u]]);
            if (mode === 3) blockAddrs.push([mem.aux, ra + u, mem.aux[ra + u]]);
          } else if (mode === 4) {
            blockAddrs.push([mem.main, ra + u * 2, mem.main[ra + u * 2]]);
            blockAddrs.push([mem.main, ra + u * 2 + 1, mem.main[ra + u * 2 + 1]]);
          } else {
            const slot = u & 3;
            const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
            const addr = ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0);
            blockAddrs.push([bank, addr, bank[addr]]);
          }
        }
      }
    };
    const restoreBlock = (): void => {
      for (const [bank, addr, v] of blockAddrs) bank[addr] = v;
    };
    const writeBlock = (
      y0: number,
      x0: number,
      v1: number,
      v2: number,
      cells: readonly number[] = [0, 3],
      tile?: { S: number; off: number },
      pairB?: readonly [number, number],
    ): void => {
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        const ra = rowAddressFor(mem, scanMode, y);
        // Vertical parity: lo/hi nibble split for lo-res (one memory row per
        // block), per video row otherwise.
        const vPar = mode === 2 || mode === 3 ? ((y & 7) < 4 ? 0 : 1) : y & 1;
        for (let i = 0; i < uPerBlock; i++) {
          const u = u0 + i;
          const a1 = pairB !== undefined && vPar === 1 ? pairB[0] : v1;
          const a2 = pairB !== undefined && vPar === 1 ? pairB[1] : v2;
          const v = tile !== undefined
            ? ((((by - u) % tile.S) + tile.S) % tile.S) === tile.off ? a1 : a2
            : cells.includes((u & 1) | (vPar << 1)) ? a1 : a2;
          if (mode === 2 || mode === 3) {
            // One byte per 8-row group: jace shows low nibble on rows 0-3
            // and high on rows 4-7, so each row-half masks its own nibble
            // instead of overwriting the other half's colour.
            const nib = vPar === 0 ? v : v << 4;
            const keep = vPar === 0 ? 0xf0 : 0x0f;
            mem.main[ra + u] = (mem.main[ra + u] & keep) | nib;
            if (mode === 3) {
              const va = ((v >> 1) | ((v & 1) << 3)) & 0xf;
              const nibA = vPar === 0 ? va : va << 4;
              mem.aux[ra + u] = (mem.aux[ra + u] & keep) | nibA;
            }
          } else if (mode === 4) {
            // m4 word bytes live at ra + u*2 / u*2+1 (one byte per 7 hi-res
            // px, 28 buffer px per unit). Pixel-indexed addressing here wrote
            // 28 byte pairs per unit, spilling over neighbouring rows: the
            // corruption survived collectBlock/restoreBlock and turned every
            // constant m4 block into a black/white checker.
            const vParCell = (cells.includes((u & 1) | (vPar << 1)) ? a1 : a2) & 0x7f;
            const other = (cells.includes((u & 1) | (vPar << 1)) ? a2 : a1) & 0x7f;
            mem.main[ra + u * 2] = vParCell;
            mem.main[ra + u * 2 + 1] = other;
          } else {
            const slot = u & 3;
            const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
            // Mode 6: hi bit selects the color region on RGB monitors, which
            // renders the 7-bit index without artifact mixing; mode 5 ignores
            // the hi bit and is always color.
            bank[ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0)] = mode === 6 ? v | 0x80 : v & 0x7f;
          }
        }
      }
    };

    // Mode 5/6 word-solution block: writes the solver's four field bytes
    // (one per unit slot) so a flat fill renders per-phase correct.
    const writeWordBlock = (
      y0: number,
      x0: number,
      f: readonly number[],
      hi: number,
      rowWords?: readonly (readonly number[])[],
      k = 1,
    ): void => {
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        // t41: serpentine row words -- the dash offset advances k columns
        // per memory row, so the sparse-dark texture walks diagonally.
        const wf = rowWords !== undefined
          ? rowWords[(((y * k) % rowWords.length) + rowWords.length) % rowWords.length]
          : f;
        const ra = rowAddressFor(mem, scanMode, y);
        for (let i = 0; i < uPerBlock; i++) {
          const slot = (u0 + i) & 3;
          const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
          bank[ra + ((u0 + i) >> 2) * 2 + (slot >= 2 ? 1 : 0)] = wf[slot] | hi;
        }
      }
    };
    // Measure the block through the real emit model: mean OKLab deltaE vs
    // the block source colour, and whether column modulation stripes it.
    const blkLab = new Float64Array(3);
    const lumas = new Float64Array(BH * BW);
    let lastBanded = false;
    let lastPhaseErr = Infinity;
    let lastMod = 0;
    // Mean luma of the clean window of the most recent measureBlock render,
    // for the hue-optimal search's luma-match tie-break.
    let lastMeanLuma = 0;
    // Clean-window mean sRGB of the most recent measureBlock render, for
    // the perceptual-hue selection (OKLab hue angle mis-ranks the m5/6
    // green-cyan family against yellow; HSV hue does not).
    let lastMeanR = 0;
    let lastMeanG = 0;
    let lastMeanB = 0;
    // Linear-light phase mean of the most recent measureBlock render, for
    // the keep-searched hue test below.
    const lastMeanLab = new Float64Array(3);
    const measureBlock = (y0: number, x0: number, srcArgb: number): number => {
      srgbToOklab((srcArgb >> 16) & 255, (srcArgb >> 8) & 255, srcArgb & 255, blkLab, 0);
      let err = 0;
      const slin = [0, 0, 0];
      let nClean = 0;
      let lumaSum = 0;
      for (let r = 0; r < BH; r++) {
        depositLine((y0 + r) >> 1);
        emitRow();
        for (let c = 0; c < BW; c++) {
          const x = x0 + c;
          const pl = labOf(row[x + straddleOff]);
          const dl = blkLab[0] - pl[0], da = blkLab[1] - pl[1], db = blkLab[2] - pl[2];
          err += Math.sqrt(dl * dl + da * da + db * db);
          if (clean(c)) {
            const a = row[x + straddleOff];
            slin[0] += lin(a >> 16 & 255); slin[1] += lin(a >> 8 & 255); slin[2] += lin(a & 255);
            lumas[r * BW + c] = ((a >> 16 & 255) * 77 + (a >> 8 & 255) * 150 + (a & 255) * 29) >> 8;
            lastMeanR += (a >> 16 & 255); lastMeanG += (a >> 8 & 255); lastMeanB += (a & 255);
            nClean++;
            lumaSum += lumas[r * BW + c];
          }
        }
      }
      err /= BH * BW;
      // Phase-averaged emitted light vs source: the eye integrates light in
      // linear space, so the acceptance test for an isotropic pattern
      // averages rendered pixels in linear light, converts once, and takes
      // the OKLab deltaE against the source colour.
      const phaseLab = new Float64Array(3);
      srgbToOklab(
        invLin(slin[0] / nClean), invLin(slin[1] / nClean), invLin(slin[2] / nClean),
        phaseLab, 0,
      );
      lastMeanLab.set(phaseLab);
      lastMeanLuma = nClean > 0 ? lumaSum / nClean : 0;
      if (nClean > 0) {
        lastMeanR /= nClean; lastMeanG /= nClean; lastMeanB /= nClean;
      } else {
        lastMeanR = 0; lastMeanG = 0; lastMeanB = 0;
      }
      lastPhaseErr = Math.sqrt(
        (phaseLab[0] - blkLab[0]) ** 2 +
        (phaseLab[1] - blkLab[1]) ** 2 +
        (phaseLab[2] - blkLab[2]) ** 2,
      );
      // Column modulation on phase MEANS: a period-p column stripe moves the
      // per-phase row-average luma; a 2-D checker cancels between row
      // parities and leaves the phase means flat. Require amp > 6 with both
      // row halves still showing amp > 3.
      let banded = false;
      let worst = 0;
      for (const P of [2, 4, 7, 8, 14, 28, 56]) {
        if (P > BW) continue;
        const phaseAmp = (r0: number, r1: number): number => {
          const sum = new Float64Array(P);
          const cnt = new Float64Array(P);
          // Clean window only: head and tail straddle columns show neighbour
          // colours on every non-flat render, so they cannot separate banding
          // from the hardware fetch artifact.
          for (let r = r0; r < r1; r++) {
            for (let c = 0; c < BW; c++) {
              if (!clean(c)) continue;
              const f = c % P;
              sum[f] += lumas[r * BW + c];
              cnt[f]++;
            }
          }
          let mn = Infinity;
          let mx = -Infinity;
          for (let f = 0; f < P; f++) {
            const m = sum[f] / cnt[f];
            if (m < mn) mn = m;
            if (m > mx) mx = m;
          }
          return mx - mn;
        };
        const af = phaseAmp(0, BH);
        if (af > worst) worst = af;
        if (af <= 6) continue;
        const h = BH >> 1;
        if (phaseAmp(0, h) > 3 && phaseAmp(h, BH) > 3) { banded = true; break; }
      }
      lastMod = worst;
      lastBanded = banded;
      return err;
    };

    let isotropicCount = 0;
    let fallbackCount = 0;
    let bandedCount = 0;
    let bestDE = Infinity;
    let bestMod = Infinity;
    const isoSpecs = new Set<string>();
    const pairCache = new Map<number, Array<[number, number, number]>>();

    // t40: per-colour chip winners. The blur-metric search (chipSelect) used
    // to run only when the WHOLE source was a single colour, so a field block
    // sharing a frame with a logo fell into the per-colour policy branch and
    // rendered as the 28px rainbow. The winner map keys the searched class on
    // each constant block's own colour: every constant block in an artifact
    // mode gets the same class a whole-frame chip of that colour would, and
    // the search runs once per colour per convert call.
    const chipWinners = new Map<number, ChipWin>();
    // Separate map for the smooth-gradient leg: it selects with the texture
    // preference off, so its winner for a colour must not be shared with the
    // constant leg's (which may pick a textured winner for the same colour).
    const gradWinners = new Map<number, ChipWin>();
    type ChipWin =
      | { kind: 'word'; f: readonly number[] }
      | { kind: 'rowWords'; rows: readonly (readonly number[])[]; k: number }
      | { kind: 'block'; v1: number; v2: number; cells: readonly number[]; tile?: { S: number; off: number }; pairB?: readonly [number, number] };
    const chipRows = new Int32Array(BH * BW);
    const chip: [number, number, number] = [0, 0, 0];
    const chipWinner: ChipWin[] = [];
    // t39: constant-chip bit selection. For a single-colour source in an
    // artifact mode, pick the memory bits whose emitted rows blur-match the
    // chip best (blurTiledDistance: linear-light row collapse, gaussian
    // sigma 4 over the wrapped tiling, 3x3 sample-mean OKLab deltaE). Banded
    // fields keep their 28px phases under the kernel and lose; phase-mixing
    // tiles collapse to their linear mean and win. Ties: lower phase error,
    // then lower column modulation.
    const chipSelect = (y0: number, x0: number, src0: number, flatOnly = false): void => {
      chip[0] = src0 >> 16 & 255;
      chip[1] = src0 >> 8 & 255;
      chip[2] = src0 & 255;
      const srcLabC = new Float64Array(3);
      srgbToOklab(chip[0], chip[1], chip[2], srcLabC, 0);
      const srcLinC = [lin(chip[0]), lin(chip[1]), lin(chip[2])];
      const chipSt = newScanlineState();
      const chipWord = (x0 / 28) | 0;
      const renderChip = (): number => {
        for (let r = 0; r < BH; r++) {
          depositWord((y0 + r) >> 1, chipWord);
          const w = st.words[chipWord];
          chipSt.words[0] = w;
          chipSt.words[1] = w;
          chipSt.words[2] = w;
          for (let sl = 0; sl < 4; sl++) {
            const ca = st.colorActive[chipWord * 4 + sl];
            const uc = st.useColor[chipWord * 4 + sl];
            chipSt.colorActive[sl] = ca;
            chipSt.colorActive[4 + sl] = ca;
            chipSt.colorActive[8 + sl] = ca;
            chipSt.useColor[sl] = uc;
            chipSt.useColor[4 + sl] = uc;
            chipSt.useColor[8 + sl] = uc;
          }
          emitScanline(
            ctx.activePalette,
            ctx.black,
            ctx.white,
            chipSt,
            row,
            hiresMode,
            hiBitGating,
            undefined,
            1,
            2,
            0,
            28,
          );
          chipRows.set(row.subarray(28, 56), r * BW);
        }
        if (CONV_DEBUG && src0 === 0xff8000) {
          for (let r = 0; r < BH; r++) {
            const o = r * BW;
            const cols = [];
            for (let c = 0; c < BW; c++) cols.push((chipRows[o + c] >>> 0).toString(16).padStart(8,'0'));
            console.error('    row', r, cols.join(' '));
          }
        }
        return blurTiledDistance(chipRows, BW, BH, chip);
      };
      // t41: phase-band discriminator. The blur kernel (sigma 4, support
      // 24px) averages a banded field to its column means, so the old
      // per-channel column std both missed phase-locked rainbows whose
      // column means balance and punished luma-modulated textures (the
      // outlaw reference's diagonal dashes ARE column-modulated in luma).
      // Rank by circular hue spread of the chromatic column means plus the
      // complement-colour fraction: a single-hue field (reference: 555/556
      // columns at hue ~15deg) scores ~0, a 4-phase rainbow carries >0.9rad
      // of circular spread, and hard reject fires above 0.9rad or 30%
      // complement columns (artifact complements of the field's hue).
      const phaseBand = (): number => {
        let sx = 0, sy = 0, n = 0;
        const hues: number[] = [];
        const tmp = new Float64Array(3);
        for (let x = 0; x < BW; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let r = 0; r < BH; r++) {
            const c = chipRows[r * BW + x];
            ar += (c >> 16) & 255; ag += (c >> 8) & 255; ab += c & 255;
          }
          srgbToOklab(ar / BH, ag / BH, ab / BH, tmp, 0);
          if (Math.hypot(tmp[1], tmp[2]) <= 0.05) continue; // luma-only modulation
          const h = hsvHuePerceptual(ar / BH, ag / BH, ab / BH) * Math.PI / 180;
          hues.push(h);
          sx += Math.cos(h); sy += Math.sin(h); n++;
        }
        if (n === 0) return 0;
        const R = Math.hypot(sx, sy) / n;
        const spread = Math.sqrt(Math.max(0, -2 * Math.log(Math.min(1, R))));
        let dom = Math.atan2(sy, sx);
        if (dom < 0) dom += 2 * Math.PI;
        let comp = 0;
        for (const h of hues) {
          let dh = Math.abs(h - dom - Math.PI);
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          if (dh <= 25 * Math.PI / 180) comp++;
        }
        const cf = comp / n;
        if (spread > 0.9 || cf > 0.3) return 10 + spread;
        return spread / 2 + cf;
      };
      // t43: texture-preference tiebreak. Collect every candidate with its
      // score, then pick the winner: among candidates whose score is within
      // epsilon of the best, prefer the textured class (rowWords / tile /
      // parity / dash) over a plain word or flat block. The score is
      // blur + phaseBand(); the hard phase-band reject still applies inside
      // phaseBand(). Within the same class, the best blur wins, then the
      // lowest phase error, then the lowest column modulation.
      const eps = 0.01;
      const candidates: Array<{ score: number; blur: number; err: number; mod: number; spike: number; win: ChipWin; desc: string }> = [];
      // t45: column-mean spike metric. The photo-like column-alias gate measures
      // the column-mean deltaE amplitude across the block (max column-mean
      // deltaE minus mean column-mean deltaE). Include it in the winner score:
      // a winner that renders a flat field with a high column-mean amplitude
      // (sparse dark dashes / tile winners) must lose to a clean flat/word
      // winner even if its blur is lower.
      const computeSpike = (): number => {
        const des: number[] = [];
        const tmp = new Float64Array(3);
        for (let x = 0; x < BW; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let r = 0; r < BH; r++) {
            const c = chipRows[r * BW + x];
            ar += (c >> 16) & 255; ag += (c >> 8) & 255; ab += c & 255;
          }
          srgbToOklab(ar / BH, ag / BH, ab / BH, tmp, 0);
          const dl = tmp[0] - srcLabC[0], da = tmp[1] - srcLabC[1], db = tmp[2] - srcLabC[2];
          des.push(Math.sqrt(dl * dl + da * da + db * db));
        }
        const mean = des.reduce((a, b) => a + b, 0) / des.length;
        if (CONV_DEBUG && src0 === 0xff8000) {
          console.error('    spike des:', des.map(d => d.toFixed(3)).join(' '));
          console.error('    spike max', Math.max(...des).toFixed(4), 'mean', mean.toFixed(4), 'spike', (Math.max(...des) - mean).toFixed(4));
        }
        return Math.max(...des) - mean;
      };
      const consider = (apply: () => void, win: ChipWin, desc: string): void => {
        apply();
        const blur = renderChip();
        const spike = computeSpike();
        // t46: spike weight stays 10 (t45 intent: a texture loses to a
        // clean winner of near-equal blur); the catastrophic-mismatch
        // guard below (blur-eligibility band) is what stops a spike/
        // phaseBand advantage from rescuing a candidate that renders a
        // perceptually different colour than the chip.
        const score = blur + phaseBand() + 0.25 * spike;
        measureBlock(y0, x0, src0);
        if (CONV_DEBUG && src0 === 0xff8000) console.error('  consider', desc, 'blur', blur.toFixed(4), 'spike', spike.toFixed(4), 'score', score.toFixed(4));
        candidates.push({ score, blur, err: lastPhaseErr, mod: lastMod, spike, win, desc });
      };
      const hi = hiBitGating ? 0x80 : 0;
      // Solved words and uniform reps whose phase-mean render sits near the
      // chip: a uniform render's blur cannot beat its phase mean by more
      // than the banding penalty, so far reps cannot win.
      const seenWord = new Set<number>();
      for (let p = 0; p < 128; p++) {
        const dl = candLab[p][0] - srcLabC[0];
        const da = candLab[p][1] - srcLabC[1];
        const db = candLab[p][2] - srcLabC[2];
        const pred = Math.sqrt(dl * dl + da * da + db * db);
        if (CONV_DEBUG && src0 === 0xff8000 && pred < 0.45) {
          console.error('  cand p', p, 'pred', pred.toFixed(4), 'rgb', [(palette.solidPaletteARGB[0][p]>>16)&255, (palette.solidPaletteARGB[0][p]>>8)&255, palette.solidPaletteARGB[0][p]&255]);
        }
        if (dl * dl + da * da + db * db > 0.45 * 0.45) continue;
        const f = dhgrSol?.get(palette.solidPaletteARGB[0][p] >>> 0);
        if (CONV_DEBUG && src0 === 0xff8000) {
          console.error('  p', p, 'f', f ? f.map(x => x.toString(16).padStart(2,'0')).join('') : 'NONE');
        }
        if (f && !seenWord.has(f[0])) {
          seenWord.add(f[0]);
          consider(() => writeWordBlock(y0, x0, f, hi), { kind: 'word', f },
            `word:${f.map((x) => x.toString(16)).join('')}`);
        }
        consider(() => writeBlock(y0, x0, p, p), { kind: 'block', v1: p, v2: p, cells: [0, 3] },
          `flat:${p.toString(16)}`);
      }
      // t40: per-phase byte words. Each 7px column group emits
      // pal[phase][byte], so a 4-byte word (one byte per phase slot) renders
      // column-uniform: pick, per phase slot, the byte whose phase colour is
      // closest to the chip (OKLab). The solved-word set holds only exact-
      // flat-rendering words, so off-palette chips (the red family) had no
      // column-uniform candidate and the banded word won by default -- the
      // rainbow-field defect. With this family an off-palette chip gets a
      // column-uniform, blur ~ 0 match whenever each phase table offers a
      // close colour in its slot.
      {
        const wb: number[] = [];
        const tmp = new Float64Array(3);
        for (let ph = 0; ph < 4; ph++) {
          let bb = 0;
          let bd = Infinity;
          for (let r = 0; r < 128; r++) {
            const a = palette.solidPaletteARGB[ph][r] >>> 0;
            srgbToOklab(a >> 16 & 255, a >> 8 & 255, a & 255, tmp, 0);
            const dl = tmp[0] - srcLabC[0];
            const da = tmp[1] - srcLabC[1];
            const db = tmp[2] - srcLabC[2];
            const d = dl * dl + da * da + db * db;
            if (d < bd) { bd = d; bb = r; }
          }
          wb.push(bb & 0x7f);
        }
        consider(() => writeWordBlock(y0, x0, wb, hi), { kind: 'word', f: wb },
          `phase:${wb.map((x) => x.toString(16)).join('')}`);
      }
      // t41: hue-cone chain words. A pixel's 7-bit colour index slides one
      // bit per column (index(i+1) = index(i)>>1 | nextWordBit<<6), so a
      // column-coherent field of the chip's hue family exists only along
      // shift-compatible index paths. DFS the 28-step chain over palette
      // indices whose colour hue lies within +-35deg of the chip's (the
      // cone), rebuild the four slot bytes from the path, and verify both
      // straddle contexts through dhgrSimWindow: the verified word renders
      // a single-hue column field -- the class the user-supplied outlaw DHGR
      // reference occupies (measured 2026-12-13: 555/556 columns at hue
      // ~15deg, blur 0.048). The serpentine variant lets one column per 7
      // leave the cone for a dark entry, shifted k columns per memory row
      // (the reference's dash texture), words cached per dash offset.
      {
        const chipHue = hsvHuePerceptual(chip[0], chip[1], chip[2]);
        if (chipHue >= 0) {
          const pal = palette.solidPaletteARGB;
          const coneCol: Set<number>[] = [[], [], [], []].map(() => new Set<number>());
          const darkCol: Set<number>[] = [[], [], [], []].map(() => new Set<number>());
          const cone: number[][] = [[], [], [], []];
          const dark: number[][] = [[], [], [], []];
          const tmp = new Float64Array(3);
          for (let ph = 0; ph < 4; ph++) {
            for (let r = 0; r < 128; r++) {
              const a = pal[ph][r] >>> 0;
              const cr = (a >> 16) & 255, cg = (a >> 8) & 255, cb = a & 255;
              const h = hsvHuePerceptual(cr, cg, cb);
              if (h >= 0) {
                let dh = Math.abs(h - chipHue);
                if (dh > 180) dh = 360 - dh;
                if (dh <= 35) { cone[ph].push(r); coneCol[ph].add(a); }
              }
              srgbToOklab(cr, cg, cb, tmp, 0);
              if (tmp[0] < 0.45) { dark[ph].push(r); darkCol[ph].add(a); }
            }
          }
          const inSet = (set: number[], v: number): boolean => set.includes(v);
          // DFS the 28-step index chain; dash columns (i % 7 === off) may
          // leave the cone for a dark entry. Pixels 25-27 take their top bit
          // from the word's low add bits (w0-w2 = bits 3-5 of index(0)),
          // and index(0)'s low 3 bits must equal the word's straddle bits
          // w25-w27 -- both checked when the path completes.
          const chain = (off: number): number[] | null => {
            const idx: number[] = [];
            const walk = (i: number, prev: number): boolean => {
              if (i === 28) {
                const straddle = (idx[22] >> 6) | ((idx[23] >> 6) << 1) | ((idx[24] >> 6) << 2);
                return (idx[0] & 7) === straddle;
              }
              const ph = i & 3;
              const set = off >= 0 && i % 7 === off ? dark[ph] : cone[ph];
              const cands: number[] = [];
              if (i === 0) {
                for (const v of set) cands.push(v);
              } else if (i >= 25) {
                cands.push((prev >> 1) | ((((idx[0] >> 3) >> (i - 25)) & 1) << 6));
              } else {
                cands.push(prev >> 1, (prev >> 1) | 64);
              }
              for (const n of cands) {
                if (!inSet(set, n)) continue;
                idx.push(n);
                if (walk(i + 1, n)) return true;
                idx.pop();
              }
              return false;
            };
            return walk(0, 0) ? idx : null;
          };
          const wordOf = (idx: readonly number[]): number[] => {
            const bit = (k: number): number =>
              k < 4 ? (idx[0] >> (3 + k)) & 1 : (idx[k - 3] >> 6) & 1;
            const f: number[] = [];
            for (let s = 0; s < 4; s++) {
              let v = 0;
              for (let k = 0; k < 7; k++) v |= bit(s * 7 + k) << k;
              f.push(v);
            }
            return f;
          };
          const verified = (f: readonly number[], off: number): boolean => {
            const word = (f[0] | (f[1] << 7) | (f[2] << 14) | (f[3] << 21)) & 0xfffffff;
            const add = word & 7;
            const straddle = (word >> 25) & 7;
            for (const ctx of [0, straddle]) {
              for (let i = 0; i < 28; i++) {
                const a = pal[i & 3][dhgrSimWindow(i, f as DhgrWord, ctx, add)] >>> 0;
                const ph = i & 3;
                const set = off >= 0 && i % 7 === off ? darkCol[ph] : coneCol[ph];
                if (!set.has(a)) return false;
              }
            }
            return true;
          };
          const coneIdx = chain(-1);
          if (coneIdx) {
            const f = wordOf(coneIdx);
            if (verified(f, -1)) {
              consider(() => writeWordBlock(y0, x0, f, hi), { kind: 'word', f },
                `cone:${f.map((x) => x.toString(16)).join('')}`);
            }
            // Serpentine dash variant: one dark column per 7 shifted k
            // columns per memory row; offsets whose chain is infeasible
            // fall back to the cone word.
            for (const k of [1, 2, 3]) {
              const rows: number[][] = [];
              for (let off = 0; off < 7; off++) {
                const idx = chain(off);
                const wf = idx ? wordOf(idx) : f;
                rows.push(verified(wf, off >= 0 ? off : -1) ? wf : f);
              }
              consider(() => writeWordBlock(y0, x0, rows[0], hi, rows, k),
                { kind: 'rowWords', rows, k }, `cone-dash${k}`);
            }
          }
        }
      }
      // Checker / diagonal-tile families over the top predicted pairs, and
      // the parity four-colour texture for the top two pairs.
      const predC = new Float64Array(3);
      const scored: Array<[number, number, number]> = [];
      for (let i = 0; i < candColors.length; i++) {
        let bestJ = -1;
        let bestD = Infinity;
        for (let j = 0; j < candColors.length; j++) {
          if (j === i) continue;
          const dr = (candLin[i][0] + candLin[j][0]) / 2 - srcLinC[0];
          const dg = (candLin[i][1] + candLin[j][1]) / 2 - srcLinC[1];
          const db = (candLin[i][2] + candLin[j][2]) / 2 - srcLinC[2];
          const dd = dr * dr + dg * dg + db * db;
          if (dd < bestD) { bestD = dd; bestJ = j; }
        }
        if (bestJ >= 0) scored.push([i, bestJ, bestD]);
      }
      scored.sort((a, b) => a[2] - b[2]);
      for (const [i, j] of scored.slice(0, 6)) {
        const v1 = candColors[i];
        const v2 = candColors[j];
        consider(() => writeBlock(y0, x0, v1, v2), { kind: 'block', v1, v2, cells: [0, 3] },
          `${v1.toString(16)}+${v2.toString(16)}`);
        // Density sweep: every ordered-tile phase gives the pair another
        // mix ratio (the sparse-dark-texture family the acceptable DHGR red
        // reference uses); blur integrates the 7px unit stripes at these
        // periods, so the density lands on the chip's linear mean.
        for (let off = 0; off < 8; off++) {
          const t = { S: 8, off };
          consider(
            () => writeBlock(y0, x0, v1, v2, [0, 3], t),
            { kind: 'block', v1, v2, cells: [0, 3], tile: t },
            `${v1.toString(16)}+${v2.toString(16)}:8:${off}`,
          );
        }
        for (let off = 0; off < 4; off++) {
          const t = { S: 4, off };
          consider(
            () => writeBlock(y0, x0, v1, v2, [0, 3], t),
            { kind: 'block', v1, v2, cells: [0, 3], tile: t },
            `${v1.toString(16)}+${v2.toString(16)}:4:${off}`,
          );
        }
      }
      for (const [i, j] of scored.slice(0, 2)) {
        let bk = -1;
        let bd = Infinity;
        for (let k = 0; k < candColors.length; k++) {
          if (k === i || k === j) continue;
          const ml = [
            (2 * candLin[i][0] + candLin[j][0] + candLin[k][0]) / 4,
            (2 * candLin[i][1] + candLin[j][1] + candLin[k][1]) / 4,
            (2 * candLin[i][2] + candLin[j][2] + candLin[k][2]) / 4,
          ];
          srgbToOklab(invLin(ml[0]), invLin(ml[1]), invLin(ml[2]), predC, 0);
          const d = (predC[0] - srcLabC[0]) ** 2 + (predC[1] - srcLabC[1]) ** 2 + (predC[2] - srcLabC[2]) ** 2;
          if (d < bd) { bd = d; bk = k; }
        }
        if (bk < 0) continue;
        const v1 = candColors[i];
        const v2 = candColors[j];
        consider(
          () => writeBlock(y0, x0, v1, v2, [0, 3], undefined, [v1, candColors[bk]]),
          { kind: 'block', v1, v2, cells: [0, 3], pairB: [v1, candColors[bk]] },
          `parity:${v1.toString(16)}+${v2.toString(16)}+${candColors[bk].toString(16)}`,
        );
      }
      // t43: winner selection. Among candidates within epsilon of the best
      // score, prefer the textured class (rowWords / tile / parity / dash)
      // over a plain word or flat block. Within the same class, best blur,
      // then lowest phase error, then lowest modulation.
      const isTextured = (w: ChipWin): boolean =>
        w.kind === 'rowWords' || (w.kind === 'block' && (w.tile !== undefined || w.pairB !== undefined));
      if (candidates.length === 0) {
        chipWinner.length = 0;
        return;
      }
      // t46: blur-eligibility band. A candidate whose blur is more than
      // 0.15 worse than the best candidate's blur renders a perceptually
      // different colour than the chip; no spike/phaseBand advantage may
      // rescue it (the solid-purple-as-black class: a black-rendering word
      // beat a blur-0.02 hue-faithful texture on a 2-point spike gap). When
      // every candidate is bad (best blur > 0.3) the band opens to all.
      const bestBlurAll = Math.min(...candidates.map((c) => c.blur));
      // band >= bestBlurAll always, so `eligible` is never empty.
      const band = bestBlurAll > 0.3 ? Infinity : bestBlurAll + 0.15;
      const eligible = candidates.filter((c) => c.blur <= band);
      // flatOnly: smooth (gradient) blocks take the column-uniform candidate
      // with the best blur. The texture preference and the spike/phaseBand
      // terms exist to hide banding inside a constant field; on a gradient
      // they pick a phase-locked texture that repeats identically in every
      // block, which is the visible stripe.
      const winner = flatOnly
        ? [...eligible].sort((a, b) => a.blur - b.blur || a.err - b.err || a.mod - b.mod)[0]
        : (() => {
            const bestScore = Math.min(...eligible.map((c) => c.score));
            const inEps = eligible.filter((c) => c.score <= bestScore + eps);
            // t43 texture-preference: prefer the textured class among
            // candidates within epsilon -- but ONLY for non-near-white
            // fields. A near-white chip (glyph interior) must stay a plain
            // word: the textured winner's dash/tile pattern renders as
            // visible stripes inside small 8x28 interior blocks, and the
            // user's glyph-interior gate requires the interior to render as
            // clean white. The red field (the defect) has no such constraint
            // and takes the textured winner.
            const srcR = (src0 >> 16) & 255, srcG = (src0 >> 8) & 255, srcB = src0 & 255;
            const nearWhite = srcR > 200 && srcG > 200 && srcB > 200;
            const textured = nearWhite ? [] : inEps.filter((c) => isTextured(c.win));
            const pool = textured.length > 0 ? textured : inEps;
            pool.sort((a, b) =>
              a.score - b.score || a.err - b.err || a.mod - b.mod,
            );
            return pool[0];
          })();
      if (CONV_DEBUG) {
        const sorted = [...candidates].sort((a, b) => a.score - b.score);
        for (const c of sorted.slice(0, 12)) {
          console.error(`  cand ${c.desc} score=${c.score.toFixed(4)} blur=${c.err.toFixed(4)} mod=${c.mod.toFixed(2)} spike=${c.spike.toFixed(4)}`);
        }
      }
      chipWinner.length = 0;
      chipWinner.push(winner.win);
      isoSpecs.add(`chip:${winner.desc}`);
      if (CONV_DEBUG) console.error('  WINNER', winner.desc, JSON.stringify(winner.win));
    };
    for (let y0 = 0; y0 < BUFFER_HEIGHT; y0 += BH) {
      for (let x0 = 0; x0 < BUFFER_WIDTH; x0 += BW) {
        // Constant-colour block? Within-tolerance: every pixel within
        // CONST_TOL (16) of the block's first pixel. The exact-equality test
        // rejected glyph-interior blocks carrying sub-perceptual
        // (antialias/PNG-import) noise, sending them down the patterned
        // diffusion path, which emits phase-locked 4-colour column stripes
        // (the user's glyph-interior defect). CONST_TOL = 16 covers
        // sub-perceptual antialias/PNG-import noise (<= 16 per-channel delta)
        // while genuinely-mixed edge/gradient blocks (per-channel delta up
        // to 255) stay patterned.
        const so = (y0 * BUFFER_WIDTH + x0) * 4;
        const src0 = (srcData[so] << 16) | (srcData[so + 1] << 8) | srcData[so + 2];
        const srcR = (src0 >> 16) & 255, srcG = (src0 >> 8) & 255, srcB = src0 & 255;
        let constant = true;
        for (let r = 0; r < BH && constant; r++) {
          for (let c = 0; c < BW; c++) {
            const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
            if (Math.abs(srcData[o] - srcR) > CONST_TOL ||
                Math.abs(srcData[o + 1] - srcG) > CONST_TOL ||
                Math.abs(srcData[o + 2] - srcB) > CONST_TOL) {
              constant = false;
              break;
            }
          }
        }
        // t44: directional-gradient check. The spread-only test above lets a
        // gentle gradient block (per-channel delta ~6 across a 28px block)
        // classify as constant, sending it to the flat chip winner and
        // spiking the column-alias metric. Compute left vs right and top vs
        // bottom directional means; any per-channel difference above 4
        // marks the block as a gradient -> patterned path. Glyph interiors
        // carrying sub-perceptual noise stay constant (half-delta ~ noise
        // width <= 4); genuinely-mixed edge/gradient blocks stay patterned.
        if (constant) {
          const halfW = Math.floor(BW / 2), halfH = Math.floor(BH / 2);
          let lR = 0, lG = 0, lB = 0, rR = 0, rG = 0, rB = 0;
          let tR = 0, tG = 0, tB = 0, bR = 0, bG = 0, bB = 0;
          for (let r = 0; r < BH; r++) {
            for (let c = 0; c < BW; c++) {
              const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
              if (c < halfW) { lR += srcData[o]; lG += srcData[o + 1]; lB += srcData[o + 2]; }
              else { rR += srcData[o]; rG += srcData[o + 1]; rB += srcData[o + 2]; }
              if (r < halfH) { tR += srcData[o]; tG += srcData[o + 1]; tB += srcData[o + 2]; }
              else { bR += srcData[o]; bG += srcData[o + 1]; bB += srcData[o + 2]; }
            }
          }
          const lRm = lR / (halfW * BH), lGm = lG / (halfW * BH), lBm = lB / (halfW * BH);
          const rRm = rR / ((BW - halfW) * BH), rGm = rG / ((BW - halfW) * BH), rBm = rB / ((BW - halfW) * BH);
          const tRm = tR / (halfH * BW), tGm = tG / (halfH * BW), tBm = tB / (halfH * BW);
          const bRm = bR / ((BH - halfH) * BW), bGm = bG / ((BH - halfH) * BW), bBm = bB / ((BH - halfH) * BW);
          const dLR = Math.max(Math.abs(lRm - rRm), Math.abs(lGm - rGm), Math.abs(lBm - rBm));
          const dTB = Math.max(Math.abs(tRm - bRm), Math.abs(tGm - bGm), Math.abs(tBm - bBm));
          if (dLR > 4 || dTB > 4) constant = false;
        }
        // Smooth-ramp leg (modes 5/6). The per-unit search is a local optimum
        // of its own objective: re-running the sweep changes nothing
        // (verified), so the black/dark columns a mid-luma ramp attracts are
        // not a search failure but what per-unit L1 over the unit's own
        // columns selects. A block that is a gentle ramp rather than patterned
        // content therefore takes a chip winner for its mean colour instead.
        // Which winner depends on the block's chroma:
        // - Chromatic ramps take the column-uniform candidate with the best
        //   blur (flatOnly). The texture preference and spike terms hide
        //   banding inside ONE constant field; on a ramp they pick a
        //   phase-locked texture that repeats identically in every block,
        //   which is the visible stripe.
        // - Achromatic ramps take the CONSTANT leg's selection, texture
        //   preference on. A constant-gray probe of that selection scores
        //   mean dE 0.121 averaged over luma 16-240 at column-residual
        //   amplitude 0 -- better than the ramp's searched render on both
        //   (0.1662 / 132.5) -- because the artifact phase tables offer grey
        //   phase mixtures that track a neutral ramp, while flatOnly's blur
        //   metric prefers a saturated phase colour and quantises the ramp
        //   into flat steps (mean dE 0.2112).
        if (!constant) continue;
        collectBlock(y0, x0);
        const decErr = measureBlock(y0, x0, src0);
        // t43: winner-map key is the block's dominant (mean) colour, not
        // the first pixel. Interior blocks carrying sub-perceptual noise
        // (antialias / PNG-import) classify as constant but each block's
        // first pixel differs by a few units -- keying on src0 split the
        // winner map into per-noise-variant chips that each render a
        // different (textured) winner, painting the interior with bands.
        let sumR = 0, sumG = 0, sumB = 0;
        const blockPixels = BH * BW;
        for (let r = 0; r < BH; r++) {
          for (let c = 0; c < BW; c++) {
            const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
            sumR += srcData[o]; sumG += srcData[o + 1]; sumB += srcData[o + 2];
          }
        }
        // Quantize the winner-map key to the constant-classification
        // tolerance: sub-perceptual noise must not split the map.
        const q = (v: number) => Math.min(255, Math.round(v / CONST_TOL) * CONST_TOL);
        const mean0 = ((q(sumR / blockPixels) << 16) |
          (q(sumG / blockPixels) << 8) |
          q(sumB / blockPixels)) >>> 0;
        // t40: per-colour blur chip selection. Every constant block in an
        // artifact mode takes the blur-searched winner for its own colour
        // (winner map, one search per colour per convert call): a field block
        // beside a logo renders exactly like a whole-frame chip of that
        // colour. Patterned blocks never reach here (they keep diffusion).
        if (mode === 5 || mode === 6) {
          if ((diffuse || bayer) && !exactFor(srcR, srcG, srcB)) continue;
          let cw = chipWinners.get(mean0);
          if (!cw) {
            chipSelect(y0, x0, mean0);
            cw = chipWinner[0];
            chipWinners.set(mean0, cw);
          }
          if (cw.kind === 'word') {
            const isPureBW = cw.f.every((b) => b === 0 || b === 0x7f);
            writeWordBlock(y0, x0, cw.f, hiBitGating && !isPureBW ? 0x80 : 0);
          } else if (cw.kind === 'rowWords') {
            writeWordBlock(y0, x0, cw.rows[0], hiBitGating ? 0x80 : 0, cw.rows, cw.k);
          }
          else writeBlock(y0, x0, cw.v1, cw.v2, cw.cells, cw.tile, cw.pairB);
          continue;
        }
        // Word/flat and isotropic legs below run on every remaining constant
        // block (non-artifact modes only).
        // Isotropic 50/50 unit/row-parity checker: pick rep pairs whose
        // linear mean lands on the source (predicted OKLab deltaE),
        // render-measure the best few and adopt the lowest-error pair that
        // is column-isotropic and inside the phase tolerance.
        const srcLab = new Float64Array(3);
        srgbToOklab(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255, srcLab, 0);
        // Perceptual (HSV) hue angle of the source and of rendered means:
        // the OKLab hue angle mis-ranks the m5/6 green-cyan family against
        // yellow (41° vs 81°), HSV hue does not, and the hue gate is
        // written in perceptual degrees.
        const huePer = hsvHuePerceptual;
        const srcHuePer = huePer(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255);
        const perHueDist = (r: number, g: number, b: number): number => {
          const h = huePer(r, g, b);
          if (h < 0 || srcHuePer < 0) return 180;
          let dh = Math.abs(h - srcHuePer);
          if (dh > 180) dh = 360 - dh;
          return dh;
        };
        const searchedDh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
        const srcLuma = ((src0 >> 16 & 255) * 77 + (src0 >> 8 & 255) * 150 + (src0 & 255) * 29) >> 8;
        // Keep-searched guard: when the searched (pre-policy) render is
        // already a hue-faithful, low-error, non-banded fill, the texture
        // and word legs can only make it worse (m3 double lo-res: the
        // searched flat (222,213,0) renders at dE 0.10, but the legs
        // replaced it with a four-colour column-banded texture at dE 0.31).
        // Restore the searched bytes and skip every leg for this block.
        if (decErr <= 0.35 && !lastBanded) {
          const achromatic =
            lastMeanLab[1] * lastMeanLab[1] + lastMeanLab[2] * lastMeanLab[2] < 1e-8 ||
            srcLab[1] * srcLab[1] + srcLab[2] * srcLab[2] < 1e-8;
          let dh = Math.abs(
            Math.atan2(lastMeanLab[2], lastMeanLab[1]) -
            Math.atan2(srcLab[2], srcLab[1]),
          );
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          if (achromatic || dh <= 30 * Math.PI / 180) {
            restoreBlock();
            continue;
          }
        }
        const srcLin = [lin(src0 >> 16 & 255), lin(src0 >> 8 & 255), lin(src0 & 255)];
        // Source saturation for the isotropic-leg hue gates.
        const srcSat = Math.max(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255)
          - Math.min(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255);
        const predLab = new Float64Array(3);
        // Pair list depends only on the source colour: cache per quantised
        // colour (5 bits/channel) so gradients and solids reuse one list.
        const pairKey = ((src0 >> 19 & 31) << 10) | ((src0 >> 11 & 31) << 5) | (src0 >> 3 & 31);
        let pairs = pairCache.get(pairKey);
        if (!pairs) {
          pairs = [];
          for (let i = 0; i < candColors.length; i++) {
            let bestJ = -1;
            let bestD = Infinity;
            for (let j = 0; j < candColors.length; j++) {
              if (j === i) continue;
              const dr = (candLin[i][0] + candLin[j][0]) / 2 - srcLin[0];
              const dg = (candLin[i][1] + candLin[j][1]) / 2 - srcLin[1];
              const db = (candLin[i][2] + candLin[j][2]) / 2 - srcLin[2];
              const dd = dr * dr + dg * dg + db * db;
              if (dd < bestD) { bestD = dd; bestJ = j; }
            }
            if (bestJ < 0) continue;
            srgbToOklab(
              invLin((candLin[i][0] + candLin[bestJ][0]) / 2),
              invLin((candLin[i][1] + candLin[bestJ][1]) / 2),
              invLin((candLin[i][2] + candLin[bestJ][2]) / 2),
              predLab, 0,
            );
            const dl = predLab[0] - srcLab[0];
            const da = predLab[1] - srcLab[1];
            const db2 = predLab[2] - srcLab[2];
            pairs.push([i, bestJ, Math.sqrt(dl * dl + da * da + db2 * db2)]);
          }
          pairs.sort((a, b) => a[2] - b[2]);
          pairCache.set(pairKey, pairs);
        }
        let bestErr = Infinity;
        let bestV1 = -1, bestV2 = -1;
        let bestTile: { S: number; off: number } | undefined;
        let bestFlat = false;
        let blockBestDE = Infinity;
        let blockBestMod = Infinity;
        // Fallback tracker: the least-modulated non-banded candidate even
        // when its deltaE misses tolerance; used only when no isotropic
        // candidate was adopted AND its own rendered error beats the
        // searched memory's, to suppress dither stripes without replacing
        // a searched dither that is already closer to the source (m4 gray
        // atkinson: the unconditional black+white fallback scored dE ~0.5
        // against gray while the searched diffusion dither was better).
        let fbMod = Infinity;
        let fbV1 = -1, fbV2 = -1;
        let fbTile: { S: number; off: number } | undefined;
        let fbFlat = false;
        let fbDE = Infinity;
        let fbErr = Infinity;
        const tmpLab = new Float64Array(3);
        // Hue-faithfulness test for a two-colour phase mean: a saturated
        // source must not adopt a texture whose linear mean lands in another
        // hue family (or achromatic) than the source.
        const hueFails = (
          a: readonly number[],
          b: readonly number[],
          bl: Float64Array,
          sat: number,
        ): boolean => {
          if (sat <= 60) return false;
          srgbToOklab(
            invLin((a[0] + b[0]) / 2), invLin((a[1] + b[1]) / 2), invLin((a[2] + b[2]) / 2),
            tmpLab, 0,
          );
          if (tmpLab[1] * tmpLab[1] + tmpLab[2] * tmpLab[2] < 1e-8) return true;
          let dh = Math.abs(Math.atan2(tmpLab[2], tmpLab[1]) - Math.atan2(bl[2], bl[1]));
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          return dh > 30 * Math.PI / 180;
        };
        const consider = (
          v1: number,
          v2: number,
          tile: { S: number; off: number } | undefined,
          flat: boolean,
          err: number,
        ): void => {
          if (lastBanded) return;
          // Hue-faithfulness gate: a saturated source must not fall back to
          // a candidate whose phase mean lands in a different hue family.
          {
            const ci = candColors.indexOf(v1);
            const cj = flat ? ci : candColors.indexOf(v2);
            if (ci >= 0 && cj >= 0 && srcSat > 60) {
              const n = flat ? 1 : 2;
              srgbToOklab(
                invLin((candLin[ci][0] + (flat ? 0 : candLin[cj][0])) / n),
                invLin((candLin[ci][1] + (flat ? 0 : candLin[cj][1])) / n),
                invLin((candLin[ci][2] + (flat ? 0 : candLin[cj][2])) / n),
                tmpLab, 0,
              );
              // An achromatic phase mean (grays, whose OKLab a/b are pure
              // float noise) carries no hue: a saturated source must not
              // fall back to one.
              if (tmpLab[1] * tmpLab[1] + tmpLab[2] * tmpLab[2] < 1e-8) return;
              let dh = Math.abs(Math.atan2(tmpLab[2], tmpLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
              if (dh > Math.PI) dh = 2 * Math.PI - dh;
              if (dh > 30 * Math.PI / 180) return;
            }
          }
          // Least modulation wins; within a 1-luma tie, the closer colour.
          if (lastMod < fbMod - 1 || (lastMod <= fbMod + 1 && lastPhaseErr < fbDE)) {
            fbMod = lastMod;
            fbDE = lastPhaseErr;
            fbErr = err;
            fbV1 = v1;
            fbV2 = v2;
            fbTile = tile;
            fbFlat = flat;
          }
        };
        // Mode 5/6 word-solution candidate: the solver's per-phase field
        // bytes render the source colour flat when it is representable.
        let bestWord: number[] | null = null;
        let bwDh = Infinity;
        if (dhgrSol) {
          const srcL = new Float64Array(3);
          srgbToOklab(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255, srcL, 0);
          let bi = -1, bd = Infinity;
          for (let p = 0; p < 128; p++) {
            const a = palette.solidPaletteARGB[0][p] >>> 0;
            const al = labOf(a);
            const dl = al[0] - srcL[0], da = al[1] - srcL[1], db = al[2] - srcL[2];
            const d = dl * dl + da * da + db * db;
            if (d < bd) { bd = d; bi = a; }
          }
          const f = bi >= 0 ? dhgrSol.get(bi) : undefined;
          if (f) {
            writeWordBlock(y0, x0, f, hiBitGating ? 0x80 : 0);
            measureBlock(y0, x0, src0);
            blockBestDE = Math.min(blockBestDE, lastPhaseErr);
            if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
            if (!lastBanded && lastPhaseErr <= TOL) {
              bestWord = f;
              bwDh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
            }
          }
        }
        // Flat candidate: one palette colour fills the block (exact when the
        // source matches a hardware colour, e.g. solid blue in mono).
        for (let i = 0; i < candColors.length; i++) {
          // Flat renders the candidate colour itself: skip candidates whose
          // predicted deltaE cannot reach tolerance (saves a render measure).
          const cl = candLab[i];
          const pdl = cl[0] - srcLab[0], pda = cl[1] - srcLab[1], pdb = cl[2] - srcLab[2];
          if (pdl * pdl + pda * pda + pdb * pdb > 0.15 * 0.15) continue;
          writeBlock(y0, x0, candColors[i], candColors[i], undefined, { S: 1, off: 0 });
          const e = measureBlock(y0, x0, src0);
          blockBestDE = Math.min(blockBestDE, lastPhaseErr);
          if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
          consider(candColors[i], candColors[i], undefined, true, e);
          if (bestWord || lastBanded || lastPhaseErr > TOL) continue;
          if (e < bestErr) {
            bestErr = e;
            bestV1 = candColors[i];
            bestV2 = candColors[i];
            bestFlat = true;
            bestTile = undefined;
          }
          if (bestFlat && bestErr <= 0.06) break;
        }
        // A uniform render already inside tolerance wins over texture legs;
        // otherwise isotropic legs may replace it (unrepresentable colours
        // need hue-faithful texture even when the uniform render is not
        // banded).
        // A flat render within tolerance wins over texture legs; the 0.02
        // tie margin keeps searched-uniform or flat bytes when a texture
        // cannot measurably beat them (m3 fs yellow: flat (222,213,0) 0.10
        // vs dithered search 0.09, and the dither column-modulates at 30.3).
        if (bestFlat && bestErr <= decErr + 0.02) continue;
        for (const [i, j] of pairs.slice(0, 3)) {
          writeBlock(y0, x0, candColors[i], candColors[j]);
          const e = measureBlock(y0, x0, src0);
          // Only isotropic candidates inside the phase tolerance qualify;
          // among them prefer the lowest per-pixel error.
          blockBestDE = Math.min(blockBestDE, lastPhaseErr);
          if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
          consider(candColors[i], candColors[j], undefined, false, e);
          if (lastBanded || lastPhaseErr > TOL) continue;
          if (hueFails(candLin[i], candLin[j], srcLab, srcSat)) continue;
          if (e < bestErr) {
            bestErr = e;
            bestV1 = candColors[i];
            bestV2 = candColors[j];
          }
        }
        // Wider family: diagonal offset tiles at quarter/three-quarter
        // density, when the unit checker cannot hit tolerance.
        if (bestV1 < 0) {
          for (const [i, j] of pairs.slice(0, 3)) {
            for (const tile of TILES) {
              writeBlock(y0, x0, candColors[i], candColors[j], undefined, tile);
              const e = measureBlock(y0, x0, src0);
              blockBestDE = Math.min(blockBestDE, lastPhaseErr);
              if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
              consider(candColors[i], candColors[j], tile, false, e);
              if (lastBanded || lastPhaseErr > TOL) continue;
              if (hueFails(candLin[i], candLin[j], srcLab, srcSat)) continue;
              if (e < bestErr) {
                bestErr = e;
                bestV1 = candColors[i];
                bestV2 = candColors[j];
                bestTile = tile;
              }
            }
          }
        }
        // Hue-faithful ordered texture: when no single 50/50 pair lands
        // inside tolerance (the source hue is not bracketable by one
        // checker), split row parities between two bracketing pairs so the
        // four-colour phase mean keeps the source hue; adopt only when the
        // texture renders column-isotropic and close in phase mean.
        let texA: [number, number] | null = null;
        let texBk = -1;
        if (bestV1 < 0 && fbV1 < 0 && pairs.length > 0) {
          const [ti, tj] = pairs[0];
          let bk = -1, bd = Infinity;
          for (let k = 0; k < candColors.length; k++) {
            if (k === ti || k === tj) continue;
            const ml = [
              (2 * candLin[ti][0] + candLin[tj][0] + candLin[k][0]) / 4,
              (2 * candLin[ti][1] + candLin[tj][1] + candLin[k][1]) / 4,
              (2 * candLin[ti][2] + candLin[tj][2] + candLin[k][2]) / 4,
            ];
            srgbToOklab(invLin(ml[0]), invLin(ml[1]), invLin(ml[2]), predLab, 0);
            const dl = predLab[0] - srcLab[0];
            const da = predLab[1] - srcLab[1];
            const db2 = predLab[2] - srcLab[2];
            const d = Math.sqrt(dl * dl + da * da + db2 * db2);
            if (d < bd) { bd = d; bk = k; }
          }
          if (bk >= 0) {
            writeBlock(y0, x0, candColors[ti], candColors[tj], undefined, undefined,
              [candColors[ti], candColors[bk]]);
            const e = measureBlock(y0, x0, src0);
            blockBestDE = Math.min(blockBestDE, lastPhaseErr);
            // Hue check on the predicted four-colour phase mean: a saturated
            // source must keep its hue family even when lightness drifts.
            let hueOk = srcSat <= 60;
            if (!hueOk) {
              const ml = [
                (2 * candLin[ti][0] + candLin[tj][0] + candLin[bk][0]) / 4,
                (2 * candLin[ti][1] + candLin[tj][1] + candLin[bk][1]) / 4,
                (2 * candLin[ti][2] + candLin[tj][2] + candLin[bk][2]) / 4,
              ];
              srgbToOklab(invLin(ml[0]), invLin(ml[1]), invLin(ml[2]), predLab, 0);
              const achro = predLab[1] * predLab[1] + predLab[2] * predLab[2] < 1e-8;
              let dh = achro
                ? Math.PI
                : Math.abs(Math.atan2(predLab[2], predLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
              if (dh > Math.PI) dh = 2 * Math.PI - dh;
              hueOk = dh <= 30 * Math.PI / 180;
            }
            if (!lastBanded && lastMod <= 6 && hueOk && lastPhaseErr <= TOL_TEX) {
              texA = [ti, tj];
              texBk = bk;
            }
          }
        }
        // Hue-optimal isotropic search: the luma-bracketing pairs and the
        // parity texture gate on hue but never optimise for it, so
        // unrepresentable saturated constants fall back to a searched fill
        // in the wrong hue family (m5/m6 yellow's green field, orange's
        // olive mean). Search the isotropic pattern families — uniform
        // reps, unit checker pairs, density tiles, parity four-colour
        // textures — for the smallest mean-colour hue angle to the source,
        // tie-broken by phase error then luma match. Stripe-free is
        // mandatory: banded or mod > 6 candidates are skipped. Adoption
        // takes the hue gate when reachable, else a strict improvement
        // over the searched fill with phase error inside 0.4.
        let hueI = -1;
        let hueJ = -1;
        let hueBk = -1;
        let hueTile: { S: number; off: number } | undefined;
        let hueDh = Infinity;
        let hueE = Infinity;
        let hueLuma = Infinity;
        let hueWord: number[] | undefined;
        if (srcSat > 60 && searchedDh > 30) {
          const considerHue = (
            i: number,
            j: number,
            tile: { S: number; off: number } | undefined,
            bk: number,
            word?: number[],
          ): void => {
            if (word) writeWordBlock(y0, x0, word, hiBitGating ? 0x80 : 0);
            else writeBlock(y0, x0, candColors[i], candColors[j], undefined, tile,
              bk >= 0 ? [candColors[i], candColors[bk]] : undefined);
            measureBlock(y0, x0, src0);
            // Achromatic candidate means carry no hue: for a saturated
            // source they can never be hue-optimal, and without this
            // guard two achromatic means compare at the 180° sentinel
            // and adopt on a float epsilon.
            const hp = huePer(lastMeanR, lastMeanG, lastMeanB);
            const skip = lastBanded || lastMod > 6 || lastPhaseErr > 0.4 || hp < 0;
            if (skip) return;
            const dh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
            const luma = Math.abs(lastMeanLuma - srcLuma);
            const better = dh < hueDh - 1e-9 ||
              (Math.abs(dh - hueDh) <= 1e-9 && hueE > lastPhaseErr) ||
              (Math.abs(dh - hueDh) <= 1e-9 && Math.abs(hueE - lastPhaseErr) <= 1e-9 && hueLuma > luma);
            if (better) {
              hueI = i;
              hueJ = j;
              hueBk = bk;
              hueTile = tile;
              hueWord = word;
              hueDh = dh;
              hueE = lastPhaseErr;
              hueLuma = luma;
            }
          };
          // Uniform reps ranked by predicted perceptual hue of the phase
          // mean. In m5/m6 the uniform rep is the only stripe-free family
          // (any single-bank pattern column-modulates), written as a
          // uniform two-bank word.
          const uni: Array<[number, number]> = [];
          for (let i = 0; i < candColors.length; i++) {
            let r = 0, g = 0, b = 0;
            for (let ph = 0; ph < 4; ph++) {
              const a = palette.solidPaletteARGB[ph][i];
              r += a >> 16 & 255; g += a >> 8 & 255; b += a & 255;
            }
            uni.push([i, perHueDist(r / 4, g / 4, b / 4)]);
          }
          uni.sort((a, b) => a[1] - b[1]);
          for (const [i] of uni.slice(0, 8)) {
            if (dhgrSol) {
              considerHue(i, i, undefined, -1, new Array(8).fill(candColors[i]));
            } else {
              considerHue(i, i, { S: 1, off: 0 }, -1);
            }
          }
          if (!dhgrSol) {
            // Unit checkers and density tiles from the top predicted pairs.
            for (const [i, j] of pairs.slice(0, 3)) {
              considerHue(i, j, undefined, -1);
              for (const tile of TILES) considerHue(i, j, tile, -1);
            }
            // Parity four-colour textures: top pairs times the six reps
            // whose linear three-colour mean sits closest to the source.
            for (const [i, j] of pairs.slice(0, 3)) {
              const bks: Array<[number, number]> = [];
              for (let k = 0; k < candColors.length; k++) {
                if (k === i || k === j) continue;
                const ml = [
                  (2 * candLin[i][0] + candLin[j][0] + candLin[k][0]) / 4,
                  (2 * candLin[i][1] + candLin[j][1] + candLin[k][1]) / 4,
                  (2 * candLin[i][2] + candLin[j][2] + candLin[k][2]) / 4,
                ];
                srgbToOklab(invLin(ml[0]), invLin(ml[1]), invLin(ml[2]), predLab, 0);
                const dl = predLab[0] - srcLab[0], da = predLab[1] - srcLab[1], db = predLab[2] - srcLab[2];
                bks.push([k, Math.sqrt(dl * dl + da * da + db * db)]);
              }
              bks.sort((a, b) => a[1] - b[1]);
              for (const [k] of bks.slice(0, 6)) considerHue(i, j, undefined, k);
            }
          }
        }
        const hueOptAdopt = hueI >= 0 &&
          (hueDh <= 30 || (hueDh < searchedDh && hueE <= 0.4));
        if (blockBestDE < bestDE) bestDE = blockBestDE;
        if (blockBestMod < bestMod) bestMod = blockBestMod;
        if (bestWord && (bwDh <= 30 || !hueOptAdopt)) {
          writeWordBlock(y0, x0, bestWord, hiBitGating ? 0x80 : 0);
          isoSpecs.add(`word:${bestWord.map((x) => x.toString(16)).join('')}`);
          isotropicCount++;
        } else if (hueOptAdopt) {
          if (hueWord) {
            writeWordBlock(y0, x0, hueWord, hiBitGating ? 0x80 : 0);
            isoSpecs.add(`hueoptword:${hueWord.map((x) => x.toString(16)).join('')}`);
          } else {
            writeBlock(y0, x0, candColors[hueI], candColors[hueJ], undefined, hueTile,
              hueBk >= 0 ? [candColors[hueI], candColors[hueBk]] : undefined);
            isoSpecs.add(`hueopt:${candColors[hueI].toString(16)}+${candColors[hueJ].toString(16)}` +
              (hueBk >= 0 ? `+${candColors[hueBk].toString(16)}` : '') +
              (hueTile ? `:${hueTile.S}:${hueTile.off}` : ''));
          }
          isotropicCount++;
        } else if (bestWord) {
          writeWordBlock(y0, x0, bestWord, hiBitGating ? 0x80 : 0);
          isoSpecs.add(`word:${bestWord.map((x) => x.toString(16)).join('')}`);
          isotropicCount++;
        } else if (bestV1 >= 0) {
          writeBlock(y0, x0, bestV1, bestV2, undefined, bestTile);
          isoSpecs.add(bestFlat
            ? `flat:${bestV1.toString(16)}`
            : bestTile !== undefined
              ? `ordered${bestTile.S}:${bestV1.toString(16)}+${bestV2.toString(16)}`
              : `checker1:${bestV1.toString(16)}+${bestV2.toString(16)}`);
          isotropicCount++;
        } else if (texA) {
          writeBlock(y0, x0, candColors[texA[0]], candColors[texA[1]], undefined, undefined,
            [candColors[texA[0]], candColors[texBk]]);
          isoSpecs.add(`parity:${candColors[texA[0]].toString(16)}+${candColors[texA[1]].toString(16)}+${candColors[texBk].toString(16)}`);
          isotropicCount++;
        } else if (fbV1 >= 0 && fbErr < decErr) {
          writeBlock(y0, x0, fbV1, fbV2, undefined, fbTile);
          isoSpecs.add(`fallback:${fbFlat
            ? fbV1.toString(16)
            : `${fbV1.toString(16)}+${fbV2.toString(16)}`}`);
          fallbackCount++;
        } else {
          // Hue-faithful uniform rep: no isotropic candidate qualified and no
          // fallback beat the searched memory; when a uniform rep's
          // phase-averaged render keeps the source hue within 30 degrees and
          // beats the searched memory's phase error, adopt it. Hardware bands
          // such a rep at the fetch period; that banding is faithful, the hue
          // is not optional (the m5/m6 yellow green-field class).
          let huR = -1;
          let huD = Infinity;
          for (let i = 0; i < candColors.length; i++) {
            const cl = candLab[i];
            const dl = cl[0] - srcLab[0], da = cl[1] - srcLab[1], db = cl[2] - srcLab[2];
            const d = Math.sqrt(dl * dl + da * da + db * db);
            if (d > TOL_TEX || d >= huD) continue;
            const achro = cl[1] * cl[1] + cl[2] * cl[2] < 1e-8;
            let dh = achro
              ? Math.PI
              : Math.abs(Math.atan2(cl[2], cl[1]) - Math.atan2(srcLab[2], srcLab[1]));
            if (dh > Math.PI) dh = 2 * Math.PI - dh;
            if (dh > 30 * Math.PI / 180) continue;
            huD = d;
            huR = i;
          }
          if (huR >= 0 && huD < decErr) {
            writeBlock(y0, x0, candColors[huR], candColors[huR], undefined, { S: 1, off: 0 });
            isoSpecs.add(`uniform-hue:${candColors[huR].toString(16)}`);
          } else {
            restoreBlock();
          }
          bandedCount++;
        }
      }
    }
    if (options.policyOut) {
      options.policyOut.isotropic = isotropicCount;
      options.policyOut.banded = bandedCount;
      options.policyOut.fallback = fallbackCount;
      if (isoSpecs.size > 0) options.policyOut.isoSpec = Array.from(isoSpecs).join(',');
      if (bestDE < Infinity) options.policyOut.isoBestDE = bestDE;
      if (bestMod < Infinity) options.policyOut.isoBestMod = bestMod;
    }
  }


  return { main: mem.main, aux: mem.aux, switches: switchesForMode(mode) };
}

/** Exact per-pixel error of a converted image rendered back against `src`. */
export function convertErrorOf(
  src: Framebuffer,
  img: MemoryImage,
  options: {
    mode?: ModeId;
    monitor?: MonitorType;
    glyphs?: GlyphSource;
    textError?: TextErrorOptions;
    schedule?: Schedule;
  } = {},
): ConvertError {
  const fb = renderFrame(memoryFromImage(img), {
    mode: options.mode,
    monitor: options.monitor ?? 'ntsc',
    glyphs: options.glyphs,
    charMap: img.switches.altCharset ? 'altcharset' : 'normal',
    schedule: options.schedule,
  });
  const data = fb.data;
  const perRow: number[] = new Array(BUFFER_HEIGHT);
  let sum = 0;
  let max = 0;
  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    let rowSum = 0;
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (by * BUFFER_WIDTH + x) * 4;
      let e = 0;
      for (let ch = 0; ch < 3; ch++) {
        const d = Math.abs(src.data[f + ch] - data[f + ch]);
        e += d;
        if (d > max) max = d;
      }
      rowSum += e / 3;
    }
    perRow[by] = rowSum / BUFFER_WIDTH;
    sum += rowSum;
  }
  // Combined text metric (same function stage 1 optimizes) for comparability
  // across conversions; symmetric mean/max/perRow stay graphics-comparable.
  let textMean: number | undefined;
  if (img.switches.textOn) {
    const tm = img.switches.col80 ? 1 : 0;
    const cols = tm === 1 ? 80 : 40;
    const cw = tm === 1 ? 7 : 14;
    const cellPx = 16 * cw;
    const tErr = resolveTextError(options.textError);
    const rendCell = new Uint8Array(cellPx);
    const srcCell = new Int32Array(cellPx);
    let tsum = 0;
    for (let r = 0; r < 24; r++) {
      for (let c = 0; c < cols; c++) {
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < cw; x++) {
            const i = ((r * 16 + y) * BUFFER_WIDTH + c * cw + x) * 4;
            rendCell[y * cw + x] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
            srcCell[y * cw + x] = (src.data[i] * 77 + src.data[i + 1] * 150 + src.data[i + 2] * 29) >> 8;
          }
        }
        tsum += textCellError(rendCell, 0, srcCell, srcCell, cw, 16, tErr);
      }
    }
    textMean = tsum / (cols * 24);
  }
  return { mean: sum / (BUFFER_WIDTH * BUFFER_HEIGHT), max, perRow, textMean };
}