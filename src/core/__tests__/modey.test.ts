/**
 * Mode Y integration tests: RenderOptions.yEvents / TimelineFrameSpec.yEvents
 * wiring (renderer + timeline), byte-granular visibility, switch delay queue,
 * source char-map override, and the empty-events byte-identical guarantee.
 */

import { describe, it, expect } from 'vitest';
import { AppleIIMemory, defaultSwitches } from '../memory.ts';
import { renderFrame, renderTimeline, deriveMode } from '../index.ts';
import { simulateYFetch, YFetchError } from '../yfetch.ts';
import { CHAR_MAP1, CHAR_MAP2 } from '../tables.ts';
import type { Framebuffer, GlyphSource, YEvent } from '../index.ts';

/** Screen code whose normal/flash ROM codes differ (needed by the source test). */
function flashSplitScreenCode(): number {
  for (let s = 0; s < 256; s++) {
    if (CHAR_MAP1[s] !== CHAR_MAP2[s]) return s;
  }
  throw new Error('no flash-differing screen code');
}

const BOX: readonly number[] = [0x7f, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x7f];
const TOP: readonly number[] = [0x41, 0, 0, 0, 0, 0, 0, 0];
const BLANK: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0];

function glyphSourceFor(ink: number, flash: number | undefined): GlyphSource {
  return {
    glyph(c: number): readonly number[] {
      if (c === ink) return BOX;
      if (flash !== undefined && c === flash) return TOP;
      return BLANK;
    },
  };
}

function textMem(fill: number, page2Fill = fill): AppleIIMemory {
  const mem = new AppleIIMemory();
  for (let i = 0; i < 40; i++) {
    mem.main[0x400 + i] = fill;
    mem.main[0x800 + i] = page2Fill;
  }
  return mem;
}

function bytesEqual(a: Framebuffer, b: Framebuffer): boolean {
  return a.width === b.width && a.height === b.height && a.data.every((v, i) => v === b.data[i]);
}

function row(fb: Framebuffer, y: number): Uint8Array {
  return fb.data.subarray(y * fb.width * 4, (y + 1) * fb.width * 4);
}

function anyInk(r: Uint8Array): boolean {
  for (let i = 0; i < r.length; i += 4) if (r[i] !== 0 || r[i + 1] !== 0 || r[i + 2] !== 0) return true;
  return false;
}

/** Count lit pixels in an RGBA byte range. */
function inkCount(r: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < r.length; i += 4) if (r[i] !== 0 || r[i + 1] !== 0 || r[i + 2] !== 0) n++;
  return n;
}

describe('Mode Y: empty yEvents is byte-identical to the static path', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7] as const)('mode %d', (mode) => {
    const mem = new AppleIIMemory();
    for (let i = 0; i < 0xa000; i++) {
      mem.main[i] = (i * 31 + 7) & 0xff;
      mem.aux[i] = (i * 17 + 3) & 0xff;
    }
    const plain = renderFrame(mem, { mode });
    const withEmpty = renderFrame(mem, { mode, yEvents: [] });
    expect(bytesEqual(plain, withEmpty)).toBe(true);
  });
});

