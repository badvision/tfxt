// Differential optimizer-visibility probe.
//
// For each mode and each source-column offset e (0..27 within the 28px word
// period), convert two sources that differ ONLY by a 4px dark block placed at
// source columns [28w+e, 28w+e+4) for sample words w:
//   S1: uniform bright background
//   S2: S1 + dark block
// Then compare the chosen memory bytes around the block (words w-1..w+2).
//
// visibility(e) = fraction of display rows where ANY local byte differs.
// visibility(e) == 0  <=>  the optimizer is BLIND to source column range e:
// the block cannot influence any chosen byte, so it cannot be rendered.
//
// This isolates the scoring-window blind spot from palette/straddle mixing,
// which makes absolute luma hard to interpret.
import { BW, BH, convertRender } from './common.mjs';

// Modes to probe; monitor rgb for mode 6 so hi-bit gating is active.
const PROBES = [
  { mode: 2, monitor: 'ntsc' },
  { mode: 3, monitor: 'ntsc' },
  { mode: 4, monitor: 'ntsc' },
  { mode: 5, monitor: 'ntsc' },
  { mode: 6, monitor: 'rgb' },
  { mode: 7, monitor: 'ntsc' },
];
const E_OFFSETS = [0, 1, 8, 16, 20, 21, 22, 23, 24, 25, 26, 27];
const WORDS = [5, 9, 13];
const W = 4, BG = 220, FG = 20;

function bgSource() {
  const d = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = BG; d[i + 1] = BG; d[i + 2] = BG; d[i + 3] = 255; }
  return { width: BW, height: BH, data: d };
}
function blockSource(e) {
  const img = bgSource();
  for (let y = 0; y < BH; y++) for (const w of WORDS) {
    for (let k = 0; k < W; k++) {
      const x = 28 * w + e + k;
      const o = (y * BW + x) * 4;
      img.data[o] = FG; img.data[o + 1] = FG; img.data[o + 2] = FG;
    }
  }
  return img;
}

// Local byte ranges to compare, per mode, as [bank, addrStart, addrEnd]
// relative to each sample word's row base. We compare absolute addresses via
// a helper that mirrors rowAddressFor by re-deriving from the memory image.
// Simpler: compare ALL bytes of the rows' page-1 region around the words.
// Instead we just diff the whole memory images and bucket differing bytes by
// their x-position class -- but memory addresses are not 1:1 with columns.
// So: per mode, compute the column->memory-byte mapping is complex; instead we
// compare the FULL memory images and report whether ANY byte differs AND
// where the rendered difference lands (via renderFrame column profile).
function diffMem(a, b) {
  let n = 0;
  for (let i = 0; i < a.main.length; i++) if (a.main[i] !== b.main[i]) n++;
  if (a.aux.length === b.aux.length) for (let i = 0; i < a.aux.length; i++) if (a.aux[i] !== b.aux[i]) n++;
  return n;
}

// Rendered-visibility: convert S1/S2, render both, count FB columns whose
// mean luma differs by > 24 between the two renders (the block became
// visible somewhere), and the x%28 phases of those columns.
function renderVisibility(fb1, fb2) {
  const cols = [];
  for (let x = 0; x < BW; x++) {
    let s1 = 0, s2 = 0;
    for (let y = 0; y < BH; y += 2) {
      const o = (y * BW + x) * 4;
      s1 += (fb1.data[o] * 77 + fb1.data[o + 1] * 150 + fb1.data[o + 2] * 29) >> 8;
      s2 += (fb2.data[o] * 77 + fb2.data[o + 1] * 150 + fb2.data[o + 2] * 29) >> 8;
    }
    if (Math.abs(s1 - s2) > 24 * (BH / 2)) cols.push(x);
  }
  return cols;
}

const { renderFrame } = await import('../../src/core/renderer.ts');

console.log('differential visibility probe (policy OFF, nearest)');
console.log('memDiff = # bytes differing between S1/S2 conversions; visCols = FB columns where the block shows up\n');
for (const { mode, monitor } of PROBES) {
  const opts = { algorithm: 'nearest', constantRegionPolicy: false, monitor };
  console.log(`== mode ${mode}${monitor === 'rgb' ? ' (rgb)' : ''} ==`);
  console.log('  e | memDiff | visCols(count) | vis phases mod 28 | verdict');
  for (const e of E_OFFSETS) {
    const s1 = bgSource(), s2 = blockSource(e);
    const { convertImage } = await import('../../src/core/convert.ts');
    const mem1 = convertImage(s1, { mode, ...opts });
    const mem2 = convertImage(s2, { mode, ...opts });
    const md = diffMem(mem1, mem2);
    const fb1 = renderFrame(mem1, { mode, monitor });
    const fb2 = renderFrame(mem2, { mode, monitor });
    const cols = renderVisibility(fb1, fb2);
    const phases = [...new Set(cols.map((x) => x % 28))].sort((a, b) => a - b);
    const verdict = md === 0 ? 'BLIND (no byte changed)' : cols.length === 0 ? 'changed-but-invisible' : 'visible';
    console.log(`  ${String(e).padStart(2)} | ${String(md).padStart(7)} | ${String(cols.length).padStart(15)} | ${phases.join(',').padEnd(16)} | ${verdict}`);
  }
}