// Cross-mode banding reproduction battery.
// Converts the same sources to every mode 0-7, renders, and quantifies
// per-column error: position (phase mod 28/14/7), period, and structural
// location (word head/tail, byte boundary).
import {
  BW, BH, OUT, solid, loadPng, writePng, convertRender,
  colError, colErrorNaive, phaseProfile, phaseMean, luma,
} from './common.mjs';

const MODES = [0, 1, 2, 3, 4, 5, 6, 7];

// Source battery: solids, gradients, photos, edges, checkers, line art.
const sources = [];
const addSynth = (name, fn) => {
  const d = new Uint8Array(BW * BH * 4);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const c = fn(x, y);
    const o = (y * BW + x) * 4;
    d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 255;
  }
  sources.push([name, { width: BW, height: BH, data: d }]);
};
addSynth('hgrad-gray', (x) => { const v = (x * 255 / 559) | 0; return [v, v, v]; });
addSynth('hgrad-red', (x) => { const v = (x * 255 / 559) | 0; return [v, 40, 200 - v]; });
for (const [n, f] of [['solid-red', [255, 30, 30]], ['solid-green', [40, 220, 60]], ['solid-blue', [40, 60, 230]], ['solid-white', [255, 255, 255]], ['solid-black', [0, 0, 0]]]) sources.push([n, solid(...f)]);
for (const f of ['grad-horizontal-gray.png', 'grad-red-to-blue.png', 'grad-diagonal-gray.png', 'grad-radial.png',
  'photo-mixed.png', 'photo-highfreq.png', 'photo-smooth-noise.png',
  'edge-large-regions.png', 'checker-16px-bw.png', 'checker-4px-bw.png', 'line-diagonals-fan.png']) {
  sources.push([f.replace(/\.png$/, ''), loadPng(f)]);
}

// Phases of interest, in FB column space (mod 28). Word = 28 FB px.
// Structural landmarks (FB space):
//  - m5/m6: source tail 25-27 renders at FB head 0-2 of the NEXT word (blind)
//  - m2/m3: source tail 26-27 renders at FB head 0-1 of the NEXT word (blind)
//  - m4:    source tail 26-27 scored via fresh next-word head emit (should be OK);
//           add-injection contaminates source 22-25 -> FB 24-27 (mild)
//  - m7:    no straddle; byte boundary every 7 FB px
const HEAD = [0, 1, 2], TAIL = [25, 26, 27], BOUND = [24, 25, 26, 27, 0, 1, 2, 3];

const rows = [];
for (const [name, img] of sources) {
  for (const mode of MODES) {
    let fb;
    try { fb = convertRender(img, mode, { algorithm: mode <= 1 ? 'nearest' : 'nearest' }); }
    catch (e) { console.log(`${name} m${mode}: CONVERT FAIL ${e.message}`); continue; }
    writePng(`repro-${name}-m${mode}.png`, fb);
    const err = colError(fb, img, mode);       // shift-corrected (true render error)
    const errN = colErrorNaive(fb, img);       // raw diff
    const p28 = phaseProfile(err, 28);
    const p7 = phaseProfile(err, 7);
    const p14 = phaseProfile(err, 14);
    const mean = [...err].filter((v) => !Number.isNaN(v)).reduce((a, b) => a + b, 0) / (BW - 3);
    const head = phaseMean(err, HEAD, 28);
    const tail = phaseMean(err, TAIL, 28);
    const bound = phaseMean(err, BOUND, 28);
    const rest = phaseMean(err, Array.from({ length: 28 }, (_, i) => i).filter((i) => !BOUND.includes(i)), 28);
    rows.push({ name, mode, mean, argmax28: p28.argmax, max28: p28.max, peakRatio: p28.max / p28.mean,
      peakRatio7: p7.max / p7.mean, peakRatio14: p14.max / p14.mean,
      head, tail, bound, rest, boundRest: bound / rest });
  }
}

// ---- per-mode aggregate table -------------------------------------------------
console.log('\n== per-mode aggregate (mean over sources; err = shift-corrected mean |fb-src|) ==');
console.log('mode | meanErr | worstPhase28 | peak/mean(28) | (7) | (14) | head[0-2] | tail[25-27] | bound/rest');
for (const mode of MODES) {
  const rs = rows.filter((r) => r.mode === mode);
  const avg = (k) => rs.reduce((a, r) => a + r[k], 0) / rs.length;
  // dominant phase: most common argmax across sources
  const phases = rs.map((r) => r.argmax28);
  const counts = {};
  for (const p of phases) counts[p] = (counts[p] || 0) + 1;
  const dom = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([p, c]) => `p${p}x${c}`).join(' ');
  console.log(`m${mode}  | ${avg('mean').toFixed(1).padStart(7)} | ${dom.padEnd(28)} | ${avg('peakRatio').toFixed(2).padStart(5)} | ${avg('peakRatio7').toFixed(2)} | ${avg('peakRatio14').toFixed(2)} | ${avg('head').toFixed(1).padStart(5)} | ${avg('tail').toFixed(1).padStart(5)} | ${avg('boundRest').toFixed(2)}`);
}

// ---- per-source x per-mode detail for the banding-prone sources ---------------
console.log('\n== detail: gradient/photo sources (where patterned banding shows) ==');
for (const name of ['hgrad-gray', 'hgrad-red', 'grad-horizontal-gray', 'grad-red-to-blue', 'grad-diagonal-gray', 'grad-radial', 'photo-mixed', 'photo-highfreq', 'edge-large-regions', 'checker-16px-bw']) {
  console.log(`\n-- ${name}`);
  console.log('mode | meanErr | worstPhase28 | boundRest | head | tail | rest');
  for (const r of rows.filter((r) => r.name === name)) {
    console.log(`m${r.mode}  | ${r.mean.toFixed(1).padStart(7)} | ${String(r.argmax28).padStart(11)} | ${r.boundRest.toFixed(2).padStart(8)} | ${r.head.toFixed(1).padStart(5)} | ${r.tail.toFixed(1).padStart(5)} | ${r.rest.toFixed(1).padStart(5)}`);
  }
}

// ---- phase profile comparison across modes (same source) ----------------------
console.log('\n== phase profile (mod 28, shift-corrected err) per mode for hgrad-gray ==');
{
  const img = sources.find(([n]) => n === 'hgrad-gray')[1];
  for (const mode of MODES) {
    const fb = convertRender(img, mode, { algorithm: 'nearest' });
    const err = colError(fb, img, mode);
    const { prof } = phaseProfile(err, 28);
    const mx = Math.max(...prof);
    console.log(`m${mode}: ` + Array.from(prof, (v) => (v / mx).toFixed(2)).join(' '));
  }
}
console.log('\nPNGs in tools/banding-audit/out/');