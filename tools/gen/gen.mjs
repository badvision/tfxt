#!/usr/bin/env node
// Generates the memory-image blobs used by the reference-screenshot captures.
// Every blob is raw bytes for a single load address; the capture sequences
// (tools/capture/run.mjs + manifest.json) decide where each blob is loaded
// and which soft switches are live when it lands.
//
// Run: node tools/gen/gen.mjs   (from anywhere)
// Output: tools/capture/blobs/*.bin  (committed — these are the source of truth)

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'capture', 'blobs');
mkdirSync(outDir, { recursive: true });

function emit(name, bytes) {
  const buf = Buffer.from(bytes);
  writeFileSync(join(outDir, name), buf);
  console.log(`${name}: ${buf.length} bytes`);
}

// Screen-row -> page-1 offset (Apple II interleaved bank layout, used by
// text, lo-res, hi-res and DHGR page 1):
//   ((y & 7) << 10) | ((((y >> 3) & 7) << 7) + ((y >> 6) * 0x28))
const gfxRow = (y) => ((y & 7) << 10) | ((((y >> 3) & 7) << 7) + ((y >> 6) * 0x28));

// Text/lo-res page-1 row offset (Jace Video.calculateTextOffset — the classic
// Apple II text interleave): memory row m lives at (m&7)*128 + (m>>3)*40.
// Lo-res memory row m covers 8 scanlines = two 48-row pixel rows:
// pixel row 2m in the LOW nibble, pixel row 2m+1 in the HIGH nibble.
const textRow = (m) => (m & 7) * 128 + (m >> 3) * 40;

/* ------------------------------------------------------------------ */
/* Mode 4: hi-res 280x192, page 1 main ($2000-$3FFF)                   */
/* ------------------------------------------------------------------ */
{
  const page = new Uint8Array(0x2000); // 8192 bytes, 40 bytes/row
  const put = (byteOffset, fn) => { for (let i = 0; i < 40; i++) page[byteOffset + i] = fn(i); };

  // Band 0 (rows 0-5): six vertical color bars, palette colors 1..6.
  // Bar widths [7,7,7,7,6,6] bytes across each 40-byte row; the same bar
  // pattern is written to all six rows (rows interleave across the page).
  const barWidths = [7, 7, 7, 7, 6, 6];
  for (let y = 0; y < 6; y++) {
    let i = 0;
    for (let b = 0; b < 6; b++) {
      for (let k = 0; k < barWidths[b]; k++, i++) page[gfxRow(y) + i] = b + 1;
    }
  }
  // Band 1 (rows 6-11): artifact pair $28/$2B alternating (classic
  // artifact-orange byte pair in Apple II literature).
  for (let y = 6; y < 12; y++) {
    put(gfxRow(y), (i) => (i & 1 ? 0x2b : 0x28));
  }
  // Band 2 (rows 12-17): hi-bit (color) quirk checker: alternating $55/$D5.
  // Same 7-bit pixel pattern (1010101), one with the hi bit set, one clear.
  // In mode 4 the hi bit is ignored by the display -> both render identically.
  for (let y = 12; y < 18; y++) {
    put(gfxRow(y), (i) => (i & 1 ? 0xd5 : 0x55));
  }
  // Band 3 (rows 18-23): solid-column proof: 20x$7F, 10x$FF (identical
  // expected -> hi bit ignored), 10x$00 (black).
  for (let y = 18; y < 24; y++) {
    put(gfxRow(y), (i) => (i < 20 ? 0x7f : i < 30 ? 0xff : 0x00));
  }
  // Everything below band 3 stays $00 (black).
  emit('mode4-hires-page1.bin', page);
}

