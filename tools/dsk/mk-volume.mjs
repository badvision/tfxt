// Clean ProDOS 2.4.3 volume builder (docs/DSK_EXPORT.md §2/§3, path B).
//
// Emits a standards-compliant 280-block (143,360-byte) .po whose ROOT holds
// ONLY: the ProDOS system file (verbatim from the jace prodos-base template),
// then the caller's files in order. ProDOS auto-runs the FIRST non-ProDOS
// .SYSTEM file in the root, so the display program goes in as that file and
// the frame data as a following (non-SYSTEM) file.
//
// Volume geometry is copied byte-for-byte from jace's ProdosVolume layout
// (jace/src/main/java/jace/hardware/massStorage/ProdosVolume.java):
//   block 0    boot block (template)
//   block 1    free — used for the 512-byte frame header (§6.2) when given
//   block 2    volume header ($04=0xF0|nameLen, $05 name, $22 perms, $23
//              entry size 0x27, $24 entries/block 0x0D, $25 entry count,
//              $27 bitmap ptr, $29 total blocks) + MLI chain prefix
//              00 00 03 00 + 12 directory slots at 0x2B + 39*i
//   blocks 3-5 MLI chain overflow, 4-byte [prev,0,next,0] prefix + 13 slots
//              at 4 + 39*i
//   block 6    freespace bitmap (1 bit/block, set = free)
//   block 7+   file data (PRODOS sapling at 7-40, then caller files)
//
// Directory entry (39 bytes): $0=(entryType<<4)|nameLen (1=seedling,
// 2=sapling), $1.. name, $10 file type, $11-12 key ptr, $13-14 block count
// (incl. index for sapling), $15-17 size (24-bit), $1E perms, $1F-20 load
// addr, $25=2.
//
// Library: buildVolume({ volumeName, files, header }) -> Uint8Array(143360)
//   files: [{ name, type, loadAddr, content }]  (type = ProDOS file-type byte;
//          0xFF = SYSTEM => auto-run candidate, in root order)
//   header: optional 512-byte block-1 content (frame header, §6.2)
// CLI: node mk-volume.mjs --out out.po [--name TFXT]

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(here, '..', '..', '..', 'jace', 'examples', 'prodos-base', 'ProDOS_2_4_3.po');

export const VOL_BLOCKS = 280;
export const BLOCK = 512;
export const VOL_SIZE = VOL_BLOCKS * BLOCK; // 143360
const VOLUME_START = 2;
const BITMAP_BLOCK = 6;
const ENTRY_SIZE = 0x27; // 39
const BASE_SLOTS = 12; // directory slots in block 2
const OVERFLOW_SLOTS = 13; // per overflow block (3-5)
const PRODOS_KEY = 7; // template PRODOS sapling key block
const PRODOS_NBLK = 34; // index + 33 data blocks => 7..40
export const FIRST_FREE = PRODOS_KEY + PRODOS_NBLK; // 41

function volHeader(volumeName) {
  const b = Buffer.alloc(BLOCK);
  // MLI chain prefix (block 2 is the head): prev=0, next=3.
  b[0] = 0x00;
  b[2] = 0x03;
  b[4] = 0xf0 | volumeName.length;
  for (let i = 0; i < volumeName.length && i < 15; i++) b[5 + i] = volumeName.charCodeAt(i);
  b[0x22] = 0xc3; // permissions
  b[0x23] = ENTRY_SIZE;
  b[0x24] = 0x0d; // entries per block
  // $25/$26 entry count written by caller (live entries).
  b[0x27] = BITMAP_BLOCK & 0xff;
  b[0x28] = (BITMAP_BLOCK >> 8) & 0xff;
  b[0x29] = VOL_BLOCKS & 0xff;
  b[0x2a] = (VOL_BLOCKS >> 8) & 0xff;
  return b;
}

// [prev, 0, next, 0] chain prefixes for overflow blocks 3-5.
const CHAIN = [
  [0x02, 0x00, 0x04, 0x00], // block 3
  [0x03, 0x00, 0x05, 0x00], // block 4
  [0x04, 0x00, 0x00, 0x00], // block 5 (terminator)
];

/** Absolute offset of directory slot `slot` (0..50). */
function entryOffset(slot) {
  if (slot < BASE_SLOTS) return VOLUME_START * BLOCK + 0x2b + slot * ENTRY_SIZE;
  const idx = slot - BASE_SLOTS;
  const block = VOLUME_START + 1 + Math.floor(idx / OVERFLOW_SLOTS);
  return block * BLOCK + 4 + (idx % OVERFLOW_SLOTS) * ENTRY_SIZE;
}

