import { describe, it, expect } from 'vitest';
import {
  optimizeX1,
  optimizeX2,
  optimizeY,
  optimizeZ,
  optimizeZTemporal,
  OptimizeError,
  Z_VARIANTS,
} from '../optimize.ts';
import { srgbToOklab } from '../color.ts';
import { convertImage, convertErrorOf, memoryFromImage } from '../convert.ts';
import { renderFrame } from '../renderer.ts';
import { renderTimeline } from '../timeline.ts';
import { hiresOffset, textOffset } from '../tables.ts';
import { X2_MIN_WIDTH } from '../schedule.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT } from '../geometry.ts';
import type { Framebuffer } from '../types.ts';
import { uniformTextSource } from './helpers.ts';
import { provisionalGlyphSource } from '../glyphs.ts';

function blank(): Framebuffer {
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4) };
}

/** Deterministic vertical-band source: left/right color bands per half. */
function bandedSrc(): Framebuffer {
  const fb = blank();
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (y * BUFFER_WIDTH + x) * 4;
      const band = (x >> 4) & 1;
      fb.data[f] = band ? 30 : 220;
      fb.data[f + 1] = band ? 120 : 40;
      fb.data[f + 2] = band ? 200 : 60;
      fb.data[f + 3] = 255;
    }
  }
  return fb;
}

/** Deterministic noisy gradient. */
function noisySrc(): Framebuffer {
  const fb = blank();
  let seed = 0x9e3779b9;
  const rnd = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (y * BUFFER_WIDTH + x) * 4;
      const v = (x / BUFFER_WIDTH) * 200 + (y / BUFFER_HEIGHT) * 55 + rnd() * 40;
      fb.data[f] = Math.min(255, v);
      fb.data[f + 1] = Math.min(255, v * 0.6);
      fb.data[f + 2] = Math.min(255, 255 - v * 0.4);
      fb.data[f + 3] = 255;
    }
  }
  return fb;
}

describe('optimizeX1', () => {
  it('per-row argmin is the exact optimum (equals the separable lower bound)', () => {
    const src = noisySrc();
    const modes = [2, 4, 5, 6] as const;
    const perRow = modes.map((m) => convertErrorOf(src, convertImage(src, { mode: m }), { mode: m }).perRow);
    let lb = 0;
    for (let y = 0; y < 192; y++) {
      lb += Math.min(...perRow.map((p) => p[2 * y] + p[2 * y + 1]));
    }
    const lbMean = lb / BUFFER_HEIGHT;
    const opt = optimizeX1(src, { candidateModes: modes });
    expect(opt.error.mean).toBeCloseTo(lbMean, 6);
  }, 30000);

  it('returns a validated schedule + composed image and ground-truth error', () => {
    const src = bandedSrc();
    const opt = optimizeX1(src);
    expect(opt.result.kind).toBe('x1');
    expect(opt.result.modeByScanline.length).toBe(192);
    expect(opt.image).toBeDefined();
    expect(opt.error.perRow.length).toBe(BUFFER_HEIGHT);
    expect(opt.cost.writes).toBeGreaterThan(0);
    // Schedule validates.
    expect(() => renderFrame(memoryFromImage(opt.image!), { schedule: opt.result })).not.toThrow();
  }, 30000);

  it('rejects invalid candidate modes', () => {
    const src = bandedSrc();
    expect(() => optimizeX1(src, { candidateModes: [] })).toThrow(OptimizeError);
    expect(() => optimizeX1(src, { candidateModes: [8] as never })).toThrow(OptimizeError);
    expect(() => optimizeX1(src, { candidateModes: [7] as never })).toThrow(OptimizeError);
  });
});

describe('optimizeX2', () => {
  it('striped source: few segments, error <= X1', () => {
    const src = bandedSrc();
    const x1 = optimizeX1(src);
    const opt = optimizeX2(src, { maxSegmentsPerScanline: 4 });
    expect(opt.cost.segments!).toBeLessThanOrEqual(4);
    expect(opt.error.mean).toBeLessThanOrEqual(x1.error.mean + 0.5);
    // Contiguous coverage of 0..39 with >= X2_MIN_WIDTH regions.
    let pos = 0;
    for (const seg of opt.result.segments) {
      expect(seg.startByte).toBe(pos);
      expect(seg.width).toBeGreaterThanOrEqual(X2_MIN_WIDTH);
      pos += seg.width;
    }
    expect(pos).toBe(40);
  }, 30000);

  it('rejects invalid options', () => {
    const src = bandedSrc();
    expect(() => optimizeX2(src, { maxSegmentsPerScanline: 0 })).toThrow(OptimizeError);
    expect(() => optimizeX2(src, { maxSegmentsPerScanline: 11 })).toThrow(OptimizeError);
    expect(() => optimizeX2(src, { candidateModes: [8] as never })).toThrow(OptimizeError);
  });
});

