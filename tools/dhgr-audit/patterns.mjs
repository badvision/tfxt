// DHGR audit test patterns.
//
// Each pattern is a pair of 8192-byte DHGR page-1 images ($2000-$3FFF layout)
// for aux and main. Row placement follows jace Video.calculateHiresOffset:
//   textOffset(r) = ((r & 7) << 7) + 40 * (r >> 3)
//   hiresOffset(y) = textOffset(y >> 3) + ((y & 7) << 10)
// (docs/JACE_NOTES.md §a; mirrored in src/core/tables.ts).
//
// Pattern kinds:
//   solid  — 12 solid-byte-value bands (0x00..0x07, 0x55, 0x7E, 0x7F, 0xAA),
//            aux == main per band: palette/phase mapping at every i%4 phase
//            plus the word-19 tail-injection columns (x=558/559).
//   probe  — one set bit per probe, 3 probes x 192 rows, kinds cycling:
//            aux-only bit0, main-only bit6, both bit3, aux-only bit7,
//            main-only bit7, both bit6 — at varied byte offsets incl. 0/1/38/39
//            to catch phase/wrap/hi-bit bugs. Every probe position is recorded
//            so diff pixels map back to an exact repro.
//   rand   — deterministic PRNG fill of both pages (independent streams):
//            maximal stress of word assembly, straddle bits, palette phases.
//   phase  — aux-only / main-only 0x7F fills and byte-alternating aux/main
//            0x00/0x7F: bank-split and per-byte phase separation.
//   mix    — hi-bit set/clear per bank per half-screen: mode-6 hi-bit gating
//            (jace rgbMode=MIX vs engine {mode:6, monitor:'rgb'}).
//   conv   — engine-only: renders the existing tools/capture/blobs/eng-m5*.bin
//            blobs (the exact memory behind tools/refshots/engm5*.png) and
//            diffs against those reference PNGs. Adjudicates the one failing
//            capture in tools/compare/REPORT.md (engm5magenta).

export const PAGE_SIZE = 0x2000;

export function textOffset(r) {
  return ((r & 7) << 7) + 40 * (r >> 3);
}
export function hiresOffset(y) {
  return textOffset(y >> 3) + ((y & 7) << 10);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const newPage = () => new Uint8Array(PAGE_SIZE);

// ---- solid -----------------------------------------------------------------

function solidPattern() {
  const aux = newPage();
  const main = newPage();
  const values = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x55, 0x7e, 0x7f, 0xaa];
  for (let y = 0; y < 192; y++) {
    const v = values[Math.floor(y / 16) % values.length];
    const off = hiresOffset(y);
    for (let i = 0; i < 40; i++) {
      aux[off + i] = v;
      main[off + i] = v;
    }
  }
  return {
    id: 'solid',
    desc: '12 solid-byte bands (0x00-0x07,0x55,0x7E,0x7F,0xAA), aux==main',
    mode: 5,
    monitor: 'ntsc',
    jace: 'dhgr',
    aux,
    main,
  };
}

// ---- probe -----------------------------------------------------------------

const PROBE_KINDS = [
  { name: 'aux-bit0', bank: 'aux', bit: 0 },
  { name: 'main-bit6', bank: 'main', bit: 6 },
  { name: 'both-bit3', bank: 'both', bit: 3 },
  { name: 'aux-bit7', bank: 'aux', bit: 7 },
  { name: 'main-bit7', bank: 'main', bit: 7 },
  { name: 'both-bit6', bank: 'both', bit: 6 },
];

