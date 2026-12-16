import { describe, it, expect } from 'vitest';
import { buildDsk, DSK_SIZE, DSK_MAGIC, FIRST_FREE } from '../dsk.ts';
import { ConvertValidationError } from '../convert.ts';
import { PRODOS_BOOT_B64 } from '../dsk-prodos-template.ts';
import { defaultSwitches } from '../memory.ts';
import { hiresOffset } from '../tables.ts';
import type { MemoryImage } from '../types.ts';

function image(mainFill: number, auxFill: number): MemoryImage {
  const main = new Uint8Array(0x10000);
  const aux = new Uint8Array(0x10000);
  main.fill(mainFill);
  aux.fill(auxFill);
  return { main, aux, switches: { ...defaultSwitches() } };
}

interface FrameRecord {
  mainLoadAddr: number;
  mainLen: number;
  mainDiskBlock: number;
  auxLoadAddr: number;
  auxLen: number;
  auxDiskBlock: number;
  switches: number;
}

function parseHeader(dsk: Uint8Array): {
  mode: number;
  frameCount: number;
  flags: number;
  frames: FrameRecord[];
} {
  let off = 512;
  expect(dsk[off++]).toBe(DSK_MAGIC);
  const mode = dsk[off++];
  const frameCount = dsk[off++];
  const flags = dsk[off++];
  const u16 = (): number => {
    const v = dsk[off] | (dsk[off + 1] << 8);
    off += 2;
    return v;
  };
  const frames: FrameRecord[] = [];
  for (let i = 0; i < frameCount; i++) {
    frames.push({
      mainLoadAddr: u16(),
      mainLen: u16(),
      mainDiskBlock: u16(),
      auxLoadAddr: u16(),
      auxLen: u16(),
      auxDiskBlock: u16(),
      switches: dsk[off++],
    });
  }
  return { mode, frameCount, flags, frames };
}

