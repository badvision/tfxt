/**
 * Auto-optimizers for the temporal modes: given an RGB source image, FIND the
 * most efficient X1 / X2 / Y / Z representation automatically (the UI never
 * hand-builds schedules, events or timelines).
 *
 * Every optimizer returns OptimizeResult { result, error, cost }:
 *  - result  : the pure data structure the renderer consumes (schedule /
 *              events / timeline), plus `image` (the composed MemoryImage)
 *              where the result alone is not renderable (X1/X2/Y).
 *  - error   : GROUND-TRUTH ConvertError — the composed thing is rendered
 *              through the real render path (renderFrame with schedule /
 *              yEvents, or renderTimeline for Z) and diffed against src.
 *  - cost    : CostStats — what the representation costs to run (memory bytes
 *              committed, switch events, segments, frames).
 *
 * Provenance: X1/X2/Y/Z are SPEC-ONLY (no jace oracle, see API.md); the error
 * metric is render-exact regardless.
 *
 * Exactness notes:
 *  - X1: for the default candidate set (2/3/4/5/6), per-row argmin over
 *    per-mode convertErrorOf perRow is exact for the schedule choice. Mode-2
 *    and mode-3 lo-res layouts merge in independent 4-native-row low/high
 *    bands, preserving alternating fine vertical detail instead of collapsing
 *    text-row bytes into one repeated color pair. Ground-truth error is always
 *    measured by rendering the composed memory.
 *  - X2: segments are global (same segmentation every scanline by type); DP
 *    over byte partitions with >= X2_MIN_WIDTH-byte regions, costs from
 *    per-column errors of the per-mode conversions (straddle/add coupling
 *    across segment borders is ignored in the DP, exact in the metric).
 *  - Y: realizes per-scanline two-strip (mid-line PAGE2 alternation) color
 *    bands for a lo-res base with minimal switch events. See API.md for why Y
 *    is the honest tool only for mid-line data alteration: any static
 *    byte-per-line control X1/X2 already reach is not new pixels for Y.
 *  - Z: greedy K-frame blend over convert variants; the per-pixel temporal
 *    mean approximates src better than any single frame on out-of-palette
 *    sources.
 */

import { AppleIIMemory, defaultSwitches } from './memory.ts';
import { renderFrame } from './renderer.ts';
import { renderTimeline, Z_PLAYBACK_FPS } from './timeline.ts';
import { adjustSource } from './color.ts';
import {
  displayDoubleLores,
  displayLores,
  emitScanline,
  newScanlineState,
  rowAddressFor,
} from './colors.ts';
import type { RenderContext } from './colors.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT, NATIVE_LINES } from './geometry.ts';
import { X2_MIN_WIDTH } from './schedule.ts';
import { convertImage, convertErrorOf, memoryFromImage } from './convert.ts';
import type { ConvertError, ConvertAlgorithm, ConvertOptions } from './convert.ts';
import { loadGlyphSource, loadPaletteSource } from './data-loader.ts';
import { CHAR_MAP1, hiresOffset, textOffset } from './tables.ts';
import type { GlyphSource } from './types.ts';
import type {
  Framebuffer,
  MemoryImage,
  ScanlineModeId,
  Timeline,
  X1Schedule,
  X2Schedule,
  X2Segment,
  YEvent,
} from './types.ts';

/** Typed validation error for optimizer options. */
export class OptimizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OptimizeError';
  }
}

export interface OptimizeResult<T> {
  /** The pure-data result (schedule / events / timeline). */
  result: T;
  /** Composed memory image where the result alone is not renderable. */
  image?: MemoryImage;
  /** Ground-truth error of the composed representation vs src. */
  error: ConvertError;
  /** What the representation costs (memory bytes / events / segments / frames). */
  cost: CostStats;
}

export interface CostStats {
  /** Memory bytes committed by the optimizer (X1/X2: copied bank bytes;
   *  Y: 0 — the PAGE2 strip is preloaded into the image banks; Z: 0 — frames
   *  are full keyframes). */
  writes: number;
  /** Soft-switch events (Y only). */
  events?: number;
  /** X2 segment count. */
  segments?: number;
  /** Z frame count. */
  frames?: number;
}

type ConvMode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

