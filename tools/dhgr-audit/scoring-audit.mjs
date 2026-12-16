#!/usr/bin/env node
// Scoring audit: renderer color model table + solid/dither behavior.
import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { loadPaletteSource } = await import('../../src/core/data-loader.ts');
const { srgbToOklab } = await import('../../src/core/color.ts');
const { rowAddressFor } = await import('../../src/core/colors.ts');

const BW = 560, BH = 384;
const pal = loadPaletteSource();
const lab = (r, g, b, out) => { srgbToOklab(r, g, b, out, 0); return out; };

function solidSrc(r, g, b) {
  const data = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = r; data[i+1] = g; data[i+2] = b; data[i+3] = 255; }
  return { width: BW, height: BH, data };
}

// ---- Step 1a: probe renderer's solid renders by tiling memory ----
console.log('=== Step 1: renderer solid renders (tile byte p in aux+main, row 0) ===');
{
  const mem = convertImage(solidSrc(0, 0, 0), { mode: 5 });
  const ra = rowAddressFor(mem, 5, 0);
  const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
  // For each distinct phase-0 palette color family, find a byte that tiles solid
  // Probe all 128 bytes: tile into row0 aux+main, render, measure row 0.
  const seen = new Map();
  for (let p = 0; p < 128; p++) {
    mem.aux.fill(0, ra, ra + 40); mem.main.fill(0, ra, ra + 40);
    for (let i = 0; i < 40; i++) { mem.aux[ra+i] = p; mem.main[ra+i] = p; }
    const fb2 = renderFrame(memoryFromImage(mem), { mode: 5 });
    // row 0..1 correspond to native row 0; sample col 280
    const o = 280 * 4;
    const r = fb2.data[o], g = fb2.data[o+1], b = fb2.data[o+2];
    const key = `${r},${g},${b}`;
    if (!seen.has(key)) seen.set(key, []);
    seen.get(key).push(p);
  }
  for (const [key, ps] of seen) {
    console.log(`  rgb(${key}) <- bytes ${ps.length > 12 ? ps.slice(0,12).join(',') + `, ...(${ps.length})` : ps.join(',')}`);
  }
}

// ---- Step 2: solid-color nearest test ----
function gaussBlur(data, w, h, sigma) {
  const rad = Math.ceil(sigma * 3);
  const k = []; let s = 0;
  for (let i = -rad; i <= rad; i++) { const v = Math.exp(-(i*i)/(2*sigma*sigma)); k.push(v); s += v; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const out = new Uint8Array(w*h*4);
  const tmp = new Float64Array(w*h*3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    for (let ch = 0; ch < 3; ch++) {
      let acc = 0;
      for (let d = -rad; d <= rad; d++) {
        const xx = Math.min(w-1, Math.max(0, x+d));
        acc += data[(y*w+xx)*4+ch] * k[d+rad];
      }
      tmp[(y*w+x)*3+ch] = acc;
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y*w+x)*4;
    for (let ch = 0; ch < 3; ch++) out[o+ch] = Math.round(tmp[(y*w+x)*3+ch]);
    out[o+3] = 255;
  }
  return out;
}

function blurGate(src, fb, label) {
  const cx = 280, cy = 192;
  const sd = src.data;
  const bl = gaussBlur(fb.data, BW, BH, 4);
  const o = (cy*BW+cx)*4;
  const l1 = lab(sd[o], sd[o+1], sd[o+2], new Float64Array(3));
  const l2 = lab(bl[o], bl[o+1], bl[o+2], new Float64Array(3));
  const d = Math.hypot(l1[0]-l2[0], l1[1]-l2[1], l1[2]-l2[2]);
  let mn=1e9, mx=-1e9;
  for (let x = 100; x < 460; x++) {
    let sum = 0;
    for (let y = 40; y < 344; y++) { const oo=(y*BW+x)*4; sum += 0.299*bl[oo]+0.587*bl[oo+1]+0.114*bl[oo+2]; }
    const m = sum/304; if (m<mn)mn=m; if(m>mx)mx=m;
  }
  let maxdev = 0, near = 0;
  for (let i = 0; i < fb.data.length; i += 4) {
    const dev = Math.max(Math.abs(fb.data[i]-sd[o]), Math.abs(fb.data[i+1]-sd[o+1]), Math.abs(fb.data[i+2]-sd[o+2]));
    if (dev > maxdev) maxdev = dev;
    if (dev <= 48) near++;
  }
  const nearPct = 100*near/(BW*BH);
  const meanRGB = [0,0,0];
  for (let i = 0; i < fb.data.length; i += 4) { meanRGB[0]+=fb.data[i]; meanRGB[1]+=fb.data[i+1]; meanRGB[2]+=fb.data[i+2]; }
  const n = BW*BH;
  console.log(`${label}: blurDE=${d.toFixed(4)} colLumaAmp=${(mx-mn).toFixed(1)} maxDev=${maxdev} nearPct=${nearPct.toFixed(1)} meanRGB=(${Math.round(meanRGB[0]/n)},${Math.round(meanRGB[1]/n)},${Math.round(meanRGB[2]/n)})`);
  return { d, amp: mx-mn, maxdev, nearPct };
}

console.log('\n=== Step 2: solid-color nearest ===');
for (const mode of [5, 6]) {
  for (const [name, r, g, b] of [['black',0,0,0], ['white',255,255,255]]) {
    const src = solidSrc(r, g, b);
    const mem = convertImage(src, { mode, algorithm: 'nearest' });
    const fb = renderFrame(memoryFromImage(mem), { mode });
    blurGate(src, fb, `mode${mode} solid ${name} nearest`);
  }
}
console.log('\n=== Step 2b: solid artifact colors nearest ===');
for (const mode of [5, 6]) {
  for (const [name, r, g, b] of [
    ['orange', 255, 86, 0],
    ['purple', 210, 41, 255],
    ['violet', 177, 0, 93],
    ['blue', 0, 168, 255],
    ['green', 44, 213, 0],
    ['red', 255, 0, 0],
  ]) {
    const src = solidSrc(r, g, b);
    const mem = convertImage(src, { mode, algorithm: 'nearest' });
    const fb = renderFrame(memoryFromImage(mem), { mode });
    blurGate(src, fb, `mode${mode} solid ${name} nearest`);
  }
}

console.log('\n=== Step 3: dither solid red ===');
for (const mode of [5, 6]) {
  for (const algo of ['floydsteinberg', 'atkinson', 'bayer4', 'bayer8']) {
    const src = solidSrc(255, 0, 0);
    const mem = convertImage(src, { mode, algorithm: algo });
    const fb = renderFrame(memoryFromImage(mem), { mode });
    blurGate(src, fb, `mode${mode} solid red ${algo}`);
  }
}
console.log('\n=== Step 3b: dither solid orange (basic color) ===');
for (const mode of [5]) {
  for (const algo of ['floydsteinberg', 'atkinson', 'bayer4', 'bayer8']) {
    const src = solidSrc(255, 86, 0);
    const mem = convertImage(src, { mode, algorithm: algo });
    const fb = renderFrame(memoryFromImage(mem), { mode });
    blurGate(src, fb, `mode${mode} solid orange ${algo}`);
  }
}
