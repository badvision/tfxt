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
const { convertImage } = await import(
  pathToFileURL(join(repoRoot, 'src/core/index.ts')).href
);

const [imageFile = 'photo-mixed.png', modeStr = '4', algorithm = 'nearest', itersStr = '3'] = process.argv.slice(2);
const mode = Number(modeStr);
const iters = Number(itersStr);

const png = PNG.sync.read(readFileSync(join(patternsDir, imageFile)));
const src = { width: png.width, height: png.height, data: new Uint8Array(png.data) };

// Warmup
convertImage(src, { mode, algorithm });

const t0 = performance.now();
for (let i = 0; i < iters; i++) {
  convertImage(src, { mode, algorithm });
}
const total = performance.now() - t0;
console.log(`m${mode} ${algorithm} x${iters}: ${(total / iters).toFixed(2)} ms/frame (total ${total.toFixed(1)} ms)`);
