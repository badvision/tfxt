/**
 * DSK export (docs/DSK_EXPORT.md §9b): a self-booting raw 143,360-byte disk
 * image (ProDOS .po size; jace slot-7 SmartPort boot reads block 0 and jumps
 * to it — §2.2) that loads and displays a tfxt-converted image.
 *
 * Layout:
 *  - block 0: boot program (the dsk-prog display.bin; v1 default = zeros)
 *  - block 1: header (§6.2): magic/mode/frameCount/flags + per-frame records
 *  - block 2+: payload — per frame, mainLen bytes then auxLen bytes,
 *    contiguous in 512-byte blocks at the stated mainDiskBlock/auxDiskBlock.
 *
 * Frame load addresses follow the page-flip design (§6.3/§7.1): frame index
 * 0 lands at $2000 (page 1), index 1 at $4000 (page 2), main and aux at the
 * same base, so the 6502 program flips the whole frame with one PAGE2 write.
 */

import { ConvertValidationError } from './convert.ts';
import { swapEvenMemoryRows } from './optimize.ts';
import type { MemoryImage, ModeId } from './types.ts';
import { PRODOS_BOOT_B64, PRODOS_SAPLING_B64, PRODOS_DIR_B64 } from './dsk-prodos-template.ts';

/** Raw image size: the ProDOS 2.4.3 .po size (280 blocks). */
export const DSK_SIZE = 143360;
const BLOCK_SIZE = 512;
/** Header magic (§6.2). */
export const DSK_MAGIC = 0x5a;
/** Per-frame header record: 6 u16s + switches u8. */
const FRAME_RECORD_SIZE = 13;

export interface DskExportInput {
  /** tfxt mode; drives screen-region extraction. Mode 7 unsupported (v1). */
  mode: ModeId;
  /** [A, B] for Mode Z; length 1 for a static export. */
  frames: MemoryImage[];
  /** Apply swapEvenMemoryRows to the frame pair before serializing. */
  interleave: boolean;
}

/** Screen-data address ranges per mode, matching the renderer's fetches
 *  (colors.ts writers): text/lo-res pages $400-$7FF (+ aux char bank for
 *  80-col 1/3), hi-res pages $2000-$3FFF (+ aux bitplane for DHGR 5/6). */
interface ScreenRegion {
  start: number;
  len: number;
  auxLen: number;
}

function regionFor(mode: ModeId): ScreenRegion {
  switch (mode) {
    case 0:
      return { start: 0x0400, len: 0x0400, auxLen: 0 };
    case 1:
      return { start: 0x0400, len: 0x0400, auxLen: 0x0400 };
    case 2:
      return { start: 0x0400, len: 0x0400, auxLen: 0 };
    case 3:
      return { start: 0x0400, len: 0x0400, auxLen: 0x0400 };
    case 4:
      return { start: 0x2000, len: 0x2000, auxLen: 0 };
    case 5:
    case 6:
      return { start: 0x2000, len: 0x2000, auxLen: 0x2000 };
    default:
      throw new ConvertValidationError(
        `DSK export: mode ${mode} is not supported (v1 covers modes 0-6)`,
      );
  }
}

function putU16(buf: Uint8Array, off: number, v: number): void {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >>> 8) & 0xff;
}

/** A payload chunk: `data` lives at disk block `block`. Produced by
 *  {@link serializeDskPayload}. */
export interface DskPayloadChunk {
  block: number;
  data: Uint8Array;
}

/** Result of {@link serializeDskPayload}: the 512-byte block-1 header plus
 *  the payload chunks at their absolute disk blocks. */
export interface DskPayload {
  header: Uint8Array;
  chunks: DskPayloadChunk[];
  /** Last disk block the payload occupies (inclusive). */
  lastBlock: number;
}

/** Serialize the frame header + payload independently of any disk image, so
 *  the raw slot-7 image ({@link buildDsk}) and the ProDOS volume
 *  (tools/dsk/mk-volume.mjs) share one layout. `firstPayloadBlock` is the
 *  disk block the first frame's main data lands on; per-frame main/aux runs
 *  are laid out contiguously from there (§6.2). */
