/**
 * Node-level characterization sweep for the RGB -> memory converter —
 * the acceptance gate for the converter fixes (mode 1 missing alternating
 * columns; the user-screenshot blotchy render, which the "preview: nearest
 * — full: floydsteinberg" chip identifies as the NEAREST preview-fallback
 * path). Pure engine API + the patterns-gallery generators; no browser.
 *
 * Run:  npx tsx src/web/characterize.ts
 *
 * Matrix: every gallery pattern x modes 0-7 x {nearest, floydsteinberg}
 * (text modes 0/1 ignore dithering and use nearest/glyph-matched conversion).
 *
 * GATE (exits non-zero when any gated assertion fails):
 *   - blot check, super-cell patterns (stroke-art, radial, color-blocks)
 *     in graphics modes:
 *       (1) mean rendered luma over source-black px (luma < 16) < 24;
 *       (2) fraction of source-black px rendering at luma > 128 < 0.5%;
 *       (3) largest 4-connected blob of such px < 400 (row-run union).
 *   - column check, ALL patterns in mode 1: ink in BOTH even and odd
 *     7-px column bands.
 * vstripes/checker2 graphics rows are INFORMATIONAL (sub-cell period is
 * unrepresentable by construction; expected errMean ~120+) and never fail
 * the gate. convertErrorOf mean is reported for every combo.
 */

import { convertImage, convertErrorOf, memoryFromImage, renderFrame, blurRenderedDistance } from '../core/index.ts';
import type { Framebuffer, ConvertAlgorithm } from '../core/index.ts';
import { createRGBImage, fillRGB, stampLine } from './rgb.ts';
import type { RGBImage } from './rgb.ts';
import { PATTERNS } from './patterns.ts';

const luma = (d: Uint8Array, o: number): number => (d[o] * 77 + d[o + 1] * 150 + d[o + 2] * 29) >> 8;
/** Patterns whose structure is at/above the target modes' cell scale. */
const SUB_CELL: Record<string, true> = { vstripes: true, checker2: true };

/** Largest 4-connected component of bad px via row-run union (cheap). */
function largestBadBlob(w: number, h: number, bad: Uint8Array): number {
  const x0s: number[] = [];
  const x1s: number[] = [];
  const parent: number[] = [];
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  let prev: number[] = [];
  for (let y = 0; y < h; y++) {
    const cur: number[] = [];
    let x = 0;
    while (x < w) {
      if (bad[y * w + x]) {
        let x1 = x;
        while (x1 < w && bad[y * w + x1]) x1++;
        const idx = x0s.length;
        x0s.push(x);
        x1s.push(x1);
        parent.push(idx);
        for (const pi of prev) {
          if (x0s[pi] < x1 && x < x1s[pi]) {
            const ra = find(idx);
            const rb = find(pi);
            if (ra !== rb) parent[rb] = ra;
          }
        }
        cur.push(idx);
        x = x1;
      } else {
        x++;
      }
    }
    prev = cur;
  }
  const sizes = new Map<number, number>();
  for (let i = 0; i < x0s.length; i++) {
    const r = find(i);
    sizes.set(r, (sizes.get(r) ?? 0) + (x1s[i] - x0s[i]));
  }
  let max = 0;
  for (const s of sizes.values()) if (s > max) max = s;
  return max;
}

interface Row {
  pattern: string;
  mode: number;
  algo: ConvertAlgorithm;
  check: string;
  value: string;
  errMean: number;
  pass: boolean;
  informational: boolean;
}

const rows: Row[] = [];

