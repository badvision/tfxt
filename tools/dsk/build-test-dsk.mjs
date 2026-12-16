// Hand-built mode-5 (DHGR) test VOLUME for headless jace slot-6 verification.
// No dependencies beyond node + the tfxt core. Run after build-display.sh:
//   node tools/dsk/build-test-dsk.mjs
//
// Emits a clean ProDOS volume (tools/dsk/mk-volume.mjs) whose root holds the
// ProDOS system file, TFXT.SYSTEM (display.bin, auto-run .SYSTEM at $6000),
// and FRAMES.DAT (the frame payload). The 512-byte frame header (§6.2) sits
// at block 1; payload blocks are named in its per-frame records.
//
// Payload (mode 5, two frames, page-flip bases $2000/$4000):
//   frame A main $2000 = $55, aux = $AA; frame B main $4000 = $AA, aux = $55.
//
// Output: /tmp/tfxt-dsk-test/test-m5.po (143,360 bytes)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serializeDskPayload } from "../../src/core/dsk.ts";
import { defaultSwitches } from "../../src/core/memory.ts";
import { buildVolume, FIRST_FREE } from "./mk-volume.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = "/tmp/tfxt-dsk-test/test-m5.po";
const MODE = 5; // 80-col DHGR (Mode Z)

function frame(mainFill, auxFill) {
  const main = new Uint8Array(0x10000);
  main.fill(mainFill);
  const aux = new Uint8Array(0x10000);
  aux.fill(auxFill);
  return { main, aux, switches: { ...defaultSwitches() } };
}

const prog = readFileSync(join(here, "display.bin"));
if (prog.length > 1024) {
  throw new Error(`display.bin too large for one block: ${prog.length} bytes`);
}

// Block layout: TFXT.SYSTEM is a seedling (ceil(prog/512) blocks) at FIRST_FREE;
// FRAMES.DAT is a sapling (index block + data), so its data — and therefore the
// header's first payload block — starts one block past its index.
const progBlocks = Math.max(1, Math.ceil(prog.length / 512));
// TFXT.SYSTEM is a seedling (<=512) or sapling (>512: index + data); FRAMES.DAT
// is always a sapling, so its data starts one block past its index.
const firstPayloadBlock = FIRST_FREE + progBlocks + (prog.length > 512 ? 1 : 0) + 1;

const payload = serializeDskPayload(
  { mode: MODE, frames: [frame(0x55, 0xaa), frame(0xaa, 0x55)], interleave: false },
  firstPayloadBlock,
);
const dataContent = Buffer.concat(payload.chunks.map((c) => Buffer.from(c.data)));

const vol = buildVolume({
  volumeName: "TFXT",
  files: [
    { name: "TFXT.SYSTEM", type: 0xff, loadAddr: 0x6000, content: prog },
    { name: "FRAMES.DAT", type: 0x06, loadAddr: 0, content: dataContent },
  ],
  header: payload.header,
});

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, vol);
console.log(
  `wrote ${OUT} (${vol.length} bytes); program ${prog.length} bytes; ` +
    `payload blocks ${firstPayloadBlock}..${payload.lastBlock}`,
);