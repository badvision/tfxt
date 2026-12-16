#!/usr/bin/env node
// Test-pattern generator for tfxt mode-conversion validation.
//
// Emits a battery of 560x384 RGBA PNGs (Apple II double-height native
// resolution) that stress the RGB -> mode conversion pipeline: line art at
// many angles (the 14px-left diagonal duplicate bug lives here), checkerboards
// at several cell sizes and contrast levels, gradients (including palette
// stress pairs), photo-like noise/texture content, and edge cases (solid
// fills, 1px stripes, large flat regions).
//
// Run:  node tools/generate-test-patterns.mjs        (from anywhere)
// Out:  tools/test-patterns/*.png + manifest.json
//
// The companion round-trip harness (tools/round-trip-test.mjs) consumes the
// manifest, converts every pattern to modes 0-7 (nearest), renders the memory
// back to RGB ("what the Apple // would show"), and compares against the
// source in OKLab.
//
// Everything is deterministic: no clock, no unseeded randomness.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'test-patterns');
mkdirSync(outDir, { recursive: true });

const W = 560;
const H = 384;
const N = W * H;

// ---------------------------------------------------------------------------
// Canvas helpers
// ---------------------------------------------------------------------------

/** Fresh 560x384 RGBA canvas, alpha 255 everywhere, RGB zeroed (black). */
function canvas() {
  const data = new Uint8Array(N * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width: W, height: H, data };
}

/** Set one pixel (bounds-checked). */
function px(img, x, y, r, g, b) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const o = (y * W + x) * 4;
  img.data[o] = r;
  img.data[o + 1] = g;
  img.data[o + 2] = b;
  img.data[o + 3] = 255;
}

/** Solid-canvas helper. */
function solid(r, g, b) {
  const img = { width: W, height: H, data: new Uint8Array(N * 4) };
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    img.data[o] = r;
    img.data[o + 1] = g;
    img.data[o + 2] = b;
    img.data[o + 3] = 255;
  }
  return img;
}

/** Bresenham line with `t` x `t` pixel blocks (t=1 for hairlines). */
function line(img, x0, y0, x1, y1, [r, g, b], t = 1) {
  x0 |= 0; y0 |= 0; x1 |= 0; y1 |= 0;
  const dx = Math.abs(x1 - x0);
  const dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx - dy;
  let x = x0;
  let y = y0;
  const half = (t - 1) >> 1;
  for (;;) {
    for (let ty = 0; ty < t; ty++) {
      for (let tx = 0; tx < t; tx++) px(img, x - half + tx, y - half + ty, r, g, b);
    }
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; x += sx; }
    if (e2 < dx) { err += dx; y += sy; }
  }
}

/** Even-odd scanline polygon fill (for triangles / scene shapes). */
function poly(img, points, fillRgb, outlineRgb) {
  const ys = points.map((p) => p[1]);
  const yMin = Math.max(0, Math.min(...ys));
  const yMax = Math.min(H - 1, Math.max(...ys));
  for (let y = yMin; y <= yMax; y++) {
    const xs = [];
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let x = Math.ceil(xs[k]); x <= Math.floor(xs[k + 1]); x++) {
        if (fillRgb) px(img, x, y, fillRgb[0], fillRgb[1], fillRgb[2]);
      }
    }
  }
  if (outlineRgb) {
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      line(img, ax, ay, bx, by, outlineRgb, 1);
    }
  }
}

/** Stroke a circle (|dist - r| <= tol). */
function circle(img, cx, cy, r, rgb, tol = 0.75) {
  const rad = Math.ceil(r + tol + 1);
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dx = -rad; dx <= rad; dx++) {
      const d = Math.hypot(dx, dy);
      if (Math.abs(d - r) <= tol) px(img, cx + dx, cy + dy, rgb[0], rgb[1], rgb[2]);
    }
  }
}

/** Stroke an axis-aligned ellipse (normalized-radius band). */
function ellipse(img, cx, cy, rx, ry, rgb, tol = 0.02) {
  for (let dy = -ry - 1; dy <= ry + 1; dy++) {
    for (let dx = -rx - 1; dx <= rx + 1; dx++) {
      const f = Math.hypot(dx / rx, dy / ry);
      if (Math.abs(f - 1) <= tol) px(img, cx + dx, cy + dy, rgb[0], rgb[1], rgb[2]);
    }
  }
}

