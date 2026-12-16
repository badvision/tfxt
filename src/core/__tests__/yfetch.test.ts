import { describe, it, expect } from 'vitest';
import {
  simulateYFetch,
  switchDelay,
  YFetchError,
  TICKS_PER_LINE,
  FETCH_WINDOW,
  VISIBLE_LINES,
} from '../yfetch.ts';
import type { YEvent } from '../yfetch.ts';
import { AppleIIMemory, defaultSwitches } from '../memory.ts';
import { CHAR_MAP1, CHAR_MAP2, HGR_TO_DHGR, HGR_TO_DHGR_BW } from '../tables.ts';
import { provisionalGlyphSource } from '../glyphs.ts';
import { ScheduleError } from '../schedule.ts';
import type { GlyphSource, ScanlineModeId } from '../types.ts';

const glyphs = provisionalGlyphSource();

/** Glyph source keyed on ROM index: 0x41 -> all-ink top row, 0x50 -> single
 *  left pixel, 0xD0 -> two left pixels, everything else blank. */
const twoInkGlyphs: GlyphSource = {
  glyph: (c: number) => {
    const code = c & 0xff;
    if (code === 0x41) return [0x7f, 0, 0, 0, 0, 0, 0, 0];
    if (code === 0x50) return [0x01, 0, 0, 0, 0, 0, 0, 0];
    if (code === 0xd0) return [0x02, 0, 0, 0, 0, 0, 0, 0];
    return [0, 0, 0, 0, 0, 0, 0, 0];
  },
};

describe('Y fetch simulator — baseline anchors (no events)', () => {
  it('mode 5 DHGR: words + group masks match the jace 28-bit word formula', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x5a, 0x2000, 0x4000);
    mem.aux.fill(0xa5, 0x2000, 0x4000);
    const out = simulateYFetch(mem, [], { mode: 5, glyphs });
    expect(out.length).toBe(VISIBLE_LINES);

    // Independent expected word from JACE_NOTES §b mode 5:
    // (b1&0x7f) | (b2&0x7f)<<7 | (b3&0x7f)<<14 | (b4&0x7f)<<21
    const b1 = 0xa5, b2 = 0x5a;
    const expected = (b1 & 0x7f) | ((b2 & 0x7f) << 7) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 21);
    for (const y of [0, 1, 63, 191]) {
      for (let s = 0; s < 20; s++) {
        expect(out[y].words[s]).toBe(expected);
      }
      for (let g = 0; g < 80; g++) {
        expect(out[y].colorActive[g]).toBe(1);
        // useColor[2x+k] captures b1..b4 = aux,main,aux,main: even groups
        // (aux bytes, hi-bit set) -> 1, odd (main bytes) -> 0.
        expect(out[y].useColor[g]).toBe(g % 2 === 0 ? 1 : 0);
      }
      expect(out[y].mode).toBe(5);
      expect(out[y].wordHires).toBeUndefined();
    }
  });

  it('mode 2 lo-res: words + colorActive match the documented nibble packing', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0800);
    const out = simulateYFetch(mem, [], { mode: 2, glyphs });
    // y=0..7 share text row 0; low nibble (y&7 < 4) -> data = 3.
    const line = out[0];
    // even byte: (3 | 3<<4 | 3<<8 | (3&3)<<12) = 0x3333; odd byte:
    // ((3&12)<<12 | 3<<16 | 3<<20 | 3<<24) = 0x3300000 -> word = 0x03333333.
    // (Absolute-position deposit per jace VideoNTSC.displayLores.)
    for (let s = 0; s < 20; s++) {
      expect(line.words[s]).toBe(0x3333333);
    }
    for (let g = 0; g < 80; g++) {
      expect(line.colorActive[g]).toBe(1);
      expect(line.useColor[g]).toBe(0);
    }
    expect(line.mode).toBe(2);
  });

  it('mode 0 text: words match HGR_TO_DHGR_BW of the mapped glyph rows', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0xc1, 0x0400, 0x0800); // screen $C1 -> ROM $41 ('A')
    expect(CHAR_MAP1[0xc1]).toBe(0x41);
    const out = simulateYFetch(mem, [], { mode: 0, glyphs });
    const row = glyphs.glyph(0x41)[0]; // y=0 -> glyph row 0 = 0x7f (all ink)
    expect(row).toBe(0x7f);
    // Raw table word — jace source has no shift in the text word path
    // (VideoDHGR.java:569-570 -> showBW; VideoNTSC.java:143-151).
    const expected = HGR_TO_DHGR_BW[(row & 0xff) * 256 + (row & 0xff)];
    const line = out[0];
    for (let s = 0; s < 20; s++) {
      expect(line.words[s]).toBe(expected);
    }
    for (let g = 0; g < 80; g++) {
      expect(line.colorActive[g]).toBe(0); // showBw -> monochrome groups
    }
    expect(line.mode).toBe(0);
  });

  it('mode 4 hi-res: words match the HGR_TO_DHGR pair table', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x1c, 0x2000, 0x4000);
    const out = simulateYFetch(mem, [], { mode: 4, glyphs });
    const expected = HGR_TO_DHGR[0x1c * 256 + 0x1c];
    const line = out[0];
    for (let s = 0; s < 20; s++) {
      expect(line.words[s]).toBe(expected & 0xfffffff);
    }
    expect(line.mode).toBe(4);
  });
});

