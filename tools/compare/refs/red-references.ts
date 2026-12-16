/**
 * Red-family reference sanity + comparison for the blur chip metric (t39).
 *
 * References (user-supplied 2026-12-13, acceptable red-family renders):
 *   hgr-red-acceptable.png      - 290x200 dithered red/pink/black HGR texture.
 *   dhgr-red-outlaw-acceptable.png - 556x385 Outlaw DHGR red: orange field with
 *     sparse dark diagonal-dash texture; the qualitative floor for m5/m6 red
 *     (never vertical stripes).
 *
 * Run: npx tsx tools/compare/refs/red-references.ts
 *
 * Prints: each reference's blur chip distance vs the red chip (250,15,0),
 * our mode-4 red dither classes (all algorithms), and our m5/m6 constant-red
 * winning classes with their blur distances and isoSpec class names.
 */

import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import {
  convertImage,
  memoryFromImage,
  renderFrame,
  blurRenderedDistance,
  blurFlatDistance,
} from '../../../src/core/index.ts';
import type { ConvertAlgorithm, Framebuffer } from '../../../src/core/index.ts';

const CHIP: [number, number, number] = [250, 15, 0];
const ALGOS: ConvertAlgorithm[] = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'];

const ref = (name: string): { width: number; height: number; data: Uint8Array } => {
  const png = PNG.sync.read(readFileSync(new URL(`./${name}`, import.meta.url)));
  return { width: png.width, height: png.height, data: png.data };
};

const hgr = ref('hgr-red-acceptable.png');
const dhgr = ref('dhgr-red-outlaw-acceptable.png');
// HGR reference is single-height logical: no double-height collapse.
const hgrBlur = blurFlatDistance(hgr, CHIP);
// DHGR reference is framebuffer-sized: collapse double-height row pairs.
const dhgrBlur = blurRenderedDistance(dhgr, CHIP);
console.log(`ref hgr-red-acceptable      ${hgr.width}x${hgr.height} blurDE=${hgrBlur.toFixed(3)}`);
console.log(`ref dhgr-red-outlaw         ${dhgr.width}x${dhgr.height} blurDE=${dhgrBlur.toFixed(3)}`);

const redFB: Framebuffer = { width: 560, height: 384, data: new Uint8Array(560 * 384 * 4) };
for (let i = 0; i < redFB.data.length; i += 4) {
  redFB.data[i] = CHIP[0];
  redFB.data[i + 1] = CHIP[1];
  redFB.data[i + 2] = CHIP[2];
  redFB.data[i + 3] = 255;
}

const row = (label: string, blur: number, extra = ''): void => {
  console.log(`${label.padEnd(34)} blurDE=${blur.toFixed(3)} ${extra}`);
};

for (const algo of ALGOS) {
  const policyOut: { isoSpec?: string } = {};
  const mem = memoryFromImage(convertImage(redFB, { mode: 4, algorithm: algo, policyOut }));
  const fb = renderFrame(mem, { monitor: 'ntsc' });
  row(`ours m4 red ${algo}`, blurRenderedDistance(fb, CHIP), `iso=${policyOut.isoSpec ?? '-'}`);
}

for (const mode of [5, 6] as const) {
  const policyOut: { isoSpec?: string } = {};
  const mem = memoryFromImage(convertImage(redFB, { mode, algorithm: 'nearest', policyOut }));
  const fb = renderFrame(mem, { monitor: 'ntsc' });
  const blur = blurRenderedDistance(fb, CHIP);
  const win = policyOut.isoSpec ?? '-';
  // The dhgr reference (0.048) is sub-unit texture (sparse dark dashes finer
  // than a 7px unit): unreachable at unit granularity, documented floor 0.311
  // (characterize SOLIDS red gate 0.33). The gate is the documented floor;
  // the references are reported for context only.
  const verdict = blur <= 0.33
    ? `<= floor 0.33 OK (dhgr ref ${dhgrBlur.toFixed(3)} sub-unit, unreachable)`
    : `> floor 0.33 FAIL`;
  row(`ours m${mode} red nearest`, blur, `iso=${win} ${verdict}`);
}