/** Stroke an axis-aligned rectangle outline. */
function rect(img, x0, y0, x1, y1, rgb) {
  line(img, x0, y0, x1, y0, rgb, 1);
  line(img, x0, y1, x1, y1, rgb, 1);
  line(img, x0, y0, x0, y1, rgb, 1);
  line(img, x1, y0, x1, y1, rgb, 1);
}

/** Deterministic PRNG (mulberry32). */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bilinear-interpolated value-noise field over a `cell`-sized lattice. */
function valueNoise(seed, cell) {
  const rnd = mulberry32(seed);
  const gw = Math.ceil(W / cell) + 2;
  const gh = Math.ceil(H / cell) + 2;
  const grid = new Float64Array(gw * gh);
  for (let i = 0; i < grid.length; i++) grid[i] = rnd();
  const smooth = (t) => t * t * (3 - 2 * t);
  return (x, y) => {
    const fx = x / cell;
    const fy = y / cell;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = smooth(fx - x0);
    const ty = smooth(fy - y0);
    const v = (gx, gy) => grid[gy * gw + gx];
    const a = v(x0, y0) + (v(x0 + 1, y0) - v(x0, y0)) * tx;
    const b = v(x0, y0 + 1) + (v(x0 + 1, y0 + 1) - v(x0, y0 + 1)) * tx;
    return a + (b - a) * ty;
  };
}

/** HSL (h in degrees, s/l in 0..1) -> [r,g,b] 0-255. */
function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

/** Linear RGB ramp between two colors, sampled across x (or y). */
function rampCanvas(axis, c0, c1) {
  const img = canvas();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = axis === 'x' ? x / (W - 1) : y / (H - 1);
      px(img, x, y,
        Math.round(c0[0] + (c1[0] - c0[0]) * t),
        Math.round(c0[1] + (c1[1] - c0[1]) * t),
        Math.round(c0[2] + (c1[2] - c0[2]) * t));
    }
  }
  return img;
}

// ---------------------------------------------------------------------------
// Pattern builders
// ---------------------------------------------------------------------------

/** Family of parallel diagonal lines at one angle (degrees), spacing in px. */
function diagonalFamily(img, angleDeg, spacing, rgb, t = 1) {
  const m = Math.tan((angleDeg * Math.PI) / 180);
  const extent = Math.abs(m) > 1 ? H / Math.abs(m) : W;
  const count = Math.ceil((W + extent) / spacing);
  for (let i = -count; i <= count; i++) {
    const x0 = i * spacing;
    // slope down-right
    line(img, x0, 0, x0 + H / m, H, rgb, t);
    // mirrored slope up-right
    line(img, x0, H, x0 + H / m, 0, rgb, t);
  }
}

function lineDiagonalFan() {
  // Multi-angle fan: 10..80 degrees, both polarities, 2px strokes.
  const img = solid(0, 0, 0);
  const white = [255, 255, 255];
  for (const a of [10, 20, 30, 40, 50, 60, 70, 80]) {
    diagonalFamily(img, a, 56, white, 2);
  }
  return img;
}

function lineDiagonal1px() {
  // Hairline diagonals: the pattern that exposed the 14px-left duplicate
  // bug. Spacing is fine so duplicate strokes are obvious.
  const img = solid(0, 0, 0);
  const cyan = [0, 255, 255];
  for (const a of [26.57, 45, 63.43]) {
    diagonalFamily(img, a, 28, cyan, 1);
  }
  return img;
}

function lineOrthogonal() {
  // Dense orthogonal hairline grid (stress: axis-aligned 1px features).
  const img = solid(0, 0, 0);
  const white = [255, 255, 255];
  for (let x = 0; x < W; x += 20) line(img, x, 0, x, H - 1, white, 1);
  for (let y = 0; y < H; y += 24) line(img, 0, y, W - 1, y, white, 1);
  return img;
}

function lineShapes() {
  // Circles, ellipses, arcs and rectangles — curvature exposes cell-phase bugs.
  const img = solid(0, 0, 0);
  circle(img, 150, 192, 140, [255, 255, 255], 1);
  circle(img, 400, 192, 90, [0, 255, 255], 1);
  ellipse(img, 280, 192, 250, 170, [255, 255, 0], 0.015);
  ellipse(img, 280, 192, 120, 60, [255, 0, 255], 0.03);
  rect(img, 30, 30, 250, 90, [0, 255, 0]);
  rect(img, 330, 290, 530, 350, [255, 128, 0]);
  return img;
}