describe('Y fetch simulator — byte-granular write visibility', () => {
  it('a write at tick T is visible only to fetches at tick > T', () => {
    const mem = new AppleIIMemory(); // zeroed text page 1
    const events: YEvent[] = [
      { scanline: 0, tick: 20, kind: 'write', payload: { bank: 'main', address: 0x0400 + 25, value: 0x33 } },
    ];
    const out = simulateYFetch(mem, events, { mode: 2, glyphs });
    const line = out[0];
    // Byte 25 is fetched at tick 25 (> 20): its odd-slot packing is present.
    expect(line.words[12]).toBe(0x3330000); // bytes 24 (even, 0) + 25 (odd, 3)
    // Bytes fetched at ticks <= 20 (and bytes 21-24) are untouched zeros.
    expect(line.words[10]).toBe(0); // bytes 20, 21
    expect(line.words[11]).toBe(0); // bytes 22, 23
  });

  it('a write at tick T does NOT affect the byte fetched at tick T', () => {
    const mem = new AppleIIMemory();
    const events: YEvent[] = [
      { scanline: 0, tick: 10, kind: 'write', payload: { bank: 'main', address: 0x0400 + 10, value: 0x33 } },
    ];
    const out = simulateYFetch(mem, events, { mode: 2, glyphs });
    // Byte 10 is fetched at tick 10, before the write applies -> even-slot
    // packing of 0x33 (0x3333) must NOT appear.
    expect(out[0].words[5]).toBe(0); // bytes 10, 11
  });

  it('writes applied in one scanline are visible to the next scanline', () => {
    const mem = new AppleIIMemory();
    // y=0 and y=1 share text row 0 (textOffset(0)); write during line 1.
    const events: YEvent[] = [
      { scanline: 1, tick: 0, kind: 'write', payload: { bank: 'main', address: 0x0400 + 3, value: 0x33 } },
    ];
    const out = simulateYFetch(mem, events, { mode: 2, glyphs });
    // Line 0 fetched everything before line 1 tick 0 -> untouched.
    for (let s = 0; s < 20; s++) expect(out[0].words[s]).toBe(0);
    // Line 1 fetches byte 3 at tick 3 (> 0) -> visible.
    expect(out[1].words[1]).toBe(0x3330000); // bytes 2 (even, 0) + 3 (odd, 3)
    for (let s = 2; s < 20; s++) expect(out[1].words[s]).toBe(0);
  });

  it('hblank-tick writes apply at their tick (no fetches modeled in hblank)', () => {
    const mem = new AppleIIMemory();
    const events: YEvent[] = [
      { scanline: 0, tick: TICKS_PER_LINE - 1, kind: 'write', payload: { bank: 'main', address: 0x0400 + 7, value: 0x33 } },
    ];
    const out = simulateYFetch(mem, events, { mode: 2, glyphs });
    for (let s = 0; s < 20; s++) expect(out[0].words[s]).toBe(0); // line 0 done before hblank
    expect(out[1].words[3]).toBe(0x3330000); // byte 7 odd-slot on line 1 (byte 6 untouched)
  });
});