/* ------------------------------------------------------------------ */
/* Mode 5: DHGR 560x192, page 1 — aux AND main ($2000-$3FFF each)      */
/* ------------------------------------------------------------------ */
{
  // Both banks get the same top structure; the "bank-split proof" band
  // (rows 96-119) differs between aux and main to prove Jace reads the two
  // banks independently (aux/main contribute alternating column groups).
  // Jace decodes DHGR as CONTIGUOUS 7-px-per-byte (JACE_NOTES §b mode 5,
  // re-verified against VideoDHGR.displayDoubleHires + VideoNTSC): the word
  // is aux[x] | main[x]<<7 | aux[x+1]<<14 | main[x+1]<<21 and each byte's
  // low bits give the color of its 7-px slice — px 0-6 = aux[x], 7-13 =
  // main[x], 14-20 = aux[x+1], 21-27 = main[x+1]. (The nybble-wise
  // FLIP_NYBBLE model in VideoDHGR.showDhgr belongs to the retired legacy
  // renderer, NOT the NTSC path — an earlier generator version targeted it
  // by mistake and produced sparse dots.) So a solid color band is just the
  // color value repeated across the group's bytes in BOTH banks.
  const build = (isAux) => {
    const page = new Uint8Array(0x2000);
    for (let y = 0; y < 192; y++) {
      const off = gfxRow(y);
      if (y < 48) {
        // Solid-color vertical bands: 20 four-byte groups (28 px each) per
        // row; widths [4,4,4,3,3,2] over colors 1..6. All bytes of a group
        // carry the same color value, in BOTH banks, so each 28-px group
        // renders as one color.
        const widths = [4, 4, 4, 3, 3, 2];
        let g = 0;
        for (let b = 0; b < 6; b++) {
          for (let k = 0; k < widths[b]; k++, g++) {
            page[off + 2 * g] = b + 1;
            page[off + 2 * g + 1] = b + 1;
          }
        }
      } else if (y < 96) {
        // Non-aligned runs: run lengths deliberately NOT multiples of 4,
        // rotated per row, colors cycling 1..6 — exercises color-group
        // assembly across the 4-byte (28 px) group boundaries.
        const lens = [1, 2, 3, 5, 6, 7];
        let i = 0, c = (y % 6) + 1, li = y % lens.length;
        while (i < 40) {
          const len = lens[li++ % lens.length];
          for (let k = 0; k < len && i < 40; k++, i++) page[off + i] = c;
          c = (c % 6) + 1;
        }
      } else if (y < 120) {
        // Bank-split proof: aux solid color 1, main solid color 2. The word
        // interleaves aux/main bytes, so each 7-px slice alternates banks —
        // visible proof the banks are read independently.
        for (let i = 0; i < 40; i++) page[off + i] = isAux ? 1 : 2;
      }
      // rows 120-191: $00 (black).
    }
    return page;
  };
  emit('mode5-dhgr-aux.bin', build(true));
  emit('mode5-dhgr-main.bin', build(false));
}

/* ------------------------------------------------------------------ */
/* Mode 2: lo-res 40x48, page 1 main ($400-$7FF)                       */
/* ------------------------------------------------------------------ */
{
  // 16-color grid over 24 lo-res memory rows (each = 2 pixel rows):
  // 4 column groups of 10 bytes (20 px) per row; color bands are 3 pixel
  // rows tall, so memory rows straddling a band boundary carry different
  // colors in the two nibbles — that is deliberate.

  const pageFor = (shift) => {
    const page = new Uint8Array(0x400);
    for (let m = 0; m < 24; m++) {
      for (let g = 0; g < 4; g++) {
        const cTop = (Math.floor((2 * m) / 3) * 4 + g + shift) & 15;
        const cBot = (Math.floor((2 * m + 1) / 3) * 4 + g + shift) & 15;
        const byte = cTop | (cBot << 4);
        for (let i = 0; i < 10; i++) page[textRow(m) + g * 10 + i] = byte;
      }
    }
    return page;
  };
  emit('mode2-lores-page1.bin', pageFor(0));
}

/* ------------------------------------------------------------------ */
/* Mode 3: double lo-res 80x48, page 1 — aux AND main ($400-$7FF)      */
/* ------------------------------------------------------------------ */
{
  // Same grid in aux; main gets the colors rotated +8 so each 14-px double
  // column shows a distinct (auxColor, mainColor) pair — this proves the
  // aux/main split in the dlo-res rendering path.
  const pageFor = (shift) => {
    const page = new Uint8Array(0x400);
    for (let m = 0; m < 24; m++) {
      for (let g = 0; g < 4; g++) {
        const cTop = (Math.floor((2 * m) / 3) * 4 + g + shift) & 15;
        const cBot = (Math.floor((2 * m + 1) / 3) * 4 + g + shift) & 15;
        const byte = cTop | (cBot << 4);
        for (let i = 0; i < 10; i++) page[textRow(m) + g * 10 + i] = byte;
      }
    }
    return page;
  };
  emit('mode3-dlores-aux.bin', pageFor(0));
  emit('mode3-dlores-main.bin', pageFor(8));
}