export function serializeDskPayload(
  input: DskExportInput,
  firstPayloadBlock: number,
): DskPayload {
  const { mode, frames, interleave } = input;
  if (frames.length < 1 || frames.length > 2) {
    throw new ConvertValidationError(
      `DSK export: frameCount must be 1-2, got ${frames.length}`,
    );
  }
  const region = regionFor(mode); // throws ConvertValidationError for mode 7

  // Interleave swaps in place; clone first so the caller's frames stay intact.
  let pair: MemoryImage[] = frames;
  if (interleave && frames.length === 2) {
    pair = frames.map((f) => ({ ...f, main: f.main.slice(), aux: f.aux.slice() }));
    swapEvenMemoryRows(pair[0], pair[1], mode);
  }

  // Page-flip load bases: frame index 0 -> $2000, index 1 -> $4000 (§6.3).
  const loadBase = (i: number): number => 0x2000 + i * 0x2000;

  // Assign payload blocks: per frame, main then aux, contiguous from the base.
  const mainBlocks = new Array<number>(pair.length);
  const auxBlocks = new Array<number>(pair.length);
  let next = firstPayloadBlock;
  for (let i = 0; i < pair.length; i++) {
    mainBlocks[i] = next;
    next += Math.ceil(region.len / BLOCK_SIZE);
    if (region.auxLen > 0) {
      auxBlocks[i] = next;
      next += Math.ceil(region.auxLen / BLOCK_SIZE);
    } else {
      auxBlocks[i] = 0;
    }
  }
  if (next * BLOCK_SIZE > DSK_SIZE) {
    throw new ConvertValidationError(
      `DSK export: payload does not fit in ${DSK_SIZE} bytes`,
    );
  }

  // Header (block 1): magic, mode, frameCount, flags (bit0 = interleave),
  // then per-frame records. The switches byte is RESERVED (0): the 6502
  // program drives video switches from the mode field, not this byte.
  const header = new Uint8Array(BLOCK_SIZE);
  let off = 0;
  header[off++] = DSK_MAGIC;
  header[off++] = mode;
  header[off++] = pair.length;
  header[off++] = interleave && pair.length === 2 ? 1 : 0;
  for (let i = 0; i < pair.length; i++) {
    putU16(header, off, loadBase(i));
    off += 2;
    putU16(header, off, region.len);
    off += 2;
    putU16(header, off, mainBlocks[i]);
    off += 2;
    putU16(header, off, loadBase(i));
    off += 2;
    putU16(header, off, region.auxLen);
    off += 2;
    putU16(header, off, auxBlocks[i]);
    off += 2;
    header[off++] = 0;
  }

  // Payload: the screen region copied verbatim from each frame's banks.
  const chunks: DskPayloadChunk[] = [];
  for (let i = 0; i < pair.length; i++) {
    const f = pair[i];
    chunks.push({
      block: mainBlocks[i],
      data: f.main.subarray(region.start, region.start + region.len),
    });
    if (region.auxLen > 0) {
      chunks.push({
        block: auxBlocks[i],
        data: f.aux.subarray(region.start, region.start + region.auxLen),
      });
    }
  }
  return { header, chunks, lastBlock: next - 1 };
}

/** ProDOS volume geometry (mirrors tools/dsk/mk-volume.mjs and jace's
 *  ProdosVolume layout): block 0 boot sector, blocks 7-40 the template PRODOS
 *  sapling, block 2 volume header + directory, blocks 3-5 directory overflow,
 *  block 6 freespace bitmap, caller files from FIRST_FREE. */
const VOL_BLOCKS = 280;
const VOLUME_START = 2;
const BITMAP_BLOCK = 6;
const ENTRY_SIZE = 0x27; // 39
const BASE_SLOTS = 12;
const OVERFLOW_SLOTS = 13;
const PRODOS_KEY = 7;
const PRODOS_NBLK = 34;
/** First free block after the template PRODOS sapling (blocks 7..40). */
export const FIRST_FREE = PRODOS_KEY + PRODOS_NBLK; // 41