describe('Y fetch simulator — soft-switch delay queue', () => {
  it('switchDelay honors jace/MAME delays', () => {
    const off = defaultSwitches();
    expect(switchDelay('textOn', off)).toBe(2);
    expect(switchDelay('mixed', off)).toBe(2);
    expect(switchDelay('page2', off)).toBe(1);
    expect(switchDelay('hires', off)).toBe(1);
    expect(switchDelay('store80', off)).toBe(0); // PAGE2 off -> no delay
    expect(switchDelay('store80', { ...off, page2: true })).toBe(1); // PAGE2 on -> 1
    expect(switchDelay('col80', off)).toBe(0);
    expect(switchDelay('altCharset', off)).toBe(0);
    expect(switchDelay('dhires', off)).toBe(0);
    expect(switchDelay('altZp', off)).toBe(0);
  });

  it('PAGE2 event (delay 1) reroutes fetches from tick T+1 onward', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0800, 0x0c00); // page 2 colored, page 1 zero
    const events: YEvent[] = [
      { scanline: 0, tick: 20, kind: 'switch', payload: { key: 'page2', on: true } },
    ];
    const out = simulateYFetch(mem, events, { mode: 2, glyphs });
    const line = out[0];
    // Applied at START of tick 21 (delay 1): fetches 0..20 read page 1 (zero),
    // fetches >= 21 read page 2 (0x33).
    expect(line.words[9]).toBe(0); // bytes 18, 19 — page 1
    expect(line.words[10]).toBe(0x3330000); // byte 20 page 1 (0) + byte 21 page 2 (3)
    expect(line.words[11]).toBe(0x3333333); // bytes 22, 23 — page 2
    // No-event control: everything zero.
    const base = simulateYFetch(mem, [], { mode: 2, glyphs });
    for (let s = 0; s < 20; s++) expect(base[0].words[s]).toBe(0);
  });

  it('TEXT event (delay 2) takes effect on subsequent scanlines, not the current line', () => {
    const mem = new AppleIIMemory();
    mem.switches.hires = true; // graphics at line start
    const events: YEvent[] = [
      { scanline: 0, tick: 10, kind: 'switch', payload: { key: 'textOn', on: true } },
    ];
    const out = simulateYFetch(mem, events, { glyphs }); // mode auto
    expect(out[0].mode).toBe(4); // line 0 mode fixed at line start (hires)
    expect(out[1].mode).toBe(0); // line 1 derives text (textOn applied at tick 12)
    expect(out[5].mode).toBe(0);
  });
});

describe('Y fetch simulator — source events (glyph bashing)', () => {
  it('bank override reroutes mode-0 char fetches from tick T+1 onward', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0xc1, 0x0400, 0x0800); // 'A' (ROM $41) — inked by twoInkGlyphs
    mem.aux.fill(0x00, 0x0400, 0x0800); // ROM $C0 — blank
    const events: YEvent[] = [
      { scanline: 0, tick: 14, kind: 'source', payload: { bank: 'aux' } },
    ];
    const out = simulateYFetch(mem, events, { mode: 0, glyphs: twoInkGlyphs });
    const line = out[0];
    const ink = HGR_TO_DHGR_BW[0x7f * 256 + 0x7f]; // raw table word (no source shift)
    const blank = HGR_TO_DHGR_BW[0];
    // Pairs are fetched at even ticks; the event applies after tick 14.
    expect(line.words[6]).toBe(ink); // x=12 (bytes 12,13) — main, ink
    expect(line.words[7]).toBe(ink); // x=14 (bytes 14,15) — fetched before event, ink
    expect(line.words[8]).toBe(blank); // x=16 (bytes 16,17) — aux, blank
    expect(line.words[9]).toBe(blank); // x=18 — aux, blank
  });

  it('char-map override changes glyph lookup for subsequent fetches', () => {
    const mem = new AppleIIMemory();
    // Screen $50: CHAR_MAP1 -> $D0 (inked row A), CHAR_MAP2 -> $50 (inked row B).
    mem.main.fill(0x50, 0x0400, 0x0800);
    expect(CHAR_MAP1[0x50]).toBe(0xd0);
    expect(CHAR_MAP2[0x50]).toBe(0x50);
    const events: YEvent[] = [
      { scanline: 0, tick: 14, kind: 'source', payload: { charMap: 'flash' } },
    ];
    const out = simulateYFetch(mem, events, { mode: 0, glyphs: twoInkGlyphs });
    const line = out[0];
    const before = HGR_TO_DHGR_BW[glyphsOf(twoInkGlyphs, 0xd0) * 256 + glyphsOf(twoInkGlyphs, 0xd0)];
    const after = HGR_TO_DHGR_BW[glyphsOf(twoInkGlyphs, 0x50) * 256 + glyphsOf(twoInkGlyphs, 0x50)];
    expect(line.words[7]).toBe(before); // x=14 — pre-event, normal map
    expect(line.words[8]).toBe(after); // x=16 — post-event, flash map
  });
});

function glyphsOf(src: GlyphSource, code: number): number {
  return src.glyph(code)[0] & 0xff;
}

