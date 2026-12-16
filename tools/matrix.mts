/**
 * Current-state conversion matrix: modes 2-7 x algorithms x solid fills.
 * Per combo: OKLab ΔE mean/max vs source, column/row modulation (stripe
 * detector), texture class, dominant rendered colors, and the UI error line
 * (convertErrorOf) vs an independent sRGB diff of the rendered framebuffer.
 * Also A/Bs the user-screenshot combo (mode 5 bayer8 yellow) with and without
 * the constant-region isotropic policy (t28 gate).
 *
 * Run: npx tsx tools/matrix.mts
 */
import { convertImage, convertErrorOf, memoryFromImage, renderFrame } from '../src/core/index.ts';
import { srgbToOklab, oklabDist2 } from '../src/core/color.ts';
import type { ConvertAlgorithm } from '../src/core/index.ts';

const W = 560, H = 384, N = W * H;
const ALGOS: ConvertAlgorithm[] = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'];
const FILLS: Array<[string, number, number, number]> = [
  ['yellow', 255, 255, 0],
  ['orange', 255, 165, 0],
  ['green', 0, 255, 0],
  ['blue', 0, 0, 255],
  ['purple', 128, 0, 128],
  ['gray', 128, 128, 128],
  ['white', 255, 255, 255],
  ['black', 0, 0, 0],
];
const MODES = [2, 3, 4, 5, 6, 7] as const;

const srcLab = new Float64Array(3);
const pxLab = new Float64Array(3);

function solid(r: number, g: number, b: number) {
  const data = new Uint8Array(N * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  }
  return { width: W, height: H, data };
}

function metrics(fb: Uint8Array) {
  // OKLab dE vs source handled by caller; here: color census, column/row luma means.
  const census = new Map<number, number>();
  const colL = new Float64Array(W);
  const rowL = new Float64Array(H);
  let sumR = 0, sumG = 0, sumB = 0;
  for (let y = 0; y < H; y++) {
    let rowSum = 0;
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const r = fb[o], g = fb[o + 1], b = fb[o + 2];
      sumR += r; sumG += g; sumB += b;
      const l = (r * 77 + g * 150 + b * 29) >> 8;
      colL[x] += l; rowL[y] += l;
      rowSum += l;
      const key = (r << 16) | (g << 8) | b;
      census.set(key, (census.get(key) ?? 0) + 1);
    }
    for (let x = 0; x < W; x++) colL[x] /= H;
    rowL[y] /= W;
  }
  const mean = (a: Float64Array, n: number): number => {
    let s = 0; for (let i = 0; i < n; i++) s += a[i];
    return s / n;
  };
  const std = (a: Float64Array, n: number, m: number): number => {
    let s = 0; for (let i = 0; i < n; i++) s += (a[i] - m) * (a[i] - m);
    return Math.sqrt(s / n);
  };
  const colMean = mean(colL, W), rowMean = mean(rowL, H);
  const top = [...census.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2)
    .map(([k, v]) => `${((k >> 16) & 255)},${((k >> 8) & 255)},${k & 255}:${(100 * v / N).toFixed(1)}%`);
  return {
    meanRgb: [sumR / N, sumG / N, sumB / N] as [number, number, number],
    colStd: std(colL, W, colMean),
    rowStd: std(rowL, H, rowMean),
    colors: census.size,
    top,
  };
}

const results: string[] = [];
const mismatch: string[] = [];

