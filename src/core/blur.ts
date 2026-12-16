/**
 * Blur-rendered chip distance: the perceptual acceptance metric for constant
 * color chips in the artifact-color modes (m5/m6).
 *
 * The eye integrates light in linear space over a small neighborhood, so a
 * render is judged by what the bits "turn into" after that integration, not
 * by individual pixels. The metric:
 *   1. collapses the 560x384 framebuffer to the 560x192 logical grid by
 *      averaging double-height row pairs in LINEAR light;
 *   2. applies a separable Gaussian blur (sigma = BLUR_SIGMA, radius
 *      3*sigma) in linear light;
 *   3. converts the blurred linear light to sRGB and takes the OKLab deltaE
 *      against the source chip (a constant chip collapses and blurs to
 *      itself, so the reference is the chip's own OKLab), averaged over a
 *      3x3 interior sample grid.
 *
 * The kernel support (24 px) is deliberately smaller than the 28 px fetch
 * period: a banded rainbow field keeps its per-phase columns after the blur,
 * so it stays far from the chip's mean, while 1-4 px phase-mixing tiles
 * (checkers, ordered dithers, serpentine shifts) collapse to their linear
 * mean and score near zero. That is the whole point: the metric rejects
 * banded renders by measurement instead of by heuristic.
 */

import { srgbToOklab } from './color.ts';

export const BLUR_SIGMA = 4;
export const BLUR_RADIUS = 3 * BLUR_SIGMA;

const LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  LIN[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

const invLin = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

const KERNEL = (() => {
  const k = new Float64Array(2 * BLUR_RADIUS + 1);
  let sum = 0;
  for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
    const w = Math.exp(-(d * d) / (2 * BLUR_SIGMA * BLUR_SIGMA));
    k[d + BLUR_RADIUS] = w;
    sum += w;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
})();

export interface BlurTarget {
  width: number;
  height: number;
  data: Uint8Array;
}

const lab = new Float64Array(3);
const labChip = new Float64Array(3);

/**
 * Separable blur over a linear-light logical grid, then mean OKLab deltaE
 * against the chip over a 3x3 interior sample grid. `wrap` treats the grid
 * as a periodic tile (blur indices wrap); false clamps at the edges.
 */
function blurLinearDistance(
  logical: Float64Array,
  w: number,
  lh: number,
  chip: readonly [number, number, number],
  wrap: boolean,
): number {
  const tmp = new Float64Array(w * lh * 3);
  const wrapIdx = (x: number, n: number): number => {
    if (!wrap || n < 2 * BLUR_RADIUS + 1) return x < 0 ? 0 : x >= n ? n - 1 : x;
    return ((x % n) + n) % n;
  };
  for (let y = 0; y < lh; y++) {
    const base = y * w * 3;
    for (let c = 0; c < 3; c++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
          acc += logical[base + wrapIdx(x + d, w) * 3 + c] * KERNEL[d + BLUR_RADIUS];
        }
        tmp[base + x * 3 + c] = acc;
      }
    }
  }
  srgbToOklab(chip[0], chip[1], chip[2], labChip, 0);
  let total = 0;
  for (const fy of [0.245, 0.502, 0.759]) {
    for (const fx of [0.245, 0.502, 0.759]) {
      const sy = Math.floor(lh * fy);
      const sx = Math.floor(w * fx);
      let r = 0;
      let g = 0;
      let b = 0;
      let sum = 0;
      for (let yy = sy - BLUR_RADIUS; yy <= sy + BLUR_RADIUS; yy++) {
        const wy = wrapIdx(yy, lh);
        const k = KERNEL[yy - sy + BLUR_RADIUS];
        sum += k;
        const base = wy * w * 3;
        let accR = 0;
        let accG = 0;
        let accB = 0;
        for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
          const xx = wrapIdx(sx + d, w);
          accR += tmp[base + xx * 3] * KERNEL[d + BLUR_RADIUS];
          accG += tmp[base + xx * 3 + 1] * KERNEL[d + BLUR_RADIUS];
          accB += tmp[base + xx * 3 + 2] * KERNEL[d + BLUR_RADIUS];
        }
        r += accR * k;
        g += accG * k;
        b += accB * k;
      }
      const rr = Math.round(Math.min(1, Math.max(0, invLin(r / sum))) * 255);
      const gg = Math.round(Math.min(1, Math.max(0, invLin(g / sum))) * 255);
      const bb = Math.round(Math.min(1, Math.max(0, invLin(b / sum))) * 255);
      srgbToOklab(rr, gg, bb, lab, 0);
      const dl = lab[0] - labChip[0];
      const da = lab[1] - labChip[1];
      const db = lab[2] - labChip[2];
      total += Math.sqrt(dl * dl + da * da + db * db);
    }
  }
  return total / 9;
}