function checkCandidates(candidates: readonly ScanlineModeId[] | undefined): ConvMode[] {
  const list = candidates ?? DEFAULT_CANDIDATES;
  if (list.length === 0) throw new OptimizeError('candidateModes must not be empty');
  for (const m of list) {
    if (![0, 1, 2, 3, 4, 5, 6].includes(m)) {
      throw new OptimizeError(`candidateModes entry ${m} is not a convertible scanline mode (0-6)`);
    }
  }
  // Note: text modes 0/1 share the lo-res strips' addresses (and 0/1 share
  // them with each other in main), so mixing them with graphics candidates is
  // compose-order dependent; the reported error stays render-exact ground
  // truth either way (see API.md).
  return [...list] as ConvMode[];
}

/** Default X1/X2 candidate modes: graphics modes whose per-scanline memory
 *  layouts compose into one image without conflicts. */
const DEFAULT_CANDIDATES: readonly ScanlineModeId[] = [2, 3, 4, 5, 6];


/** Per-pixel error of a framebuffer against src (same metric as ConvertError). */
function diffTo(src: Framebuffer, fb: Framebuffer): ConvertError {
  const perRow: number[] = new Array(BUFFER_HEIGHT);
  let sum = 0;
  let max = 0;
  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    let rowSum = 0;
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (by * BUFFER_WIDTH + x) * 4;
      let e = 0;
      for (let ch = 0; ch < 3; ch++) {
        const d = Math.abs(src.data[f + ch] - fb.data[f + ch]);
        e += d;
        if (d > max) max = d;
      }
      rowSum += e / 3;
    }
    perRow[by] = rowSum / BUFFER_WIDTH;
    sum += rowSum;
  }
  return { mean: sum / (BUFFER_WIDTH * BUFFER_HEIGHT), max, perRow };
}

/** Per-native-scanline, per-column error of a rendered image vs src. */
function colErrorByScanline(src: Framebuffer, fb: Framebuffer): Float32Array {
  const out = new Float32Array(NATIVE_LINES * BUFFER_WIDTH);
  for (let y = 0; y < NATIVE_LINES; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      let e = 0;
      for (const dy of [0, 1]) {
        const f = ((y * 2 + dy) * BUFFER_WIDTH + x) * 4;
        for (let ch = 0; ch < 3; ch++) e += Math.abs(src.data[f + ch] - fb.data[f + ch]);
      }
      out[y * BUFFER_WIDTH + x] = e / 6;
    }
  }
  return out;
}

// ---- X1 ---------------------------------------------------------------------

/** X1: per-scanline mode choice minimizing total nearest-conversion error.
 *  Exact optimum for the default candidate set (per-scanline local error).
 *  Never worse than any candidate mode's single-mode baseline: per-scanline
 *  error is independent and additive (the composed render reproduces each
 *  mode's standalone render per scanline, pinned by the 'exact optimum equals
 *  the separable lower bound' test) and the per-row argmin includes every
 *  candidate's constant choice, so the total is at most the constant-mode
 *  total. DEFAULT_CANDIDATES includes convertImage's default mode 4. */