describe('Mode Y: renderer integration', () => {
  it('write event changes only fetches after its tick', () => {
    const ink = CHAR_MAP1[0xc1];
    const glyphs = glyphSourceFor(ink, undefined);
    const mem = textMem(0);
    for (let i = 0; i < 20; i++) mem.main[0x400 + i] = 0xc1; // chars 0..19 ink
    const events: YEvent[] = [
      { scanline: 0, tick: 20, kind: 'write', payload: { bank: 'main', address: 0x400 + 25, value: 0xc1 } },
    ];
    const base = renderFrame(mem, { mode: 0, glyphs });
    const withEv = renderFrame(mem, { mode: 0, glyphs, yEvents: events });

    // Pair fetch granularity: text pairs are fetched at even ticks, and the
    // pair (24,25) is fetched at tick 24 > 20, so char 25 gains ink. Pair
    // color bleed touches char 24's last pixel (x=349); everything left of
    // that is untouched.
    const baseRow = row(base, 0);
    const evRow = row(withEv, 0);
    expect(evRow.subarray(0, 349 * 4).every((v, i) => v === baseRow.subarray(0, 349 * 4)[i])).toBe(true);
    // Char 25 gains ink; baseline was blank there. Chars 20..23 stay blank.
    expect(anyInk(baseRow.subarray(349 * 4, 364 * 4))).toBe(false);
    expect(anyInk(evRow.subarray(349 * 4, 364 * 4))).toBe(true);
    expect(anyInk(evRow.subarray(20 * 14 * 4, 24 * 14 * 4))).toBe(false);
    // Chars fetched at/before tick 20 (0..19) keep their ink.
    expect(anyInk(evRow.subarray(0, 20 * 14 * 4))).toBe(true);
  });

  it('switch event honors the delay queue (PAGE2 applies at tick+1)', () => {
    const glyphs = glyphSourceFor(CHAR_MAP1[0xc1], undefined);
    const mem = textMem(0xc1, 0x00); // page1 ink, page2 blank
    const events: YEvent[] = [{ scanline: 0, tick: 10, kind: 'switch', payload: { key: 'page2', on: true } }];
    const withEv = renderFrame(mem, { mode: 0, glyphs, yEvents: events });
    const r0 = row(withEv, 0);
    // Pair granularity: the pair fetched at tick 10 (chars 10,11) is still
    // page 1 (delay 1 => switch due at tick 11); pairs from tick 12 read
    // page 2 (blank).
    expect(anyInk(r0.subarray(0, 12 * 14 * 4))).toBe(true); // chars 0..11 ink
    expect(anyInk(r0.subarray(10 * 14 * 4, 12 * 14 * 4))).toBe(true); // chars 10,11 ink
    // page 2 blank; cols 168-170 straddle from char 11's ink and the line
    // tail carries char 0/1's ink through the continuous-fetch add (bleed)
    expect(anyInk(r0.subarray((12 * 14 + 3) * 4, 553 * 4))).toBe(false);
  });

  it('source charMap event flips glyph lookup mid-line', () => {
    const s = flashSplitScreenCode();
    const glyphs = glyphSourceFor(CHAR_MAP1[s], CHAR_MAP2[s]);
    const mem = textMem(s);
    const events: YEvent[] = [{ scanline: 0, tick: 10, kind: 'source', payload: { charMap: 'flash' } }];
    const base = renderFrame(mem, { mode: 0, glyphs });
    const withEv = renderFrame(mem, { mode: 0, glyphs, yEvents: events });
    // Scanline 0 => buffer rows 0-1; glyph row 0 distinguishes BOX (7 px)
    // from the flash glyph (2 px).
    const baseCell = row(base, 0).subarray(15 * 14 * 4, 16 * 14 * 4);
    const evCell = row(withEv, 0).subarray(15 * 14 * 4, 16 * 14 * 4);
    expect(inkCount(baseCell)).toBe(14);
    expect(inkCount(evCell)).toBeLessThan(7);
    expect(inkCount(row(withEv, 0).subarray(5 * 14 * 4, 6 * 14 * 4))).toBe(14); // char 5 unchanged
  });

  it('invalid events propagate as YFetchError', () => {
    const mem = textMem(0xc1);
    const badTick: YEvent[] = [{ scanline: 0, tick: 99, kind: 'write', payload: { bank: 'main', address: 0x400, value: 1 } }];
    expect(() => simulateYFetch(mem, badTick)).toThrow(YFetchError);
    const badLine: YEvent[] = [{ scanline: 192, tick: 0, kind: 'write', payload: { bank: 'main', address: 0x400, value: 1 } }];
    expect(() => simulateYFetch(mem, badLine)).toThrow(YFetchError);
    expect(() => renderFrame(mem, { mode: 0, yEvents: badTick })).toThrow(YFetchError);
  });
});

describe('Mode Y: timeline integration', () => {
  it('frame yEvents render mid-line effects; frame order preserved', () => {
    const glyphs = glyphSourceFor(CHAR_MAP1[0xc1], undefined);
    const main = new Uint8Array(0x10000);
    for (let i = 0; i < 25; i++) main[0x400 + i] = 0xc1; // chars 0..24 ink, 25+ blank
    const image = { main, aux: new Uint8Array(0x10000), switches: defaultSwitches() };
    const writeAt25: YEvent[] = [
      { scanline: 0, tick: 20, kind: 'write', payload: { bank: 'main', address: 0x400 + 25, value: 0xc1 } },
    ];
    const frames = renderTimeline(
      {
        fps: 30,
        frames: [{ image, yEvents: [] }, { image, yEvents: writeAt25 }, { image }],
      },
      { mode: 0, glyphs },
    );
    expect(frames).toHaveLength(3);
    // Frame 0 (empty events) == frame 2 (no events): same static state.
    expect(bytesEqual(frames[0], frames[2])).toBe(true);
    const r0 = row(frames[0], 0);
    const r1 = row(frames[1], 0);
    // Left of the event's char is untouched.

    const l0 = r0.subarray(0, 349 * 4);
    const l1 = r1.subarray(0, 349 * 4);
    expect(l1.every((v, i) => v === l0[i])).toBe(true);
    // Char 25: blank in the static frames, inked in the event frame.
    expect(anyInk(r0.subarray(350 * 4, 364 * 4))).toBe(false);
    expect(anyInk(r1.subarray(350 * 4, 364 * 4))).toBe(true);
    // The write touched only char 25.
    // cols 364-366 straddle from char 25's ink (continuous stream)
    expect(anyInk(r1.subarray((364 + 3) * 4, 553 * 4))).toBe(false);
  });
});