/**
 * OKLab deltaE between the blur-integrated render and the source chip.
 * `data` is RGBA 8-bit; `chip` is the source color as sRGB bytes.
 */
export function blurRenderedDistance(target: BlurTarget, chip: readonly [number, number, number]): number {
  const { width: w, height: h, data } = target;
  const lh = h >> 1;
  const logical = new Float64Array(w * lh * 3);
  for (let y = 0; y < lh; y++) {
    const rowA = 2 * y * w * 4;
    const rowB = (2 * y + 1) * w * 4;
    const out = y * w * 3;
    for (let x = 0; x < w; x++) {
      const a = rowA + x * 4;
      const b = rowB + x * 4;
      logical[out + x * 3] = (LIN[data[a]] + LIN[data[b]]) / 2;
      logical[out + x * 3 + 1] = (LIN[data[a + 1]] + LIN[data[b + 1]]) / 2;
      logical[out + x * 3 + 2] = (LIN[data[a + 2]] + LIN[data[b + 2]]) / 2;
    }
  }
  return blurLinearDistance(logical, w, lh, chip, false);
}

/**
 * Blur chip distance for one block's rendered rows (ARGB packed, width x
 * height with even height). The block pattern is assumed to tile, so blur
 * indices wrap: the score is the blur match of the infinite tiling, which
 * is what a constant chip fills the screen with. Used by the converter's
 * constant-chip bit selection.
 */
export function blurTiledDistance(
  rows: Int32Array,
  width: number,
  height: number,
  chip: readonly [number, number, number],
): number {
  const lh = height >> 1;
  const logical = new Float64Array(width * lh * 3);
  for (let y = 0; y < lh; y++) {
    const a = 2 * y * width;
    const b = (2 * y + 1) * width;
    const out = y * width * 3;
    for (let x = 0; x < width; x++) {
      const ra = rows[a + x];
      const rb = rows[b + x];
      logical[out + x * 3] = (LIN[ra >> 16 & 255] + LIN[rb >> 16 & 255]) / 2;
      logical[out + x * 3 + 1] = (LIN[ra >> 8 & 255] + LIN[rb >> 8 & 255]) / 2;
      logical[out + x * 3 + 2] = (LIN[ra & 255] + LIN[rb & 255]) / 2;
    }
  }
  return blurLinearDistance(logical, width, lh, chip, true);
}

/**
 * Blur chip distance for an image that is already single-height logical
 * (no double-height collapse), e.g. an HGR-resolution reference render.
 */
export function blurFlatDistance(target: BlurTarget, chip: readonly [number, number, number]): number {
  const { width: w, height: h, data } = target;
  const logical = new Float64Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    const out = y * w * 3;
    for (let x = 0; x < w; x++) {
      const a = row + x * 4;
      logical[out + x * 3] = LIN[data[a]];
      logical[out + x * 3 + 1] = LIN[data[a + 1]];
      logical[out + x * 3 + 2] = LIN[data[a + 2]];
    }
  }
  return blurLinearDistance(logical, w, h, chip, false);
}