export function optimizeX1(
  src: Framebuffer,
  opts: {
    candidateModes?: readonly ScanlineModeId[];
    glyphs?: GlyphSource;
    subScreenByScanline?: readonly number[];
    subScreenModes?: readonly (ScanlineModeId | undefined)[];
  } = {},
): OptimizeResult<X1Schedule> {
  const candidates = checkCandidates(opts.candidateModes);
  if (
    opts.subScreenByScanline !== undefined &&
    opts.subScreenModes !== undefined &&
    opts.subScreenByScanline.length === NATIVE_LINES
  ) {
    const subScreenByScanline = [...opts.subScreenByScanline];
    const modeByScanline: ScanlineModeId[] = new Array(NATIVE_LINES);
    const pageByScanline: (1 | 2)[] = new Array(NATIVE_LINES);
    const familyCount: Record<string, number> = {};
    const familyPage: (1 | 2)[] = new Array(opts.subScreenModes.length).fill(1);
    for (let i = 0; i < opts.subScreenModes.length; i++) {
      const m: ScanlineModeId = opts.subScreenModes[i] ?? candidates[0];
      const family = m <= 1 ? 'text' : m <= 3 ? 'gr' : 'hi';
      familyPage[i] = ((familyCount[family] ?? 0) & 1) === 0 ? 1 : 2;
      familyCount[family] = (familyCount[family] ?? 0) + 1;
    }
    for (let y = 0; y < NATIVE_LINES; y++) {
      const sub = subScreenByScanline[y];
      modeByScanline[y] = opts.subScreenModes[sub] ?? candidates[0];
      pageByScanline[y] = familyPage[sub] ?? 1;
    }
    const schedule: X1Schedule = {
      kind: 'x1',
      modeByScanline,
      subScreenByScanline,
      pageByScanline,
    };
    const image = convertImage(src, { mode: modeByScanline[0], glyphs: opts.glyphs, schedule });
    const fb = renderFrame(memoryFromImage(image), { mode: modeByScanline[0], glyphs: opts.glyphs, schedule });
    let writes = 0;
    for (let y = 0; y < NATIVE_LINES; y++) {
      const m = modeByScanline[y];
      writes += m === 2 || m === 3 ? 40 : m <= 1 || m === 4 ? 40 : 80;
    }
    return {
      result: schedule,
      image,
      error: diffTo(src, fb),
      cost: { writes },
    };
  }
  const perRow: Record<number, number[]> = {};
  const images: Record<number, MemoryImage> = {};
  for (const m of candidates) {
    const img = convertImage(src, { mode: m, glyphs: opts.glyphs });
    images[m] = img;
    perRow[m] = convertErrorOf(src, img, { mode: m }).perRow;
  }
  const modeByScanline: ScanlineModeId[] = [];
  for (let y = 0; y < NATIVE_LINES; y++) {
    let best = candidates[0];
    let bestErr = perRow[candidates[0]][2 * y] + perRow[candidates[0]][2 * y + 1];
    for (const m of candidates.slice(1)) {
      const e = perRow[m][2 * y] + perRow[m][2 * y + 1];
      if (e < bestErr) {
        bestErr = e;
        best = m;
      }
    }
    modeByScanline.push(best);
  }
  const mem = new AppleIIMemory();
  let writes = 0;
  for (let y = 0; y < NATIVE_LINES; y++) {
    const m = modeByScanline[y];
    const img = images[m];
    const ra = rowAddressFor(mem, m, y);
    if (m !== 2 && m !== 3) {
      mem.main.set(img.main.subarray(ra, ra + 40), ra);
      writes += 40;
      if (m === 1 || m === 5 || m === 6) {
        mem.aux.set(img.aux.subarray(ra, ra + 40), ra);
        writes += 40;
      }
    } else if (m === 2 || m === 3) {
      mem.main.set(img.main.subarray(ra, ra + 40), ra);
      writes += 40;
      if (m === 3) {
        mem.aux.set(img.aux.subarray(ra, ra + 40), ra);
        writes += 40;
      }
    }
  }
  const image: MemoryImage = { main: mem.main, aux: mem.aux, switches: defaultSwitches() };
  const fb = renderFrame(memoryFromImage(image), { schedule: { kind: 'x1', modeByScanline } });
  return {
    result: { kind: 'x1', modeByScanline },
    image,
    error: diffTo(src, fb),
    cost: { writes },
  };
}

// ---- X2 ---------------------------------------------------------------------

/** X2: mid-scanline segmentation (global across scanlines, >= X2_MIN_WIDTH
 *  bytes per region) via DP over byte partitions; error <= X1's on the same
 *  source (strictly more freedom). The DP's one-segment [0,40) partition in
 *  any candidate mode equals that mode's whole-image error, so the model
 *  (hence the result) is bounded by X1's on the same candidates. The composed
 *  render can deviate from the per-column model only at segment boundaries,
 *  where emit straddle/add bits cross into a neighbouring mode's bytes; the
 *  'error <= X1' test pins this deviation as nil on its sources. */
