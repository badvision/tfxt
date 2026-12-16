#!/usr/bin/env node
// Apple //-generated DHGR ground-truth capture for tools/test-patterns/.
//
// Produces REAL Apple // DHGR content (not synthetic RGB patterns): for each
// capture BOTH
//   (a) the DHGR memory image — main + aux 8KiB page-1 banks ($2000-$3FFF),
//       read back out of the emulator with `memmain`/`memaux --raw` dumps, and
//   (b) the rendered 560x384 RGB screenshot (VideoNTSC, authoritative),
// so tools/round-trip-test.mjs can check the true round-trip property:
//   convert(render(real DHGR)) == the original memory the // displayed.
//
// Items:
//   apple2-colorwheel  — jace examples/dhgr-color-wheel (6502, assembled fresh
//                        with acme; the program's trailing `rts` is patched to
//                        `jmp self` so the run ends in a defined idle loop
//                        instead of crashing on a garbage stack return).
//   apple2-pinwheel    — jace examples/dhgr-pinwheel (dhgr-pinwheel.asm /
//                        PINWHEELPG, precomputed tables, no FP ROM).
//   apple2-artifact-bands — constructed page: 5 vertical regions of constant
//                        28-bit words (each word = 7 identical nibbles, the
//                        canonical solid-color DHGR encoding), memory nibbles
//                        1/4/6/9/13 — a region per distinct artifact hue.
//
// Program items run the real 6502 code on the emulated //; the memory image IS
// whatever the program left in the banks (dumped after the run). Constructed
// items are loadbin'd through the verified 80STORE+PAGE2 aux/main route
// (tools/dhgr-audit/run.mjs) and the dumps must byte-match the source blobs —
// that gates out jace's ~30% write-routing race (docs/REFSHOTS.md).
//
// Every capture passes a reproducibility gate: two independent runs must
// produce byte-identical dumps AND a byte-identical PNG, else retry (max 4).
//
// Usage:  node tools/test-patterns/capture-apple2-dhgr.mjs [id ...]
// Out:    tools/test-patterns/apple2-<id>.png
//         tools/test-patterns/apple2-<id>-{aux,main}.bin
//         manifest.json entries (category "apple2", with memory provenance)

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync, renameSync, mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const JACE = process.env.JACE_DIR ?? '/Users/brobert/Documents/code/personal/jace';
const PAGE_SIZE = 0x2000;

const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
const sh = (cmd, args) => (spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000 }).stdout ?? '').trim();
const jaceHead = sh('git', ['-C', JACE, 'rev-parse', 'HEAD']);

// ---- jace runner ----------------------------------------------------------------

function runJace(cmds) {
  const res = spawnSync(
    'timeout',
    ['240', 'mvn', '-q', 'exec:java', '-Dexec.mainClass=jace.JaceLauncher', '-Dexec.args=--terminal'],
    { cwd: JACE, input: cmds.join('\n') + '\n', encoding: 'utf8', timeout: 260000 },
  );
  return { out: (res.stdout ?? '') + (res.stderr ?? ''), status: res.status ?? -1 };
}

// Raw dump parsing: a dump block starts on a "JACE><hex bytes>" line and
// continues on bare "<hex bytes>" lines (16 bytes each). All other output
// (prompts, INFO logs, CPU state) fails the hex-only match.
const BLOCK_START_RE = /^JACE>((?:[0-9A-Fa-f]{2} )*[0-9A-Fa-f]{2})\s*$/;
const CONT_RE = /^((?:[0-9A-Fa-f]{2} )*[0-9A-Fa-f]{2})\s*$/;
function parseRawDumps(out) {
  const blocks = [];
  let cur = null;
  for (const line of out.split('\n')) {
    let toks = null;
    const m = line.match(BLOCK_START_RE);
    if (m) {
      cur = [];
      blocks.push(cur);
      toks = m[1];
    } else if (cur && (line.match(CONT_RE)?.[0] !== undefined)) {
      toks = line.trim();
    } else {
      cur = null;
      continue;
    }
    for (const h of toks.split(' ')) cur.push(parseInt(h, 16));
  }
  return blocks;
}

