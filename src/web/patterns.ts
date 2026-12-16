/**
 * Deterministic test patterns for the RGB source surface (patterns gallery
 * in workflow.ts; the node characterization harness in characterize.ts
 * reuses the same generators). Pure typed-array math, no assets, no DOM —
 * every generator replaces the whole surface starting from opaque black.
 */

import type { RGBImage } from './rgb.ts';
import { fillRGB, setPixelRGB, stampLine } from './rgb.ts';

type Rgb = [number, number, number];

/** Polyline of stampLine segments; points are [x, y] in surface pixels. */
function strokePath(img: RGBImage, pts: readonly (readonly [number, number])[], width: number, [r, g, b]: Rgb): void {
  for (let i = 1; i < pts.length; i++) {
    stampLine(img, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, r, g, b);
  }
}

// ---- (a) stroke art: white text-like hand strokes + a blue curve ----------

// Glyph strokes in a 28x48 box, "HELLO!"-style, deterministic coordinates.
const LETTERS: ReadonlyArray<readonly (readonly [number, number])[][]> = [
  // H
  [[[2, 0], [2, 48]], [[26, 0], [26, 48]], [[2, 24], [26, 24]]],
  // E
  [[[26, 0], [2, 0]], [[2, 0], [2, 48]], [[2, 24], [22, 24]], [[2, 48], [26, 48]]],
  // L
  [[[2, 0], [2, 48]], [[2, 48], [26, 48]]],
  // L
  [[[2, 0], [2, 48]], [[2, 48], [26, 48]]],
  // O (closed octagon loop)
  [[[8, 0], [20, 0], [26, 10], [26, 38], [20, 48], [8, 48], [2, 38], [2, 10], [8, 0]]],
  // !
  [[[14, 0], [14, 34]], [[14, 42], [14, 48]]],
];

export function drawStrokeArt(img: RGBImage): void {
  fillRGB(img, 0, 0, 0);
  const charW = 28;
  const gap = 16;
  const total = LETTERS.length * charW + (LETTERS.length - 1) * gap;
  const x0 = Math.floor((560 - total) / 2);
  const y0 = 64;
  LETTERS.forEach((strokes, li) => {
    for (const poly of strokes) {
      const pts = poly.map(([x, y]) => [x0 + li * (charW + gap) + x, y0 + y] as const);
      strokePath(img, pts, 2, [255, 255, 255]);
    }
  });
  // blue sine curve across the lower frame
  const pts: [number, number][] = [];
  for (let x = 0; x <= 558; x += 2) {
    pts.push([x, Math.round(300 + 56 * Math.sin(x / 42))]);
  }
  strokePath(img, pts, 2, [70, 130, 255]);
}

// ---- (b) 1-px vertical stripes, full frame (column test) ------------------

export function drawVStripes(img: RGBImage): void {
  const d = img.data;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const v = x % 2 === 0 ? 255 : 0;
      const o = (y * img.width + x) * 4;
      d[o] = v;
      d[o + 1] = v;
      d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
}

// ---- (c) fine 2-px checkerboard --------------------------------------------

export function drawChecker2(img: RGBImage): void {
  const d = img.data;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const v = ((x >> 1) + (y >> 1)) & 1 ? 255 : 0;
      const o = (y * img.width + x) * 4;
      d[o] = v;
      d[o + 1] = v;
      d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
}

// ---- (d) radial gradient white -> black -------------------------------------

export function drawRadial(img: RGBImage): void {
  const cx = img.width / 2;
  const cy = img.height / 2;
  const rMax = Math.hypot(cx, cy);
  const d = img.data;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      const v = Math.max(0, Math.round(255 * (1 - dist / rMax)));
      const o = (y * img.width + x) * 4;
      d[o] = v;
      d[o + 1] = v;
      d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
}

// ---- (e) color-on-black: hue blocks + curves --------------------------------

export function drawColorBlocks(img: RGBImage): void {
  fillRGB(img, 0, 0, 0);
  const blocks: [number, number, number, number, Rgb][] = [
    // x, y, w, h, color
    [40, 40, 120, 80, [255, 60, 60]],
    [220, 40, 120, 80, [60, 220, 90]],
    [400, 40, 120, 80, [240, 220, 60]],
    [120, 250, 120, 80, [220, 80, 220]],
    [330, 250, 120, 80, [80, 220, 240]],
  ];
  for (const [bx, by, bw, bh, [r, g, b]] of blocks) {
    for (let y = by; y < by + bh; y++) {
      for (let x = bx; x < bx + bw; x++) setPixelRGB(img, x, y, r, g, b);
    }
  }
  // orange ellipse outline + blue arc, deterministic sampling
  const circle: [number, number][] = [];
  for (let a = 0; a <= 360; a += 2) {
    const rad = (a * Math.PI) / 180;
    circle.push([Math.round(280 + 100 * Math.cos(rad)), Math.round(192 + 70 * Math.sin(rad))]);
  }
  strokePath(img, circle, 2, [255, 150, 50]);
  const arc: [number, number][] = [];
  for (let a = 200; a <= 340; a += 2) {
    const rad = (a * Math.PI) / 180;
    arc.push([Math.round(280 + 190 * Math.cos(rad)), Math.round(192 + 150 * Math.sin(rad))]);
  }
  strokePath(img, arc, 2, [90, 110, 255]);
}

export interface PatternDef {
  id: string;
  label: string;
  title: string;
  draw(img: RGBImage): void;
}

export const PATTERNS: readonly PatternDef[] = [
  { id: 'stroke-art', label: 'stroke art', title: 'White text-like strokes + blue curve on black (user-scenario mimic)', draw: drawStrokeArt },
  { id: 'vstripes', label: 'v-stripes 1px', title: '1-px vertical white/black stripes, full frame (column test)', draw: drawVStripes },
  { id: 'checker2', label: 'checker 2px', title: 'Fine 2-px checkerboard', draw: drawChecker2 },
  { id: 'radial', label: 'radial gradient', title: 'Radial white-to-black gradient', draw: drawRadial },
  { id: 'color-blocks', label: 'color blocks', title: 'Hue blocks + ellipse/arc curves on black', draw: drawColorBlocks },
];