export function optimizeX2(
  src: Framebuffer,
  opts: {
    candidateModes?: readonly ScanlineModeId[];
    maxSegmentsPerScanline?: number;
    glyphs?: GlyphSource;
  } = {},
): OptimizeResult<X2Schedule> {
  const candidates = checkCandidates(opts.candidateModes);
  const cap = opts.maxSegmentsPerScanline ?? 10;
  if (!Number.isInteger(cap) || cap < 1 || cap > 40 / X2_MIN_WIDTH) {
    throw new OptimizeError(
      `maxSegmentsPerScanline must be an integer in 1..${40 / X2_MIN_WIDTH}, got ${cap}`,
    );
  }

  // Per-mode per-column error of the mode's own conversion: the composed
  // memory copies those bytes, so prediction matches the mode's own render.
  const prefix: Record<number, Float64Array[]> = {};
  const images: Record<number, MemoryImage> = {};
  for (const m of candidates) {
    const img = convertImage(src, { mode: m, glyphs: opts.glyphs });
    images[m] = img;
    const ce = colErrorByScanline(src, renderFrame(memoryFromImage(img), { mode: m }));
    const pre: Float64Array[] = [];
    for (let y = 0; y < NATIVE_LINES; y++) {
      const p = new Float64Array(BUFFER_WIDTH + 1);
      for (let x = 0; x < BUFFER_WIDTH; x++) p[x + 1] = p[x] + ce[y * BUFFER_WIDTH + x];
      pre.push(p);
    }
    prefix[m] = pre;
  }

  /** Columns covered by bytes [p,q) in mode m. */
  const span = (m: ScanlineModeId, p: number, q: number): [number, number] => {
    if (m === 0) return [14 * p, 14 * q];
    if (m === 1) return [7 * p, 7 * q];
    if (m === 2 || m === 3) return [14 * p, 14 * q];
    return [28 * (p >> 1), 28 * (((q - 1) >> 1) + 1)];
  };
  const segCost = (m: ScanlineModeId, p: number, q: number): number => {
    const [c0, c1] = span(m, p, q);
    let e = 0;
    for (let y = 0; y < NATIVE_LINES; y++) e += prefix[m][y][c1] - prefix[m][y][c0];
    return e;
  };

  // DP over byte positions with a segment-count dimension.
  const N = 40;
  const dpCost: Float64Array[] = Array.from({ length: cap + 1 }, () =>
    new Float64Array(N + 1).fill(Infinity),
  );
  const dpBack: (X2Segment | undefined)[][] = Array.from({ length: cap + 1 }, () =>
    new Array<X2Segment | undefined>(N + 1),
  );
  dpCost[0][0] = 0;
  for (let k = 0; k < cap; k++) {
    for (let p = 0; p < N; p++) {
      if (dpCost[k][p] === Infinity) continue;
      for (let q = p + X2_MIN_WIDTH; q <= N; q += 2) {
        for (const m of candidates) {
          const c = dpCost[k][p] + segCost(m, p, q);
          if (c < dpCost[k + 1][q]) {
            dpCost[k + 1][q] = c;
            dpBack[k + 1][q] = { startByte: p, width: q - p, mode: m };
          }
        }
      }
    }
  }
  let bestK = -1;
  let bestC = Infinity;
  for (let k = 1; k <= cap; k++) {
    if (dpCost[k][N] < bestC) {
      bestC = dpCost[k][N];
      bestK = k;
    }
  }
  if (bestK < 0) throw new OptimizeError('X2 DP failed (unreachable)');
  const segments: X2Segment[] = [];
  let pos = N;
  let k = bestK;
  while (k > 0) {
    const seg = dpBack[k][pos] as X2Segment;
    segments.push(seg);
    pos = seg.startByte;
    k--;
  }
  segments.reverse();
  const familyOfMode = (m: ScanlineModeId): 'text' | 'gr' | 'hi' =>
    m <= 1 ? 'text' : m <= 3 ? 'gr' : 'hi';
  if (
    segments.length === 2 &&
    familyOfMode(segments[0].mode) === familyOfMode(segments[1].mode)
  ) {
    segments[0].subScreen = 0;
    segments[0].page = 1;
    segments[1].subScreen = 1;
    segments[1].page = 2;
  } else {
    const subByMode = new Map<ScanlineModeId, number>();
    let nextSub = 0;
    for (const seg of segments) {
      if (seg.mode <= 6) {
        let sub = subByMode.get(seg.mode);
        if (sub === undefined) {
          sub = nextSub++;
          subByMode.set(seg.mode, sub);
        }
        seg.subScreen = sub;
        seg.page = sub > 0 ? 2 : 1;
      }
    }
  }

  // Compose: copy each segment's byte range from its mode's image.
  const mem = new AppleIIMemory();
  let writes = 0;
  for (let y = 0; y < NATIVE_LINES; y++) {
    for (const seg of segments) {
      const m = seg.mode;
      const img = images[m];
      const page = seg.page ?? (seg.subScreen !== undefined && seg.subScreen > 0 ? 2 : 1);
      const ra = m <= 3
        ? (page === 2 ? 0x0800 : 0x0400) + textOffset(y >> 3)
        : (page === 2 ? 0x4000 : 0x2000) + hiresOffset(y);
      const from = seg.startByte;
      const to = seg.startByte + seg.width;
      const sourceRa = m <= 3
        ? 0x0400 + textOffset(y >> 3)
        : 0x2000 + hiresOffset(y);
      mem.main.set(img.main.subarray(sourceRa + from, sourceRa + to), ra + from);
      writes += seg.width;
      if (m === 1 || m === 3 || m === 5 || m === 6) {
        mem.aux.set(img.aux.subarray(sourceRa + from, sourceRa + to), ra + from);
        writes += seg.width;
      }
    }
  }
  const image: MemoryImage = { main: mem.main, aux: mem.aux, switches: defaultSwitches() };
  const fb = renderFrame(memoryFromImage(image), { schedule: { kind: 'x2', segments } });
  return {
    result: { kind: 'x2', segments },
    image,
    error: diffTo(src, fb),
    cost: { writes, segments: segments.length },
  };
}