for (const p of PATTERNS) {
  const src = createRGBImage();
  p.draw(src);
  // RGBImage carries number width/height; the engine wants the literal 560x384.
  const srcImg: Framebuffer = { width: 560, height: 384, data: src.data };
  for (const mode of [0, 1, 2, 3, 4, 5, 6, 7] as const) {
    const algos: ConvertAlgorithm[] = mode === 0 || mode === 1 ? ['nearest'] : ['nearest', 'floydsteinberg'];
    for (const algo of algos) {
      const img = convertImage(srcImg, { mode, algorithm: algo });
      const fb = renderFrame(memoryFromImage(img), { mode });
      const err = convertErrorOf(srcImg, img, { mode });
      let check: string;
      let value: string;
      let pass: boolean;
      let informational = false;
      if (mode === 1) {
        // column check: ALL patterns are gated here
        let evenInk = 0;
        let oddInk = 0;
        for (let y = 0; y < fb.height; y++) {
          for (let x = 0; x < fb.width; x++) {
            if (luma(fb.data, (y * fb.width + x) * 4) > 128) {
              if (Math.floor(x / 7) % 2 === 0) evenInk++;
              else oddInk++;
            }
          }
        }
        check = 'bands';
        value = `even=${evenInk} odd=${oddInk}`;
        pass = evenInk > 0 && oddInk > 0;
      } else if (mode >= 2) {
        // blot check: mean + localized-blot fraction + largest blob
        const bad = new Uint8Array(560 * 384);
        let blackPx = 0;
        let blackRenderSum = 0;
        let badPx = 0;
        for (let o = 0, px = 0; o < src.data.length; o += 4, px++) {
          if (luma(src.data, o) < 16) {
            blackPx++;
            const rl = luma(fb.data, o);
            blackRenderSum += rl;
            if (rl > 128) {
              badPx++;
              bad[px] = 1;
            }
          }
        }
        const mean = blackRenderSum / Math.max(1, blackPx);
        const frac = badPx / Math.max(1, blackPx);
        const blob = largestBadBlob(560, 384, bad);
        check = 'blot';
        value = `mean=${mean.toFixed(2)} frac=${(100 * frac).toFixed(3)}% blob=${blob}`;
        if (SUB_CELL[p.id]) {
          informational = true;
          pass = true; // sub-cell period: unrepresentable by construction
        } else {
          pass = mean < 24 && frac < 0.005 && blob < 400;
        }
      } else {
        check = 'n/a';
        value = '-';
        pass = true;
      }
      rows.push({ pattern: p.id, mode, algo, check, value, errMean: err.mean, pass, informational });
    }
  }
}

// Gated solids section (t39): constant color chips in m5/m6 are gated by the
// blur-rendered chip distance (src/core/blur.ts): collapse to the 560x192
// logical grid in linear light, Gaussian blur (sigma 4, radius 12), OKLab
// deltaE against the chip. Kernel support (24 px) is smaller than the 28 px
// fetch period, so a banded field does NOT blur-match its own mean. The
// browser t15 defect (constant red rendering as a 4-phase 28px rainbow)
// failed these rows on the pre-fix tree. Thresholds: representable chips
// gate at 0.15; a chip with no representable blur-match class gates at its
// nearest achievable blur match + 0.02 (documented per chip once measured).
// Blur chip-distance gates. Representable chips (a bit combination blur-
// matches the chip) gate at 0.15. Chips with no representable class gate at
// their measured blur floor + 0.02: the hardware phase palette for m5/m6 has
// no red-family colour (phase colours are orange/magenta/blue/pink) and no
// exact orange or magenta, so red/orange/magenta/yellow document an
// unrepresentable blur class; the winning class is the nearest achievable
// blur match, never a vertical-stripe field. Floors measured 2026-12-13
// (m5 and m6 identical): red 0.311, orange 0.222, yellow 0.176, magenta
// 0.351; the user-supplied DHGR red reference blurs at 0.048 and is NOT
// reachable at 7px unit granularity (its texture is finer than a unit).
// t41 (2026-12-13): the phase-band discriminator (circular hue spread of
// the chromatic column means + complement fraction) plus the hue-cone chain
// and serpentine dash families retire the column-mixed winners; red now
// lands on the serpentine cone-dash word (orange-family field, one dark
// column per 7 walking k=1 column/row): blur 0.076, gate tightened to the
// reference-quality class 0.15. Measured floors: red 0.076, orange 0.230,
// yellow 0.176, magenta 0.279 (ntsc == default monitor). The outlaw ref's
// 0.048 stays below our column-granularity floor; the 0.15 gate is met by
// the single-hue field the ref itself occupies (555/556 columns hue ~15).
const SOLIDS: Array<[string, number, number, number, number]> = [
  ['red', 250, 15, 0, 0.15],
  ['orange', 255, 128, 0, 0.34],
  ['yellow', 255, 255, 0, 0.2],
  ['green', 0, 255, 0, 0.15],
  ['blue', 0, 0, 255, 0.15],
  ['purple', 128, 0, 255, 0.15],
  ['magenta', 255, 0, 255, 0.37],
  ['cyan', 0, 255, 255, 0.15],
];
const ALGOS: ConvertAlgorithm[] = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'];
for (const [name, sr, sg, sb, dEThresh] of SOLIDS) {
  for (const mode of [5, 6] as const) {
    for (const algo of ALGOS) {
      const img = createRGBImage();
      fillRGB(img, sr, sg, sb);
      const srcImg: Framebuffer = { width: 560, height: 384, data: img.data };
      const mem = memoryFromImage(convertImage(srcImg, { mode, algorithm: algo }));
      const fb = renderFrame(mem, { monitor: 'ntsc' });
      const blurDE = blurRenderedDistance(fb, [sr, sg, sb]);
      const err = convertErrorOf(srcImg, mem);
      const pass = blurDE <= dEThresh;
      rows.push({
        pattern: `solid-${name}`,
        mode,
        algo,
        check: 'solids',
        value: `blurDE=${blurDE.toFixed(3)}<=${dEThresh}`,
        errMean: err.mean,
        pass,
        informational: false,
      });
    }
  }
}

