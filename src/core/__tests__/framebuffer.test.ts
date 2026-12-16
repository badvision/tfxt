import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT, MODE_GEOMETRY, mode7PixelX } from '../geometry.ts';
import type { ModeId } from '../types.ts';

const ALL_MODES: ModeId[] = [0, 1, 2, 3, 4, 5, 6, 7];

describe('framebuffer invariants', () => {
  it('every mode yields 560x384 RGBA with opaque alpha', () => {
    for (const mode of ALL_MODES) {
      const fb = renderFrame(new AppleIIMemory(), { mode });
      expect(fb.width).toBe(560);
      expect(fb.height).toBe(384);
      expect(fb.data.length).toBe(560 * 384 * 4);
      let badAlpha = -1;
      for (let i = 3; i < fb.data.length; i += 4) {
        if (fb.data[i] !== 255) { badAlpha = i; break; }
      }
      expect(badAlpha).toBe(-1);
    }
  });

  it('auto/mixed derivation also yields 560x384', () => {
    const mem = new AppleIIMemory();
    mem.switches.textOn = true;
    mem.switches.mixed = true;
    const fb = renderFrame(mem); // mixed derivation (text + graphics)
    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);
  });

  it('geometry table covers all 8 modes with sane numbers', () => {
    expect(MODE_GEOMETRY.length).toBe(8);
    for (const g of MODE_GEOMETRY) {
      const widthPx = g.mode === 7 ? 160 : g.mode <= 1 ? (g.mode === 0 ? 40 : 80) : g.mode <= 3 ? (g.mode === 2 ? 40 : 80) : g.mode === 4 ? 280 : 560;
      expect(Math.round(widthPx * g.pixelWidth)).toBe(BUFFER_WIDTH);
      expect(g.dataRows * g.rowsPerData).toBe(BUFFER_HEIGHT);
    }
  });

  it('mode-7 pixel x positions span exactly 560 with alternating 4/3 widths', () => {
    expect(mode7PixelX(0)).toBe(0);
    expect(mode7PixelX(160)).toBe(560);
    let total = 0;
    for (let k = 0; k < 160; k++) {
      const w = mode7PixelX(k + 1) - mode7PixelX(k);
      expect(w === 4 || w === 3).toBe(true);
      expect(w).toBe(k % 2 === 0 ? 4 : 3);
      total += w;
    }
    expect(total).toBe(560);
  });
});