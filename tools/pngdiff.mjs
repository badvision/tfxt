#!/usr/bin/env node
// Pixel-compare two PNGs.
//   node tools/pngdiff.mjs a.png b.png
// Prints: identical yes/no, diff pixel count, first differing pixel coords.
// Exit 0 if pixel-identical, 1 otherwise.

import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const [aPath, bPath] = process.argv.slice(2);
if (!aPath || !bPath) {
  console.error('usage: node tools/pngdiff.mjs <a.png> <b.png>');
  process.exit(2);
}

const a = PNG.sync.read(readFileSync(aPath));
const b = PNG.sync.read(readFileSync(bPath));

if (a.width !== b.width || a.height !== b.height) {
  console.log(`NOT identical: size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  process.exit(1);
}

let diff = 0;
const first = [];
for (let y = 0; y < a.height; y++) {
  for (let x = 0; x < a.width; x++) {
    const i = (a.width * y + x) << 2;
    if (
      a.data[i] !== b.data[i] ||
      a.data[i + 1] !== b.data[i + 1] ||
      a.data[i + 2] !== b.data[i + 2]
    ) {
      diff++;
      if (first.length < 10) first.push(`(${x},${y}) a=${a.data[i]},${a.data[i + 1]},${a.data[i + 2]} b=${b.data[i]},${b.data[i + 1]},${b.data[i + 2]}`);
    }
  }
}

if (diff === 0) {
  console.log(`IDENTICAL: ${a.width}x${a.height}, 0 differing pixels`);
  process.exit(0);
}
console.log(`NOT identical: ${a.width}x${a.height}, ${diff} differing pixels`);
for (const f of first) console.log('  first diffs:', f);
process.exit(1);