// t40: region-chip gates — the user's failing case (flat chip field + a
// contrasting logo in-frame). Per-block blur selection in convert.ts keys the
// searched winner on each constant block's own colour (winner map), so a field
// block beside a logo adopts the same class as a whole-frame chip of that
// colour instead of falling into a per-colour policy branch. Field region =
// the 160 rows below the logo bbox (logo 240,172 80x40; kernel margin
// included); column banding = phase-locked std of column means (grouped by
// column position mod the 28px fetch period, logo halo columns excluded).
// Fail-first on the pre-fix tree (2026-12-13): the in-frame field block fell
// into the hue-faithful policy and rendered the 28px vertical rainbow --
// red/magenta phase std 9.9-45.9, yellow blurDE 0.483-0.534. t41 fixed-tree
// measures: red 0.076/std 0.57, yellow 0.176/1.41, magenta 0.279/0.73,
// green 0.115/0.70; gates below carry the margins (red gate 0.15).
const REGION_LOGO: [number, number, number, number] = [240, 172, 80, 40];
const REGION: Array<[string, number, number, number, number, number]> = [
  // name, r, g, b, blurDE gate, column-mean-std gate
  ['red', 250, 15, 0, 0.15, 6],
  ['yellow', 255, 255, 0, 0.23, 6],
  ['magenta', 255, 0, 255, 0.4, 6],
  ['green', 0, 255, 0, 0.18, 6],
];
for (const [name, sr, sg, sb, dEThresh, stdThresh] of REGION) {
  for (const mode of [5, 6] as const) {
    for (const algo of ALGOS) {
      const img = createRGBImage();
      fillRGB(img, sr, sg, sb);
      const [lx, ly, lw, lh] = REGION_LOGO;
      for (let y = ly; y < ly + lh; y++) {
        for (let x = lx; x < lx + lw; x++) {
          const o = (y * 560 + x) * 4;
          img.data[o] = 255;
          img.data[o + 1] = 255;
          img.data[o + 2] = 255;
          img.data[o + 3] = 255;
        }
      }
      const srcImg: Framebuffer = { width: 560, height: 384, data: img.data };
      const mem = memoryFromImage(convertImage(srcImg, { mode, algorithm: algo }));
      const fb = renderFrame(mem, { monitor: 'ntsc' });
      const crop = new Uint8Array(560 * 160 * 4);
      crop.set(fb.data.subarray(224 * 560 * 4, 384 * 560 * 4));
      const blurDE = blurRenderedDistance({ width: 560, height: 160, data: crop }, [sr, sg, sb]);
      // Phase-locked banding over field columns away from the logo halo:
      // group column means by position mod the 28px fetch period and take the
      // std of the group means. Systematic phase banding (a banded field's
      // 4-phase 28px rainbow) shows up as group spread; error-diffusion
      // speckle does not (column-random), and the logo's diffusion halo is
      // excluded by column band (pre-fix FS green: halo columns pushed the
      // all-column phase std to 11.98 while banding-free field sits ~0.5).
      const haloLo = REGION_LOGO[0] - 16;
      const haloHi = REGION_LOGO[0] + REGION_LOGO[2] + 16;
      const gSum = new Float64Array(28);
      const gCnt = new Float64Array(28);
      for (let x = 0; x < 560; x++) {
        if (x >= haloLo && x < haloHi) continue;
        let acc = 0;
        for (let y = 0; y < 160; y++) acc += luma(fb.data, ((y + 224) * 560 + x) * 4);
        const k = x % 28;
        gSum[k] += acc / 160;
        gCnt[k]++;
      }
      let gmean = 0;
      let gn = 0;
      for (let k = 0; k < 28; k++) {
        if (gCnt[k] === 0) continue;
        gSum[k] /= gCnt[k];
        gmean += gSum[k];
        gn++;
      }
      let gvar = 0;
      for (let k = 0; k < 28; k++) {
        if (gCnt[k] === 0) continue;
        gvar += (gSum[k] - gmean / gn) ** 2;
      }
      const std = Math.sqrt(gvar / gn);
      const err = convertErrorOf(srcImg, mem);
      rows.push({
        pattern: `region-${name}`,
        mode,
        algo,
        check: 'region',
        // refs = blur chip distances of the user-supplied red references
        // (hgr-red-acceptable 0.140, dhgr-red-outlaw-acceptable 0.048 vs
        // (250,15,0)), measured 2026-12-13 by tools/compare/refs/red-references.ts;
        // reported on every region row for context (the dhgr figure is sub-unit
        // texture and unreachable at 7px unit granularity).
        value: `blurDE=${blurDE.toFixed(3)}<=${dEThresh} std=${std.toFixed(2)}<=${stdThresh} refs 0.140/0.048`,
        errMean: err.mean,
        pass: blurDE <= dEThresh && std <= stdThresh,
        informational: false,
      });
    }
  }
}