describe('text-mode candidates', () => {
  it('X1 mixes text rows with graphics rows on a banded source', () => {
    const src = blank();
    src.data.set(uniformTextSource(0).data.subarray(0, 96 * BUFFER_WIDTH * 4));
    for (let y = 96; y < BUFFER_HEIGHT; y++) {
      for (let x = 0; x < BUFFER_WIDTH; x++) {
        const o = (y * BUFFER_WIDTH + x) * 4;
        const v = Math.round((x / (BUFFER_WIDTH - 1)) * 255);
        src.data[o] = v;
        src.data[o + 1] = v;
        src.data[o + 2] = v;
        src.data[o + 3] = 255;
      }
    }
    const r = optimizeX1(src, { candidateModes: [0, 4], glyphs: provisionalGlyphSource() });
    const modes = new Set(r.result.modeByScanline);
    expect(modes.has(0)).toBe(true);
    expect(modes.has(4)).toBe(true);
    expect(r.error.perRow.length).toBe(BUFFER_HEIGHT);
  });

  it('X2 accepts text candidates', () => {
    const r = optimizeX2(uniformTextSource(0), { candidateModes: [0, 4], glyphs: provisionalGlyphSource() });
    for (const seg of r.result.segments) expect(seg.mode === 0 || seg.mode === 4).toBe(true);
    expect(r.error.perRow.length).toBe(BUFFER_HEIGHT);
  });
});

describe('optimizeY', () => {
  it('banded source: events within budget, error <= single-mode baseline', () => {
    const src = bandedSrc();
    const baseline = convertErrorOf(src, convertImage(src, { mode: 3 }), { mode: 3 }).mean;
    const opt = optimizeY(src, { maxEvents: 384 });
    expect(opt.cost.events!).toBeLessThanOrEqual(384);
    // optimizeY's ground-truth guard drops all events when the alternation
    // would render worse than the single-mode baseline.
    expect(opt.error.mean).toBeLessThanOrEqual(baseline);
    for (const ev of opt.result) {
      expect(ev.kind).toBe('switch');
      if (ev.kind === 'switch') {
        expect(ev.payload.key).toBe('page2');
        expect(ev.tick).toBeGreaterThanOrEqual(0);
        expect(ev.tick).toBeLessThan(65);
      }
    }
  }, 30000);

  it('maxEvents 0 disables alternation and matches the baseline', () => {
    const src = bandedSrc();
    const baseline = convertErrorOf(src, convertImage(src, { mode: 3 }), { mode: 3 }).mean;
    const opt = optimizeY(src, { maxEvents: 0 });
    expect(opt.result.length).toBe(0);
    expect(opt.error.mean).toBeCloseTo(baseline, 6);
  });

  it('baseMode 2 works and validation rejects others', () => {
    const src = bandedSrc();
    const opt = optimizeY(src, { baseMode: 2, maxEvents: 64 });
    expect(opt.cost.events!).toBeLessThanOrEqual(64);
    expect(() => optimizeY(src, { baseMode: 4 as never })).toThrow(OptimizeError);
    expect(() => optimizeY(src, { maxEvents: -1 })).toThrow(OptimizeError);
  });
});

