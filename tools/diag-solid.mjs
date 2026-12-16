// Diagnostic: solid-fill chip selection for one color/mode.
import { convertImage, memoryFromImage } from '../src/core/convert.ts';
import { renderFrame } from '../src/core/renderer.ts';

const mode = Number(process.argv[2] ?? 6);
const rgb = process.argv.slice(3, 6).map(Number);
const BUFFER_WIDTH = 560, BUFFER_HEIGHT = 384;
const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
for (let i = 0; i < data.length; i += 4) {
  data[i] = rgb[0]; data[i + 1] = rgb[1]; data[i + 2] = rgb[2]; data[i + 3] = 255;
}
const src = { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
const po = { isotropic: 0, banded: 0 };
const mem = convertImage(src, { mode, algorithm: 'nearest', policyOut: po });
const fb = renderFrame(memoryFromImage(mem), { mode });
let sum = 0, near = 0;
const n = BUFFER_WIDTH * BUFFER_HEIGHT;
for (let i = 0; i < fb.data.length; i += 4) {
  sum += 0.299 * fb.data[i] + 0.587 * fb.data[i + 1] + 0.114 * fb.data[i + 2];
  const dev = Math.max(Math.abs(fb.data[i] - rgb[0]), Math.abs(fb.data[i + 1] - rgb[1]), Math.abs(fb.data[i + 2] - rgb[2]));
  if (dev <= 48) near++;
}
console.log(`mode ${mode} rgb=${rgb}: meanLuma=${(sum / n).toFixed(2)} nearPct=${(100 * near / n).toFixed(1)}`);
console.log('isoSpec:', po.isoSpec);
// dump first display row's memory bytes (word 0-3 slots)
const { rowAddressFor } = await import('../src/core/colors.ts');
const ra = rowAddressFor(mem, mode, 0);
const bytes = [];
for (let w = 0; w < 4; w++) {
  for (const [name, bank] of [['aux', mem.aux], ['main', mem.main]]) {
    bytes.push(`${name}[${ra + w * 2 + (name === 'main' ? 1 : 0)}]=${bank[ra + w * 2 + (name === 'main' ? 1 : 0)].toString(16)}`);
  }
}
console.log('row0 bytes:', bytes.join(' '));