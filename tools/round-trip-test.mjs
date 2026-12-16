#!/usr/bin/env node
// Apple // round-trip harness for tfxt mode conversion.
//
// For every test pattern in tools/test-patterns/manifest.json and every mode
// 0-7 (nearest algorithm):
//
//   1. convertImage(source, mode)          RGB -> mode memory
//   2. renderFrame(memory, mode)          "what the Apple // displays" -> RGB
//   3. convertImage(render, mode)         memory -> memory (the // re-draws
//      the same picture from its own screen memory)
//   4. compare: rendered RGB vs the original source in OKLab (perceptual),
//      and re-converted memory vs the first memory (1:1 idempotence)
//
// Real-Apple // patterns (category "apple2", captured by
// tools/test-patterns/capture-apple2-dhgr.mjs) additionally carry a
// `memory` field: the main+aux DHGR page-1 banks ($2000-$3FFF) the //
// actually displayed. For the DHGR modes (5/6) the TRUE round-trip property
// is checked against that ground truth:
//   apple2.firstConvert = bytes differing between the captured banks and the
//     first conversion of the // render (step 1) — convert(render(real))
//   apple2.idempotence  = same comparison for the re-converted memory (step 3)
// Reported, not pass/fail (the converter may legally pick a different
// memory that renders identically).
//
// Pass criteria (perceptual tolerance, calibrated against the artifact-color
// palette semantics — see TOLERANCES below):
//   mean OKLab dE over all pixels <= 0.05
//   largest 4-connected blob of pixels with dE > 0.10 <= 64 px
// Idempotence is reported (differing bytes) but not pass/fail: a re-convert
// of a render is only guaranteed lossless for mode 7 by contract.
//
// Known renderer behavior excluded from the comparison:
//   - modes 0/1 leave buffer column 559 unwritten (black); excluded there.
//   - modes 4-6 approximate neutral gray with artifact-color mixtures
//     (palette-semantics limitation, reported but expected to fail gray
//     sources on max dE, not on mean).
//
// Run:  node tools/round-trip-test.mjs           (from anywhere)
// Out:  tools/test-patterns/round-trip-report.json
//       tools/test-patterns/roundtrip-renders/m<mode>/<pattern>.png
//       (every render, for visual inspection)

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { register } from 'tsx/esm/api';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const patternsDir = join(here, 'test-patterns');
const rendersDir = join(patternsDir, 'roundtrip-renders');

// ---- engine load (TypeScript via tsx, same trick as tools/compare) ----------
register();
const core = await import(pathToFileURL(join(repoRoot, 'src/core/index.ts')).href);
const { srgbToOklab, oklabDist2 } = await import(
  pathToFileURL(join(repoRoot, 'src/core/color.ts')).href
);

const MODES = [0, 1, 2, 3, 4, 5, 6, 7];

// ---- tolerances (calibrated; see header) ------------------------------------
const DE_BAD = 0.10;    // per-pixel dE above this counts as a "bad" pixel
const MAX_MEAN_DE = 0.05; // frame mean dE tolerance
const MAX_BLOB_PX = 64;   // largest connected bad-pixel blob tolerance

// ---- inputs ------------------------------------------------------------------

const manifest = JSON.parse(readFileSync(join(patternsDir, 'manifest.json'), 'utf8'));

function readPng(file) {
  const png = PNG.sync.read(readFileSync(join(patternsDir, file)));
  if (png.width !== manifest.width || png.height !== manifest.height) {
    throw new Error(`${file}: expected ${manifest.width}x${manifest.height}, got ${png.width}x${png.height}`);
  }
  return { width: png.width, height: png.height, data: png.data };
}

function writePng(fb, file) {
  mkdirSync(dirname(file), { recursive: true });
  const png = new PNG({ width: fb.width, height: fb.height });
  png.data = Buffer.from(fb.data.buffer, fb.data.byteOffset, fb.data.length);
  writeFileSync(file, PNG.sync.write(png));
}

// ---- OKLab comparison ----------------------------------------------------------

const W = manifest.width;
const H = manifest.height;
const N = W * H;
const srcLab = new Float64Array(N * 3);
const rendLab = new Float64Array(N * 3);
const deArr = new Float64Array(N);
const badMask = new Uint8Array(N);

/**
 * Mean/max OKLab dE between source and render, bad-pixel count, and the
 * largest 4-connected blob of pixels with dE > DE_BAD. `skipX` columns are
 * ignored (text-mode unwritten column).
 */
