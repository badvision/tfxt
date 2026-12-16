import type { Framebuffer } from '../types.ts';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import { textOffset } from '../tables.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT } from '../geometry.ts';

/** Coordinates of every pixel where two framebuffers differ. */
export function diffPixels(a: Framebuffer, b: Framebuffer): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const off = (y * a.width + x) << 2;
      if (
        a.data[off] !== b.data[off] ||
        a.data[off + 1] !== b.data[off + 1] ||
        a.data[off + 2] !== b.data[off + 2] ||
        a.data[off + 3] !== b.data[off + 3]
      ) {
        out.push([x, y]);
      }
    }
  }
  return out;
}

/** True if every differing pixel lies within [x0..x1] x [y0..y1]. */
export function diffsWithin(diffs: Array<[number, number]>, x0: number, x1: number, y0: number, y1: number): boolean {
  return diffs.every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);
}

/** First (leftmost, topmost) differing pixel, or null. */
export function firstDiff(diffs: Array<[number, number]>): [number, number] | null {
  if (diffs.length === 0) return null;
  let best = diffs[0];
  for (const d of diffs) {
    if (d[1] < best[1] || (d[1] === best[1] && d[0] < best[0])) best = d;
  }
  return best;
}

export function rgbaAt(fb: Framebuffer, x: number, y: number): [number, number, number, number] {
  const off = (y * fb.width + x) << 2;
  return [fb.data[off], fb.data[off + 1], fb.data[off + 2], fb.data[off + 3]];
}

/**
 * Uniform ASCII-art source: every char cell holds code 0x20, so the rendered
 * image IS the font's glyph pattern - the canonical round-trip input for
 * text-mode conversion ("ASCII art in, text out").
 */
export function uniformTextSource(mode: 0 | 1): Framebuffer {
  const mem = new AppleIIMemory();
  for (let r = 0; r < 24; r++) {
    const ra = textOffset(r) + 0x0400;
    for (let x = 0; x < 40; x++) {
      mem.main[ra + x] = 0x20;
      if (mode === 1) mem.aux[ra + x] = 0x20;
    }
  }
  return renderFrame(mem, { mode, glyphs: provisionalGlyphSource() });
}

/** Color blocks: five saturated hue blocks + orange ellipse + blue arc on
 *  black. The UI gate's primary repro: saturated-block-adjacent source-black
 *  px must never render bright in blobs. */
export function colorBlocksSource(): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const put = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= BUFFER_WIDTH || y >= BUFFER_HEIGHT) return;
    const off = (y * BUFFER_WIDTH + x) * 4;
    data[off] = r;
    data[off + 1] = g;
    data[off + 2] = b;
  };
  const hues = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 0],
    [255, 0, 255],
  ];
  hues.forEach(([r, g, b], k) => {
    for (let yy = 0; yy < 64; yy++) for (let xx = 0; xx < 64; xx++) put(20 + k * 70 + xx, 20 + yy, r, g, b);
  });
  for (let t = 0; t < 360; t += 2) {
    const a = (t * Math.PI) / 180;
    for (let k = -2; k <= 2; k++) {
      put(Math.round(280 + Math.cos(a) * (70 + k)), Math.round(250 + Math.sin(a) * (40 + k)), 255, 140, 0);
    }
  }
  for (let t = 0; t < 240; t++) {
    const a = (t / 240) * Math.PI * 1.2 + 0.4;
    for (let k = -1; k <= 1; k++) {
      put(Math.round(400 + Math.cos(a) * (100 + k)), Math.round(260 + Math.sin(a) * (90 + k)), 0, 60, 255);
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

/** 2px white checker on black: unrepresentable at every mode granularity
 *  (each unit straddles the period), so white-on-black frac stays ~0.5 by
 *  representability while bad px never connect into blobs. */
export function checkerSource2(): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const off = (y * BUFFER_WIDTH + x) * 4;
      const v = ((x >> 1) + (y >> 1)) % 2 === 0 ? 255 : 0;
      data[off] = v;
      data[off + 1] = v;
      data[off + 2] = v;
      data[off + 3] = 255;
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

/** Stroke art: thin white diagonal + blue curve + O-rings with enclosed
 *  counters on black. The rings are the shape that exposes per-unit
 *  majority-vote behavior in graphics modes (counter = minority black
 *  inside a white border). */
export function strokeArtSource(): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const put = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= BUFFER_WIDTH || y >= BUFFER_HEIGHT) return;
    const off = (y * BUFFER_WIDTH + x) * 4;
    data[off] = r;
    data[off + 1] = g;
    data[off + 2] = b;
  };
  for (let y = 40; y < 300; y++) {
    for (let k = 0; k < 2; k++) put(60 + y + k, y, 255, 255, 255);
  }
  for (let t = 0; t < 200; t++) {
    const a = (t / 200) * Math.PI * 1.5 + 0.5;
    const cx = 320 + Math.cos(a) * 120;
    const cy = 190 + Math.sin(a) * 140;
    for (let k = -1; k <= 1; k++) put(Math.round(cx + k), Math.round(cy), 0, 60, 255);
  }
  for (const [x0, y0] of [
    [60, 320],
    [140, 320],
    [220, 320],
  ] as const) {
    for (let yy = 0; yy < 40; yy++) {
      for (let xx = 0; xx < 28; xx++) {
        if (xx < 3 || xx > 24 || yy < 3 || yy > 36) put(x0 + xx, y0 + yy, 255, 255, 255);
      }
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

/** White only on odd 7px column bands: exposes mode-1 bank-placement errors
 *  (a converter that writes the two banks in contiguous halves scrambles
 *  which band each cell's ink lands in). */
export function bandStripeSource(): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const off = (y * BUFFER_WIDTH + x) * 4;
      const v = Math.floor(x / 7) % 2 === 1 ? 255 : 0;
      data[off] = v;
      data[off + 1] = v;
      data[off + 2] = v;
      data[off + 3] = 255;
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

/** 1px vertical white stripes on black. */
export function stripeSource1(): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const off = (y * BUFFER_WIDTH + x) * 4;
      const v = x % 2 === 0 ? 255 : 0;
      data[off] = v;
      data[off + 1] = v;
      data[off + 2] = v;
      data[off + 3] = 255;
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}