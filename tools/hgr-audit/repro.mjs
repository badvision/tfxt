#!/usr/bin/env node
// HGR (mode 4) reproduction: solid gray, primaries, gradient across algorithms.
import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage, convertErrorOf } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { srgbToOklab } = await import('../../src/core/color.ts');
const { blurFlatDistance } = await import('../../src/core/blur.ts');
const { rowAddressFor } = await import('../../src/core/colors.ts');

const BW = 560, BH = 384;
const lab = new Float64Array(3);
const L = (r, g, b) => { srgbToOklab(r, g, b, lab, 0); return [lab[0], lab[1], lab[2]]; };
const dl = (a, b) => Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]);

function solidSrc(r, g, b) {
  const data = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = r; data[i+1] = g; data[i+2] = b; data[i+3] = 255; }
  return { width: BW, height: BH, data };
}
function gradientSrc() {
  const data = new Uint8Array(BW * BH * 4);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const v = Math.round(255 * x / (BW - 1));
    const f = (y * BW + x) * 4;
    data[f] = v; data[f+1] = v; data[f+2] = v; data[f+3] = 255;
  }
  return { width: BW, height: BH, data };
}

function perPixelMean(src, fb) {
  let sum = 0, max = 0;
  for (let i = 0; i < BW * BH; i++) {
    const f = i * 4;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(src.data[f+c] - fb.data[f+c]);
      sum += d; if (d > max) max = d;
    }
  }
  return { mean: sum / (BW * BH * 3), max };
}

// blurred OKLab error vs source, interior grid
function blurErr(src, fb, chip) {
  return blurFlatDistance(fb, chip);
}

function rowStripeReport(fb, dataRow, label) {
  // report per-x mean |rendered - expected| for row dataRow, grouped mod 14 (byte pattern)
  const y = dataRow * 2;
  const buckets = new Array(28).fill(0); // 28 buffer px per byte... 2 buffer px per mode px, 7 px per byte -> 14 buffer px per byte
  for (let x = 0; x < BW; x++) {
    const f = (y * BW + x) * 4;
    // luminance
    const lum = 0.299*fb.data[f] + 0.587*fb.data[f+1] + 0.114*fb.data[f+2];
    buckets[x % 14] += lum;
  }
  return buckets.map(v => Math.round(v / BH));
}

const algos = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'];

for (const [name, src, chip] of [
  ['gray128', solidSrc(128,128,128), [128,128,128]],
  ['red', solidSrc(255,0,0), [255,0,0]],
  ['green', solidSrc(0,255,0), [0,255,0]],
  ['blue', solidSrc(0,0,255), [0,0,255]],
  ['white', solidSrc(255,255,255), [255,255,255]],
  ['black', solidSrc(0,0,0), [0,0,0]],
  ['gradient', gradientSrc(), null],
]) {
  console.log(`\n### ${name}`);
  for (const algo of algos) {
    const mem = convertImage(src, { mode: 4, algorithm: algo });
    const fb = renderFrame(memoryFromImage(mem), { mode: 4 });
    const err = convertErrorOf(src, mem, { mode: 4 });
    const pp = perPixelMean(src, fb);
    const blur = chip ? blurErr(src, fb, chip) : NaN;
    console.log(`  ${algo.padEnd(16)} convMean=${err.mean.toFixed(2)} convMax=${err.max} pxMean=${pp.mean.toFixed(2)} pxMax=${pp.max} blurOKLab=${isNaN(blur)?'n/a':blur.toFixed(2)}`);
    if (name === 'gray128' && algo === 'atkinson') {
      console.log('  stripe report (row 0 lum by x%14):', rowStripeReport(fb, 0).join(' '));
      // dump a small region of rendered row to png? print bytes of data row 0
      const ra = rowAddressFor(memoryFromImage(mem), 4, 0);
      console.log('  first 16 bytes row0:', [...memoryFromImage(mem).main.slice(ra, ra+16)].map(b=>b.toString(16).padStart(2,'0')).join(' '));
    }
  }
}