function decodeB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const PRODOS_BOOT = decodeB64(PRODOS_BOOT_B64);
const PRODOS_SAPLING = decodeB64(PRODOS_SAPLING_B64);
const PRODOS_DIR = decodeB64(PRODOS_DIR_B64);

function volHeader(volumeName: string): Uint8Array {
  const b = new Uint8Array(BLOCK_SIZE);
  b[0] = 0x00; // MLI chain: block 2 is head, prev=0
  b[2] = 0x03; // next = block 3
  b[4] = 0xf0 | volumeName.length;
  for (let i = 0; i < volumeName.length && i < 15; i++) b[5 + i] = volumeName.charCodeAt(i);
  b[0x22] = 0xc3; // permissions
  b[0x23] = ENTRY_SIZE;
  b[0x24] = 0x0d; // entries per block
  b[0x27] = BITMAP_BLOCK & 0xff;
  b[0x28] = (BITMAP_BLOCK >> 8) & 0xff;
  b[0x29] = VOL_BLOCKS & 0xff;
  b[0x2a] = (VOL_BLOCKS >> 8) & 0xff;
  return b;
}

const CHAIN: number[][] = [
  [0x02, 0x00, 0x04, 0x00],
  [0x03, 0x00, 0x05, 0x00],
  [0x04, 0x00, 0x00, 0x00],
];

function entryOffset(slot: number): number {
  if (slot < BASE_SLOTS) return VOLUME_START * BLOCK_SIZE + 0x2b + slot * ENTRY_SIZE;
  const idx = slot - BASE_SLOTS;
  const block = VOLUME_START + 1 + Math.floor(idx / OVERFLOW_SLOTS);
  return block * BLOCK_SIZE + 4 + (idx % OVERFLOW_SLOTS) * ENTRY_SIZE;
}

/** One root-directory file to place after the template PRODOS entry. */
export interface VolumeFile {
  name: string;
  /** ProDOS file-type byte; 0xFF = SYSTEM (auto-run candidate). */
  type: number;
  loadAddr: number;
  content: Uint8Array;
}

/** Assemble a clean ProDOS 2.4.3 volume: boot sector + template PRODOS system
 *  file + the caller's files (root order) + optional 512-byte block-1 header.
 *  Single source for the app export ({@link buildDsk}). */
