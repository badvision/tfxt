import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { PNG } from 'pngjs';
import { register } from 'tsx/esm/api';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../..');
const patternsDir = join(repoRoot, 'tools/test-patterns');

register();
const { convertImage, ConvertValidationError } = await import(
  pathToFileURL(join(repoRoot, 'src/core/index.ts')).href
);

function readPng(file) {
  const png = PNG.sync.read(readFileSync(join(patternsDir, file)));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

const imageFile = process.argv[2] || 'photo-mixed.png';
const src = readPng(imageFile);
console.log(`Image: ${imageFile} (${src.width}x${src.height})`);

const MODES = [0, 1, 2, 3, 4, 5, 6, 7];
const ALGOS = ['nearest', 'floydsteinberg', 'atkinson', 'bayer8'];

const results = {};

for (const mode of MODES) {
  results[mode] = {};
  for (const algorithm of ALGOS) {
    let t0 = performance.now();
    try {
      convertImage(src, { mode, algorithm });
    } catch (e) {
      if (e instanceof ConvertValidationError || e?.name === 'ConvertValidationError') {
        results[mode][algorithm] = { status: 'unsupported' };
        console.log(`m${mode} ${algorithm.padEnd(15)} : unsupported`);
        continue;
      }
      throw e;
    }
    const warmupMs = performance.now() - t0;
    const runs = warmupMs > 2000 ? 1 : 3;
    const times = [];
    for (let r = 0; r < runs; r++) {
      const s = performance.now();
      convertImage(src, { mode, algorithm });
      times.push(performance.now() - s);
    }
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    const min = Math.min(...times);
    const max = Math.max(...times);
    results[mode][algorithm] = { status: 'ok', runs, mean, min, max, warmupMs };
    console.log(
      `m${mode} ${algorithm.padEnd(15)} : ${mean.toFixed(2)} ms (${runs} run${runs > 1 ? 's' : ''}, min=${min.toFixed(2)}, max=${max.toFixed(2)}, warmup=${warmupMs.toFixed(2)})`
    );
  }
}