describe('buildDsk', () => {
  it('mode 5 two-frame round-trip: header, blocks, and payload placement', () => {
    const a = image(0x11, 0x22);
    const b = image(0x33, 0x44);
    const dsk = buildDsk({ mode: 5, frames: [a, b], interleave: false });
    expect(dsk.length).toBe(DSK_SIZE);

    // Block 0 is the ProDOS boot sector (not a zero placeholder).
    expect(dsk.subarray(0, 512).some((v) => v !== 0)).toBe(true);

    const h = parseHeader(dsk);
    expect(h.mode).toBe(5);
    expect(h.frameCount).toBe(2);
    expect(h.flags).toBe(0);
    // Page-flip bases: A -> $2000, B -> $4000, aux at the same base.
    expect(h.frames[0]).toEqual({
      mainLoadAddr: 0x2000,
      mainLen: 0x2000,
      mainDiskBlock: 43,
      auxLoadAddr: 0x2000,
      auxLen: 0x2000,
      auxDiskBlock: 59,
      switches: 0,
    });
    expect(h.frames[1]).toEqual({
      mainLoadAddr: 0x4000,
      mainLen: 0x2000,
      mainDiskBlock: 75,
      auxLoadAddr: 0x4000,
      auxLen: 0x2000,
      auxDiskBlock: 91,
      switches: 0,
    });

    // Frame A main at block 2, aux at block 18; frame B at 34/50.
    const range = (block: number, len: number): Uint8Array =>
      dsk.subarray(block * 512, block * 512 + len);
    expect(range(43, 0x2000).every((v) => v === 0x11)).toBe(true);
    expect(range(59, 0x2000).every((v) => v === 0x22)).toBe(true);
    expect(range(75, 0x2000).every((v) => v === 0x33)).toBe(true);
    expect(range(91, 0x2000).every((v) => v === 0x44)).toBe(true);

    // Payload only: the extracted region is main/aux[$2000..$3FFF].
    const marker = image(0, 0);
    marker.main[0x3ff0] = 0xab;
    marker.aux[0x2000] = 0xcd;
    const dsk2 = buildDsk({ mode: 5, frames: [marker], interleave: false });
    expect(dsk2[43 * 512 + 0x1ff0]).toBe(0xab);
    expect(dsk2[59 * 512]).toBe(0xcd);

    // Tail past the payload stays zero-filled.
    expect(dsk.subarray(107 * 512).every((v) => v === 0)).toBe(true);
  });

  it('places a supplied program as TFXT.SYSTEM at FIRST_FREE', () => {
    const prog = new Uint8Array(512);
    prog[0] = 0x4c;
    prog[1] = 0x00;
    prog[511] = 0xff;
    const dsk = buildDsk({ mode: 4, frames: [image(0x11, 0)], interleave: false }, prog);
    expect(
      dsk.subarray(FIRST_FREE * 512, FIRST_FREE * 512 + 512).every((v, i) => v === prog[i]),
    ).toBe(true);
  });

  it('mode 4 single frame: auxLen 0, no aux sections', () => {
    const a = image(0x55, 0x66);
    const dsk = buildDsk({ mode: 4, frames: [a], interleave: false });
    const h = parseHeader(dsk);
    expect(h.frameCount).toBe(1);
    expect(h.frames[0]).toEqual({
      mainLoadAddr: 0x2000,
      mainLen: 0x2000,
      mainDiskBlock: 43,
      auxLoadAddr: 0x2000,
      auxLen: 0,
      auxDiskBlock: 0,
      switches: 0,
    });
    expect(dsk.subarray(43 * 512, 43 * 512 + 0x2000).every((v) => v === 0x55)).toBe(true);
    // No aux payload: blocks right after the main run are zero.
    expect(dsk.subarray(59 * 512).every((v) => v === 0)).toBe(true);
  });

  it('text mode 1 extracts the $400 page from main and aux', () => {
    const a = image(0, 0);
    a.main[0x400] = 0xc1;
    a.aux[0x7ff] = 0xc2;
    const dsk = buildDsk({ mode: 1, frames: [a], interleave: false });
    const h = parseHeader(dsk);
    expect(h.mode).toBe(1);
    expect(h.frames[0]).toEqual({
      mainLoadAddr: 0x2000,
      mainLen: 0x400,
      mainDiskBlock: 43,
      auxLoadAddr: 0x2000,
      auxLen: 0x400,
      auxDiskBlock: 45,
      switches: 0,
    });
    expect(dsk[43 * 512]).toBe(0xc1);
    expect(dsk[45 * 512 + 0x3ff]).toBe(0xc2);
  });

  it('interleave sets flags bit0 and swaps even hi-res rows without mutating inputs', () => {
    const a = image(0x11, 0);
    const b = image(0x22, 0);
    const dsk = buildDsk({ mode: 4, frames: [a, b], interleave: true });
    const h = parseHeader(dsk);
    expect(h.flags & 1).toBe(1);

    // swapEvenMemoryRows swaps even scanlines between the frames; frame A's
    // payload must now carry frame B's bytes on even rows, A's on odd rows.
    const aMain = dsk.subarray(43 * 512, 43 * 512 + 0x2000);
    for (let y = 0; y < 192; y += 2) {
      expect(aMain[hiresOffset(y)]).toBe(0x22);
      if (y + 1 < 192) expect(aMain[hiresOffset(y + 1)]).toBe(0x11);
    }
    // Inputs untouched: the swap ran on clones.
    expect(a.main[0x2000 + hiresOffset(0)]).toBe(0x11);
    expect(b.main[0x2000 + hiresOffset(0)]).toBe(0x22);
  });

  it('rejects invalid frame counts, mode 7, and oversized programs', () => {
    const a = image(0, 0);
    expect(() => buildDsk({ mode: 5, frames: [], interleave: false })).toThrow(
      ConvertValidationError,
    );
    expect(() =>
      buildDsk({ mode: 5, frames: [a, a, a], interleave: false }),
    ).toThrow(ConvertValidationError);
    expect(() =>
      buildDsk({ mode: 7 as 5, frames: [a], interleave: false }),
    ).toThrow(ConvertValidationError);
    expect(() =>
      buildDsk({ mode: 4, frames: [a], interleave: false }, new Uint8Array(1025)),
    ).toThrow(ConvertValidationError);
  });
});

describe('buildDsk ProDOS volume layout', () => {
  const twoFrames = (): Uint8Array =>
    buildDsk({ mode: 5, frames: [image(0x11, 0x22), image(0x33, 0x44)], interleave: false });

  it('block 0 is the ProDOS boot sector, byte-identical to the template', () => {
    const dsk = twoFrames();
    const boot = Uint8Array.from(atob(PRODOS_BOOT_B64), (c) => c.charCodeAt(0));
    expect(dsk.subarray(0, 512).every((v, i) => v === boot[i])).toBe(true);
  });

  it('volume header signature at block 2', () => {
    const dsk = twoFrames();
    const vh = 2 * 512;
    expect(dsk[vh + 4]).toBe(0xf0 | 4); // 0xF0 | nameLen('TFXT')
    expect(dsk[vh + 0x23]).toBe(0x27); // entry size 39
    expect(dsk[vh + 0x24]).toBe(0x0d); // entries per block
  });

  it('TFXT.SYSTEM is the first non-ProDOS root entry', () => {
    const dsk = twoFrames();
    const slot0 = 2 * 512 + 0x2b; // template PRODOS entry
    const slot1 = slot0 + 39; // TFXT.SYSTEM entry
    expect(String.fromCharCode(...dsk.subarray(slot0 + 1, slot0 + 7))).toBe('PRODOS');
    expect(dsk[slot1]).toBe((1 << 4) | 11); // seedling, nameLen 11
    expect(String.fromCharCode(...dsk.subarray(slot1 + 1, slot1 + 12))).toBe('TFXT.SYSTEM');
    expect(dsk[slot1 + 0x10]).toBe(0xff); // SYSTEM file type
  });
});