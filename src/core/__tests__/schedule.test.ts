import { describe, it, expect } from 'vitest';
import { renderFrame } from '../renderer.ts';
import { AppleIIMemory } from '../memory.ts';
import { x1Schedule, x2Schedule, validateSchedule, scheduleModeForByte, ScheduleError, X2_MIN_WIDTH } from '../schedule.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import type { ScanlineModeId, CharMapId, Schedule } from '../types.ts';
import { textOffset } from '../tables.ts';
import { switchesForScanlineMode } from '../modes.ts';

function uniformModes(mode: ScanlineModeId): ScanlineModeId[] {
  return new Array(192).fill(mode) as ScanlineModeId[];
}

describe('X1 per-scanline schedules', () => {
  it('per-scanline mode switching produces per-row correct output', () => {
    // Rows 0-7 (buffer rows 0-15): lo-res. Rows 8+: hi-res.
    const sched = uniformModes(2);
    for (let y = 8; y < 192; y++) sched[y] = 4;
    const x1 = x1Schedule(sched);

    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800); // lo-res page: flat color
    mem.main.fill(0x1c, 0x2000, 0x2000 + 0x1000); // hires page: visible pattern

    const fbX1 = renderFrame(mem, { schedule: x1, glyphs: provisionalGlyphSource() });
    const fbLo = renderFrame(mem, { mode: 2, glyphs: provisionalGlyphSource() });
    const fbHi = renderFrame(mem, { mode: 4, glyphs: provisionalGlyphSource() });

    // buffer rows 0..15 (scanlines 0..7) must match the lo-res render
    for (let y = 0; y < 16; y++) {
      const off = (y * 560) << 2;
      for (let x = 0; x < 560; x++) {
        expect(fbX1.data[off + (x << 2)]).toBe(fbLo.data[off + (x << 2)]);
        expect(fbX1.data[off + (x << 2) + 1]).toBe(fbLo.data[off + (x << 2) + 1]);
        expect(fbX1.data[off + (x << 2) + 2]).toBe(fbLo.data[off + (x << 2) + 2]);
      }
    }
    // buffer rows 16..383 (scanlines 8+) must match the hi-res render
    for (let y = 16; y < 384; y += 37) {
      const off = (y * 560) << 2;
      for (let x = 0; x < 560; x += 53) {
        expect(fbX1.data[off + (x << 2)]).toBe(fbHi.data[off + (x << 2)]);
        expect(fbX1.data[off + (x << 2) + 2]).toBe(fbHi.data[off + (x << 2) + 2]);
      }
    }
    // and the two bands actually differ (test is not vacuous)
    const off0 = 0;
    const off16 = (16 * 560) << 2;
    const bandDiff =
      fbX1.data[off0] !== fbX1.data[off16] ||
      fbX1.data[off0 + 1] !== fbX1.data[off16 + 1] ||
      fbX1.data[off0 + 2] !== fbX1.data[off16 + 2];
    expect(bandDiff).toBe(true);
  });

  it('alternates lo-res and hi-res on native scanlines despite DHGR base switches', () => {
    const sched = uniformModes(2);
    for (let y = 0; y < 192; y++) sched[y] = y % 2 === 0 ? 2 : 4;

    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800); // lo-res page 1
    mem.main.fill(0x1c, 0x2000, 0x3000); // hi-res page 1
    mem.switches.col80 = true;
    mem.switches.dhires = true;
    mem.switches.hires = true;

    const fb = renderFrame(mem, { schedule: x1Schedule(sched), glyphs: provisionalGlyphSource() });
    const lo = renderFrame(mem, { mode: 2, glyphs: provisionalGlyphSource() });
    const hi = renderFrame(mem, { mode: 4, glyphs: provisionalGlyphSource() });

    for (let y = 0; y < 192; y++) {
      const ref = y % 2 === 0 ? lo : hi;
      const y0 = y * 2;
      for (let x = 0; x < 560; x += 7) {
        const a = (y0 * 560 + x) * 4;
        const b = (y0 * 560 + x) * 4;
        expect(fb.data[a]).toBe(ref.data[b]);
        expect(fb.data[a + 1]).toBe(ref.data[b + 1]);
        expect(fb.data[a + 2]).toBe(ref.data[b + 2]);
      }
    }

    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);
  });

  it('DGR and DHGR assignments activate AN3, DHIRES, IOUDIS and 80COL', () => {
    const base = new AppleIIMemory().switches;
    const lo = switchesForScanlineMode(base, 2);
    const dgr = switchesForScanlineMode(base, 3);
    const dhgr = switchesForScanlineMode(base, 5);
    expect(lo).toMatchObject({ col80: false, dhires: false, an3: false, ioudis: false, hires: false });
    expect(dgr).toMatchObject({ col80: true, dhires: true, an3: true, ioudis: true, hires: false });
    expect(dhgr).toMatchObject({ col80: true, dhires: true, an3: true, ioudis: true, hires: true });
  });

  it('two mode-3 sub-screens render visible 80x48 DGR with aux/main interleave', () => {
    const mem = new AppleIIMemory();
    mem.switches = {
      ...mem.switches,
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: true,
      store80: true,
      page2: false,
    };
    for (let x = 0; x < 40; x++) {
      mem.aux[0x0400 + x] = x & 0xf;
      mem.aux[0x0400 + x + 40] = (x + 8) & 0xf;
      mem.main[0x0400 + x] = (x & 1) === 0 ? 0x1 : 0x2;
    }

    const schedule = x1Schedule(uniformModes(3));
    const fb = renderFrame(mem, { schedule, glyphs: provisionalGlyphSource() });
    const plain = renderFrame(mem, { mode: 3, glyphs: provisionalGlyphSource() });

    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);

    const colors = new Set<string>();
    for (let unit = 0; unit < 80; unit++) {
      const x = unit * 7 + 3;
      const off = (3 * 560 + x) << 2;
      colors.add(`${fb.data[off]},${fb.data[off + 1]},${fb.data[off + 2]}`);
      expect(fb.data[off]).toBe(plain.data[off]);
      expect(fb.data[off + 1]).toBe(plain.data[off + 1]);
      expect(fb.data[off + 2]).toBe(plain.data[off + 2]);
    }
    expect(colors.size).toBeGreaterThan(1);

    const memMainOnly = new AppleIIMemory(mem.main.slice(), mem.aux.slice(), mem.switches);
    memMainOnly.aux.fill(0, 0x0400, 0x0800);
    const auxChanged = renderFrame(memMainOnly, { schedule, glyphs: provisionalGlyphSource() });
    let anyAuxChange = false;
    for (let i = 0; i < auxChanged.data.length; i += 4) {
      if (auxChanged.data[i] !== fb.data[i] || auxChanged.data[i + 1] !== fb.data[i + 1] || auxChanged.data[i + 2] !== fb.data[i + 2]) {
        anyAuxChange = true;
        break;
      }
    }
    expect(anyAuxChange).toBe(true);

    memMainOnly.main.fill(0, 0x0400, 0x0800);
    const bankChanged = renderFrame(memMainOnly, { schedule, glyphs: provisionalGlyphSource() });
    let bankDiff = false;
    for (let i = 0; i < bankChanged.data.length; i += 4) {
      if (bankChanged.data[i] !== auxChanged.data[i] || bankChanged.data[i + 1] !== auxChanged.data[i + 1] || bankChanged.data[i + 2] !== auxChanged.data[i + 2]) {
        bankDiff = true;
        break;
      }
    }
    expect(bankDiff).toBe(true);
  });

  it('two mode-4 sub-screens render ordinary HGR and ignore DHGR aux/pins', () => {
    const stale = new AppleIIMemory();
    stale.main.fill(0x1c, 0x2000, 0x3000);
    stale.main.fill(0x55, 0x4000, 0x5000);
    stale.aux.fill(0xff, 0x2000, 0x6000);
    stale.switches = {
      ...stale.switches,
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: true,
      store80: true,
      page2: true,
    };

    const schedule = x1Schedule(uniformModes(4));
    const fb = renderFrame(stale, { schedule, glyphs: provisionalGlyphSource() });

    const clean = new AppleIIMemory();
    clean.main.fill(0x55, 0x4000, 0x5000);
    clean.switches = {
      ...clean.switches,
      hires: true,
      page2: true,
      dhires: false,
      an3: false,
      ioudis: false,
      col80: false,
      store80: false,
    };
    const plain = renderFrame(clean, { mode: 4, glyphs: provisionalGlyphSource() });

    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);
    for (let y = 0; y < 384; y += 37) {
      for (let x = 0; x < 560; x += 53) {
        const off = (y * 560 + x) << 2;
        expect(fb.data[off]).toBe(plain.data[off]);
        expect(fb.data[off + 1]).toBe(plain.data[off + 1]);
        expect(fb.data[off + 2]).toBe(plain.data[off + 2]);
      }
    }

    const noAux = new AppleIIMemory(stale.main.slice(), new Uint8Array(0x10000), stale.switches);
    const noAuxFb = renderFrame(noAux, { schedule, glyphs: provisionalGlyphSource() });
    let auxDiff = false;
    for (let i = 0; i < noAuxFb.data.length; i += 4) {
      if (noAuxFb.data[i] !== fb.data[i] || noAuxFb.data[i + 1] !== fb.data[i + 1] || noAuxFb.data[i + 2] !== fb.data[i + 2]) {
        auxDiff = true;
        break;
      }
    }
    expect(auxDiff).toBe(false);
  });

  it('plain mode 3 ignores stale DHGR/HIRES state and reads aux/main', () => {
    const mem = new AppleIIMemory();
    mem.aux.fill(0x33, 0x0400, 0x0800);
    mem.main.fill(0x11, 0x0400, 0x0800);
    mem.switches = {
      ...mem.switches,
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: true,
      store80: true,
    };

    const fb = renderFrame(mem, { mode: 3, glyphs: provisionalGlyphSource() });
    const clean = new AppleIIMemory(mem.main.slice(), mem.aux.slice(), {
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: false,
      store80: false,
    });
    const ref = renderFrame(clean, { mode: 3, glyphs: provisionalGlyphSource() });

    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);
    expect(fb.data).toEqual(ref.data);
  });

  it('plain mode 4 ignores stale DHGR/DGR state and reads main only', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x1c, 0x2000, 0x3000);
    mem.aux.fill(0xff, 0x2000, 0x6000);
    mem.switches = {
      ...mem.switches,
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: true,
      store80: true,
    };

    const fb = renderFrame(mem, { mode: 4, glyphs: provisionalGlyphSource() });
    const clean = new AppleIIMemory(mem.main.slice(), mem.aux.slice(), {
      col80: false,
      dhires: false,
      an3: false,
      ioudis: false,
      hires: true,
      store80: false,
    });
    const ref = renderFrame(clean, { mode: 4, glyphs: provisionalGlyphSource() });

    expect(fb.width).toBe(560);
    expect(fb.height).toBe(384);
    expect(fb.data).toEqual(ref.data);
  });

  it('alternating DGR/HGR assignments switch DHIRES and HIRES state every native line', () => {
    const mem = new AppleIIMemory();
    mem.aux.fill(0x33, 0x0400, 0x0800);
    mem.main.fill(0x11, 0x0400, 0x0800);
    mem.main.fill(0x1c, 0x2000, 0x3000);
    mem.switches = {
      ...mem.switches,
      col80: true,
      dhires: true,
      an3: true,
      ioudis: true,
      hires: true,
      store80: true,
    };

    const sched = uniformModes(2);
    for (let y = 0; y < 192; y++) sched[y] = y % 2 === 0 ? 3 : 4;
    const fb = renderFrame(mem, { schedule: x1Schedule(sched), glyphs: provisionalGlyphSource() });
    const dgr = renderFrame(mem, { mode: 3, glyphs: provisionalGlyphSource() });
    const hgr = renderFrame(mem, { mode: 4, glyphs: provisionalGlyphSource() });

    for (let y = 0; y < 192; y++) {
      const ref = y % 2 === 0 ? dgr : hgr;
      const y0 = y * 2;
      for (let x = 0; x < 560; x += 7) {
        const off = (y0 * 560 + x) << 2;
        expect(fb.data[off]).toBe(ref.data[off]);
        expect(fb.data[off + 1]).toBe(ref.data[off + 1]);
        expect(fb.data[off + 2]).toBe(ref.data[off + 2]);
      }
    }
  });

  it('solid lo-res plus DGR (mode 3) reads page-1 lo-res and aux/main banks', () => {
    const sched = uniformModes(2);
    for (let y = 0; y < 192; y++) sched[y] = y < 96 ? 2 : 3;

    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800);
    mem.aux.fill(0x44, 0x0400, 0x0800);

    const fb = renderFrame(mem, { schedule: x1Schedule(sched), glyphs: provisionalGlyphSource() });

    const firstLo = (0 * 560 + 280) * 4;
    const firstDgr = (192 * 560 + 280) * 4;
    expect([fb.data[firstLo], fb.data[firstLo + 1], fb.data[firstLo + 2]]).not.toEqual([0, 0, 0]);
    expect([fb.data[firstDgr], fb.data[firstDgr + 1], fb.data[firstDgr + 2]]).not.toEqual([0, 0, 0]);
  });

  it('rejects wrong length and invalid modes', () => {
    expect(() => x1Schedule(new Array(191).fill(2) as ScanlineModeId[])).toThrow(ScheduleError);
    expect(() => x1Schedule(new Array(193).fill(2) as ScanlineModeId[])).toThrow(ScheduleError);
    const bad = uniformModes(2);
    bad[10] = 7 as ScanlineModeId; // mode 7 incompatible with scanline model
    expect(() => x1Schedule(bad)).toThrow(ScheduleError);
  });
});

