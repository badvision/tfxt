// Regression analysis for Fix A's two marginal vitest failures.
// Measures, for the failing cases: overall error (convertErrorOf mean),
// word-boundary banding excess (the thing Fix A targets), and the guard metric.
// Run with Fix A applied; compare against the printed baseline by re-running
// with the `|| colIn === 0` condition removed.
import { register } from 'tsx/esm/api';
register();
const { convertImage, convertErrorOf, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');

const BW = 560, BH = 384;

function noisyGradient() {
  const d = new Uint8Array(BW * BH * 4);
  let seed = 0x9e3779b9;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const v = (x / BW) * 200 + (y / BH) * 55 + rnd() * 40;
    const o = (y * BW + x) * 4;
    d[o] = Math.min(255, v);
    d[o + 1] = Math.min(255, v * 0.6);
    d[o + 2] = Math.min(255, 255 - v * 0.4);
    d[o + 3] = 255;
  }
  return { width: BW, height: BH, data: d };
}
function solid(r, g, b) {
  const d = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; }
  return { width: BW, height: BH, data: d };
}

// Per-column mean luma spread (the colStd guard metric), plus the word-boundary
// phase excess: mean colL at phases 25-27 and 0-2 minus the interior (4-24).
function stripeMetrics(fb) {
  const colL = new Float64Array(BW);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const o = (y * BW + x) * 4;
    colL[x] += (fb.data[o] * 77 + fb.data[o + 1] * 150 + fb.data[o + 2] * 29) >> 8;
  }
  for (let x = 0; x < BW; x++) colL[x] /= BH;
  let m = 0; for (let x = 0; x < BW; x++) m += colL[x]; m /= BW;
  let sd = 0; for (let x = 0; x < BW; x++) sd += (colL[x] - m) ** 2;
  sd = Math.sqrt(sd / BW);
  const avg = (phases) => { let s = 0, n = 0; for (const x of phases) { s += colL[x]; n++; } return s / n; };
  const interior = []; for (let x = 4; x < 25; x++) interior.push(x);
  // average over all words (x mod 28)
  const phaseAvg = (set) => {
    let s = 0, n = 0;
    for (let w = 0; w < 20; w++) for (const p of set) { s += colL[28 * w + p]; n++; }
    return s / n;
  };
  const tail = phaseAvg([25, 26, 27]);
  const head = phaseAvg([0, 1, 2]);
  const rest = phaseAvg(interior);
  return { colStd: sd, tail, head, rest, tailExcess: tail - rest, headExcess: head - rest };
}

// 28-phase mean column luma (averaged over all 20 words): the phase profile.
function phaseProfile(fb) {
  const colL = new Float64Array(BW);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const o = (y * BW + x) * 4;
    colL[x] += (fb.data[o] * 77 + fb.data[o + 1] * 150 + fb.data[o + 2] * 29) >> 8;
  }
  for (let x = 0; x < BW; x++) colL[x] /= BH;
  const prof = new Array(28);
  for (let p = 0; p < 28; p++) { let s = 0; for (let w = 0; w < 20; w++) s += colL[28 * w + p]; prof[p] = s / 20; }
  return prof;
}

console.log('=== m5 noisy gradient: bayer8 vs nearest (bounded overhead) ===');
{
  const src = noisyGradient();
  for (const algo of ['nearest', 'bayer8']) {
    const mem = convertImage(src, { mode: 5, algorithm: algo });
    const err = convertErrorOf(src, mem, { mode: 5 });
    const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
    const sm = stripeMetrics(fb);
    console.log(`  ${algo.padEnd(8)} mean=${err.mean.toFixed(2)}  colStd=${sm.colStd.toFixed(2)}  tailExcess=${sm.tailExcess.toFixed(2)}  headExcess=${sm.headExcess.toFixed(2)}`);
  }
}

console.log('=== m3 atkinson green solid (colStd guard) ===');
{
  const src = solid(0, 255, 0);
  const mem = convertImage(src, { mode: 3, algorithm: 'atkinson' });
  const fb = renderFrame(memoryFromImage(mem), { mode: 3 });
  const sm = stripeMetrics(fb);
  const prof = phaseProfile(fb);
  console.log(`  m3-atk-green colStd=${sm.colStd.toFixed(2)}  tailExcess=${sm.tailExcess.toFixed(2)}  headExcess=${sm.headExcess.toFixed(2)}`);
  console.log('  phase profile (mean colL per phase mod 28): ' + prof.map((v) => v.toFixed(1)).join(' '));
}