// Mode-4 red dither classes: the HGR reference (user-supplied
// tools/compare/refs/hgr-red-acceptable.png, blurDE 0.140 vs the chip) is
// the sanity anchor for this family; our m4 dither must blur-match at least
// as well as the 0.15 gate. Pattern differs run to run; similarity is in
// blur-read, not pixel layout.
for (const algo of ALGOS) {
  const img = createRGBImage();
  fillRGB(img, 250, 15, 0);
  const srcImg: Framebuffer = { width: 560, height: 384, data: img.data };
  const mem = memoryFromImage(convertImage(srcImg, { mode: 4, algorithm: algo }));
  const fb = renderFrame(mem, { monitor: 'ntsc' });
  const blurDE = blurRenderedDistance(fb, [250, 15, 0]);
  const err = convertErrorOf(srcImg, mem);
  rows.push({
    pattern: 'solid-red-hgr',
    mode: 4,
    algo,
    check: 'solids',
    value: `blurDE=${blurDE.toFixed(3)}<=0.15`,
    errMean: err.mean,
    pass: blurDE <= 0.15,
    informational: false,
  });
}

const pad = (s: string, n: number): string => s.padEnd(n);
console.log('# vstripes/checker2 graphics rows are informational: sub-cell period, unrepresentable by construction; expected errMean ~120+');
console.log(`${pad('pattern', 13)}${pad('mode', 5)}${pad('algo', 16)}${pad('check', 6)}${pad('value', 38)}${pad('errMean', 9)}result`);
for (const r of rows) {
  const verdict = r.informational ? 'INFO' : r.pass ? 'PASS' : 'FAIL';
  console.log(
    `${pad(r.pattern, 13)}${pad(String(r.mode), 5)}${pad(r.algo, 16)}${pad(r.check, 6)}${pad(r.value, 38)}${pad(r.errMean.toFixed(2), 9)}${verdict}`,
  );
}

