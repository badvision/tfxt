/**
 * Web paint-path regression tests (node side; paint.ts is pure).
 *
 * Focus: DHGR (modes 5/6) and hi-res (mode 4) straddle pixels. The engine's
 * emitScanline feeds word s's pixels 0-2 (DHGR) / 0-1 (hires) from the
 * PREVIOUS word's top bits, so the paint inverse must write one word back;
 * writing the current word put the ink ~23-27 px right of the cursor.
 */

import { describe, expect, it } from 'vitest';
import { AppleIIMemory, renderFrame, hiresOffset } from '../../core/index.ts';
import { pageBases, targetFor, applyPaint } from '../paint.ts';

function paint(mem: AppleIIMemory, mode: number, x: number, y: number): void {
  const t = targetFor(mem, mode, x, y, false);
  expect(t, `target for (${x},${y})`).not.toBeNull();
  applyPaint(mem, t!, false, { color: 1, charCode: 0x41 });
}

function inkCols(fb: { data: Uint8Array }, y: number): number[] {
  const cols: number[] = [];
  for (let x = 0; x < 560; x++) {
    const i = (y * 560 + x) * 4;
    if (fb.data[i] || fb.data[i + 1] || fb.data[i + 2]) cols.push(x);
  }
  return cols;
}

const group = (x: number): number => Math.floor(x / 7);

/** Diagonal / horizontal / vertical strokes covering straddle, mid-byte and
 *  last-byte pixel classes of every word. */
function strokes(): [number, number][] {
  const pts: [number, number][] = [];
  for (let k = 0; k < 8; k++) pts.push([28 * k + 1, 4 + 8 * k]); // straddle i=1
  for (let x = 0; x < 560; x += 3) pts.push([x, 100]); // horizontal sweep
  for (let y = 0; y < 384; y += 8) pts.push([29, y]); // vertical on straddle col
  return pts;
}

describe('DHGR/hires paint neighborhood', () => {
  for (const mode of [4, 5, 6] as const) {
    it(`mode ${mode}: every rendered ink column lies within one 7-px group of a drawn pixel`, () => {
      const mem = new AppleIIMemory();
      const pts = strokes();
      for (const [x, y] of pts) paint(mem, mode, x, y);
      const fb = renderFrame(mem, { mode });
      const drawnByRow = new Map<number, number[]>();
      for (const [x, y] of pts) {
        const arr = drawnByRow.get(y) ?? [];
        arr.push(x);
        drawnByRow.set(y, arr);
      }
      let inkSeen = 0;
      for (const [y, drawn] of drawnByRow) {
        const groups = drawn.map(group);
        for (const c of inkCols(fb, y)) {
          // line-tail columns carry word 0's ink through the continuous-
          // fetch add (jace bleed): far from the drawn pixel by design
          if (c >= 553) continue;
          inkSeen++;
          expect(
            groups.some((g) => Math.abs(g - group(c)) <= 1),
            `ink at ${c} (row ${y}) too far from drawn ${drawn.join(',')}`,
          ).toBe(true);
        }
      }
      expect(inkSeen).toBeGreaterThan(0);
    });
  }
});

describe('exact layouts', () => {
  it('DHGR normal pixel: (31,2) sets aux bit 0 of word 1 byte 0 only', () => {
    const mem = new AppleIIMemory();
    paint(mem, 5, 31, 2);
    const a0 = pageBases(mem).hires + hiresOffset(1) + 2;
    expect([mem.aux[a0], mem.aux[a0 + 1], mem.main[a0], mem.main[a0 + 1]]).toEqual([1, 0, 0, 0]);
    const fb = renderFrame(mem, { mode: 5 });
    // engine-exact ink: own pixels 0-1 (patterns 8/4) + previous word's
    // add-tail pixels 26-27.
    expect(inkCols(fb, 2)).toEqual([26, 27, 28, 29]);
    expect(inkCols(fb, 3)).toEqual([26, 27, 28, 29]);
  });

  it('DHGR straddle pixel: (28,4) sets previous word main bit 4, aux untouched', () => {
    const mem = new AppleIIMemory();
    paint(mem, 5, 28, 4);
    const a1 = pageBases(mem).hires + hiresOffset(2) + 2;
    expect(mem.main[a1 - 1]).toBe(0x10);
    expect(mem.aux[a1 - 1]).toBe(0);
    expect(mem.aux[a1]).toBe(0);
    expect(mem.main[a1]).toBe(0);
    const fb = renderFrame(mem, { mode: 5 });
    expect(inkCols(fb, 4)).toEqual([23, 24, 25, 26]);
    expect(inkCols(fb, 5)).toEqual([23, 24, 25, 26]);
  });

  it('DHGR word-0 straddle pixel: (0,2) writes aux bit 0 (no straddle source)', () => {
    const mem = new AppleIIMemory();
    paint(mem, 5, 0, 2);
    const a0 = pageBases(mem).hires + hiresOffset(1);
    expect(mem.aux[a0]).toBe(1);
    expect(mem.aux[a0 + 1]).toBe(0);
    expect(mem.main[a0]).toBe(0);
  });

  it('hires straddle pixel: (28,2) sets previous pair second byte bit 6', () => {
    const mem = new AppleIIMemory();
    paint(mem, 4, 28, 2);
    const a2 = pageBases(mem).hires + hiresOffset(1) + 2;
    expect(mem.main[a2 - 1]).toBe(0x40);
    expect(mem.main[a2]).toBe(0);
    expect(mem.main[a2 + 1]).toBe(0);
    const fb = renderFrame(mem, { mode: 4 });
    expect(inkCols(fb, 2)).toEqual([23, 24, 25, 26, 27]);
    expect(inkCols(fb, 3)).toEqual([23, 24, 25, 26, 27]);
  });
});