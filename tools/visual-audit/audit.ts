import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import {
  convertImage,
  convertErrorOf,
  memoryFromImage,
  renderFrame,
  blurRenderedDistance,
  BUFFER_WIDTH,
  BUFFER_HEIGHT,
} from '../../src/core/index.ts';
import type {
  ConvertAlgorithm,
  ConvertMode,
  Framebuffer,
  PolicyReport,
} from '../../src/core/convert.ts';

const OUT_DIR = 'tools/visual-audit/out';
mkdirSync(OUT_DIR, { recursive: true });

function makeSolid(r: number, g: number, b: number): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

function makeHorizGradient(r0: number, g0: number, b0: number, r1: number, g1: number, b1: number): Framebuffer {
  const data = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  for (let y = 0; y < BUFFER_HEIGHT; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const t = x / (BUFFER_WIDTH - 1);
      const i = (y * BUFFER_WIDTH + x) * 4;
      data[i] = Math.round(r0 + (r1 - r0) * t);
      data[i + 1] = Math.round(g0 + (g1 - g0) * t);
      data[i + 2] = Math.round(b0 + (b1 - b0) * t);
      data[i + 3] = 255;
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data };
}

function loadPng(path: string): Framebuffer {
  const png = PNG.sync.read(readFileSync(path));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

function savePng(path: string, fb: Framebuffer): void {
  const png = new PNG({ width: fb.width, height: fb.height });
  png.data.set(fb.data);
  writeFileSync(path, PNG.sync.write(png));
}

function computeStats(fb: Framebuffer) {
  // Compute mean RGB, vertical-stripe metric (stddev of column-mean luma),
  // horizontal-band metric (stddev of row-mean luma), and top unique colors.
  const colLuma = new Float64Array(fb.width);
  const rowLuma = new Float64Array(fb.height);
  let rSum = 0, gSum = 0, bSum = 0;
  const counts = new Map<string, number>();

  for (let y = 0; y < fb.height; y++) {
    for (let x = 0; x < fb.width; x++) {
      const i = (y * fb.width + x) * 4;
      const r = fb.data[i];
      const g = fb.data[i + 1];
      const b = fb.data[i + 2];
      rSum += r;
      gSum += g;
      bSum += b;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      colLuma[x] += luma;
      rowLuma[y] += luma;
      const key = `${r},${g},${b}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const n = fb.width * fb.height;
  const meanR = rSum / n;
  const meanG = gSum / n;
  const meanB = bSum / n;
  const meanLuma = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;

  let colVar = 0;
  for (let x = 0; x < fb.width; x++) {
    const d = colLuma[x] / fb.height - meanLuma;
    colVar += d * d;
  }
  const colLumaStd = Math.sqrt(colVar / fb.width);

  let rowVar = 0;
  for (let y = 0; y < fb.height; y++) {
    const d = rowLuma[y] / fb.width - meanLuma;
    rowVar += d * d;
  }
  const rowLumaStd = Math.sqrt(rowVar / fb.height);

  const topColors = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([rgb, cnt]) => `${rgb}:${((cnt / n) * 100).toFixed(1)}%`);

  return {
    meanRGB: [Math.round(meanR), Math.round(meanG), Math.round(meanB)],
    colLumaStd: Number(colLumaStd.toFixed(2)),
    rowLumaStd: Number(rowLumaStd.toFixed(2)),
    uniqueColors: counts.size,
    topColors,
  };
}

interface CaseSpec {
  name: string;
  fb: Framebuffer;
  solidChip?: [number, number, number];
  modes: ConvertMode[];
  algos: ConvertAlgorithm[];
}

const cases: CaseSpec[] = [
  {
    name: 'solid-red',
    fb: makeSolid(250, 15, 0),
    solidChip: [250, 15, 0],
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'solid-yellow',
    fb: makeSolid(255, 255, 0),
    solidChip: [255, 255, 0],
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'solid-midgray',
    fb: makeSolid(128, 128, 128),
    solidChip: [128, 128, 128],
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'grad-horiz-gray',
    fb: loadPng('tools/test-patterns/grad-horizontal-gray.png'),
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'grad-horiz-red',
    fb: makeHorizGradient(0, 0, 0, 255, 0, 0),
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'photo-mixed',
    fb: loadPng('tools/test-patterns/photo-mixed.png'),
    modes: [2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'line-diagonals',
    fb: loadPng('tools/test-patterns/line-diagonals-1px.png'),
    modes: [0, 1, 2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
  {
    name: 'line-art-scene',
    fb: loadPng('tools/test-patterns/line-art-scene.png'),
    modes: [0, 1, 2, 3, 4, 5, 6],
    algos: ['nearest', 'floydsteinberg', 'atkinson'],
  },
];

const results: Record<string, unknown>[] = [];

for (const c of cases) {
  // Also save source PNG for easy side-by-side viewing
  savePng(join(OUT_DIR, `${c.name}_src.png`), c.fb);

  for (const mode of c.modes) {
    const algos = mode === 0 || mode === 1 ? (['nearest'] as ConvertAlgorithm[]) : c.algos;
    for (const algo of algos) {
      const policyOut: PolicyReport = {};
      const t0 = performance.now();
      const img = convertImage(c.fb, { mode, algorithm: algo, policyOut });
      const ms = performance.now() - t0;
      const mem = memoryFromImage(img);
      const fb = renderFrame(mem, { monitor: 'ntsc' });
      const err = convertErrorOf(c.fb, img, { mode, monitor: 'ntsc' });
      const outPath = join(OUT_DIR, `${c.name}_m${mode}_${algo}.png`);
      savePng(outPath, fb);

      const stats = computeStats(fb);
      const blurDE = c.solidChip ? Number(blurRenderedDistance(fb, c.solidChip).toFixed(4)) : null;

      // Sample row 0 and row 1 bytes (HGR/DHGR base $2000, $2400; Lores/Text $0400, $0480)
      const base = mode >= 4 ? 0x2000 : 0x0400;
      const row1 = mode >= 4 ? 0x2400 : 0x0480;
      const mainR0 = Array.from(img.main.slice(base, base + 8)).map(b => b.toString(16).padStart(2, '0')).join(' ');
      const auxR0 = Array.from(img.aux.slice(base, base + 8)).map(b => b.toString(16).padStart(2, '0')).join(' ');
      const mainR1 = Array.from(img.main.slice(row1, row1 + 8)).map(b => b.toString(16).padStart(2, '0')).join(' ');
      const auxR1 = Array.from(img.aux.slice(row1, row1 + 8)).map(b => b.toString(16).padStart(2, '0')).join(' ');

      const rec = {
        case: c.name,
        mode,
        algo,
        ms: Math.round(ms),
        meanErr: Number(err.mean.toFixed(2)),
        maxErr: err.max,
        textMean: err.textMean !== undefined ? Number(err.textMean.toFixed(2)) : undefined,
        blurDE,
        policyOut,
        stats,
        bytes: { mainR0, auxR0, mainR1, auxR1 },
        outPath,
      };
      results.push(rec);
      console.log(
        `${c.name.padEnd(16)} m${mode} ${algo.padEnd(15)} ${String(Math.round(ms)).padStart(5)}ms err=${err.mean.toFixed(1).padStart(5)} colStd=${String(stats.colLumaStd).padStart(5)} rowStd=${String(stats.rowLumaStd).padStart(5)} ${blurDE !== null ? 'blur=' + blurDE.toFixed(3) : ''} iso=${policyOut.isoSpec ?? '-'}`,
      );
    }
  }
}

writeFileSync(join(OUT_DIR, 'summary.json'), JSON.stringify(results, null, 2));
console.log(`Done. Wrote ${results.length} renders to ${OUT_DIR}`);