for (const mode of MODES) {
  for (const algo of ALGOS) {
    for (const [name, r, g, b] of FILLS) {
      const src = solid(r, g, b);
      srgbToOklab(r, g, b, srcLab, 0);
      const img = convertImage(src, { mode, algorithm: algo });
      const fb = renderFrame(memoryFromImage(img), { mode });
      let sumDE = 0, maxDE = 0;
      for (let p = 0; p < N; p++) {
        const o = p * 4;
        srgbToOklab(fb.data[o], fb.data[o + 1], fb.data[o + 2], pxLab, 0);
        const d = Math.sqrt(oklabDist2(pxLab, 0, srcLab, 0));
        sumDE += d; if (d > maxDE) maxDE = d;
      }
      const meanDE = sumDE / N;
      const m = metrics(fb.data);
      srgbToOklab(m.meanRgb[0], m.meanRgb[1], m.meanRgb[2], pxLab, 0);
      const hueOff = Math.sqrt(oklabDist2(pxLab, 0, srcLab, 0));
      // independent sRGB diff of the rendered field (UI error line units)
      let ssum = 0, smax = 0;
      for (let i = 0; i < fb.data.length; i += 4) {
        for (let ch = 0; ch < 3; ch++) {
          const d = Math.abs(src.data[i + ch] - fb.data[i + ch]);
          ssum += d; if (d > smax) smax = d;
        }
      }
      const measMean = ssum / (N * 3), measMax = smax;
      const ui = convertErrorOf(src, img, { mode });
      if (Math.abs(ui.mean - measMean) > 0.01 || Math.abs(ui.max - measMax) > 0.01) {
        mismatch.push(`mode ${mode} ${algo} ${name}: ui ${ui.mean.toFixed(3)}/${ui.max} vs meas ${measMean.toFixed(3)}/${measMax}`);
      }
      const cls = meanDE < 0.02 ? 'exact'
        : hueOff > 0.25 ? 'wrong-hue'
        : m.colStd > 30 ? 'striped'
        : m.colStd > 6 || m.rowStd > 6 ? 'banded'
        : 'flat-texture';
      results.push(
        `m${mode} ${algo.padEnd(15)} ${name.padEnd(7)} dE ${meanDE.toFixed(3)}/${maxDE.toFixed(3)}` +
        ` hueOff ${hueOff.toFixed(3)} colStd ${m.colStd.toFixed(1)} rowStd ${m.rowStd.toFixed(1)}` +
        ` colors ${String(m.colors).padStart(4)} class ${cls.padEnd(12)} mean ${m.meanRgb.map((v) => v.toFixed(0)).join(',')}` +
        ` top ${m.top.join(' ')} errUI ${ui.mean.toFixed(2)}`,
      );
    }
  }
}

// Screenshot combo A/B: mode 5 bayer8 yellow, constant-region policy on/off.
for (const policy of [true, false]) {
  const src = solid(255, 255, 0);
  srgbToOklab(255, 255, 0, srcLab, 0);
  const img = convertImage(src, { mode: 5, algorithm: 'bayer8', constantRegionPolicy: policy });
  const fb = renderFrame(memoryFromImage(img), { mode: 5 });
  let sumDE = 0, maxDE = 0;
  for (let p = 0; p < N; p++) {
    const o = p * 4;
    srgbToOklab(fb.data[o], fb.data[o + 1], fb.data[o + 2], pxLab, 0);
    const d = Math.sqrt(oklabDist2(pxLab, 0, srcLab, 0));
    sumDE += d; if (d > maxDE) maxDE = d;
  }
  const m = metrics(fb.data);
  const ui = convertErrorOf(src, img, { mode: 5 });
  results.push(
    `m5 bayer8 yellow policy=${policy ? 'ON ' : 'OFF'} dE ${(sumDE / N).toFixed(3)}/${maxDE.toFixed(3)}` +
    ` colStd ${m.colStd.toFixed(1)} rowStd ${m.rowStd.toFixed(1)} mean ${m.meanRgb.map((v) => v.toFixed(0)).join(',')}` +
    ` top ${m.top.join(' ')} errUI ${ui.mean.toFixed(2)}`,
  );
}

console.log(results.join('\n'));
console.log('\n# error-line mismatches (UI vs independent render diff):');
console.log(mismatch.length ? mismatch.join('\n') : '# none');
