// Shared harness helpers for the banding audit.
// Usage: import from a script run with `node tools/banding-audit/<x>.mjs`
// from the repo root (tsx resolves the .ts imports).
import { register } from 'tsx/esm/api';
register();
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

export const BW = 560, BH = 384;
const here = dirname(fileURLToPath(import.meta.url));
export const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });

export const { convertImage } = await import('../../src/core/convert.ts');
export const { renderFrame } = await import('../../src/core/renderer.ts');

// Per-mode render column offset used by the converter's own score():
// source column x is rendered at buffer column x + off.
export const SHIFT = { 0: 0, 1: 0, 2: 2, 3: 2, 4: 2, 5: 3, 6: 3, 7: 0 };

export function solid(r, g, b) {
  const d = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < d.length; i += 4) { d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; }
  return { width: BW, height: BH, data: d };
}

export function loadPng(name) {
  const png = PNG.sync.read(readFileSync(join(here, '..', 'test-patterns', name)));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

export function writePng(name, fb) {
  const png = new PNG({ width: BW, height: BH });
  png.data.set(fb.data);
  writeFileSync(join(OUT, name), PNG.sync.write(png));
}

export const luma = (d, o) => (d[o] * 77 + d[o + 1] * 150 + d[o + 2] * 29) >> 8;

/** Convert + render one (source, mode) pair. */
export function convertRender(img, mode, opts = {}) {
  const mem = convertImage(img, { mode, ...opts });
  const fb = renderFrame(mem, { mode });
  return fb;
}

/**
 * Per-column mean |err| (0-255, mean of 3 channels over all rows), computed
 * shift-corrected: fb column x is compared against source column x - off.
 * Returns Float64Array(BW).
 */
export function colError(fb, img, mode) {
  const off = SHIFT[mode] ?? 0;
  const err = new Float64Array(BW);
  for (let x = 0; x < BW; x++) {
    const sx = x - off;
    if (sx < 0 || sx >= BW) { err[x] = NaN; continue; } // off-screen edge columns
    let s = 0;
    for (let y = 0; y < BH; y++) {
      const o = (y * BW + x) * 4, p = (y * BW + sx) * 4;
      s += Math.abs(fb.data[o] - img.data[p]) + Math.abs(fb.data[o + 1] - img.data[p + 1]) + Math.abs(fb.data[o + 2] - img.data[p + 2]);
    }
    err[x] = s / BH / 3;
  }
  return err;
}

/** Naive per-column error (no shift correction) -- what a raw diff shows. */
export function colErrorNaive(fb, img) {
  const err = new Float64Array(BW);
  for (let x = 0; x < BW; x++) {
    let s = 0;
    for (let y = 0; y < BH; y++) {
      const o = (y * BW + x) * 4;
      s += Math.abs(fb.data[o] - img.data[o]) + Math.abs(fb.data[o + 1] - img.data[o + 1]) + Math.abs(fb.data[o + 2] - img.data[o + 2]);
    }
    err[x] = s / BH / 3;
  }
  return err;
}

/** Phase-bucketed error profile: prof[p] = mean err over columns x with x%P==p. */
export function phaseProfile(err, P) {
  const sum = new Float64Array(P), cnt = new Float64Array(P);
  for (let x = 0; x < BW; x++) {
    if (Number.isNaN(err[x])) continue;
    sum[x % P] += err[x]; cnt[x % P]++;
  }
  const prof = new Float64Array(P);
  let mean = 0, n = 0;
  for (let p = 0; p < P; p++) { prof[p] = cnt[p] ? sum[p] / cnt[p] : 0; mean += prof[p]; n++; }
  mean /= n;
  return { prof, mean, argmax: [...prof].indexOf(Math.max(...prof)), max: Math.max(...prof) };
}

/** Mean of err over a set of column phases (mod P). */
export function phaseMean(err, phases, P) {
  let s = 0, n = 0;
  for (let x = 0; x < BW; x++) {
    if (Number.isNaN(err[x])) continue;
    if (phases.includes(x % P)) { s += err[x]; n++; }
  }
  return n ? s / n : NaN;
}