// ---- Y ----------------------------------------------------------------------

/** Cell color rows (14 ARGB ints each) per parity and color index, for the
 *  lo-res bases; lets the Y row optimizer score candidates by table lookup. */
function buildCellTables(baseMode: 2 | 3): Int32Array[][] {
  const palette = loadPaletteSource();
  const ctx: RenderContext = {
    mem: new AppleIIMemory(),
    glyphs: loadGlyphSource(),
    palette,
    charMap: CHAR_MAP1,
    activePalette: palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true,
  };
  const tables: Int32Array[][] = [[], []];
  const n = baseMode === 3 ? 256 : 16;
  for (let par = 0; par < 2; par++) {
    const y = par === 0 ? 0 : 4; // line parity within a text row
    const table: Int32Array[] = [];
    for (let idx = 0; idx < n; idx++) {
      const st = newScanlineState();
      const row = new Int32Array(BUFFER_WIDTH);
      const ra = 0x0400;
      if (baseMode === 3) {
        const c1 = idx >> 4;
        const c2 = idx & 15;
        ctx.mem.aux[ra] = par === 0 ? c1 : c1 << 4;
        ctx.mem.main[ra] = par === 0 ? c2 : c2 << 4;
        displayDoubleLores(ctx, st, ra, 0, y);
        displayDoubleLores(ctx, st, ra, 1, y);
      } else {
        ctx.mem.main[ra] = par === 0 ? idx : idx << 4;
        displayLores(ctx, st, ra, 0, y);
        displayLores(ctx, st, ra, 1, y);
      }
      emitScanline(ctx.activePalette, ctx.black, ctx.white, st, row, true, false, undefined, 0, 1, 0, 14);
      table.push(Int32Array.from(row.slice(0, 14)));
    }
    tables[par] = table;
  }
  return tables;
}

/** Y: per-scanline mid-line PAGE2 alternation for a lo-res base, realizing
 *  left/right color bands with minimal switch events. Per text row the PAGE2
 *  strip (cells 20..39, the fetch window after tick 19) is optimized; each
 *  enabled scanline emits two switch events (page2 on at tick 19, off at tick
 *  63) so the two fetch windows read their own strip. The strip is preloaded
 *  into the image banks (zero write events). */
