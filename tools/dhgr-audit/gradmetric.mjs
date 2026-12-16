#!/usr/bin/env node
// Fast m5/m6 metric harness for the DHGR striping work: mean OKLab dE plus
// the column-luma RESIDUAL amplitude (render minus source, both sigma-4
// blurred over interior rows), which isolates striping from the source's own
// gradient. GM_ALL=1 runs every manifest pattern; otherwise the gradient and
// solid subset. GM_MODES / GM_ALGOS override the mode and algorithm lists.
import { register } from 'tsx/esm/api';
register();
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { srgbToOklab, oklabDist2 } = await import('../../src/core/color.ts');

const W = 560, H = 384;
const MODES = (process.env.GM_MODES ?? '5').split(',').map(Number);
const ALGOS = (process.env.GM_ALGOS ?? 'nearest,floydsteinberg').split(',');

const gradPatterns = [
  'grad-horizontal-gray', 'grad-vertical-gray', 'grad-diagonal-gray',
  'grad-radial', 'grad-red-to-blue', 'grad-green-to-magenta', 'grad-hue-wheel',
];
const solids = ['solid-black', 'solid-white', 'solid-red', 'solid-blue', 'solid-green'];

function readPng(name) {
  const png = PNG.sync.read(readFileSync(new URL(`../test-patterns/${name}.png`, import.meta.url)));
  return { width: png.width, height: png.height, data: png.data };
}
function synth(name) {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    let r = 255, g = 0, b = 0;
    if (name === 'hgrad-redblue') { const t = x / (W - 1); b = Math.round(t * 255); }
    else if (name === 'hgrad-gray') { const v = Math.round((x / (W - 1)) * 255); r = g = b = v; }
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
  }
  return { width: W, height: H, data };
}

const srcLab = new Float64Array(W * H * 3);
const rendLab = new Float64Array(W * H * 3);
const rad = 12, sig = 4;
const kern = []; let ks = 0;
for (let i = -rad; i <= rad; i++) { const v = Math.exp(-(i * i) / (2 * sig * sig)); kern.push(v); ks += v; }

function metrics(src, fb) {
  let sum = 0, max = 0;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    srgbToOklab(src.data[o], src.data[o + 1], src.data[o + 2], srcLab, i * 3);
    srgbToOklab(fb.data[o], fb.data[o + 1], fb.data[o + 2], rendLab, i * 3);
    const de = Math.sqrt(oklabDist2(srcLab, i * 3, rendLab, i * 3));
    sum += de; if (de > max) max = de;
  }
  const y0 = 96, y1 = 288;
  const lum = (buf, x, y) => {
    const o = (y * W + x) * 4;
    return 0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2];
  };
  const colR = new Float64Array(W);
  const colS = new Float64Array(W);
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < W; x++) {
      let ar = 0, as = 0;
      for (let d = -rad; d <= rad; d++) {
        const xx = Math.min(W - 1, Math.max(0, x + d));
        const w = kern[d + rad] / ks;
        ar += lum(fb.data, xx, y) * w;
        as += lum(src.data, xx, y) * w;
      }
      colR[x] += ar; colS[x] += as;
    }
  }
  const n = y1 - y0;
  const res = new Float64Array(W);
  for (let x = 0; x < W; x++) res[x] = (colR[x] - colS[x]) / n;
  const ampOf = (arr) => {
    let mn = Infinity, mx = -Infinity;
    for (let x = 60; x < W - 60; x++) { if (arr[x] < mn) mn = arr[x]; if (arr[x] > mx) mx = arr[x]; }
    return mx - mn;
  };
  let per = 0, perAmp = 0;
  if (process.env.GM_PROF) {
    const pts = [];
    for (let x = 60; x < W - 60; x += 10) pts.push(`${x}:${res[x].toFixed(0)}`);
    console.log(`  residual(x) luma: ${pts.join(' ')}`);
    let argMin = 60, argMax = 60;
    for (let x = 60; x < W - 60; x++) {
      if (res[x] < res[argMin]) argMin = x;
      if (res[x] > res[argMax]) argMax = x;
    }
    // Amplitude restricted to the ramp's representable middle (source luma
    // 40..200): separates true striping from dynamic-range clipping.
    let mnM = Infinity, mxM = -Infinity;
    for (let x = 60; x < W - 60; x++) {
      const sl = colS[x] / n;
      if (sl < 40 || sl > 200) continue;
      if (res[x] < mnM) mnM = res[x];
      if (res[x] > mxM) mxM = res[x];
    }
    const midAmp = mxM === -Infinity ? 0 : mxM - mnM;
    let mnA = Infinity, mxA = -Infinity;
    for (let x = 60; x < W - 60; x++) { if (res[x] < mnA) mnA = res[x]; if (res[x] > mxA) mxA = res[x]; }
    console.log(`  resAmp=${(mxA - mnA).toFixed(1)} (min@x${argMin}=${res[argMin].toFixed(0)} max@x${argMax}=${res[argMax].toFixed(0)}) midRampAmp=${midAmp.toFixed(1)} srcLuma@ends=${(colS[60] / n).toFixed(0)}/${(colS[W - 61] / n).toFixed(0)}`);
  }
  for (const P of [4, 7, 8, 14, 28, 56]) {
    const s = new Float64Array(P), c = new Float64Array(P);
    for (let x = 60; x < W - 60; x++) { const f = x % P; s[f] += res[x]; c[f]++; }
    let a = -Infinity, b = Infinity;
    for (let f = 0; f < P; f++) { const m = s[f] / c[f]; if (m > a) a = m; if (m < b) b = m; }
    if (a - b > perAmp) { perAmp = a - b; per = P; }
  }
  return { mean: sum / (W * H), max, amp: ampOf(res), per, perAmp };
}

const manifest = JSON.parse(readFileSync(new URL('../test-patterns/manifest.json', import.meta.url), 'utf8'));
const cases = [];
if (process.env.GM_ALL) {
  for (const p of manifest.patterns) cases.push([p.id, readPng(p.file.replace(/\.png$/, ''))]);
} else {
  for (const p of gradPatterns) cases.push([p, readPng(p)]);
  for (const p of ['hgrad-redblue', 'hgrad-gray']) cases.push([p, synth(p)]);
  for (const p of solids) cases.push([p, readPng(p)]);
}

console.log(`modes: ${MODES.join(',')}  algos: ${ALGOS.join(',')}`);
for (const [name, src] of cases) {
  for (const mode of MODES) {
    const row = [];
    for (const algo of ALGOS) {
      const mem = convertImage(src, { mode, algorithm: algo });
      const fb = renderFrame(memoryFromImage(mem), { mode });
      const m = metrics(src, fb);
      row.push(`${algo}: mean=${m.mean.toFixed(4)} max=${m.max.toFixed(3)} resAmp=${m.amp.toFixed(1)} P${m.per}:${m.perAmp.toFixed(1)}`);
    }
    console.log(`${name} m${mode}  ${row.join('  |  ')}`);
  }
}