function lineArtScene() {
  // Simple colored line-art scene: house, sun, trees, birds, ground.
  const img = solid(255, 255, 255);
  const black = [0, 0, 0];
  // Ground line.
  line(img, 0, 320, W - 1, 320, black, 2);
  // Sun.
  circle(img, 480, 70, 42, [255, 140, 0], 1);
  poly(img, [[452, 70], [508, 70], [480, 44]], [255, 200, 0], [255, 140, 0]);
  // House: body, roof, door, windows.
  poly(img, [[60, 180], [260, 180], [260, 319], [60, 319]], [255, 255, 255], black);
  poly(img, [[40, 180], [280, 180], [160, 92]], [200, 30, 30], black);
  poly(img, [[140, 250], [185, 250], [185, 319], [140, 319]], [120, 70, 20], black);
  poly(img, [[80, 200], [120, 200], [120, 236], [80, 236]], [40, 90, 220], black);
  poly(img, [[205, 200], [245, 200], [245, 236], [205, 236]], [40, 90, 220], black);
  // Trees: triangle canopies + trunks.
  for (const cx of [340, 420, 500]) {
    line(img, cx, 319, cx, 270, [101, 67, 33], 3);
    poly(img, [[cx - 32, 272], [cx + 32, 272], [cx, 200]], [20, 140, 40], [10, 90, 25]);
  }
  // Birds.
  for (const [bx, by] of [[120, 60], [200, 40], [300, 70]]) {
    line(img, bx - 8, by, bx, by + 5, black, 1);
    line(img, bx, by + 5, bx + 8, by, black, 1);
  }
  // Diagonal fence: short parallel strokes (mixed-angle line art).
  for (let x = 20; x < 50; x += 6) line(img, x, 319, x + 10, 280, [101, 67, 33], 1);
  line(img, 18, 288, 52, 288, [101, 67, 33], 1);
  return img;
}

function checker(cell, colA, colB) {
  const img = canvas();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const on = (((x / cell) | 0) + ((y / cell) | 0)) % 2 === 0;
      const c = on ? colA : colB;
      px(img, x, y, c[0], c[1], c[2]);
    }
  }
  return img;
}

function gradGray(mode) {
  // mode: 'x' | 'y' | 'd' (diagonal)
  const img = canvas();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let t;
      if (mode === 'x') t = x / (W - 1);
      else if (mode === 'y') t = y / (H - 1);
      else t = (x / (W - 1) + y / (H - 1)) / 2;
      const v = Math.round(t * 255);
      px(img, x, y, v, v, v);
    }
  }
  return img;
}

function gradRadial() {
  const img = canvas();
  const cx = W / 2;
  const cy = H / 2;
  const rmax = Math.hypot(cx, cy);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = 1 - Math.min(1, Math.hypot(x - cx, y - cy) / rmax); // white center
      const v = Math.round(t * 255);
      px(img, x, y, v, v, v);
    }
  }
  return img;
}

function gradHueWheel() {
  // Full hue rotation across x (palette sweep in one image).
  const img = canvas();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = hslToRgb((360 * x) / (W - 1), 1, 0.5);
      px(img, x, y, r, g, b);
    }
  }
  return img;
}

function photoSmoothNoise() {
  // Smooth hue gradient + mid-frequency value noise: photo-like luminance.
  const img = canvas();
  const n1 = valueNoise(1234, 24);
  const n2 = valueNoise(5678, 6);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const hue = (300 * x) / W + (120 * y) / H;
      const [r, g, b] = hslToRgb(hue, 0.7, 0.55);
      const lum = 0.75 + 0.35 * n1(x, y) + 0.15 * n2(x, y);
      px(img, x, y,
        Math.max(0, Math.min(255, Math.round(r * lum))),
        Math.max(0, Math.min(255, Math.round(g * lum))),
        Math.max(0, Math.min(255, Math.round(b * lum))));
    }
  }
  return img;
}

function photoHighFreq() {
  // Fine per-pixel + 4px-lattice texture with per-channel color speckle.
  const img = canvas();
  const rnd = mulberry32(99);
  const speck = new Float64Array(N * 3);
  for (let i = 0; i < speck.length; i++) speck[i] = rnd();
  const n = valueNoise(4321, 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const base = 110 + 70 * n(x, y);
      for (let c = 0; c < 3; c++) {
        const v = Math.max(0, Math.min(255, Math.round(base + 45 * (speck[o + c] - 0.5) * 2)));
        img.data[o + c] = v;
      }
      img.data[o + 3] = 255;
    }
  }
  return img;
}