// ---- pattern definitions --------------------------------------------------------

// hiresOffset per jace Video.calculateHiresOffset (mirrors src/core/tables.ts).
const textOffset = (r) => ((r & 7) << 7) + 40 * (r >> 3);
const hiresOffset = (y) => textOffset(y >> 3) + ((y & 7) << 10);

// Constructed artifact-color bands: 20 words/row, 4 words (112 px) per region.
// Each word is 7 identical memory nibbles — the canonical DHGR solid-color
// encoding (pinwheel header: bits 0-6=aux[o], 7-13=main[o], 14-20=aux[o+1],
// 21-27=main[o+1]; each nibble drives 4 pixels). Nibbles 1/4/6/9/13 were
// chosen for distinct rendered hues (verified against the capture).
const ARTIFACT_NIBBLES = [1, 4, 6, 9, 13];
function artifactPages() {
  const aux = new Uint8Array(PAGE_SIZE);
  const main = new Uint8Array(PAGE_SIZE);
  for (let y = 0; y < 192; y++) {
    const off = hiresOffset(y);
    for (let w = 0; w < 20; w++) {
      const n = ARTIFACT_NIBBLES[Math.floor(w / 4)];
      let word = 0;
      for (let k = 0; k < 7; k++) word |= n << (4 * k);
      aux[off + w * 2] = word & 0x7f;
      main[off + w * 2] = (word >>> 7) & 0x7f;
      aux[off + w * 2 + 1] = (word >>> 14) & 0x7f;
      main[off + w * 2 + 1] = (word >>> 21) & 0x7f;
    }
  }
  return { aux, main };
}

// Assemble a jace example; returns the header-stripped binary + provenance.
function assembleExample(relAsm) {
  const asmPath = join(JACE, relAsm);
  const tmp = `/tmp/tfxt-capture-${sha(readFileSync(asmPath))}`;
  const apple = `${tmp}.apple`;
  const bin = `${tmp}.bin`;
  const list = `${tmp}.list`;
  const r = spawnSync('acme', ['-f', 'apple', '-l', list, '-o', apple, asmPath], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`acme failed for ${relAsm}: ${r.stderr}`);
  spawnSync('sh', ['-c', `tail -c +5 "${apple}" > "${bin}"`]);
  return { asmPath, bin, list };
}

// items: id, kind, and per-kind payload
const items = [
  {
    id: 'apple2-colorwheel',
    kind: 'program',
    asm: 'examples/dhgr-color-wheel/dhgr-color-wheel.asm',
    patchRtsToJmpSelf: true, // program ends `done: rts`; without a caller that crashes
    description:
      'Apple // DHGR color bars, generated by the jace dhgr-color-wheel 6502 program running on the emulator; memory dumped from main+aux banks after the run.',
  },
  {
    id: 'apple2-pinwheel',
    kind: 'program',
    asm: 'examples/dhgr-pinwheel/dhgr-pinwheel.asm',
    description:
      'Apple // DHGR pinwheel over a sunset gradient, generated by the jace dhgr-pinwheel (PINWHEELPG) 6502 program running on the emulator; memory dumped from main+aux banks after the run.',
  },
  {
    id: 'apple2-artifact-bands',
    kind: 'constructed',
    description:
      'Constructed DHGR page: 5 vertical regions of constant-nibble 28-bit words (canonical solid-color encoding), memory nibbles 1/4/6/9/13 render as blue/olive/green/magenta/pink under VideoNTSC (plus a ~16px red sliver at the right edge from word-19 tail handling); loadbin-verified in both banks.',
  },
];

// ---- capture ---------------------------------------------------------------------

const only = process.argv.slice(2);
const selected = only.length ? items.filter((i) => only.includes(i.id)) : items;
if (!selected.length) {
  console.error(`no such item: ${only.join(', ')} (have: ${items.map((i) => i.id).join(', ')})`);
  process.exit(2);
}

const tmpBlobs = mkdtempSync(join(here, '.capture-tmp-'));
console.log(`jace HEAD ${jaceHead}; tmp ${tmpBlobs}`);

