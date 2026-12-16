// Mechanism refinement probes.
// 1. Fine-grained: W=2 blocks, m5, e=16..27 -- which exact columns are scored?
// 2. Polarity inversion: dark bg / bright block, m5+m2, W=4, all e --
//    is the blind zone structural (exclusion) or neighbour-colour-driven?
// 3. Wide blocks spanning the blind zone: W=8 at e=20 (m5), e=19 (m2) --
//    does the stripe render truncated at the word boundary?
import { BW, BH, writePng, luma } from './common.mjs';

const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');

const WORDS = [5, 9, 13];
function makeSource(W, e, BG, FG) {
  const d = new Uint8Array(BW * BH * 4);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const v = (x % 28) >= e && (x % 28) < e + W ? FG : BG;
    const o = (y * BW + x) * 4;
    d[o] = v; d[o + 1] = v; d[o + 2] = v; d[o + 3] = 255;
  }
  return { width: BW, height: BH, data: d };
}
function bgSource(BG) {
  const d = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = BG; d[i + 1] = BG; d[i + 2] = BG; d[i + 3] = 255; }
  return { width: BW, height: BH, data: d };
}
function blockInto(img, W, e, FG) {
  for (let y = 0; y < BH; y++) for (const w of WORDS)
    for (let k = 0; k < W; k++) {
      const o = (y * BW + 28 * w + e + k) * 4;
      img.data[o] = FG; img.data[o + 1] = FG; img.data[o + 2] = FG;
    }
  return img;
}
function diffMem(a, b) {
  let n = 0;
  for (let i = 0; i < a.main.length; i++) if (a.main[i] !== b.main[i]) n++;
  if (a.aux && b.aux && a.aux.length === b.aux.length)
    for (let i = 0; i < a.aux.length; i++) if (a.aux[i] !== b.aux[i]) n++;
  return n;
}
const OPTS = { algorithm: 'nearest', constantRegionPolicy: false };

function memDiffFor(mode, W, e, BG, FG, monitor) {
  const s1 = bgSource(BG);
  const s2 = blockInto(bgSource(BG), W, e, FG);
  const o = monitor ? { ...OPTS, monitor } : OPTS;
  const m1 = convertImage(s1, { mode, ...o });
  const m2 = convertImage(s2, { mode, ...o });
  return diffMem(m1, m2);
}

console.log('== 1. fine-grained W=2 (m5): memDiff per e ==');
for (let e = 16; e < 28; e++) {
  console.log(`  e=${e}: memDiff=${memDiffFor(5, 2, e, 220, 20)}`);
}

console.log('\n== 2a. polarity inversion W=4, bright block on DARK bg (m5) ==');
for (let e = 0; e < 28; e += 1) {
  const md = memDiffFor(5, 4, e, 20, 220);
  if (md === 0) console.log(`  e=${e}: BLIND`);
}
console.log('  (only BLIND phases listed)');

console.log('\n== 2b. polarity inversion W=4, bright block on DARK bg (m2) ==');
for (let e = 0; e < 28; e += 1) {
  const md = memDiffFor(2, 4, e, 20, 220);
  if (md === 0) console.log(`  e=${e}: BLIND`);
}

console.log('\n== 3. wide block spanning blind zone: render truncation ==');
for (const [mode, W, e, off] of [[5, 8, 20, 3], [2, 8, 19, 2]]) {
  const img = makeSource(W, e, 220, 20);
  const fb = renderFrame(convertImage(img, { mode, ...OPTS }), { mode });
  // Rendered dark-pixel run lengths per sample word (FB space).
  const runs = [];
  for (const w of WORDS) {
    let run = 0, maxRun = 0;
    for (let k = -4; k < W + 8; k++) {
      const x = 28 * w + e + k + off;
      if (x >= 0 && x < BW && luma(fb.data, (200 * BW + x) * 4) < 120) { run++; maxRun = Math.max(maxRun, run); }
      else run = 0;
    }
    runs.push(maxRun);
  }
  console.log(`  m${mode} W=${W} e=${e}: expected dark run ~${W}px; rendered runs per word: ${runs.join(', ')}`);
  writePng(`wide-m${mode}-e${e}.png`, fb);
}