function photoMixed() {
  // Left half smooth (gradient + fine noise), right half high-frequency.
  const img = photoHighFreq();
  const n1 = valueNoise(777, 16);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W / 2; x++) {
      const hue = 200 - (160 * x) / (W / 2);
      const [r, g, b] = hslToRgb(hue, 0.65, 0.55);
      const lum = 0.8 + 0.4 * n1(x, y);
      const o = (y * W + x) * 4;
      img.data[o] = Math.max(0, Math.min(255, Math.round(r * lum)));
      img.data[o + 1] = Math.max(0, Math.min(255, Math.round(g * lum)));
      img.data[o + 2] = Math.max(0, Math.min(255, Math.round(b * lum)));
      img.data[o + 3] = 255;
    }
  }
  return img;
}

function edgeStripes() {
  // Highest representable frequency: 1px vertical stripes (top) and 1px
  // horizontal stripes (bottom).
  const img = canvas();
  const white = [255, 255, 255];
  const black = [0, 0, 0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = y < H / 2 ? (x % 2 ? black : white) : (y % 2 ? black : white);
      px(img, x, y, c[0], c[1], c[2]);
    }
  }
  return img;
}

function edgeOnePxChecker() {
  return checker(1, [255, 255, 255], [0, 0, 0]);
}

function edgeLargeRegions() {
  // Low-frequency stress: a few huge flat color blocks.
  const img = canvas();
  const blocks = [
    [0, 0, 280, 192, [0, 0, 0]],
    [280, 0, 560, 192, [255, 255, 255]],
    [0, 192, 187, 384, [255, 0, 0]],
    [187, 192, 374, 384, [0, 255, 0]],
    [374, 192, 560, 384, [0, 0, 255]],
  ];
  for (const [x0, y0, x1, y1, c] of blocks) {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) px(img, x, y, c[0], c[1], c[2]);
    }
  }
  return img;
}

// ---------------------------------------------------------------------------
// Pattern table
// ---------------------------------------------------------------------------

const BLACK = [0, 0, 0];
const WHITE = [255, 255, 255];

