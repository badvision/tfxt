// Call-count harness: convert.count.mjs is convert.bundle.mjs with
// globalThis.__c.*++ counters inserted at the top of emitScanline,
// textCellError, blurTiledDistance, score, evalCand and chipSelect.
// Regenerate from a fresh bundle with the same insertions if convert.ts changes.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
const here = dirname(fileURLToPath(import.meta.url));
const patternsDir = join(here, '..', 'test-patterns');
const { convertImage } = await import(pathToFileURL(join(here, 'convert.count.mjs')).href);
const png = PNG.sync.read(readFileSync(join(patternsDir, 'photo-smooth-noise.png')));
const src = { width: png.width, height: png.height, data: png.data };
// warm one-time caches first
convertImage(src, { mode: 5, algorithm: 'nearest' });
convertImage(src, { mode: 0, algorithm: 'nearest' });
const png2 = PNG.sync.read(readFileSync(join(patternsDir, 'line-art-scene.png')));
const src2 = { width: png2.width, height: png2.height, data: png2.data };
for (const [mode, algo, s] of [[2,'nearest',src],[3,'nearest',src],[4,'nearest',src],[5,'nearest',src],[6,'nearest',src],[0,'nearest',src]]) {
  for (const k in globalThis.__c) globalThis.__c[k] = 0;
  const t0 = process.hrtime.bigint();
  convertImage(s, { mode, algorithm: algo });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`${s===src?'noise':'lineart'} m${mode}/${algo} ${ms.toFixed(0)}ms`, JSON.stringify(globalThis.__c));
}