/**
 * Build a clean ProDOS volume. `files` are laid out in root order after the
 * template PRODOS file; each gets a 39-byte directory entry and contiguous
 * blocks from FIRST_FREE. Seedling if content <= 512 bytes, else sapling
 * (index block + data blocks).
 */
export function buildVolume({ volumeName = 'TFXT', files = [], header = null }) {
  const tmpl = readFileSync(TEMPLATE);
  if (tmpl.length !== VOL_SIZE) throw new Error(`template is ${tmpl.length} bytes, expected ${VOL_SIZE}`);

  const vol = Buffer.alloc(VOL_SIZE);
  // Boot block + PRODOS sapling data (index block 7 + data 8-40) verbatim.
  tmpl.copy(vol, 0, 0, BLOCK);
  tmpl.copy(vol, PRODOS_KEY * BLOCK, PRODOS_KEY * BLOCK, (PRODOS_KEY + PRODOS_NBLK) * BLOCK);

  volHeader(volumeName).copy(vol, VOLUME_START * BLOCK);
  for (let i = 0; i < CHAIN.length; i++) Buffer.from(CHAIN[i]).copy(vol, (VOLUME_START + 1 + i) * BLOCK);
  if (header) Buffer.from(header).copy(vol, BLOCK); // block 1

  // Freespace bitmap: blocks 0..FIRST_FREE-1 allocated (clear), rest free.
  const bmp = Buffer.alloc(BLOCK);
  for (let b = FIRST_FREE; b < VOL_BLOCKS; b++) bmp[b >> 3] |= 1 << (b & 7);
  bmp.copy(vol, BITMAP_BLOCK * BLOCK);

  // Directory: slot 0 = template PRODOS entry (verbatim), then our files.
  tmpl.copy(vol, entryOffset(0), 3 * BLOCK + 4 + 3 * ENTRY_SIZE, 3 * BLOCK + 4 + 3 * ENTRY_SIZE + ENTRY_SIZE);
  let next = FIRST_FREE;
  let slot = 1;
  for (const f of files) {
    const content = Buffer.from(f.content);
    if (f.name.length > 15) throw new Error(`file name too long: ${f.name}`);
    const sapling = content.length > BLOCK;
    const dataBlocks = Math.max(1, Math.ceil(content.length / BLOCK));
    const total = (sapling ? 1 : 0) + dataBlocks;
    if (next + total > VOL_BLOCKS) throw new Error(`volume full at ${f.name}`);
    const key = next;
    if (sapling) {
      for (let i = 0; i < dataBlocks; i++) {
        const blk = key + 1 + i;
        vol[key * BLOCK + i] = blk & 0xff;
        vol[key * BLOCK + 256 + i] = (blk >> 8) & 0xff;
      }
    }
    for (let i = 0; i < dataBlocks; i++) {
      const off = i * BLOCK;
      content.copy(vol, (key + (sapling ? 1 : 0) + i) * BLOCK, off, Math.min(off + BLOCK, content.length));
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
    vol[e + 0x15] = content.length & 0xff;
    vol[e + 0x16] = (content.length >> 8) & 0xff;
    vol[e + 0x17] = (content.length >> 16) & 0xff;
    vol[e + 0x1c] = 0x00;
    vol[e + 0x1e] = f.type === 0xff ? 0xe3 : 0xc3; // SYSTEM => system perms
    vol[e + 0x1f] = f.loadAddr & 0xff;
    vol[e + 0x20] = (f.loadAddr >> 8) & 0xff;
    vol[e + 0x25] = VOLUME_START;
    vol[e + 0x26] = 0x00;
    next += total;
    slot++;
  }
  // Live directory entry count (PRODOS + ours) at volume header $25.
  vol[VOLUME_START * BLOCK + 0x25] = slot & 0xff;
  // Re-copy the final bitmap (allocations cleared bits after the first copy).
  bmp.copy(vol, BITMAP_BLOCK * BLOCK);
  return vol;
}

// --- CLI -------------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args[args.indexOf('--out') + 1];
  const nameI = args.indexOf('--name');
  const name = nameI >= 0 ? args[nameI + 1] : 'TFXT';
  if (!out) {
    console.error('usage: node mk-volume.mjs --out out.po [--name TFXT]');
    process.exit(1);
  }
  const vol = buildVolume({ volumeName: name, files: [] });
  writeFileSync(out, vol);
  console.log(`wrote ${out} (${vol.length} bytes, empty root + PRODOS)`);
}