export function buildVolume(opts: {
  volumeName?: string;
  files?: VolumeFile[];
  header?: Uint8Array | null;
}): Uint8Array<ArrayBuffer> {
  const { volumeName = 'TFXT', files = [], header = null } = opts;
  const vol = new Uint8Array(VOL_BLOCKS * BLOCK_SIZE);
  vol.set(PRODOS_BOOT, 0);
  vol.set(PRODOS_SAPLING, PRODOS_KEY * BLOCK_SIZE);
  vol.set(volHeader(volumeName), VOLUME_START * BLOCK_SIZE);
  for (let i = 0; i < CHAIN.length; i++) vol.set(CHAIN[i], (VOLUME_START + 1 + i) * BLOCK_SIZE);
  if (header) vol.set(header, BLOCK_SIZE);
  const bmp = new Uint8Array(BLOCK_SIZE);
  for (let b = FIRST_FREE; b < VOL_BLOCKS; b++) bmp[b >> 3] |= 1 << (b & 7);
  vol.set(bmp, BITMAP_BLOCK * BLOCK_SIZE);
  vol.set(PRODOS_DIR, entryOffset(0));
  let next = FIRST_FREE;
  let slot = 1;
  for (const f of files) {
    if (f.name.length > 15)
      throw new ConvertValidationError(`DSK export: file name too long: ${f.name}`);
    const sapling = f.content.length > BLOCK_SIZE;
    const dataBlocks = Math.max(1, Math.ceil(f.content.length / BLOCK_SIZE));
    const total = (sapling ? 1 : 0) + dataBlocks;
    if (next + total > VOL_BLOCKS)
      throw new ConvertValidationError(`DSK export: volume full at ${f.name}`);
    const key = next;
    if (sapling) {
      for (let i = 0; i < dataBlocks; i++) {
        const blk = key + 1 + i;
        vol[key * BLOCK_SIZE + i] = blk & 0xff;
        vol[key * BLOCK_SIZE + 256 + i] = (blk >> 8) & 0xff;
      }
    }
    for (let i = 0; i < dataBlocks; i++) {
      const off = i * BLOCK_SIZE;
      vol.set(
        f.content.subarray(off, Math.min(off + BLOCK_SIZE, f.content.length)),
        (key + (sapling ? 1 : 0) + i) * BLOCK_SIZE,
      );
    }
    for (let b = key; b < key + total; b++) bmp[b >> 3] &= ~(1 << (b & 7));
    const e = entryOffset(slot);
    vol[e] = ((sapling ? 2 : 1) << 4) | f.name.length;
    for (let i = 0; i < f.name.length; i++) vol[e + 1 + i] = f.name.charCodeAt(i);
    vol[e + 0x10] = f.type & 0xff;
    vol[e + 0x11] = key & 0xff;
    vol[e + 0x12] = (key >> 8) & 0xff;
    vol[e + 0x13] = total & 0xff;
    vol[e + 0x14] = (total >> 8) & 0xff;
    vol[e + 0x15] = f.content.length & 0xff;
    vol[e + 0x16] = (f.content.length >> 8) & 0xff;
    vol[e + 0x17] = (f.content.length >> 16) & 0xff;
    vol[e + 0x1c] = 0x00;
    vol[e + 0x1e] = f.type === 0xff ? 0xe3 : 0xc3;
    vol[e + 0x1f] = f.loadAddr & 0xff;
    vol[e + 0x20] = (f.loadAddr >> 8) & 0xff;
    vol[e + 0x25] = VOLUME_START;
    vol[e + 0x26] = 0x00;
    next += total;
    slot++;
  }
  vol[VOLUME_START * BLOCK_SIZE + 0x25] = slot & 0xff;
  vol.set(bmp, BITMAP_BLOCK * BLOCK_SIZE);
  return vol;
}

/** Serialize a self-booting ProDOS volume (the shipped slot-6 / real-hardware
 *  path, §3.2/§9.2): T0S0 boot sector + template PRODOS system file + TFXT.SYSTEM
 *  (the $BF00 display program, first non-ProDOS .SYSTEM => auto-run) + FRAMES.DAT
 *  (frame payload), with the §6.2 header at block 1. Optional `program` replaces
 *  the TFXT.SYSTEM content (≤ 1024 bytes; default: a zero placeholder). */
export function buildDsk(input: DskExportInput, program?: Uint8Array): Uint8Array<ArrayBuffer> {
  const prog = program ?? new Uint8Array(BLOCK_SIZE);
  if (prog.length > 2 * BLOCK_SIZE) {
    throw new ConvertValidationError(
      `DSK export: program exceeds two 512-byte blocks (${prog.length} bytes)`,
    );
  }
  // TFXT.SYSTEM is a seedling (<= 512 B) or a sapling (> 512 B: index block +
  // data). FRAMES.DAT is always a sapling, so its data — and the header's
  // first payload block — starts one block past its index. First payload block
  // = FIRST_FREE + TFXT.SYSTEM's total blocks (incl. its index if a sapling)
  // + 1 for FRAMES.DAT's index.
  const progBlocks = Math.max(1, Math.ceil(prog.length / BLOCK_SIZE));
  const progSapling = prog.length > BLOCK_SIZE ? 1 : 0;
  const firstPayloadBlock = FIRST_FREE + progBlocks + progSapling + 1;
  const payload = serializeDskPayload(input, firstPayloadBlock);
  let total = 0;
  for (const c of payload.chunks) total += c.data.length;
  const dataContent = new Uint8Array(total);
  let off = 0;
  for (const c of payload.chunks) {
    dataContent.set(c.data, off);
    off += c.data.length;
  }
  return buildVolume({
    volumeName: 'TFXT',
    files: [
      { name: 'TFXT.SYSTEM', type: 0xff, loadAddr: 0x6000, content: prog },
      { name: 'FRAMES.DAT', type: 0x06, loadAddr: 0, content: dataContent },
    ],
    header: payload.header,
  });
}