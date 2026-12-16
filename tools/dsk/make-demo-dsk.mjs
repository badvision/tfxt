/**
 * End-to-end demo DSK generator: converts a real 560x384 pattern PNG in
 * modes 4 and 5 through optimizeZTemporal and serializes the [A, B] frame
 * pair with buildDsk into bootable .po images, embedding
 * tools/dsk/display.bin at block 0 when present.
 *
 * Run: node --experimental-strip-types tools/dsk/make-demo-dsk.mjs
 * Output: /tmp/tfxt-dsk-test/demo-m4.po and demo-m5.po (+ summary).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { optimizeZTemporal, serializeDskPayload, DSK_SIZE, DSK_MAGIC } from '../../src/core/index.ts';
import { buildVolume, FIRST_FREE } from './mk-volume.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const outDir = '/tmp/tfxt-dsk-test';
const W = 560;
const H = 384;

const sourceCandidates = [
  'tools/test-patterns/grad-radial.png',
  'tools/test-patterns/grad-hue-wheel.png',
  'tools/test-patterns/checker-16px-bw.png',
];

function loadSource() {
  for (const rel of sourceCandidates) {
    const file = join(repoRoot, rel);
    if (!existsSync(file)) continue;
    const png = PNG.sync.read(readFileSync(file));
    if (png.width !== W || png.height !== H) {
      console.warn(`  skipping ${rel}: ${png.width}x${png.height}, expected ${W}x${H}`);
      continue;
    }
    console.log(`source: ${rel} (${png.width}x${png.height})`);
    return { width: png.width, height: png.height, data: png.data };
  }
  // Fallback: coral/dark-blue radial gradient (the optimizeZTemporal test
  // pattern from src/core/__tests__/optimize.test.ts).
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = Math.abs(x - W / 2) / (W / 2);
      const o = (y * W + x) * 4;
      data[o] = Math.round(255 - 210 * dx * dx);
      data[o + 1] = Math.round(140 - 110 * dx * dx);
      data[o + 2] = Math.round(120 - 60 * dx * dx);
      data[o + 3] = 255;
    }
  }
  console.log('source: synthesized coral radial gradient (560x384)');
  return { width: W, height: H, data };
}

const programFile = join(here, 'display.bin');
let program;
if (existsSync(programFile)) {
  program = new Uint8Array(readFileSync(programFile));
  console.log(`program: tools/dsk/display.bin (${program.length} bytes) as TFXT.SYSTEM`);
} else {
  console.warn('WARNING: tools/dsk/display.bin not found — TFXT.SYSTEM is a zero placeholder');
  program = new Uint8Array(512);
}
// TFXT.SYSTEM is a seedling at FIRST_FREE; FRAMES.DAT is a sapling, so its
// data (and the header's first payload block) starts one block past its index.
const progBlocks = Math.max(1, Math.ceil(program.length / 512));
// TFXT.SYSTEM is a seedling (<=512) or sapling (>512: index + data); FRAMES.DAT
// is always a sapling, so its data starts one block past its index.
const firstPayloadBlock = FIRST_FREE + progBlocks + (program.length > 512 ? 1 : 0) + 1;

const src = loadSource();
mkdirSync(outDir, { recursive: true });

function printHeader(dsk) {
  let off = 512;
  const magic = dsk[off++];
  const mode = dsk[off++];
  const frameCount = dsk[off++];
  const flags = dsk[off++];
  console.log(
    `  header: magic 0x${magic.toString(16).padStart(2, '0')}${magic === DSK_MAGIC ? '' : ' (UNEXPECTED)'}, mode ${mode}, frameCount ${frameCount}, flags 0x${flags.toString(16).padStart(2, '0')}`,
  );
  const u16 = () => {
    const v = dsk[off] | (dsk[off + 1] << 8);
    off += 2;
    return v;
  };
  for (let i = 0; i < frameCount; i++) {
    console.log(
      `  frame ${i}: mainLoadAddr $${u16().toString(16).padStart(4, '0')}, mainLen ${u16()}, mainDiskBlock ${u16()}, auxLoadAddr $${u16().toString(16).padStart(4, '0')}, auxLen ${u16()}, auxDiskBlock ${u16()}, switches ${dsk[off++]}`,
    );
  }
}

for (const mode of [4, 5]) {
  const t0 = performance.now();
  const r = optimizeZTemporal(src, { mode, algorithm: 'nearest' });
  const frames = r.result.frames.map((f) => f.image);
  if (frames.some((f) => !f)) throw new Error(`optimizeZTemporal mode ${mode}: missing keyframe image`);
  const payload = serializeDskPayload({ mode, frames, interleave: false }, firstPayloadBlock);
  const dataContent = Buffer.concat(payload.chunks.map((c) => Buffer.from(c.data)));
  const dsk = buildVolume({
    volumeName: 'TFXT',
    files: [
      { name: 'TFXT.SYSTEM', type: 0xff, loadAddr: 0x6000, content: program },
      { name: 'FRAMES.DAT', type: 0x06, loadAddr: 0, content: dataContent },
    ],
    header: payload.header,
  });
  const out = join(outDir, `demo-m${mode}.po`);
  writeFileSync(out, dsk);
  console.log(`\n== ${out} ==`);
  console.log(`  size: ${dsk.length} bytes (DSK_SIZE ${DSK_SIZE})`);
  console.log(
    `  conversion: ${r.cost.frames} frames, error mean ${r.error.mean.toFixed(2)} max ${r.error.max} (${(performance.now() - t0).toFixed(0)} ms)`,
  );
  printHeader(dsk);
}

console.log(`\nwrote ${outDir}/demo-m4.po and ${outDir}/demo-m5.po`);