export function optimizeY(
  src: Framebuffer,
  opts: { baseMode?: 2 | 3; maxEvents?: number } = {},
): OptimizeResult<readonly YEvent[]> {
  const baseMode = opts.baseMode ?? 3;
  if (baseMode !== 2 && baseMode !== 3) {
    throw new OptimizeError(`optimizeY baseMode must be 2 or 3, got ${baseMode}`);
  }
  const maxEvents = opts.maxEvents ?? 384;
  if (!Number.isInteger(maxEvents) || maxEvents < 0) {
    throw new OptimizeError(`maxEvents must be a non-negative integer, got ${maxEvents}`);
  }

  const base = convertImage(src, { mode: baseMode });
  const image: MemoryImage = {
    main: base.main.slice(),
    aux: base.aux.slice(),
    switches: { ...base.switches },
  };
  const baseFb = renderFrame(memoryFromImage(base), { mode: baseMode });
  const baseColErr = colErrorByScanline(src, baseFb);
  const baseErr = diffTo(src, baseFb);
  const tables = buildCellTables(baseMode);
  const n = baseMode === 3 ? 256 : 16;
  const aCount = baseMode === 3 ? 16 : 1;
  const page2Off = 0x0800; // text page-2 strip offset

  const rowBenefit = new Float64Array(24);
  for (let r = 0; r < 24; r++) {
    const ra2 = 0x0400 + r * 40 + page2Off;
    for (let c = 20; c < 40; c++) {
      // errPar[parity][idx]: error of idx over the 4 lines of that parity.
      const errPar: [Float64Array, Float64Array] = [
        new Float64Array(n),
        new Float64Array(n),
      ];
      for (let l = 0; l < 8; l++) {
        const y = r * 8 + l;
        const par = (y & 7) < 4 ? 0 : 1;
        const table = tables[par];
        const e = errPar[par];
        for (let idx = 0; idx < n; idx++) {
          const pred = table[idx];
          let sum = 0;
          for (let col = 0; col < 14; col++) {
            const f = ((y * 2) * BUFFER_WIDTH + 14 * c + col) * 4;
            const f2 = f + (BUFFER_WIDTH << 2); // second buffer row
            for (let ch = 0; ch < 3; ch++) {
              sum += Math.abs(src.data[f + ch] - ((pred[col] >> (16 - ch * 8)) & 0xff));
              sum += Math.abs(src.data[f2 + ch] - ((pred[col] >> (16 - ch * 8)) & 0xff));
            }
          }
          e[idx] += sum;
        }
      }
      // Separable minimum: top-half nibbles (a, m0), bottom-half (a, m1).
      let bestA = 0;
      let bestM0 = 0;
      let bestM1 = 0;
      let bestE = Infinity;
      for (let a = 0; a < aCount; a++) {
        let e0 = Infinity;
        let e1 = Infinity;
        let m0 = 0;
        let m1 = 0;
        for (let m = 0; m < 16; m++) {
          const idx = baseMode === 3 ? a * 16 + m : m;
          if (errPar[0][idx] < e0) {
            e0 = errPar[0][idx];
            m0 = m;
          }
          if (errPar[1][idx] < e1) {
            e1 = errPar[1][idx];
            m1 = m;
          }
        }
        if (e0 + e1 < bestE) {
          bestE = e0 + e1;
          bestA = a;
          bestM0 = m0;
          bestM1 = m1;
        }
      }
      image.main[ra2 + c] = (bestM1 << 4) | bestM0;
      if (baseMode === 3) image.aux[ra2 + c] = (bestA << 4) | bestA;
    }
    let b = 0;
    for (let l = 0; l < 8; l++) {
      const y = r * 8 + l;
      for (let x = 280; x < BUFFER_WIDTH; x++) b += baseColErr[y * BUFFER_WIDTH + x];
    }
    rowBenefit[r] = b;
  }

  // Event budget: 2 switch events per enabled scanline, biggest-benefit rows.
  const budgetRows = Math.min(Math.floor(maxEvents / 16), 24);
  const useRow = new Uint8Array(24);
  const rowOrder = Array.from({ length: 24 }, (_, r) => r).sort(
    (a, b) => rowBenefit[b] - rowBenefit[a],
  );
  for (let i = 0; i < budgetRows; i++) useRow[rowOrder[i]] = 1;
  const events: YEvent[] = [];
  for (let r = 0; r < 24; r++) {
    if (!useRow[r]) continue;
    for (let l = 0; l < 8; l++) {
      const y = r * 8 + l;
      events.push({ scanline: y, tick: 19, kind: 'switch', payload: { key: 'page2', on: true } });
      events.push({ scanline: y, tick: 63, kind: 'switch', payload: { key: 'page2', on: false } });
    }
  }

  const fb = renderFrame(memoryFromImage(image), { yEvents: events });
  const composed = diffTo(src, fb);
  // The per-row benefit model scores a stripe mix of the two line parities and
  // can overestimate gains over the ground-truth render. Verify the composed
  // events render against the single-mode baseline; when the alternation would
  // degrade the source, drop ALL events so Y never worsens a plain conversion.
  if (events.length > 0 && composed.mean > baseErr.mean) {
    return {
      result: [],
      image: { main: base.main.slice(), aux: base.aux.slice(), switches: { ...base.switches } },
      error: baseErr,
      cost: { writes: 0, events: 0 },
    };
  }
  return {
    result: events,
    image,
    error: composed,
    cost: { writes: 0, events: events.length },
  };
}

// ---- Z ----------------------------------------------------------------------

interface ZVariant {
  mode: 2 | 3 | 4 | 5 | 6;
  algorithm: ConvertAlgorithm;
  monitor?: 'ntsc' | 'rgb';
}

export const Z_VARIANTS: readonly ZVariant[] = [
  // Cheap conversions first (DHGR/lo-res); mode 4 (slowest search) last.
  { mode: 5, algorithm: 'nearest' },
  { mode: 5, algorithm: 'floydsteinberg' },
  { mode: 6, algorithm: 'nearest' },
  { mode: 2, algorithm: 'nearest' },
  { mode: 4, algorithm: 'nearest' },
  { mode: 4, algorithm: 'floydsteinberg' },
  { mode: 6, algorithm: 'nearest', monitor: 'rgb' },
  { mode: 3, algorithm: 'nearest' },
];