describe('X2 mid-scanline segments', () => {
  it('segments switch mode within a line; uncovered bytes stay black', () => {
    // Left half (bytes 0..19 -> words 0..9) lo-res; right half hi-res.
    const x2 = x2Schedule([
      { startByte: 0, width: 20, mode: 2 },
      { startByte: 20, width: 20, mode: 4 },
    ]);
    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800);
    mem.main.fill(0x1c, 0x2000, 0x2000 + 0x1000);
    const fb = renderFrame(mem, { mode: 4, schedule: x2, glyphs: provisionalGlyphSource() });
    const fbLo = renderFrame(mem, { mode: 2, glyphs: provisionalGlyphSource() });
    const fbHi = renderFrame(mem, { mode: 4, glyphs: provisionalGlyphSource() });

    // Compare safe margins away from the word-straddle boundary:
    // pixels 0..251 (words 0..8) are fully lo-res-determined.
    const rowOff = 0;
    for (let x = 0; x < 252; x++) {
      const o = rowOff + (x << 2);
      expect(fb.data[o]).toBe(fbLo.data[o]);
      expect(fb.data[o + 1]).toBe(fbLo.data[o + 1]);
      expect(fb.data[o + 2]).toBe(fbLo.data[o + 2]);
    }
    // pixels 308..559 (words 11..19) are fully hi-res-determined.
    // (cols 553-559 carry word 0's bits through the continuous-fetch add,
    // which differs between the mixed and hi-res renders)
    for (let x = 308; x < 553; x++) {
      const o = rowOff + (x << 2);
      expect(fb.data[o]).toBe(fbHi.data[o]);
      expect(fb.data[o + 1]).toBe(fbHi.data[o + 1]);
      expect(fb.data[o + 2]).toBe(fbHi.data[o + 2]);
    }
  });

  it('enforces the 4-byte minimum region width', () => {
    expect(X2_MIN_WIDTH).toBe(4);
    expect(() => x2Schedule([{ startByte: 0, width: 3, mode: 2 }])).toThrow(ScheduleError);
    expect(() => x2Schedule([{ startByte: 0, width: 4, mode: 2 }])).not.toThrow();
    expect(() => x2Schedule([{ startByte: 40, width: 4, mode: 2 }])).toThrow(ScheduleError);
    expect(() => x2Schedule([{ startByte: 0, width: 4, mode: 7 as ScanlineModeId }])).toThrow(ScheduleError);
  });

  it('renderFrame rejects an invalid schedule', () => {
    const bad = { kind: 'x2' as const, segments: [{ startByte: 0, width: 2, mode: 2 as ScanlineModeId }] };
    expect(() => renderFrame(new AppleIIMemory(), { schedule: bad, mode: 2 })).toThrow(ScheduleError);
  });

  it('scheduleModeForByte: later segments win, uncovered -> undefined', () => {
    const x2 = x2Schedule([
      { startByte: 0, width: 20, mode: 2 },
      { startByte: 10, width: 10, mode: 4 }, // overlap: bytes 10..19 -> mode 4
    ]);
    expect(scheduleModeForByte(x2, 0)).toBe(2);
    expect(scheduleModeForByte(x2, 15)).toBe(4);
    expect(scheduleModeForByte(x2, 30)).toBeUndefined();
    validateSchedule(x2);
  });
});