function probePattern() {
  const aux = newPage();
  const main = newPage();
  const probes = [];
  for (let y = 0; y < 192; y++) {
    for (let j = 0; j < 3; j++) {
      const kind = PROBE_KINDS[(y * 3 + j) % PROBE_KINDS.length];
      const byteOff = (y * 5 + j * 13) % 38; // 0..37; covers 0,1 and near-39
      const off = hiresOffset(y) + byteOff;
      const p = { row: y, slot: j, kind: kind.name, bank: kind.bank, bit: kind.bit, byteOff };
      if (kind.bank === 'aux' || kind.bank === 'both') aux[off] |= 1 << kind.bit;
      if (kind.bank === 'main' || kind.bank === 'both') main[off] |= 1 << kind.bit;
      probes.push(p);
    }
  }
  // Explicit edge probes: byte 39 (row tail) and byte 38, both banks, rows
  // 0/95/191 — the (y*5+j*13)%38 sweep cannot hit 39.
  for (const y of [0, 95, 191]) {
    for (const byteOff of [38, 39]) {
      const off = hiresOffset(y) + byteOff;
      aux[off] |= 0x40;
      main[off] |= 0x01;
      probes.push({ row: y, slot: 9, kind: 'edge-tail', bank: 'both', bit: 'aux6+main0', byteOff });
    }
  }
  return {
    id: 'probe',
    desc: 'single-set-bit probes: 3/row cycling kinds + row-tail byte-38/39 edge probes',
    mode: 5,
    monitor: 'ntsc',
    jace: 'dhgr',
    aux,
    main,
    probes,
  };
}

// ---- rand ------------------------------------------------------------------

function randPattern() {
  const aux = newPage();
  const main = newPage();
  const ra = mulberry32(0x0d5ee0);
  const rm = mulberry32(0xc0ffee);
  for (let i = 0; i < PAGE_SIZE; i++) {
    aux[i] = (ra() * 256) | 0;
    main[i] = (rm() * 256) | 0;
  }
  return {
    id: 'rand',
    desc: 'deterministic PRNG fill, independent aux/main streams',
    mode: 5,
    monitor: 'ntsc',
    jace: 'dhgr',
    aux,
    main,
  };
}

// ---- phase -----------------------------------------------------------------

function phasePattern() {
  const aux = newPage();
  const main = newPage();
  for (let y = 0; y < 192; y++) {
    const off = hiresOffset(y);
    for (let i = 0; i < 40; i++) {
      if (y < 64) {
        aux[off + i] = 0x7f;
        main[off + i] = 0x00;
      } else if (y < 128) {
        aux[off + i] = 0x00;
        main[off + i] = 0x7f;
      } else {
        aux[off + i] = i & 1 ? 0x7f : 0x00;
        main[off + i] = i & 1 ? 0x00 : 0x7f;
      }
    }
  }
  return {
    id: 'phase',
    desc: 'aux-only 0x7F / main-only 0x7F / byte-alternating complementary fills',
    mode: 5,
    monitor: 'ntsc',
    jace: 'dhgr',
    aux,
    main,
  };
}

// ---- mix (mode 6, hi-bit gating) --------------------------------------------

function mixPattern() {
  const aux = newPage();
  const main = newPage();
  const values = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x55, 0xaa];
  for (let y = 0; y < 192; y++) {
    const v = values[y % values.length];
    const off = hiresOffset(y);
    for (let i = 0; i < 40; i++) {
      if (y < 96) {
        aux[off + i] = v | 0x80; // hi set in aux
        main[off + i] = v & 0x7f; // hi clear in main
      } else {
        aux[off + i] = v & 0x7f;
        main[off + i] = v | 0x80;
      }
    }
  }
  return {
    id: 'mix',
    desc: 'mode-6 hi-bit gating: hi set in aux (rows 0-95) / in main (rows 96-191)',
    mode: 6,
    monitor: 'rgb',
    jace: 'mix',
    aux,
    main,
  };
}

export function buildPatterns() {
  return [solidPattern(), probePattern(), randPattern(), phasePattern(), mixPattern()];
}

// conv-* : engine-only renders of existing capture blobs (no jace run).
export const CONV_PATTERNS = [
  { id: 'conv-magenta', ref: 'engm5magenta.png', auxBlob: 'eng-m5magenta-aux.bin', mainBlob: 'eng-m5magenta-main.bin' },
  { id: 'conv-red', ref: 'engm5red.png', auxBlob: 'eng-m5red-aux.bin', mainBlob: 'eng-m5red-main.bin' },
  { id: 'conv-yellow', ref: 'engm5yellow.png', auxBlob: 'engm5yellow-aux.bin', mainBlob: 'engm5yellow-main.bin' },
  { id: 'conv-blue', ref: 'engm5blueconv.png', auxBlob: 'engm5blueconv-aux.bin', mainBlob: 'engm5blueconv-main.bin' },
];