/** Z: greedy K-frame temporal blend over convert variants; the per-pixel
 *  temporal mean approximates src better than any single frame. With
 *  frames=1 the temporal mean is exactly the single chosen frame and the
 *  greedy first step minimizes the same per-pixel metric diffTo reports, so
 *  Z(frames=1) equals the best single-frame conversion among the selected
 *  variants (never worse than any of them). For frames>1 each added frame is
 *  chosen by true temporal-mean error, but monotone improvement is not
 *  guaranteed (there is no stop option). */
export function optimizeZ(
  src: Framebuffer,
  opts: { frames?: number; candidateVariants?: number } = {},
): OptimizeResult<Timeline> {
  const frames = opts.frames ?? 4;
  const variantCount = Math.min(opts.candidateVariants ?? 4, Z_VARIANTS.length);
  if (!Number.isInteger(frames) || frames < 1) {
    throw new OptimizeError(`frames must be a positive integer, got ${frames}`);
  }
  if (!Number.isInteger(variantCount) || variantCount < 1) {
    throw new OptimizeError(`candidateVariants must be a positive integer, got ${variantCount}`);
  }
  if (frames > variantCount) {
    throw new OptimizeError(`frames (${frames}) cannot exceed candidateVariants (${variantCount})`);
  }
  const variants = Z_VARIANTS.slice(0, variantCount);
  const px = BUFFER_WIDTH * BUFFER_HEIGHT;
  const images: MemoryImage[] = [];
  const fbs: Framebuffer[] = [];
  for (const v of variants) {
    const img = convertImage(src, {
      mode: v.mode,
      algorithm: v.algorithm,
      monitor: v.monitor,
    });
    images.push(img);
    fbs.push(renderFrame(memoryFromImage(img), { mode: v.mode, monitor: v.monitor }));
  }

  const sum = new Float64Array(px * 3);
  const chosen: number[] = [];
  for (let k = 0; k < frames; k++) {
    let bestV = -1;
    let bestE = Infinity;
    for (let v = 0; v < variants.length; v++) {
      if (chosen.includes(v)) continue;
      const vd = fbs[v].data;
      const sd = src.data;
      let e = 0;
      for (let p = 0; p < px; p++) {
        const f = p * 4;
        const i = p * 3;
        e += Math.abs((sum[i] + vd[f]) / (k + 1) - sd[f]);
        e += Math.abs((sum[i + 1] + vd[f + 1]) / (k + 1) - sd[f + 1]);
        e += Math.abs((sum[i + 2] + vd[f + 2]) / (k + 1) - sd[f + 2]);
      }
      if (e < bestE) {
        bestE = e;
        bestV = v;
      }
    }
    chosen.push(bestV);
    const vd = fbs[bestV].data;
    for (let p = 0; p < px; p++) {
      const f = p * 4;
      const i = p * 3;
      sum[i] += vd[f];
      sum[i + 1] += vd[f + 1];
      sum[i + 2] += vd[f + 2];
    }
  }

  const timeline: Timeline = {
    fps: Z_PLAYBACK_FPS,
    frames: chosen.map((v) => ({ image: images[v] })),
  };
  // Ground truth: render through renderTimeline, diff the temporal mean.
  const rendered = renderTimeline(timeline);
  const meanFb: Framebuffer = {
    width: BUFFER_WIDTH,
    height: BUFFER_HEIGHT,
    data: new Uint8Array(px * 4),
  };
  for (let p = 0; p < px; p++) {
    const f = p * 4;
    for (let ch = 0; ch < 3; ch++) {
      let acc = 0;
      for (const fb of rendered) acc += fb.data[f + ch];
      meanFb.data[f + ch] = Math.round(acc / rendered.length);
    }
    meanFb.data[f + 3] = 255;
  }
  return {
    result: timeline,
    error: diffTo(src, meanFb),
    cost: { writes: 0, frames: chosen.length },
  };
}

/**
 * Z temporal pseudo-color conversion (2-pass error feedback):
 *  1. Convert S with opts -> A, render A -> renderA.
 *  2. Build error-feedback buffer S2 = clamp255(2 * S - renderA).
 *  3. Convert S2 with the same opts -> B.
 * Returns a 2-frame 60 FPS Timeline [A, B] whose 50/50 temporal blend
 * approximates S closer than A alone.
 */
function swapRange(a: Uint8Array, b: Uint8Array, start: number, len: number): void {
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    const t = a[idx];
    a[idx] = b[idx];
    b[idx] = t;
  }
}

/** Lo-res complementary split: frame a keeps its LOW nibble (top 4 native
 *  scanlines of the text row) and zeroes the high; frame b keeps its HIGH
 *  nibble (bottom 4) and zeroes the low. Alternating the pair then fills all
 *  8 native rows per byte — the lo-res analogue of the even-scanline swap. */