describe('X1 charMapByScanline (per-scanline char maps)', () => {
  it('validates length and values', () => {
    const short = new Array(191).fill('normal') as readonly CharMapId[];
    expect(() => x1Schedule(uniformModes(0), short)).toThrow(ScheduleError);
    const bad = new Array(192).fill('normal') as unknown as CharMapId[];
    bad[3] = 'nope' as CharMapId;
    expect(() => x1Schedule(uniformModes(0), bad)).toThrow(ScheduleError);
    const good = new Array(192).fill('flash') as readonly CharMapId[];
    expect(x1Schedule(uniformModes(0), good).charMapByScanline).toHaveLength(192);
  });

  it('renders the rows of one cell from two char maps', () => {
    const glyphs = {
      glyph(i: number): readonly number[] {
        // Index-distinctive pattern: char-map swaps must change the pixels.
        const v = (i & 0x40) !== 0 ? 0x7f : 0x01;
        return [v, v, v, v, v, v, v, v];
      },
    };
    const mem = new AppleIIMemory();
    mem.main[textOffset(0) + 0x0400] = 0x41; // text row 0
    mem.main[textOffset(1) + 0x0400] = 0x41; // text row 1 (native rows 8-15)
    const cm = new Array(192).fill('normal') as Array<'normal' | 'altcharset'>;
    for (let y = 8; y < 16; y++) cm[y] = 'altcharset';
    const a = renderFrame(mem, { mode: 0, glyphs, schedule: x1Schedule(uniformModes(0), cm) });
    const b = renderFrame(mem, { mode: 0, glyphs, schedule: x1Schedule(uniformModes(0)) });
    // Native rows 0-7 (buffer rows 0-15): same char map -> identical.
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 560; x++) {
        const o = (y * 560 + x) * 4;
        expect(a.data[o]).toBe(b.data[o]);
      }
    }
    // Native rows 8-15 (buffer rows 16-31): altcharset -> different glyphs.
    let diff = 0;
    for (let y = 16; y < 32; y++) {
      for (let x = 0; x < 560; x++) {
        const o = (y * 560 + x) * 4;
        if (a.data[o] !== b.data[o]) diff++;
      }
    }
    expect(diff).toBeGreaterThan(0);
  });

  it('renderFrame rejects an invalid char-map array', () => {
    const bad = {
      kind: 'x1',
      modeByScanline: uniformModes(0),
      charMapByScanline: new Array(192).fill('nope'),
    } as unknown as Schedule;
    expect(() => renderFrame(new AppleIIMemory(), { mode: 0, schedule: bad })).toThrow(/CharMapId/);
  });
});