const gateFailures = rows.filter((r) => !r.pass && !r.informational);
const gated = rows.filter((r) => !r.informational && r.check !== 'n/a');
console.log(`\ngate: ${gated.length - gateFailures.length}/${gated.length} gated combos pass (${rows.filter((r) => r.informational).length} informational rows)`);
if (gateFailures.length > 0) {
  console.log('gate failures:');
  for (const f of gateFailures) console.log(`  mode ${f.mode} ${f.algo} on ${f.pattern}: ${f.check} ${f.value}`);
}

// Call-outs requested for the routing decision.
const callout = (pattern: string, mode: number, algo: string): Row | undefined =>
  rows.find((r) => r.pattern === pattern && r.mode === mode && r.algo === algo);
const userCombo = callout('stroke-art', 4, 'nearest');
if (userCombo) {
  console.log(`\nUSER SCREENSHOT COMBO (mode 4 nearest on stroke art): ${userCombo.pass ? 'PASS' : 'FAIL'} — ${userCombo.value}, errMean ${userCombo.errMean.toFixed(2)}`);
}
for (const pattern of ['stroke-art', 'color-blocks']) {
  const r = callout(pattern, 1, 'nearest');
  if (r) console.log(`mode 1 nearest on ${pattern}: ${r.pass ? 'PASS' : 'FAIL'} — ${r.value}, errMean ${r.errMean.toFixed(2)}`);
}

// ---- text probes (report-only, not gated): thin-line / border-line / stroke-art
{
  const probes: [string, (img: RGBImage) => void][] = [
    ['thin-line', (img) => {
      fillRGB(img, 0, 0, 0);
      // 2px-tall line on the hyphen glyph row (glyph row 3 = buffer rows
      // 198-199). A 1px horizontal line TIES with space for every glyph
      // (glyph ink spans 2 buffer rows, so the mask penalty equals the
      // unrendered-line penalty) and correctly converts to all-space;
      // 2px is the minimum strictly-representable horizontal line.
      stampLine(img, 0, 198, 559, 198, 1, 255, 255, 255);
      stampLine(img, 0, 199, 559, 199, 1, 255, 255, 255);
    }],
    ['border-line', (img) => {
      fillRGB(img, 0, 0, 0);
      stampLine(img, 24, 24, 535, 24, 1, 255, 255, 255);
      stampLine(img, 535, 24, 535, 359, 1, 255, 255, 255);
      stampLine(img, 535, 359, 24, 359, 1, 255, 255, 255);
      stampLine(img, 24, 359, 24, 24, 1, 255, 255, 255);
    }],
    ['stroke-art', (img) => {
      PATTERNS.find((p) => p.id === 'stroke-art')?.draw(img);
    }],
  ];
  console.log('\ntext probes (report-only, nearest):');
  console.log(`${pad('probe', 13)}${pad('mode', 5)}${pad('textMean(err)', 14)}${pad('renderInk%', 12)}m1 bands even/odd`);
  for (const [name, draw] of probes) {
    const src = createRGBImage();
    draw(src);
    const srcImg: Framebuffer = { width: 560, height: 384, data: src.data };
    for (const mode of [0, 1] as const) {
      const img = convertImage(srcImg, { mode });
      const err = convertErrorOf(srcImg, img, { mode });
      const fb = renderFrame(memoryFromImage(img), { mode });
      let ink = 0;
      for (let i = 0; i < fb.data.length; i += 4) if (luma(fb.data, i) > 128) ink++;
      let bands = '-';
      if (mode === 1) {
        let even = 0;
        let odd = 0;
        for (let y = 0; y < 384; y++) {
          for (let x = 0; x < 560; x++) {
            if (luma(fb.data, (y * 560 + x) * 4) > 128) {
              if (Math.floor(x / 7) % 2 === 0) even++;
              else odd++;
            }
          }
        }
        bands = `${even}/${odd}`;
      }
      console.log(`${pad(name, 13)}${pad(String(mode), 5)}${pad(err.mean.toFixed(2), 14)}${pad((100 * ink / (560 * 384)).toFixed(2), 12)}${bands}`);
    }
  }
}

// tsconfig.web.json runs with "types": [] (browser purity), so the node
// `process` global is untyped in this program; under tsx it always exists.
const g = globalThis as typeof globalThis & { process?: { exit(code: number): never } };
g.process?.exit(gateFailures.length === 0 ? 0 : 1);