function compareOklab(src, rend, skipX) {
  let sum = 0;
  let max = 0;
  let bad = 0;
  let counted = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const o = i * 4;
      srgbToOklab(src.data[o], src.data[o + 1], src.data[o + 2], srcLab, i * 3);
      srgbToOklab(rend.data[o], rend.data[o + 1], rend.data[o + 2], rendLab, i * 3);
      const de = Math.sqrt(oklabDist2(srcLab, i * 3, rendLab, i * 3));
      deArr[i] = de;
      if (skipX && x === skipX) continue;
      counted++;
      sum += de;
      if (de > max) max = de;
      if (de > DE_BAD) {
        bad++;
        badMask[i] = 1;
      } else {
        badMask[i] = 0;
      }
    }
  }
  // Largest connected component of bad pixels (iterative flood fill).
  const seen = new Uint8Array(N);
  const stack = new Int32Array(N);
  let maxBlob = 0;
  for (let i = 0; i < N; i++) {
    if (!badMask[i] || seen[i]) continue;
    let sp = 0;
    let size = 0;
    stack[sp++] = i;
    seen[i] = 1;
    while (sp > 0) {
      const p = stack[--sp];
      size++;
      const x = p % W;
      const y = (p / W) | 0;
      if (x > 0 && badMask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < W - 1 && badMask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && badMask[p - W] && !seen[p - W]) { seen[p - W] = 1; stack[sp++] = p - W; }
      if (y < H - 1 && badMask[p + W] && !seen[p + W]) { seen[p + W] = 1; stack[sp++] = p + W; }
    }
    if (size > maxBlob) maxBlob = size;
  }
  return { mean: sum / counted, max, badPx: bad, badPct: bad / counted, maxBlob };
}

/** Byte-compare two MemoryImages (main + aux banks). */
function diffMemory(a, b) {
  let diff = 0;
  let total = 0;
  for (const bank of ['main', 'aux']) {
    for (let i = 0; i < a[bank].length; i++) {
      total++;
      if (a[bank][i] !== b[bank][i]) diff++;
    }
  }
  return { diff, total };
}

/** Byte-compare a memory image against captured Apple // banks over one
 *  address range (DHGR page 1: $2000-$3FFF). */
function diffMemoryRange(captured, mem, lo, hi) {
  let diff = 0;
  let total = 0;
  for (const bank of ['main', 'aux']) {
    for (let i = lo; i < hi; i++) {
      total++;
      if (captured[bank][i] !== mem[bank][i]) diff++;
    }
  }
  return { diff, total };
}

/** Captured apple2 pattern memory: 8KiB page bins placed in 64KiB banks. */
function loadCapturedMemory(p) {
  const page = (file) => {
    const b = new Uint8Array(0x10000);
    b.set(readFileSync(join(patternsDir, file)), 0x2000);
    return b;
  };
  return { main: page(p.memory.main), aux: page(p.memory.aux) };
}

// ---- run -----------------------------------------------------------------------

const results = [];
const t00 = Date.now();

for (const p of manifest.patterns) {
  const src = readPng(p.file);
  const captured = p.memory ? loadCapturedMemory(p) : null;
  const row = { pattern: p.id, category: p.category, modes: {} };
  for (const mode of MODES) {
    const t0 = Date.now();
    // 1. source -> memory
    const memA = core.convertImage(src, { mode });
    // 2. memory -> render (what the // displays)
    const fb = core.renderFrame(core.memoryFromImage(memA), { mode });
    // 3. render -> memory again (the // redraws its own screen memory)
    const memB = core.convertImage(fb, { mode });
    // 4a. perceptual comparison render vs source
    //     text modes: column 559 is never written by the renderer (known
    //     jace-faithful behavior); exclude it from the metrics.
    const isText = mode === 0 || mode === 1;
    const oklab = compareOklab(src, fb, isText ? W - 1 : 0);
    // 4b. idempotence: memory vs re-converted render
    const idem = diffMemory(memA, memB);
    // 4c. real-Apple // ground truth: captured banks vs both conversions
    //     (DHGR modes only; the property under test is convert(render(real))).
    const apple2 =
      captured && (mode === 5 || mode === 6)
        ? {
            firstConvert: diffMemoryRange(captured, memA, 0x2000, 0x4000),
            idempotence: diffMemoryRange(captured, memB, 0x2000, 0x4000),
          }
        : null;

    writePng(fb, join(rendersDir, `m${mode}`, `${p.id}.png`));

    const pass = oklab.mean <= MAX_MEAN_DE && oklab.maxBlob <= MAX_BLOB_PX;
    const entry = {
      pass,
      oklab: {
        mean: +oklab.mean.toFixed(4),
        max: +oklab.max.toFixed(4),
        badPct: +(oklab.badPct * 100).toFixed(2),
        maxBlob: oklab.maxBlob,
      },
      idempotence: idem,
      apple2,
      ms: Date.now() - t0,
    };
    row.modes[mode] = entry;
    const mark = pass ? 'PASS' : 'fail';
    console.log(
      `${p.id.padEnd(26)} m${mode} ${mark}  ` +
      `meanDE ${entry.oklab.mean.toFixed(4).padStart(7)}  maxDE ${entry.oklab.max.toFixed(3).padStart(6)}  ` +
      `bad ${String(entry.oklab.badPct).padStart(6)}%  blob ${String(entry.oklab.maxBlob).padStart(5)}  ` +
      `memdiff ${idem.diff}/${idem.total}` +
      (apple2
        ? `  //mem ${apple2.firstConvert.diff}/${apple2.firstConvert.total} ->${apple2.idempotence.diff}/${apple2.idempotence.total}`
        : '')
    );
  }
  results.push(row);
}

