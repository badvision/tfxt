/**
 * Lookup tables ported verbatim from jace (docs/JACE_NOTES.md §b, §d).
 * Source of truth: jace/apple2e/VideoDHGR.java, jace/core/Video.java.
 */

/** jace Video.java:296-308 — bit i -> bits 2i and 2i+1; bit 7 skipped. */
export function byteDoubler(b: number): number {
  const num =
    ((b & 0x040) << 6) |
    ((b & 0x020) << 5) |
    ((b & 0x010) << 4) |
    ((b & 0x008) << 3) |
    ((b & 0x004) << 2) |
    ((b & 0x002) << 1) |
    (b & 0x001);
  return num | (num << 1);
}

/**
 * jace VideoDHGR.java:86,103-125 — HGR byte-pair -> 28-bit DHGR word.
 * bb1 is 9 bits: bit 8 = extraHalfBit carry from the previous pair,
 * bits 7..0 = first byte. bb2 = second byte (0..255).
 * Result is masked to 28 bits by the caller; bit 28 is the carry flag.
 */
export const HGR_TO_DHGR: Int32Array = buildHgrToDhgr();
/** Text-mode pair table: doubles both bytes, disregards hi-bits. */
export const HGR_TO_DHGR_BW: Int32Array = buildHgrToDhgrBw();

function buildHgrToDhgr(): Int32Array {
  const t = new Int32Array(512 * 256);
  for (let bb1 = 0; bb1 < 512; bb1++) {
    for (let bb2 = 0; bb2 < 256; bb2++) {
      let value = (bb1 & 0x0181) >= 0x0101 ? 1 : 0;
      let b1 = byteDoubler(bb1 & 0x07f);
      if ((bb1 & 0x080) !== 0) b1 <<= 1;
      let b2 = byteDoubler(bb2 & 0x07f);
      if ((bb2 & 0x080) !== 0) b2 <<= 1;
      if ((bb1 & 0x040) === 0x040 && (bb2 & 1) !== 0) b2 |= 1;
      value |= b1 | (b2 << 14);
      if ((bb2 & 0x040) !== 0) value |= 0x10000000;
      t[bb1 * 256 + bb2] = value;
    }
  }
  return t;
}

function buildHgrToDhgrBw(): Int32Array {
  const t = new Int32Array(256 * 256);
  for (let b1 = 0; b1 < 256; b1++) {
    for (let b2 = 0; b2 < 256; b2++) {
      t[b1 * 256 + b2] = byteDoubler(b1) | (byteDoubler(b2) << 14);
    }
  }
  return t;
}

/** jace Video.java:332-334 — text/lo-res row offset within a page. */
export function textOffset(row: number): number {
  return ((row & 7) << 7) + 40 * (row >> 3);
}

/** jace Video.java:328-330 — hi-res scanline offset within a page. */
export function hiresOffset(y: number): number {
  return textOffset(y >> 3) + ((y & 7) << 10);
}

/** jace VideoDHGR.java:136-204 — screen code -> char ROM index maps. */
export const CHAR_MAP1: Int32Array = buildCharMap(1);
export const CHAR_MAP2: Int32Array = buildCharMap(2);
export const CHAR_MAP3: Int32Array = buildCharMap(3);

function buildCharMap(map: 1 | 2 | 3): Int32Array {
  const m = new Int32Array(256);
  for (let b = 0; b < 256; b++) {
    const mod = b % 0x20;
    if (b < 0x020) {
      m[b] = mod + 0x0c0;
    } else if (b < 0x040) {
      m[b] = mod + 0x0a0;
    } else if (b < 0x060) {
      if (map === 1) m[b] = mod + 0x0c0;
      else if (map === 2) m[b] = mod + 0x040;
      else m[b] = mod === 6 ? 0x011 : mod === 7 ? 0x012 : mod + 0x080;
    } else if (b < 0x080) {
      m[b] = map === 1 ? mod + 0x0a0 : map === 2 ? mod + 0x020 : mod + 0x0e0;
    } else if (b < 0x0a0) {
      m[b] = mod + 0x040;
    } else if (b < 0x0c0) {
      m[b] = mod + 0x020;
    } else if (b < 0x0e0) {
      m[b] = mod + 0x040;
    } else {
      m[b] = mod + 0x060;
    }
  }
  return m;
}

/** jace VideoNTSC.java / Video.java — timing constants (informational; the
 *  renderer works scanline-by-scanline, not cycle-by-cycle). */
export const TIMING = {
  cyclesPerLine: 65,
  fetchCyclesPerLine: 40,
  hblankTicks: 25,
  totalLines: 262,
  visibleLines: 192,
  cyclesPerFrame: 17030,
  cpuClockHz: 1020484,
  /** Mode-change delays in ticks (jace SoftSwitches.java:71-116). */
  delays: { text: 2, mixed: 2, page2: 1, hires: 1, store80WithPage2: 1, col80: 0, altCh: 0, dhires: 0 },
} as const;