/* ------------------------------------------------------------------ */
/* Mode 6: DHGR "mixed" — hi-bit-set vs hi-bit-clear byte bands        */
/* (loaded identically into aux and main; see mode6 capture sequence)  */
/* ------------------------------------------------------------------ */
{
  const build = (isAux) => {
    const page = new Uint8Array(0x2000);
    for (let y = 0; y < 192; y++) {
      const off = gfxRow(y);
      if (y < 24) {
        // Left half hi-bit SET ($C5), right half CLEAR ($45).
        for (let i = 0; i < 40; i++) page[off + i] = i < 20 ? 0xc5 : 0x45;
      } else if (y < 48) {
        // Byte-alternating hi bit, same 7-bit pattern ($45).
        for (let i = 0; i < 40; i++) page[off + i] = (i & 1) ? 0x45 : 0xc5;
      } else if (y < 72) {
        // Two-byte-group alternating hi bit.
        for (let i = 0; i < 40; i++) page[off + i] = ((i >> 1) & 1) ? 0x45 : 0xc5;
      } else if (y < 96) {
        // Bank-split + hi-bit: aux all $C5, main all $45.
        for (let i = 0; i < 40; i++) page[off + i] = isAux ? 0xc5 : 0x45;
      }
      // rows 96-191: $00.
    }
    return page;
  };
  emit('mode6-dhgr-mixed-aux.bin', build(true));
  emit('mode6-dhgr-mixed-main.bin', build(false));
}

/* ------------------------------------------------------------------ */
/* Mode 0: 40-col text page 1 (main), $400-$7FF                        */
/* Screen codes: space = $A0, printable char X = (X & 0x7F) | 0x80.     */
/* ------------------------------------------------------------------ */
{
  const text = (lines) => {
    const page = new Uint8Array(0x400).fill(0xa0);
    lines.forEach((line, row) => {
      if (row >= 24) return;
      for (let col = 0; col < Math.min(line.length, 40); col++) {
        page[textRow(row) + col] = line.charCodeAt(col) | 0x80;
      }
    });
    return page;
  };
  const lines = [
    'HELLO TFXT REFERENCE',
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    '0123456789 !@#$%^&*()',
    'the quick brown fox jumps',
    'over the lazy dog. 0x00-0xFF',
  ];
  emit('mode0-text-page1.bin', text(lines));
}

/* ------------------------------------------------------------------ */
/* Mode 1: 80-col text, page-1 pair — aux AND main $400-$7FF           */
/* Jace displayText80: screen column 2i = aux byte i of the row,       */
/* column 2i+1 = main byte i (40 bytes per bank per row, same 24-row   */
/* interleave as 40-col text). Banks carry DIFFERENT content so an     */
/* engine comparison can verify the aux/main interleave:               */
/*   aux  = letters  (A..Z cycling, rotated per row)                   */
/*   main = digits   (0..9 cycling, rotated per row)                   */
/* Correct render => "A0B1C2D3E4F5G6H7I8J9K0L1..." on every row.       */
/* ------------------------------------------------------------------ */
{
  const page = (kind) => {
    const p = new Uint8Array(0x400).fill(0xa0);
    for (let row = 0; row < 24; row++) {
      for (let i = 0; i < 40; i++) {
        const ch = kind === 'aux'
          ? 65 + ((i + row) % 26)            // 'A'..'Z'
          : 48 + ((i + row) % 10);         // '0'..'9'
        p[textRow(row) + i] = ch | 0x80;
      }
    }
    return p;
  };
  emit('mode1-text80-aux.bin', page('aux'));
  emit('mode1-text80-main.bin', page('main'));
}

console.log('done.');