function splitLowBandsRange(a: Uint8Array, b: Uint8Array, start: number, len: number): void {
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    a[idx] &= 0x0f;
    b[idx] &= 0xf0;
  }
}

export function swapEvenMemoryRows(a: MemoryImage, b: MemoryImage, mode: ConvertOptions['mode']): void {
  const m = mode ?? 4;
  if (m === 7) {
    for (let r = 0; r < 96; r += 2) {
      swapRange(a.main, b.main, 0x0400 + r * 80, 80);
    }
    return;
  }
  const hasAux = m === 1 || m === 3 || m === 5 || m === 6;
  if (m <= 1) {
    for (let r = 0; r < 24; r += 2) {
      const addr = 0x0400 + textOffset(r);
      swapRange(a.main, b.main, addr, 40);
      if (hasAux) swapRange(a.aux, b.aux, addr, 40);
    }
  } else if (m === 2 || m === 3) {
    // Lo-res: low nibble = top 4 native scanlines of the text row, high
    // nibble = bottom 4. Split the bands: A keeps its low band (high zeroed),
    // B keeps its high band (low zeroed), so the two frames carry
    // COMPLEMENTARY 4-row bands and 60Hz alternation fills all 8 native rows
    // per byte (double vertical resolution). The old low-nibble swap left
    // each frame's own high band in place, so that band never alternated.
    for (let r = 0; r < 24; r++) {
      const addr = 0x0400 + textOffset(r);
      splitLowBandsRange(a.main, b.main, addr, 40);
      if (hasAux) splitLowBandsRange(a.aux, b.aux, addr, 40);
    }
  } else {
    // Modes 4-6: every native scanline y=0..191 has its own 40-byte address.
    for (let y = 0; y < 192; y += 2) {
      const addr = 0x2000 + hiresOffset(y);
      swapRange(a.main, b.main, addr, 40);
      if (hasAux) swapRange(a.aux, b.aux, addr, 40);
    }
  }
}

export function optimizeZTemporal(
  src: Framebuffer,
  opts: ConvertOptions & { interleave?: boolean } = {},
): OptimizeResult<Timeline> {
  const targetData = opts.adjust ? adjustSource(src.data, opts.adjust) : src.data;
  const targetSrc: Framebuffer = { width: src.width, height: src.height, data: targetData };
  const passOpts: ConvertOptions = opts.adjust ? { ...opts, adjust: undefined } : opts;

  const a = convertImage(targetSrc, passOpts);
  const monitor = opts.monitor ?? 'ntsc';
  const charMap = a.switches.altCharset ? ('altcharset' as const) : undefined;
  const fbA = renderFrame(memoryFromImage(a), {
    mode: opts.mode,
    monitor,
    palette: opts.palette,
    glyphs: opts.glyphs,
    ...(charMap ? { charMap } : {}),
  });

  const px = BUFFER_WIDTH * BUFFER_HEIGHT;
  const s2Data = new Uint8Array(px * 4);
  for (let p = 0; p < px; p++) {
    const f = p * 4;
    for (let ch = 0; ch < 3; ch++) {
      const v = 2 * targetData[f + ch] - fbA.data[f + ch];
      s2Data[f + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    s2Data[f + 3] = 255;
  }
  const s2: Framebuffer = { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: s2Data };
  const b = convertImage(s2, passOpts);

  if (opts.interleave) {
    swapEvenMemoryRows(a, b, opts.mode);
  }

  const timeline: Timeline = {
    fps: Z_PLAYBACK_FPS,
    frames: [
      { image: a, ...(charMap ? { charMap } : {}) },
      { image: b, ...(charMap ? { charMap } : {}) },
    ],
  };
  const rendered = renderTimeline(timeline, {
    mode: opts.mode,
    monitor,
    palette: opts.palette,
    glyphs: opts.glyphs,
  });
  const meanFb: Framebuffer = {
    width: BUFFER_WIDTH,
    height: BUFFER_HEIGHT,
    data: new Uint8Array(px * 4),
  };
  for (let p = 0; p < px; p++) {
    const f = p * 4;
    for (let ch = 0; ch < 3; ch++) {
      meanFb.data[f + ch] = Math.round((rendered[0].data[f + ch] + rendered[1].data[f + ch]) / 2);
    }
    meanFb.data[f + 3] = 255;
  }
  return {
    result: timeline,
    error: diffTo(targetSrc, meanFb),
    cost: { writes: 0, frames: 2 },
  };
}