const results = [];
for (const item of selected) {
  console.log(`\n== ${item.id} ==`);
  const shotPath = join(here, `${item.id}.png`);
  let auxBin, mainBin, provenance;

  if (item.kind === 'program') {
    const { asmPath, bin, list } = assembleExample(item.asm);
    let binBuf = readFileSync(bin);
    if (item.patchRtsToJmpSelf) {
      // Parse `done = $xxx` from the acme listing and replace the trailing
      // rts ($60) with `jmp done` (self-loop) at file offset done-$800.
      const m = readFileSync(list, 'utf8').match(/^\s*done\s*=\s*\$([0-9a-fA-F]+)/m);
      if (!m) throw new Error('could not find `done` label in acme listing');
      const doneAddr = parseInt(m[1], 16);
      const off = doneAddr - 0x800;
      if (binBuf[off] !== 0x60) throw new Error(`expected rts at $${doneAddr.toString(16)}, got $${binBuf[off]?.toString(16)}`);
      binBuf = Buffer.from(binBuf);
      binBuf[off] = 0x4c;
      binBuf[off + 1] = doneAddr & 0xff;
      binBuf[off + 2] = (doneAddr >> 8) & 0xff;
    }
    const runBin = join(tmpBlobs, `${item.id}.bin`);
    writeFileSync(runBin, binBuf);
    const cmds = [
      'reset',
      `loadbin ${runBin} 800`,
      'go 800',
      'run', // let the 6502 fill both banks (pure-CPU draw, finishes fast)
      'runvbl', // halt in blanking so the dumps are not racing a writer
      'memaux 2000 3FFF --raw',
      'memmain 2000 3FFF --raw',
      `screenshot ${shotPath}.attempt --vbl`,
    ];
    const cap = captureVerified(cmds, shotPath);
    if (!cap) {
      console.log(`  FAILED after retries`);
      results.push({ id: item.id, ok: false });
      continue;
    }
    [auxBin, mainBin] = [cap.aux, cap.main];
    provenance = {
      source: 'jace example program, assembled with acme and run on the emulator',
      asm: asmPath.replace(JACE + '/', ''),
      asmSha256: sha(readFileSync(asmPath)),
      binSha256: sha(binBuf),
      patched: item.patchRtsToJmpSelf ? 'done: rts -> jmp done (defined idle exit)' : undefined,
      jaceHead,
      captureLogSha: sha(cap.log),
    };
  } else {
    // constructed: write blobs, loadbin through the verified bank route.
    const { aux, main } = artifactPages();
    const auxBlob = join(tmpBlobs, `${item.id}-aux.bin`);
    const mainBlob = join(tmpBlobs, `${item.id}-main.bin`);
    writeFileSync(auxBlob, aux);
    writeFileSync(mainBlob, main);
    const cmds = [
      'reset',
      'C050:00', 'C052:00', 'C054:00',
      'C057:00', // HIRES on
      'C05E:00', // DHIRES on
      'C00D:00', // 80COL on
      'C001:00', // 80STORE on
      'C055:00', // PAGE2 on -> $2000-$3FFF writes land in aux
      'swstate',
      'runvbl',
      `loadbin ${auxBlob} 2000`,
      'memaux 2000 203f', // read-sync + routing evidence after load 1
      'C054:00', // PAGE2 off -> main
      'swstate',
      'runvbl',
      `loadbin ${mainBlob} 2000`,
      'memaux 2000 3FFF --raw',
      'memmain 2000 3FFF --raw',
      // Full-redraw barrier (TEXT on-then-off forces every row to re-render).
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shotPath}.attempt --vbl`,
    ];
    const cap = captureVerified(cmds, shotPath, (blocks) => {
      // Write-routing gate: dumped banks must byte-match the source blobs.
      if (blocks.length !== 2) return [`expected 2 dump blocks, got ${blocks.length}`];
      const bad = [];
      if (!blocks[0].every((b, i) => b === aux[i])) bad.push('memaux mismatch vs source blob');
      if (!blocks[1].every((b, i) => b === main[i])) bad.push('memmain mismatch vs source blob');
      return bad;
    });
    if (!cap) {
      console.log(`  FAILED after retries`);
      results.push({ id: item.id, ok: false });
      continue;
    }
    [auxBin, mainBin] = [cap.aux, cap.main];
    provenance = {
      source: 'constructed constant-nibble DHGR words, loadbin-verified in both banks',
      nibbles: ARTIFACT_NIBBLES,
      auxSha256: sha(aux),
      mainSha256: sha(main),
      jaceHead,
      captureLogSha: sha(cap.log),
    };
  }

  writeFileSync(join(here, `${item.id}-aux.bin`), Buffer.from(auxBin));
  writeFileSync(join(here, `${item.id}-main.bin`), Buffer.from(mainBin));
  console.log(`  saved ${item.id}.png + ${item.id}-{aux,main}.bin (${auxBin.length} bytes/bank)`);
  results.push({ id: item.id, ok: true, provenance });
}

rmSync(tmpBlobs, { recursive: true, force: true });

// ---- manifest --------------------------------------------------------------------

if (results.some((r) => r.ok)) {
  const manifestPath = join(here, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const r of results.filter((r) => r.ok)) {
    const item = items.find((i) => i.id === r.id);
    const entry = {
      id: r.id,
      file: `${r.id}.png`,
      category: 'apple2',
      description: item.description,
      memory: {
        aux: `${r.id}-aux.bin`,
        main: `${r.id}-main.bin`,
        note: 'DHGR page-1 banks ($2000-$3FFF, 8192 bytes each) as displayed by the Apple //; see round-trip-test apple2 checks.',
        ...r.provenance,
      },
    };
    const idx = manifest.patterns.findIndex((p) => p.id === r.id);
    if (idx >= 0) manifest.patterns[idx] = entry;
    else manifest.patterns.push(entry);
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`\nmanifest updated: ${manifestPath}`);
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`FAILED: ${failed.map((r) => r.id).join(', ')}`);
  process.exit(1);
}
console.log('all captures OK');
// ---- captureVerified -------------------------------------------------------------

function captureVerified(cmds, shotPath, extraGate) {
  const attemptShot = `${shotPath}.attempt`;

  let lastLog = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    rmSync(attemptShot, { force: true });
    const r1 = runJace(cmds);
    lastLog = r1.out;
    if (r1.status !== 0) {
      console.log(`  attempt ${attempt}: exit ${r1.status}`);
      continue;
    }
    const blocks1 = parseRawDumps(r1.out);
    const gate1 = extraGate ? extraGate(blocks1) : [];
    if (blocks1.length !== 2 || blocks1.some((b) => b.length !== PAGE_SIZE)) {
      console.log(`  attempt ${attempt}: dumps incomplete (${blocks1.map((b) => b.length).join(',')} bytes)`);
      continue;
    }
    if (gate1.length) {
      console.log(`  attempt ${attempt}: verify failed (${gate1.join('; ')}) — retrying`);
      continue;
    }
    const png1 = existsSync(attemptShot) ? readFileSync(attemptShot) : null;
    if (!png1) {
      console.log(`  attempt ${attempt}: no screenshot`);
      continue;
    }
    // Reproducibility gate: second identical run must agree on dumps + PNG.
    const r2 = runJace(cmds);
    lastLog = r2.out;
    if (r2.status !== 0) continue;
    const blocks2 = parseRawDumps(r2.out);
    const png2 = existsSync(attemptShot) ? readFileSync(attemptShot) : null;
    const same =
      blocks2.length === 2 &&
      blocks2.every((b, i) => b.length === PAGE_SIZE && b.every((v, j) => v === blocks1[i][j])) &&
      !!png2 && png1.equals(png2);
    if (same) {
      renameSync(attemptShot, shotPath);
      return { aux: Uint8Array.from(blocks1[0]), main: Uint8Array.from(blocks1[1]), log: lastLog };
    }
    console.log(`  attempt ${attempt}: repro gate failed (dumps=${blocks2.length === 2 ? 'cmp' : 'bad'}, png=${png2 ? (png1.equals(png2) ? 'same' : 'DIFFERS') : 'missing'}) — retrying`);
  }
  rmSync(attemptShot, { force: true });
  return null;
}