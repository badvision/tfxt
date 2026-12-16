#!/usr/bin/env node
// Adjudication for tools/compare/REPORT.md's single failing capture
// (engm5magenta, 92.679% px differ).
//
// The capture log tools/refshots/logs/engm5magenta.log proves the reference
// PNG was taken from a CORRUPTED memory state (write-routing race, the exact
// defect class documented in docs/REFSHOTS.md):
//   memaux  2000: 34 0C 34 0C ...  == eng-m5magenta-MAIN.bin first bytes
//   memmain 2000: 00 00 FF FF ...  == RAM128k unwritten-bank init pattern
// i.e. BOTH loadbins landed in aux (the main blob overwrote the aux blob)
// and main kept the boot pattern. The eng* extra.json captures ship with
// verify: undefined, so the race was never gated.
//
// This script renders the CORRUPTED state through the engine (aux = main
// blob, main = 00 00 FF FF repeating over the DHGR page) and diffs against
// the reference PNG. If identical, the renderer reproduces jace exactly even
// on the corrupted state, and the compare failure is a capture defect.
//
// Run: node --experimental-strip-types tools/dhgr-audit/adjudicate-magenta.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const engine = await import(pathToFileURL(join(repoRoot, 'src/core/index.ts')).href);
const { AppleIIMemory, renderFrame, defaultSwitches } = engine;

const auxBlob = readFileSync(join(repoRoot, 'tools/capture/blobs/eng-m5magenta-main.bin')); // landed in aux
const aux = new Uint8Array(0x10000);
aux.set(auxBlob, 0x2000);
const main = new Uint8Array(0x10000);
for (let i = 0x2000; i < 0x4000; i += 4) {
  main[i] = 0x00; main[i + 1] = 0x00; main[i + 2] = 0xff; main[i + 3] = 0xff;
}
const switches = { ...defaultSwitches(), textOn: false, mixed: false, page2: false, hires: true, dhires: true, col80: true };

const fb = renderFrame(new AppleIIMemory(main, aux, switches), { mode: 5, monitor: 'ntsc' });

const ref = PNG.sync.read(readFileSync(join(repoRoot, 'tools/refshots/engm5magenta.png')));
let diff = 0;
const first = [];
for (let y = 0; y < ref.height; y++) {
  for (let x = 0; x < ref.width; x++) {
    const i = (y * ref.width + x) << 2;
    if (fb.data[i] !== ref.data[i] || fb.data[i + 1] !== ref.data[i + 1] || fb.data[i + 2] !== ref.data[i + 2]) {
      diff++;
      if (first.length < 10) first.push({ x, y, ref: [ref.data[i], ref.data[i + 1], ref.data[i + 2]], got: [fb.data[i], fb.data[i + 1], fb.data[i + 2]] });
    }
  }
}
console.log(`corrupted-state engine render vs engm5magenta.png: ${diff} differing px of ${ref.width * ref.height}`);
if (first.length) console.log('first:', JSON.stringify(first));

// Diff image for the record.
const out = new PNG({ width: ref.width, height: ref.height * 2 });
for (let y = 0; y < ref.height; y++) {
  for (let x = 0; x < ref.width; x++) {
    const i = (y * ref.width + x) << 2;
    const same = fb.data[i] === ref.data[i] && fb.data[i + 1] === ref.data[i + 1] && fb.data[i + 2] === ref.data[i + 2];
    out.data[i] = ref.data[i]; out.data[i + 1] = ref.data[i + 1]; out.data[i + 2] = ref.data[i + 2]; out.data[i + 3] = 255;
    const b = ((ref.height + y) * ref.width + x) << 2;
    if (same) {
      out.data[b] = fb.data[i]; out.data[b + 1] = fb.data[i + 1]; out.data[b + 2] = fb.data[i + 2]; out.data[b + 3] = 255;
    } else {
      out.data[b] = 255; out.data[b + 1] = 0; out.data[b + 2] = 255; out.data[b + 3] = 255;
    }
  }
}
writeFileSync(join(here, 'out/diff-adjudicate-magenta.png'), PNG.sync.write(out));
console.log(`wrote ${join(here, 'out/diff-adjudicate-magenta.png')}`);
process.exit(diff === 0 ? 0 : 1);