// ---- report ----------------------------------------------------------------------

const total = results.length * MODES.length;
const passed = results.flatMap((r) => Object.values(r.modes)).filter((m) => m.pass).length;

const report = {
  format: 'tfxt-roundtrip-report-v1',
  algorithm: 'nearest',
  modes: MODES,
  tolerances: { deBad: DE_BAD, maxMeanDE: MAX_MEAN_DE, maxBlobPx: MAX_BLOB_PX },
  notes: [
    'dE = OKLab Euclidean distance between source pixel and Apple // render.',
    'badPct = % of pixels with dE > deBad; maxBlob = largest 4-connected bad-pixel blob.',
    'Text modes exclude column 559 (renderer never writes it).',
    'idempotence.diff = differing bytes (main+aux, 128 KiB) between the first conversion and a re-conversion of its own render; lossless only guaranteed for mode 7.',
    'apple2 patterns (captured by tools/test-patterns/capture-apple2-dhgr.mjs): apple2.firstConvert = bytes differing between the // captured banks and convert(// render) over $2000-$3FFF; apple2.idempotence = same vs the re-converted memory. DHGR modes only; reported, not pass/fail.',
  ],
  elapsedMs: Date.now() - t00,
  summary: { patterns: results.length, combos: total, passed },
  byCategory: Object.fromEntries(
    [...new Set(results.map((r) => r.category))].map((cat) => {
      const rows = results.filter((r) => r.category === cat).flatMap((r) => Object.values(r.modes));
      return [cat, { combos: rows.length, passed: rows.filter((m) => m.pass).length }];
    }),
  ),
  byMode: Object.fromEntries(
    MODES.map((m) => {
      const rows = results.map((r) => r.modes[m]);
      return [m, { combos: rows.length, passed: rows.filter((x) => x.pass).length }];
    }),
  ),
  results,
};
writeFileSync(join(patternsDir, 'round-trip-report.json'), JSON.stringify(report, null, 2) + '\n');

console.log(`\n${passed}/${total} combos pass  (mean dE <= ${MAX_MEAN_DE}, blob <= ${MAX_BLOB_PX}px)`);
console.log('By category:');
for (const [cat, s] of Object.entries(report.byCategory)) {
  console.log(`  ${cat.padEnd(10)} ${s.passed}/${s.combos}`);
}
console.log('By mode:');
for (const [m, s] of Object.entries(report.byMode)) {
  console.log(`  m${m}       ${s.passed}/${s.combos}`);
}
const apple2Rows = results.flatMap((r) =>
  Object.entries(r.modes)
    .filter(([, m]) => m.apple2)
    .map(([mode, m]) => ({ pattern: r.pattern, mode, ...m.apple2 })),
);
if (apple2Rows.length) {
  console.log('Real-Apple // DHGR round-trip (captured banks vs convert(// render), $2000-$3FFF):');
  for (const r of apple2Rows) {
    console.log(
      `  ${r.pattern.padEnd(22)} m${r.mode}  ` +
      `first ${r.firstConvert.diff}/${r.firstConvert.total}  ` +
      `reconverted ${r.idempotence.diff}/${r.idempotence.total}`,
    );
  }
}
console.log('Report: tools/test-patterns/round-trip-report.json');
console.log('Renders: tools/test-patterns/roundtrip-renders/m<mode>/<pattern>.png');

// Failures are expected (the battery is designed to stress the pipeline);
// exit 0 so it doubles as a reporting tool, not a gate.