const PATTERNS = [
  // --- line art ------------------------------------------------------------
  { id: 'line-diagonals-fan', category: 'lineart',
    description: 'Parallel-line families at 10-80 degrees, both polarities, 2px white strokes on black.',
    build: lineDiagonalFan },
  { id: 'line-diagonals-1px', category: 'lineart',
    description: 'Hairline diagonals at 26.6/45/63.4 degrees (1:2, 1:1, 2:1 slopes), cyan on black; the pattern that exposed 14px-left diagonal duplicates.',
    build: lineDiagonal1px },
  { id: 'line-orthogonal-grid', category: 'lineart',
    description: 'Dense 1px orthogonal grid: vertical every 20px, horizontal every 24px, white on black.',
    build: lineOrthogonal },
  { id: 'line-shapes', category: 'lineart',
    description: 'Circles, ellipses and rectangles in saturated colors on black; curvature exposes cell-phase bugs.',
    build: lineShapes },
  { id: 'line-art-scene', category: 'lineart',
    description: 'Colored line-art scene (house, sun, trees, birds, fence) on white; mixed angles plus flat fills.',
    build: lineArtScene },

  // --- checkerboards ---------------------------------------------------------
  { id: 'checker-4px-bw', category: 'checker',
    description: '4px black/white checkerboard (finest representable cell in most modes).',
    build: () => checker(4, BLACK, WHITE) },
  { id: 'checker-8px-bw', category: 'checker',
    description: '8px black/white checkerboard.',
    build: () => checker(8, BLACK, WHITE) },
  { id: 'checker-16px-bw', category: 'checker',
    description: '16px black/white checkerboard.',
    build: () => checker(16, BLACK, WHITE) },
  { id: 'checker-32px-bw', category: 'checker',
    description: '32px black/white checkerboard (coarse; tests block-edge fidelity).',
    build: () => checker(32, BLACK, WHITE) },
  { id: 'checker-lowcontrast-warm', category: 'checker',
    description: 'Low-contrast warm pair (orange vs lighter amber); stresses dithering of near-identical colors.',
    build: () => checker(8, [232, 163, 61], [224, 176, 96]) },
  { id: 'checker-lowcontrast-cool', category: 'checker',
    description: 'Low-contrast cool pair (blue vs lighter blue); same stress as the warm pair.',
    build: () => checker(8, [61, 107, 232], [96, 136, 232]) },
  { id: 'checker-red-vs-blue', category: 'checker',
    description: 'High-saturation near-equal-luma pair (red vs blue); maximal chroma conflict per 2px unit.',
    build: () => checker(8, [255, 30, 30], [30, 60, 255]) },

  // --- gradients -------------------------------------------------------------
  { id: 'grad-horizontal-gray', category: 'gradient',
    description: 'Horizontal 0-255 grayscale ramp.',
    build: () => gradGray('x') },
  { id: 'grad-vertical-gray', category: 'gradient',
    description: 'Vertical 0-255 grayscale ramp.',
    build: () => gradGray('y') },
  { id: 'grad-diagonal-gray', category: 'gradient',
    description: 'Diagonal 0-255 grayscale ramp.',
    build: () => gradGray('d') },
  { id: 'grad-radial', category: 'gradient',
    description: 'Radial ramp, white center to black corners.',
    build: gradRadial },
  { id: 'grad-hue-wheel', category: 'gradient',
    description: 'Full hue rotation across x at full saturation; sweeps the entire chroma space in one frame.',
    build: gradHueWheel },
  { id: 'grad-red-to-blue', category: 'gradient',
    description: 'Red to blue linear ramp; palette-stress pair (passes through purple, off-palette midpoints).',
    build: () => rampCanvas('x', [255, 0, 0], [0, 0, 255]) },
  { id: 'grad-green-to-magenta', category: 'gradient',
    description: 'Green to magenta linear ramp; the other palette-stress diagonal.',
    build: () => rampCanvas('x', [0, 255, 0], [255, 0, 255]) },

  // --- photo-like --------------------------------------------------------------
  { id: 'photo-smooth-noise', category: 'photo',
    description: 'Hue gradient modulated by two octaves of value noise; smooth photo-like luminance.',
    build: photoSmoothNoise },
  { id: 'photo-highfreq', category: 'photo',
    description: 'Fine 4px-lattice texture with per-channel speckle; gravel-like high-frequency detail.',
    build: photoHighFreq },
  { id: 'photo-mixed', category: 'photo',
    description: 'Left half smooth gradient, right half high-frequency texture; tests mixed-content search.',
    build: photoMixed },

  // --- solid fills (edge cases) ------------------------------------------------
  { id: 'solid-white', category: 'edge',
    description: 'Solid white; uniform-fill and frame-edge (x=558/559) behavior.',
    build: () => solid(255, 255, 255) },
  { id: 'solid-black', category: 'edge',
    description: 'Solid black.',
    build: () => solid(0, 0, 0) },
  { id: 'solid-red', category: 'edge',
    description: 'Solid red.',
    build: () => solid(255, 0, 0) },
  { id: 'solid-green', category: 'edge',
    description: 'Solid green.',
    build: () => solid(0, 255, 0) },
  { id: 'solid-blue', category: 'edge',
    description: 'Solid blue.',
    build: () => solid(0, 0, 255) },

  // --- frequency edge cases ------------------------------------------------------
  { id: 'edge-1px-stripes', category: 'edge',
    description: '1px vertical stripes (top half) and 1px horizontal stripes (bottom half); finer than any mode unit.',
    build: edgeStripes },
  { id: 'edge-1px-checker', category: 'edge',
    description: '1px black/white checkerboard; the highest spatial frequency that exists.',
    build: edgeOnePxChecker },
  { id: 'edge-large-regions', category: 'edge',
    description: 'Five huge flat blocks (black/white/red/green/blue); low-frequency fill fidelity.',
    build: edgeLargeRegions },
];

// ---------------------------------------------------------------------------
// Emit
// ---------------------------------------------------------------------------

function writePng(img, file) {
  const png = new PNG({ width: W, height: H });
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
  writeFileSync(join(outDir, file), PNG.sync.write(png));
}

const manifest = {
  format: 'tfxt-test-patterns-v1',
  width: W,
  height: H,
  note: '560x384 RGBA PNGs for mode-conversion round-trip validation (tools/round-trip-test.mjs).',
  patterns: [],
};

for (const p of PATTERNS) {
  const img = p.build();
  const file = `${p.id}.png`;
  writePng(img, file);
  manifest.patterns.push({ id: p.id, file, category: p.category, description: p.description });
  console.log(`${file} (${p.category})`);
}

writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`\n${PATTERNS.length} patterns -> ${outDir}`);