describe('Y fetch simulator — X1/X2 composition', () => {
  it('X1 schedule picks the per-scanline decode mode', () => {
    const mem = new AppleIIMemory();
    const modeByScanline: ScanlineModeId[] = new Array(VISIBLE_LINES).fill(2);
    modeByScanline[1] = 5;
    const out = simulateYFetch(mem, [], { schedule: { kind: 'x1', modeByScanline }, glyphs });
    expect(out[0].mode).toBe(2);
    expect(out[1].mode).toBe(5);
    // Zeroed memory: lo-res line has colorActive set, dhgr line too; both
    // words zero.
    for (let s = 0; s < 20; s++) expect(out[0].words[s]).toBe(0);
    for (let s = 0; s < 20; s++) expect(out[1].words[s]).toBe(0);
  });

  it('X2 segments decode per region; wordHires flags follow segment modes', () => {
    const mem = new AppleIIMemory();
    mem.main.fill(0x33, 0x0400, 0x0428); // lo-res region bytes 0..19
    mem.main.fill(0xff, 0x2000, 0x2028); // hi-res region bytes 20..39
    const schedule = {
      kind: 'x2' as const,
      segments: [
        { startByte: 0, width: 20, mode: 2 as const },
        { startByte: 20, width: 20, mode: 4 as const },
      ],
    };
    const out = simulateYFetch(mem, [], { mode: 4, schedule, glyphs });
    const line = out[0];
    expect(line.wordHires).toBeDefined();
    for (let s = 0; s < 10; s++) expect(line.wordHires![s]).toBe(1); // mode 2: DHIRES off
    for (let s = 10; s < 20; s++) expect(line.wordHires![s]).toBe(1); // mode 4: DHIRES off
    // Lo-res region decoded: word 0 = byte 0 (even slot 0x3333) + byte 1
    // (odd slot 0x3330000).
    expect(line.words[0]).toBe(0x3333333); // bytes 0,1 lo-res region (both 0x33)
    // Hi-res region decoded via the pair table (first hires word, x=20).
    expect(line.words[10]).toBe(HGR_TO_DHGR[0xff * 256 + 0xff] & 0xfffffff);
    // DHIRES-on segment (mode 5) gets the 3-bit flag (0), mirroring renderer.
    const sched2 = {
      kind: 'x2' as const,
      segments: [
        { startByte: 0, width: 20, mode: 5 as const },
        { startByte: 20, width: 20, mode: 4 as const },
      ],
    };
    const line2 = simulateYFetch(mem, [], { mode: 4, schedule: sched2, glyphs })[0];
    for (let s = 0; s < 10; s++) expect(line2.wordHires![s]).toBe(0);
    for (let s = 10; s < 20; s++) expect(line2.wordHires![s]).toBe(1);
  });

  it('invalid X2 schedule (< 4-byte region) is rejected', () => {
    const mem = new AppleIIMemory();
    const bad = { kind: 'x2' as const, segments: [{ startByte: 0, width: 3, mode: 2 as const }] };
    expect(() => simulateYFetch(mem, [], { schedule: bad })).toThrow(ScheduleError);
  });
});

describe('Y fetch simulator — validation and purity', () => {
  it('rejects out-of-range events and malformed payloads', () => {
    const mem = new AppleIIMemory();
    const base = { scanline: 0, tick: 0 };
    expect(() => simulateYFetch(mem, [{ ...base, tick: TICKS_PER_LINE, kind: 'write', payload: { bank: 'main', address: 0, value: 0 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, scanline: VISIBLE_LINES, kind: 'write', payload: { bank: 'main', address: 0, value: 0 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, tick: -1, kind: 'write', payload: { bank: 'main', address: 0, value: 0 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, kind: 'write', payload: { bank: 'main', address: 0x10000, value: 0 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, kind: 'write', payload: { bank: 'main', address: 0, value: 256 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, kind: 'write', payload: { bank: 'floppy' as never, address: 0, value: 0 } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, kind: 'switch', payload: { key: 'bogus' as never, on: true } }])).toThrow(YFetchError);
    expect(() => simulateYFetch(mem, [{ ...base, kind: 'source', payload: { charMap: 'weird' as never } }])).toThrow(YFetchError);
  });

  it('never mutates the caller memory or switches', () => {
    const mem = new AppleIIMemory();
    mem.main[0x0400] = 0x11;
    const events: YEvent[] = [
      { scanline: 0, tick: 5, kind: 'write', payload: { bank: 'main', address: 0x0400, value: 0xee } },
      { scanline: 0, tick: 5, kind: 'switch', payload: { key: 'page2', on: true } },
    ];
    simulateYFetch(mem, events, { mode: 2, glyphs });
    expect(mem.main[0x0400]).toBe(0x11);
    expect(mem.switches.page2).toBe(false);
    expect(mem.switches).toEqual(defaultSwitches());
  });

  it('fetch window and line constants match jace (65/40/192)', () => {
    expect(TICKS_PER_LINE).toBe(65);
    expect(FETCH_WINDOW).toBe(40);
    expect(VISIBLE_LINES).toBe(192);
  });
});