describe('optimizeZ', () => {
  it('2-frame blend beats the best single frame on a blended source', () => {
    const src0 = noisySrc();
    const va = Z_VARIANTS[0]; // mode 5 nearest
    const vb = Z_VARIANTS[3]; // mode 2 nearest: disjoint palettes
    const a = convertImage(src0, { mode: va.mode, algorithm: va.algorithm });
    const b = convertImage(src0, { mode: vb.mode, algorithm: vb.algorithm });
    const fbA = renderFrame(memoryFromImage(a), { mode: va.mode });
    const fbB = renderFrame(memoryFromImage(b), { mode: vb.mode });
    const src = blank();
    for (let i = 0; i < src.data.length / 4; i++) {
      for (let ch = 0; ch < 3; ch++) {
        src.data[i * 4 + ch] = Math.round((fbA.data[i * 4 + ch] + fbB.data[i * 4 + ch]) / 2);
      }
      src.data[i * 4 + 3] = 255;
    }
    const singleA = convertErrorOf(src, convertImage(src, { mode: va.mode, algorithm: va.algorithm }), { mode: va.mode }).mean;
    const singleB = convertErrorOf(src, convertImage(src, { mode: vb.mode, algorithm: vb.algorithm }), { mode: vb.mode }).mean;
    const opt = optimizeZ(src, { frames: 2, candidateVariants: 4 });
    expect(opt.cost.frames).toBe(2);
    expect(opt.result.fps).toBe(60);
    expect(opt.result.frames.length).toBe(2);
    expect(renderTimeline(opt.result).length).toBe(2);
    expect(opt.error.mean).toBeLessThan(Math.min(singleA, singleB));
  }, 30000);

  it('rejects invalid options', () => {
    const src = noisySrc();
    expect(() => optimizeZ(src, { frames: 0 })).toThrow(OptimizeError);
    expect(() => optimizeZ(src, { frames: 3, candidateVariants: 2 })).toThrow(OptimizeError);
    expect(() => optimizeZ(src, { candidateVariants: 0 })).toThrow(OptimizeError);
  });

  it('optimizeZTemporal two-pass blend beats single-frame A in OKLab deltaE and produces distinct frames', () => {
    // Out-of-palette coral/dark-blue radial gradient
    const src = blank();
    for (let y = 0; y < BUFFER_HEIGHT; y++) {
      for (let x = 0; x < BUFFER_WIDTH; x++) {
        const dx = Math.abs(x - BUFFER_WIDTH / 2) / (BUFFER_WIDTH / 2);
        const o = (y * BUFFER_WIDTH + x) * 4;
        src.data[o] = Math.round(255 - 210 * dx * dx);
        src.data[o + 1] = Math.round(140 - 110 * dx * dx);
        src.data[o + 2] = Math.round(120 - 60 * dx * dx);
        src.data[o + 3] = 255;
      }
    }
    const meanOklabDE = (fbA: Framebuffer, fbB: Framebuffer): number => {
      const la = new Float64Array(3);
      const lb = new Float64Array(3);
      let sum = 0;
      const px = BUFFER_WIDTH * BUFFER_HEIGHT;
      for (let p = 0; p < px; p++) {
        const f = p * 4;
        srgbToOklab(fbA.data[f], fbA.data[f + 1], fbA.data[f + 2], la, 0);
        srgbToOklab(fbB.data[f], fbB.data[f + 1], fbB.data[f + 2], lb, 0);
        sum += Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
      }
      return sum / px;
    };
    for (const mode of [4, 2] as const) {
      const opt = optimizeZTemporal(src, { mode, algorithm: 'nearest' });
      expect(opt.cost.frames).toBe(2);
      expect(opt.result.fps).toBe(60);
      expect(opt.result.frames.length).toBe(2);
      const [fbA, fbB] = renderTimeline(opt.result, { mode });
      const blend: Framebuffer = {
        width: BUFFER_WIDTH,
        height: BUFFER_HEIGHT,
        data: new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4),
      };
      for (let i = 0; i < blend.data.length; i += 4) {
        blend.data[i] = Math.round((fbA.data[i] + fbB.data[i]) / 2);
        blend.data[i + 1] = Math.round((fbA.data[i + 1] + fbB.data[i + 1]) / 2);
        blend.data[i + 2] = Math.round((fbA.data[i + 2] + fbB.data[i + 2]) / 2);
        blend.data[i + 3] = 255;
      }
      const deA = meanOklabDE(src, fbA);
      const deBlend = meanOklabDE(src, blend);
      expect(deBlend, `mode ${mode} blend OKLab dE`).toBeLessThan(deA);
      // Confirm frames A and B differ
      let diffBytes = 0;
      const aMain = opt.result.frames[0].image!.main;
      const bMain = opt.result.frames[1].image!.main;
      for (let i = 0; i < aMain.length; i++) {
        if (aMain[i] !== bMain[i]) diffBytes++;
      }
      expect(diffBytes, `mode ${mode} A vs B byte diff`).toBeGreaterThan(0);
    }
  }, 30000);

  it('optimizeZTemporal interleave swaps even memory rows byte-exactly and beats single-frame A', () => {
    const src = blank();
    for (let y = 0; y < BUFFER_HEIGHT; y++) {
      for (let x = 0; x < BUFFER_WIDTH; x++) {
        const dx = Math.abs(x - BUFFER_WIDTH / 2) / (BUFFER_WIDTH / 2);
        const o = (y * BUFFER_WIDTH + x) * 4;
        src.data[o] = Math.round(255 - 210 * dx * dx);
        src.data[o + 1] = Math.round(140 - 110 * dx * dx);
        src.data[o + 2] = Math.round(120 - 60 * dx * dx);
        src.data[o + 3] = 255;
      }
    }
    const meanOklabDE = (fbA: Framebuffer, fbB: Framebuffer): number => {
      const la = new Float64Array(3);
      const lb = new Float64Array(3);
      let sum = 0;
      const px = BUFFER_WIDTH * BUFFER_HEIGHT;
      for (let p = 0; p < px; p++) {
        const f = p * 4;
        srgbToOklab(fbA.data[f], fbA.data[f + 1], fbA.data[f + 2], la, 0);
        srgbToOklab(fbB.data[f], fbB.data[f + 1], fbB.data[f + 2], lb, 0);
        sum += Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
      }
      return sum / px;
    };

    for (const mode of [4, 7, 2, 3] as const) {
      const nonInt = optimizeZTemporal(src, { mode, algorithm: 'nearest', interleave: false });
      const inter = optimizeZTemporal(src, { mode, algorithm: 'nearest', interleave: true });
      const a0 = memoryFromImage(nonInt.result.frames[0].image!);
      const b0 = memoryFromImage(nonInt.result.frames[1].image!);
      const a1 = memoryFromImage(inter.result.frames[0].image!);
      const b1 = memoryFromImage(inter.result.frames[1].image!);
      if (mode === 7) {
        for (let r = 0; r < 96; r++) {
          const addr = 0x0400 + r * 80;
          const isEven = r % 2 === 0;
          expect(a1.main.slice(addr, addr + 80)).toEqual((isEven ? b0 : a0).main.slice(addr, addr + 80));
          expect(b1.main.slice(addr, addr + 80)).toEqual((isEven ? a0 : b0).main.slice(addr, addr + 80));
        }
      } else if (mode === 2 || mode === 3) {
        for (let r = 0; r < 24; r++) {
          const addr = 0x0400 + textOffset(r);
          for (let c = 0; c < 40; c++) {
            expect(a1.main[addr + c]).toBe((a0.main[addr + c] & 0xf0) | (b0.main[addr + c] & 0x0f));
            expect(b1.main[addr + c]).toBe((b0.main[addr + c] & 0xf0) | (a0.main[addr + c] & 0x0f));
            if (mode === 3) {
              expect(a1.aux[addr + c]).toBe((a0.aux[addr + c] & 0xf0) | (b0.aux[addr + c] & 0x0f));
              expect(b1.aux[addr + c]).toBe((b0.aux[addr + c] & 0xf0) | (a0.aux[addr + c] & 0x0f));
            }
          }
        }
      } else {
        for (let y = 0; y < 192; y++) {
          const addr = 0x2000 + hiresOffset(y);
          const isEven = y % 2 === 0;
          expect(a1.main.slice(addr, addr + 40)).toEqual((isEven ? b0 : a0).main.slice(addr, addr + 40));
          expect(b1.main.slice(addr, addr + 40)).toEqual((isEven ? a0 : b0).main.slice(addr, addr + 40));
        }
      }
      const fbSingle = renderFrame(a0, { mode });
      const [fbA1, fbB1] = renderTimeline(inter.result, { mode });
      const blend: Framebuffer = {
        width: BUFFER_WIDTH,
        height: BUFFER_HEIGHT,
        data: new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4),
      };
      for (let i = 0; i < blend.data.length; i += 4) {
        blend.data[i] = Math.round((fbA1.data[i] + fbB1.data[i]) / 2);
        blend.data[i + 1] = Math.round((fbA1.data[i + 1] + fbB1.data[i + 1]) / 2);
        blend.data[i + 2] = Math.round((fbA1.data[i + 2] + fbB1.data[i + 2]) / 2);
        blend.data[i + 3] = 255;
      }
      expect(meanOklabDE(src, blend), `mode ${mode} interleaved blend OKLab dE`).toBeLessThan(meanOklabDE(src, fbSingle));
    }
  }, 30000);
});

describe('optimizer performance', () => {
  it('each optimizer completes 560x384 under ~6s', () => {
    const src = noisySrc();
    for (const [name, fn] of [
      ['X1', () => optimizeX1(src)],
      ['X2', () => optimizeX2(src)],
      ['Y', () => optimizeY(src)],
      ['Z', () => optimizeZ(src, { frames: 2, candidateVariants: 4 })],
    ] as const) {
      const t0 = Date.now();
      fn();
      const dt = Date.now() - t0;
      // m4's per-unit candidate search dominates; regression guard at 6s
      // (was 3s before expanded-window scoring landed).
      expect(dt, `${name} took ${dt}ms`).toBeLessThan(6000);
    }
  }, 30000);
});