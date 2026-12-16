/**
 * Perceptual color metrics for the converter.
 *
 * Space: OKLab (Ottosson 2020), the working space used for perceptual
 * dithering and delta-E work across the industry. Distance is plain
 * Euclidean in OKLab (squared, for argmin hot paths); OKLab is designed so
 * that Euclidean distance tracks perceptual difference, including for the
 * saturated artifact-palette colors (pure red/green/blue families) where
 * sRGB channel-max error and Rec.709 luma misrank candidates.
 *
 * Chosen over CIEDE2000 because:
 *  - cost per candidate evaluation is ~3 mults + 2 adds (squared distance in
 *    a cached 3-vector) vs CIEDE2000's trig/power hue-rotation term, and the
 *    converter evaluates candidates at ~24M points per frame;
 *  - CIEDE2000's uniformity advantage over OKLab is negligible inside the
 *    Apple II gamut (its gains are in near-neutral and hue-dense regions at
 *    small differences);
 *  - OKLab converts from sRGB with one 3x3 matrix + three cube roots, so the
 *    whole sRGB -> linear -> XYZ(D65) -> OKLab chain is exact and cheap.
 *
 * Conversion path: sRGB (gamma-encoded 0-255) -> linear light (IEC
 * 61966-2-1 inverse companding) -> LMS (D65 matrix) -> cube root -> OKLab.
 * Callers convert each SOURCE pixel once and CACHE each palette entry once
 * per convert call; never per unit.
 */

/** Inverse sRGB companding, direct formula. Fallback for channels outside
 *  0..255 (source means, invLin output) — the LUT below covers every byte. */
function srgbComputeLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/**
 * Inverse sRGB companding for one 0-255 channel as a 256-entry LUT, built
 * with the same double arithmetic as the direct formula, so entries are
 * bit-identical to srgbComputeLinear(i) for every byte i.
 */
const SRGB_LINEAR_LUT: Float64Array = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) t[i] = srgbComputeLinear(i);
  return t;
})();

function srgbChannelToLinear(c: number): number {
  const v: number | undefined = SRGB_LINEAR_LUT[c];
  return v !== undefined ? v : srgbComputeLinear(c);
}

/**
 * sRGB (0-255 gamma-encoded) -> OKLab, written into `out` at `off`.
 * Returns the sum L+L+a+b as a convenience-free void for hot paths.
 */
export function srgbToOklab(r: number, g: number, b: number, out: Float64Array, off: number): void {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  // linear sRGB (D65) -> LMS
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  // LMS (cube-rooted) -> OKLab
  out[off] = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  out[off + 1] = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  out[off + 2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
}

/** Squared Euclidean distance in OKLab between two 3-vectors (argmin-safe). */
export function oklabDist2(
  a: Float64Array | number[], ao: number,
  b: Float64Array | number[], bo: number,
): number {
  const dl = a[ao] - b[bo];
  const da = a[ao + 1] - b[bo + 1];
  const db = a[ao + 2] - b[bo + 2];
  return dl * dl + da * da + db * db;
}

/** OKLab of pure black / pure white, cached module constants. */
export const OKLAB_BLACK: readonly [number, number, number] = (() => {
  const o = new Float64Array(3);
  srgbToOklab(0, 0, 0, o, 0);
  return [o[0], o[1], o[2]];
})();
export const OKLAB_WHITE: readonly [number, number, number] = (() => {
  const o = new Float64Array(3);
  srgbToOklab(255, 255, 255, o, 0);
  return [o[0], o[1], o[2]];
})();

/** Pre-conversion source adjustment (OutlawEditor ColorAdjust port; see
 *  docs/OUTLAW_NOTES.md §4). Each value is a double in [-1, 1]; `hue` is a
 *  fraction of a full turn. Stages apply in Outlaw's order — brightness,
 *  contrast, saturation, hue — each clamped to [0, 1] before the next.
 *  Only saturation is luminance-preserving; brightness and contrast shift
 *  luma directly. */
export interface SourceAdjust {
  /** Additive light, per channel: c' = c + b. */
  brightness?: number;
  /** Pivot at mid-gray: c' = (c - 0.5) * (1 + k) + 0.5. */
  contrast?: number;
  /** Mix toward Rec.709 luma: c' = L + (c - L) * (1 + s). */
  saturation?: number;
  /** HSL hue rotation, fraction of a turn. */
  hue?: number;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Rec.709 luma of 0..1-normalized channels. */
function luma709(r: number, g: number, b: number): number {
  return 0.212671 * r + 0.715260 * g + 0.072269 * b;
}

/** RGB (0..1) -> HSL hue fraction (0..1), saturation, lightness. */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

/** HSL (h fraction, s, l) -> RGB 0..1. */
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const chan = (tIn: number): number => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [chan(h + 1 / 3), chan(h), chan(h - 1 / 3)];
}

/**
 * Apply Outlaw's ColorAdjust pre-pass to an RGBA Uint8Array. Returns a new
 * buffer; alpha is copied untouched. Stage order and formulas per
 * docs/OUTLAW_NOTES.md §4 (JavaFX ColorAdjust shader semantics).
 */
export function adjustSource(pixels: Uint8Array, adj: SourceAdjust): Uint8Array {
  const b = adj.brightness ?? 0;
  const k = adj.contrast ?? 0;
  const s = adj.saturation ?? 0;
  const h = adj.hue ?? 0;
  const out = new Uint8Array(pixels.length);
  if (b === 0 && k === 0 && s === 0 && h === 0) {
    out.set(pixels);
    return out;
  }
  for (let i = 0; i < pixels.length; i += 4) {
    let r = pixels[i] / 255;
    let g = pixels[i + 1] / 255;
    let bl = pixels[i + 2] / 255;
    // 1. brightness (additive, clamped)
    r = clamp01(r + b);
    g = clamp01(g + b);
    bl = clamp01(bl + b);
    // 2. contrast (pivot at mid-gray)
    r = clamp01((r - 0.5) * (1 + k) + 0.5);
    g = clamp01((g - 0.5) * (1 + k) + 0.5);
    bl = clamp01((bl - 0.5) * (1 + k) + 0.5);
    // 3. saturation (luma-referenced mix, Rec.709 luma)
    const L = luma709(r, g, bl);
    r = clamp01(L + (r - L) * (1 + s));
    g = clamp01(L + (g - L) * (1 + s));
    bl = clamp01(L + (bl - L) * (1 + s));
    // 4. hue (HSL rotation)
    if (h !== 0) {
      const [hh, ss, ll] = rgbToHsl(r, g, bl);
      const hn = (((hh + h) % 1) + 1) % 1;
      [r, g, bl] = hslToRgb(hn, ss, ll);
    }
    out[i] = Math.round(r * 255);
    out[i + 1] = Math.round(g * 255);
    out[i + 2] = Math.round(bl * 255);
    out[i + 3] = pixels[i + 3];
  }
  return out;
}