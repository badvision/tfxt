#!/usr/bin/env node
// Hotspot benchmark for tfxt mode conversion (tools/bench).
//
// Measures convertImage wall time per mode (0-7) x algorithm, on real
// test patterns from tools/test-patterns/. Two phases:
//   cold: first conversion in the process (includes one-time caches like
//         the mode 5/6 DHGR word solver and glyph mask cache)
//   warm: steady-state (module caches hot), min-of-N + mean-of-N
//
// Run: node tools/bench/bench.mjs [--quick]
// Out: tools/bench/results.json + human-readable table on stdout.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const patternsDir = join(repoRoot, 'tools', 'test-patterns');

// Time the esbuild bundle (no tsx transform overhead). Rebuild with:
//   esbuild src/core/convert.ts --bundle --format=esm --platform=node --outfile=tools/bench/convert.bundle.mjs
const { convertImage } = await import(
  pathToFileURL(join(here, 'convert.bundle.mjs')).href
);

const quick = process.argv.includes('--quick');

const manifest = JSON.parse(readFileSync(join(patternsDir, 'manifest.json'), 'utf8'));
function readPng(file) {
  const png = PNG.sync.read(readFileSync(join(patternsDir, file)));
  if (png.width !== manifest.width || png.height !== manifest.height) {
    throw new Error(`${file}: expected ${manifest.width}x${manifest.height}`);
  }
  return { width: png.width, height: png.height, data: png.data };
}

// Representative sources: smooth photo-ish noise (worst case for dithering
// diffusion + constant-region policy), a gray gradient, line art.
const SOURCES = {
  'photo-smooth-noise': readPng('photo-smooth-noise.png'),
  'grad-vertical-gray': readPng('grad-vertical-gray.png'),
  'line-art-scene': readPng('line-art-scene.png'),
};

const MODES = [0, 1, 2, 3, 4, 5, 6, 7];
const ALGS = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'];

const WARM_RUNS = quick ? 1 : 3;

const results = [];
for (const mode of MODES) {
  for (const algo of ALGS) {
    if (mode <= 1 && algo !== 'nearest') continue; // text modes: nearest only
    for (const [srcName, src] of Object.entries(SOURCES)) {
      const key = `m${mode}-${algo}-${srcName}`;
      // Cold run (first conversion ever for this process; one-time caches).
      let coldMs = null;
      try {
        const t0 = process.hrtime.bigint();
        convertImage(src, { mode, algorithm: algo });
        coldMs = Number(process.hrtime.bigint() - t0) / 1e6;
      } catch (e) {
        results.push({ key, mode, algo, src: srcName, error: String(e.message ?? e) });
        continue;
      }
      // Warm runs.
      const warm = [];
      let err = null;
      for (let i = 0; i < WARM_RUNS; i++) {
        try {
          const t0 = process.hrtime.bigint();
          convertImage(src, { mode, algorithm: algo });
          warm.push(Number(process.hrtime.bigint() - t0) / 1e6);
        } catch (e) {
          err = String(e.message ?? e);
          break;
        }
      }
      if (err) {
        results.push({ key, mode, algo, src: srcName, error: err });
        continue;
      }
      const min = Math.min(...warm);
      const mean = warm.reduce((a, b) => a + b, 0) / warm.length;
      results.push({ key, mode, algo, src: srcName, coldMs, warmMinMs: min, warmMeanMs: mean, warm: warm.map((v) => +v.toFixed(2)) });
      console.error(`  ${key}: cold=${coldMs.toFixed(1)}ms warm min=${min.toFixed(1)} mean=${mean.toFixed(1)}`);
    }
  }
}

writeFileSync(join(here, 'results.json'), JSON.stringify(results, null, 2));

// ---- table ---------------------------------------------------------------
const ok = results.filter((r) => !r.error);
console.log('\n== Warm (steady-state) conversion time, ms ==');
console.log('pattern'.padEnd(20), MODES.map((m) => `m${m}`.padStart(9)).join(''));
for (const algo of ALGS) {
  console.log(`-- ${algo} --`);
  for (const srcName of Object.keys(SOURCES)) {
    const row = MODES.map((mode) => {
      const r = ok.find((x) => x.mode === mode && x.algo === algo && x.src === srcName);
      return r ? r.warmMinMs.toFixed(1).padStart(9) : '  n/a'.padStart(9);
    }).join('');
    console.log(srcName.padEnd(20), row);
  }
}
console.log('\n== Cold (first-conversion, includes one-time caches), ms ==');
for (const algo of ALGS) {
  console.log(`-- ${algo} --`);
  for (const srcName of Object.keys(SOURCES)) {
    const row = MODES.map((mode) => {
      const r = ok.find((x) => x.mode === mode && x.algo === algo && x.src === srcName);
      return r ? r.coldMs.toFixed(1).padStart(9) : '  n/a'.padStart(9);
    }).join('');
    console.log(srcName.padEnd(20), row);
  }
}
const errs = results.filter((r) => r.error);
if (errs.length) {
  console.log('\n== Rejected combos ==');
  for (const e of errs) console.log(`${e.key}: ${e.error}`);
}