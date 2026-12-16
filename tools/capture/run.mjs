#!/usr/bin/env node
// Reference-screenshot capture runner.
//
// Drives the Jace Apple //e emulator headlessly (Maven terminal mode) and dumps
// ground-truth PNGs for each Apple II graphics/text mode into tools/refshots/,
// plus manifest.json describing the exact memory state behind every shot.
//
// Usage (from anywhere):
//   node tools/capture/run.mjs            # run every capture
//   node tools/capture/run.mjs mode4 ...  # run specific capture ids
//
// Jace is treated as READ-ONLY: we only ever run `mvn exec:java` against its
// existing target/ classes; nothing under the jace repo is written.
// Every mvn invocation is wrapped in `timeout` (exit 124 = hang).

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, statSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const TFXT = resolve(here, '..', '..');
const JACE = process.env.JACE_DIR ?? '/Users/brobert/Documents/code/personal/jace';
const BLOBS = join(here, 'blobs');
const OUT = join(TFXT, 'tools', 'refshots');
const LOGS = join(OUT, 'logs');
mkdirSync(OUT, { recursive: true });
mkdirSync(LOGS, { recursive: true });

const blob = (name) => join(BLOBS, name);
const shot = (name) => join(OUT, name);

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000 });
  return (r.stdout ?? '').trim();
};

// Soft-switch poke shorthand for the manifest: Jace maps these addresses to
// the named switch (note: Jace's RAMWRT on-address is $C005, the opposite of
// real Apple II hardware — see docs/REFSHOTS.md).
const SW = {
  'C000:00': { switch: '80STORE', state: 'off' },
  'C001:00': { switch: '80STORE', state: 'on' },
  'C003:00': { switch: 'RAMRD', state: 'on' },
  'C004:00': { switch: 'RAMWRT', state: 'off' },
  'C005:00': { switch: 'RAMWRT', state: 'on' },
  'C00C:00': { switch: '80COL', state: 'off' },
  'C00D:00': { switch: '80COL', state: 'on' },
  'C050:00': { switch: 'TEXT', state: 'off' },
  'C052:00': { switch: 'MIXED', state: 'off' },
  'C054:00': { switch: 'PAGE2', state: 'off' },
  'C055:00': { switch: 'PAGE2', state: 'on' },
  'C056:00': { switch: 'HIRES', state: 'off' },
  'C057:00': { switch: 'HIRES', state: 'on' },
  'C05E:00': { switch: 'DHIRES', state: 'on' },
  'C05F:00': { switch: 'DHIRES', state: 'off' },
};

// Baseline after reset: leave text/mixed/page-1 video state.
const BASE = ['reset', 'C050:00', 'C052:00', 'C054:00'];

// DHGR mode setup. NOTE on Jace's video-range bank switching: with 80STORE
// on, Jace routes writes to $400-$7FF (and, when HIRES is on, $2000-$3FFF)
// through PAGE2 — PAGE2 on = aux, PAGE2 off = main — and ignores RAMWRT for
// those ranges (RAM128k.buildWriteConfiguration). RAMWRT only affects the
// generic fill. So aux page-1 fills use the 80STORE+PAGE2 route, verified
// with memaux/memmain dumps. The swstate pokes between toggles keep the
// async softswitch handling ordered and leave evidence in the log.
const DHGR_SETUP = [
  'C057:00', // HIRES on
  'C05E:00', // DHIRES on
  'C00D:00', // 80COL on
  'C001:00', // 80STORE on
  'C055:00', // PAGE2 on -> $2000-$3FFF writes land in aux
  'swstate',
];
const DHGR_FILL = (auxBin, mainBin) => [
  'runvbl', // settle the video-range write-routing config before loadbin
  `loadbin ${blob(auxBin)} 2000`,
  'C054:00', // PAGE2 off -> $2000-$3FFF writes land in main
  'swstate',
  'runvbl', // settle after the PAGE2 toggle before the second loadbin
  `loadbin ${blob(mainBin)} 2000`,
];

const captures = [
  {
    id: 'mode0',
    mode: 0,
    file: shot('mode0.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [{ file: blob('mode0-text-page1.bin'), loadAddress: '0400', bank: 'main' }],
    commands: [
      'reset',
      `loadbin ${blob('mode0-text-page1.bin')} 400`,
      'showtext',
      'runvbl',
      `screenshot ${shot('mode0.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode1',
    mode: 1,
    file: shot('mode1.png'),
    monitor: 'NTSC (VideoNTSC default renderer), 80-column text, page-1 main+aux pair',
    blobs: [
      { file: blob('mode1-text80-aux.bin'), loadAddress: '0400', bank: 'aux' },
      { file: blob('mode1-text80-main.bin'), loadAddress: '0400', bank: 'main' },
    ],
    // Bank-routing verification: the memaux/memmain dumps at $0400 (first
    // and second match) must show the aux blob in aux and the main blob in
    // main; a mismatch means a loadbin landed in the wrong bank and the
    // capture is re-run (see retry loop).
    verify: [
      { addr: '0400', index: 0, file: blob('mode1-text80-aux.bin'), offset: 0, len: 8 },
      { addr: '0400', index: 1, file: blob('mode1-text80-main.bin'), offset: 0, len: 8 },
    ],
    // 80-column text, PAGE-1 pair: 80COL on, text page 1 read from the
    // main+aux pair at $400-$7FF (Jace displayText80: screen column 2i =
    // aux byte i, column 2i+1 = main byte i). PAGE2 is turned off again
    // before display so the video scans text80Page1 (page-1 pair), not
    // text80Page2. Banks carry different content (aux letters / main
    // digits) so the interleave is verifiable in the PNG and showtext log.
    commands: [
      'reset',
      'C00D:00', // 80COL on
      'C001:00', // 80STORE on
      'C055:00', // PAGE2 on -> $400-$7FF writes land in aux
      'swstate',
      'runvbl', // settle write-routing config before loadbin
      `loadbin ${blob('mode1-text80-aux.bin')} 400`,
      'C054:00', // PAGE2 off -> main
      'swstate',
      'runvbl', // settle after PAGE2 toggle before loadbin
      `loadbin ${blob('mode1-text80-main.bin')} 400`,
      // Bank-routing evidence plus the full-redraw barrier. TEXT ends ON
      // (text capture): off-then-on flips the writer twice, forcing every
      // row to re-render from current memory before the screenshot.
      'memaux 400 407',
      'memmain 400 407',
      'C050:00',
      'C051:00',
      'showtext',
      'runvbl',
      `screenshot ${shot('mode1.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode2',
    mode: 2,
    file: shot('mode2.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [{ file: blob('mode2-lores-page1.bin'), loadAddress: '0400', bank: 'main' }],
    commands: [
      ...BASE,
      'C056:00', // HIRES off (lo-res)
      `loadbin ${blob('mode2-lores-page1.bin')} 400`,
      'runvbl',
      `screenshot ${shot('mode2.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode3',
    mode: 3,
    file: shot('mode3.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [
      { file: blob('mode3-dlores-aux.bin'), loadAddress: '0400', bank: 'aux' },
      { file: blob('mode3-dlores-main.bin'), loadAddress: '0400', bank: 'main' },
    ],
    // Bank-routing verification: the log's memaux/memmain dumps (first and
    // second match at $0400) must show the aux blob in aux and the main blob
    // in main; a mismatch means a loadbin landed in the wrong bank and the
    // capture is re-run.
    verify: [
      { addr: '0400', index: 0, file: blob('mode3-dlores-aux.bin'), offset: 0, len: 16 },
      { addr: '0400', index: 1, file: blob('mode3-dlores-main.bin'), offset: 0, len: 16 },
      // Renderer-view gate: saveauxbin reads getAuxVideoMemory() (bank 0,
      // hardwired under CardRamworks — what the dlores path consumes), while
      // memaux reads getAuxMemory() (currentBank). The capture fails unless
      // the file the renderer would read equals the aux blob, so a bank
      // divergence can never pass the gate silently.
      { kind: 'saveauxbin', dump: join(LOGS, 'mode3-saveaux.bin'), file: blob('mode3-dlores-aux.bin'), offset: 0, len: 16 },
    ],
    commands: [
      ...BASE,
      'C00D:00', // 80COL on
      'C05E:00', // DHIRES on — dlores dispatch needs 80COL && DHIRES && !HIRES
      // (VideoDHGR.configureVideoMode); without this write Jace falls back
      // to plain mode-2 lores (main-only) and the capture is wrong.
      'C056:00', // HIRES off
      'C001:00', // 80STORE on
      'C055:00', // PAGE2 on -> $400-$7FF writes land in aux
      'swstate',
      'runvbl', // settle write-routing config before loadbin
      `loadbin ${blob('mode3-dlores-aux.bin')} 400`,
      'C054:00', // PAGE2 off -> main
      'swstate',
      'runvbl', // settle after PAGE2 toggle before loadbin
      `loadbin ${blob('mode3-dlores-main.bin')} 400`,
      // Bank-routing evidence for the log: aux must hold the aux blob and
      // main the main blob at $400-$7FF (jace-recon checklist, mode 3).
      'memaux 400 43f',
      'memmain 400 43f',
      // Renderer-view evidence: the exact aux bytes the dlores path reads.
      `saveauxbin ${join(LOGS, 'mode3-saveaux.bin')} 400 100`,
      // Full-redraw barrier: flipping the TEXT switch changes currentWriter,
      // and Video.setCurrentWriter sets forceRedrawRowCount = 193, forcing
      // every row to be re-rendered from current memory. Without it, rows
      // whose dirty flag never fired after loadbin keep stale framebuffer
      // content at screenshot time (observed: whole-screen run-to-run
      // variance). TEXT ends OFF, as the lo-res capture requires.
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shot('mode3.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'solidm2-red',
    mode: 2,
    file: shot('solidm2-red.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [{ file: blob('solidm2-red.bin'), loadAddress: '0400', bank: 'main' }],
    commands: [
      ...BASE,
      'C056:00', // HIRES off (lo-res)
      `loadbin ${blob('solidm2-red.bin')} 400`,
      'runvbl',
      `screenshot ${shot('solidm2-red.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'solidm2-green',
    mode: 2,
    file: shot('solidm2-green.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [{ file: blob('solidm2-green.bin'), loadAddress: '0400', bank: 'main' }],
    commands: [
      ...BASE,
      'C056:00', // HIRES off (lo-res)
      `loadbin ${blob('solidm2-green.bin')} 400`,
      'runvbl',
      `screenshot ${shot('solidm2-green.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'solidm3-green',
    mode: 3,
    file: shot('solidm3-green.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [
      { file: blob('solidm3-green.bin'), loadAddress: '0400', bank: 'aux' },
      { file: blob('solidm3-green.bin'), loadAddress: '0400', bank: 'main' },
    ],
    commands: [
      ...BASE,
      'C00D:00',
      'C05E:00',
      'C056:00',
      'C001:00',
      'C055:00',
      'swstate',
      'runvbl',
      `loadbin ${blob('solidm3-green.bin')} 400`,
      'C054:00',
      'swstate',
      'runvbl',
      `loadbin ${blob('solidm3-green.bin')} 400`,
      'memaux 400 43f',
      'memmain 400 43f',
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shot('solidm3-green.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode4',
    mode: 4,
    file: shot('mode4.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [{ file: blob('mode4-hires-page1.bin'), loadAddress: '2000', bank: 'main' }],
    commands: [
      ...BASE,
      'C057:00', // HIRES on
      `loadbin ${blob('mode4-hires-page1.bin')} 2000`,
      'runvbl',
      `screenshot ${shot('mode4.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode5',
    mode: 5,
    file: shot('mode5.png'),
    monitor: 'NTSC (VideoNTSC default renderer)',
    blobs: [
      { file: blob('mode5-dhgr-aux.bin'), loadAddress: '2000', bank: 'aux' },
      { file: blob('mode5-dhgr-main.bin'), loadAddress: '2000', bank: 'main' },
    ],
    verify: [
      { addr: '2000', index: 0, file: blob('mode5-dhgr-aux.bin'), offset: 0, len: 8 },
      { addr: '2000', index: 1, file: blob('mode5-dhgr-main.bin'), offset: 0, len: 8 },
      { addr: '2228', index: 0, file: blob('mode5-dhgr-aux.bin'), offset: 0x228, len: 8 },
      { addr: '2228', index: 1, file: blob('mode5-dhgr-main.bin'), offset: 0x228, len: 8 },
    ],
    commands: [
      ...BASE,
      ...DHGR_SETUP,
      ...DHGR_FILL('mode5-dhgr-aux.bin', 'mode5-dhgr-main.bin'),
      // Bank-routing evidence: row 0 and the bank-split band in both banks.
      'memaux 2000 2007',
      'memmain 2000 2007',
      'memaux 2228 222f',
      'memmain 2228 222f',
      // Full-redraw barrier (see mode3 comment): writer flip forces all 193
      // rows to re-render before the screenshot; TEXT ends OFF (DHGR).
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shot('mode5.png')} --vbl`,
      'swstate',
    ],
  },
  {
    id: 'mode6-ntsc',
    mode: 6,
    file: shot('mode6-ntsc.png'),
    monitor: 'NTSC (VideoNTSC default renderer, rgbMode=COLOR)',
    blobs: [
      { file: blob('mode6-dhgr-mixed-aux.bin'), loadAddress: '2000', bank: 'aux' },
      { file: blob('mode6-dhgr-mixed-main.bin'), loadAddress: '2000', bank: 'main' },
    ],
    verify: [
      { addr: '20a8', index: 0, file: blob('mode6-dhgr-mixed-aux.bin'), offset: 0xa8, len: 8 },
      { addr: '20a8', index: 1, file: blob('mode6-dhgr-mixed-main.bin'), offset: 0xa8, len: 8 },
    ],
    commands: [
      ...BASE,
      ...DHGR_SETUP,
      ...DHGR_FILL('mode6-dhgr-mixed-aux.bin', 'mode6-dhgr-mixed-main.bin'),
      // Bank-routing evidence (bank-split band, rows 72-95) plus the
      // full-redraw barrier; TEXT ends OFF (DHGR).
      'memaux 20a8 20af',
      'memmain 20a8 20af',
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shot('mode6-ntsc.png')} --vbl`,
      'swstate',
    ],
  },
  {
    // Jace's NTSC renderer in rgbMode=MIX: per-byte hi bit decides color vs
    // black-and-white (the "Video 7" RGB-monitor behavior inside VideoNTSC).
    // The 80COL-off/DHIRES-toggle dance below is what lands Jace in MIX:
    //   reset -> f1=T f2=T
    //   C05F poke: f2=f1; f1=80COL(off)=F      (Jace listens on $C05E/$C05F)
    //   C00D: 80COL on (not observed by the listener)
    //   C05E poke: rgbStateChange (COLOR)
    //   C05F poke: f2=F; f1=80COL(on)=T -> MIX
    //   C05E poke: DHIRES on, stays MIX
    id: 'mode6-mix',
    mode: 6,
    file: shot('mode6-mix.png'),
    monitor: 'NTSC (VideoNTSC, rgbMode=MIX via 80COL/DHIRES toggle dance)',
    blobs: [
      { file: blob('mode6-dhgr-mixed-aux.bin'), loadAddress: '2000', bank: 'aux' },
      { file: blob('mode6-dhgr-mixed-main.bin'), loadAddress: '2000', bank: 'main' },
    ],
    verify: [
      { addr: '20a8', index: 0, file: blob('mode6-dhgr-mixed-aux.bin'), offset: 0xa8, len: 8 },
      { addr: '20a8', index: 1, file: blob('mode6-dhgr-mixed-main.bin'), offset: 0xa8, len: 8 },
    ],
    commands: [
      'reset',
      'C050:00', 'C052:00', 'C054:00',
      'C00C:00', // 80COL off
      'C05F:00', // DHIRES off (RGB listener: f2=f1, f1=80COL=F)
      'C00D:00', // 80COL on
      'C05E:00', // DHIRES on (listener: rgbStateChange -> COLOR)
      'C05F:00', // DHIRES off (listener: f2=F, f1=80COL=T -> MIX)
      'C05E:00', // DHIRES on (stays MIX)
      'C057:00', // HIRES on
      'C001:00', // 80STORE on
      'C055:00', // PAGE2 on -> $2000-$3FFF writes land in aux
      'swstate',
      'runvbl', // settle write-routing config before loadbin
      `loadbin ${blob('mode6-dhgr-mixed-aux.bin')} 2000`,
      'C054:00', // PAGE2 off -> main
      'swstate',
      'runvbl', // settle after PAGE2 toggle before loadbin
      `loadbin ${blob('mode6-dhgr-mixed-main.bin')} 2000`,
      // Bank-routing evidence (bank-split band, rows 72-95) plus the
      // full-redraw barrier; TEXT ends OFF (MIX still set by the dance).
      'memaux 20a8 20af',
      'memmain 20a8 20af',
      'C051:00',
      'C050:00',
      'runvbl',
      `screenshot ${shot('mode6-mix.png')} --vbl`,
      'swstate',
    ],
  },
  // NOTE: the former `mode6-rgb` capture (legacy VideoDHGR flat-RGB
  // renderer via -computer.video DHGR) is RETIRED — see docs/REFSHOTS.md.
  // Jace's legacy renderer is a non-authentic fallback path the tfxt engine
  // deliberately does not port (JACE_NOTES §c), so its screenshot is not a
  // valid ground truth. DHGR-mixed coverage lives in mode6-ntsc (rgbMode
  // COLOR) and mode6-mix (rgbMode MIX) under the authentic NTSC renderer.
];

// Extra captures (engine-memory adjudication shots): tools/capture/extra.json
// clones a base capture's command sequence with substituted blob files, so a
// jace render of the exact memory our engine wrote can be diffed against the
// engine's own render of it.
{
  const extraPath = join(here, 'extra.json');
  if (existsSync(extraPath)) {
    const extra = JSON.parse(readFileSync(extraPath, 'utf8'));
    for (const e of extra) {
      const base = captures.find((c) => c.id === e.base);
      if (!base) throw new Error(`extra.json: unknown base capture ${e.base}`);
      // Blob-path rewrite shared by the command log and the verify spec: the
      // extra's blobs replace the base's wherever a blob path appears.
      const swapBlobs = (text) => {
        let out = text;
        base.blobs.forEach((bb, i) => {
          const next = e.blobs[i]?.file;
          if (next) out = out.split(bb.file).join(next);
        });
        return out;
      };
      const swap = (line) => swapBlobs(line.split(base.file).join(shot(e.file)));
      captures.push({
        ...base,
        id: e.id,
        file: shot(e.file),
        // inherit the base's blob metadata (bank, loadAddress) so the
        // manifest's memoryWrites stay consistent with the base routing;
        // the extra's fields override where present.
        blobs: base.blobs.map((bb, i) => ({ ...bb, ...e.blobs[i] })),
        // Inherit the base's dump verification with blob paths remapped.
        // The eng* shots are ground truth for the exact-pixel compare
        // harness, so they must be dump-gated like the base captures;
        // `verify: undefined` here once let the write-routing race slip a
        // corrupted capture through (docs/DHGR_RENDER_AUDIT.md §3,
        // engm5magenta).
        verify: (base.verify ?? []).map((v) => ({ ...v, file: swapBlobs(v.file) })),
        // Inherit the base's gates, repro gate included: a dump-matching
        // single run proves the memory state but not framebuffer stability
        // across runs, and these PNGs are compared pixel-for-pixel.
        commands: base.commands.map(swap),
      });
    }
  }
}

const only = process.argv.slice(2);
const selected = only.length ? captures.filter((c) => only.includes(c.id)) : captures;
if (!selected.length) {
  console.error(`no captures matched: ${only.join(', ')}`);
  process.exit(2);
}

// Preflight: Jace terminal mode has NO cross-process attach path — the log
// line "Connected to existing emulator instance" is an in-JVM startup-order
// artifact (JaceLauncher creates the Emulator singleton via getInstance()
// before HeadlessTerminal.initializeEmulator() runs, which then sees
// Emulator.instance != null). A fresh `mvn exec:java` JVM therefore always
// serves from the repo's target/classes in-process. Stray processes cannot
// serve our captures, but leftovers from earlier automation runs are still
// listed and killed here so the ps snapshot in the manifest is clean.
// GUI-looking Jace processes (no exec:java/--terminal/--mcp in argv) are
// listed but NEVER killed.
const psOut = sh('ps', ['-eo', 'pid=,args=']);
const jaceLines = psOut
  .split('\n')
  .filter((l) => /JaceLauncher|exec:java/.test(l) && !/grep|ps -eo/.test(l));
const isAutomation = (l) => /exec:java|--terminal|--mcp/.test(l);
const straysKilled = jaceLines.filter(isAutomation).map((l) => l.trim());
for (const line of straysKilled) {
  console.log(`killing stray Jace automation process: ${line}`);
  spawnSync('kill', ['-9', line.split(/\s+/)[0]]);
}
const straysLeftAlone = jaceLines.filter((l) => !isAutomation(l)).map((l) => l.trim());
const jaceHead = sh('git', ['-C', JACE, 'rev-parse', 'HEAD']);
const jaceStatus = sh('git', ['-C', JACE, 'status', '--short']);
// memaux/memmain dump parsing for bank-routing verification. Dumps print
// lines like "JACE>2228: 01 01 01 ... | ascii" (hex bytes UPPERCASE, and a
// spec address with letters prints uppercased too, so match case-insensitively);
// dumped twice (memaux then memmain), so matches are returned in order.
const dumpMatches = (out, addr) => {
  const re = new RegExp(`JACE>${addr}: ((?:[0-9a-fA-F]{2} )+)`, 'gi');
  const got = [];
  let m;
  while ((m = re.exec(out))) got.push(m[1].trim().split(' ').map((h) => parseInt(h, 16)));
  return got;
};
const expectBytes = (file, offset, len) =>
  Array.from(readFileSync(file).subarray(offset, offset + len));
const results = [];
for (const cap of selected) {
  for (const b of cap.blobs) {
    if (!existsSync(b.file)) {
      console.error(`missing blob ${b.file} — run: node tools/gen/gen.mjs`);
      process.exit(2);
    }
  }
  const args = ['--terminal', ...(cap.jaceArgs ?? [])].join(' ');
  const logFile = join(LOGS, `${cap.id}.log`);
  console.log(`\n=== ${cap.id} -> ${cap.file} ===`);
  console.log(`    mvn exec:java args: "${args}"`);
  // Retry loop: Jace's video-range write-routing config can lag the
  // softswitch latch, so a loadbin occasionally lands in the wrong bank
  // (observed: both blobs landing in aux, main left holding boot garbage).
  // Captures with a `verify` spec only accept runs whose memaux/memmain
  // dumps prove the intended memory state; otherwise the whole capture is
  // re-run (up to 3 attempts).
  let out = '';
  let exitCode = -1;
  let attempts = 0;
  let verified = true;
  const tmpShot = `${cap.file}.attempt`;
  for (let attempt = 1; attempt <= 5; attempt++) {
    attempts = attempt;
    // Screenshots land on a temp path first; only a run that passes both
    // gates is promoted to the ground-truth file, so a failed attempt can
    // never clobber the previously shipped PNG.
    const cmds = cap.commands.map((c) => c.split(cap.file).join(tmpShot)).join('\n') + '\n';
    const runOnce = () =>
      spawnSync(
        'timeout',
        [
          '180', 'mvn', '-q', 'exec:java',
          '-Dexec.mainClass=jace.JaceLauncher',
          `-Dexec.args=${args}`,
        ],
        { cwd: JACE, input: cmds, encoding: 'utf8', timeout: 200000 },
      );
    const checkBad = (log) =>
      (cap.verify ?? []).filter((v) => {
        const want = expectBytes(v.file, v.offset, v.len);
        if (v.kind === 'saveauxbin') {
          if (!existsSync(v.dump)) return true;
          const got = Array.from(readFileSync(v.dump).subarray(v.offset, v.offset + v.len));
          return !want.every((byte, i) => got[i] === byte);
        }
        const got = dumpMatches(log, v.addr)[v.index ?? 0];
        if (!got) return true;
        return !want.every((byte, i) => got[i] === byte);
      });
    let res = runOnce();
    out = (res.stdout ?? '') + (res.stderr ?? '');
    exitCode = res.status ?? -1;
    let bad = checkBad(out);
    if (exitCode === 0 && bad.length === 0) {
      // Reproducibility gate: re-run the identical sequence and require a
      // byte-identical PNG. jace's framebuffer/routing flakes are
      // intermittent (observed: 652-px single-band variance on mode3 between
      // otherwise verified runs), so one good run is not yet ground truth.
      if (cap.noRepro) {
        // Adjudication shots (extra.json): a single verified run is enough;
        // luma statistics do not need pixel-identical reproducibility.
        if (existsSync(tmpShot)) {
          verified = true;
          renameSync(tmpShot, cap.file);
          break;
        }
      } else {
      const shot1 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
      res = runOnce();
      out = (res.stdout ?? '') + (res.stderr ?? '');
      exitCode = res.status ?? -1;
      bad = checkBad(out);
      const shot2 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
      const same = !!shot1 && !!shot2 && shot1.equals(shot2);
      if (exitCode === 0 && bad.length === 0 && same) {
        verified = true;
        renameSync(tmpShot, cap.file);
        break;
      }
      verified = false;
      console.log(
        `    repro/verify gate failed (attempt ${attempt}, exit=${exitCode}, bad=${bad.length}, png=${same ? 'same' : 'DIFFERS'}) — retrying`,
      );
      continue;
      }
    }
    verified = false;
    console.log(`    memory-state verify failed (attempt ${attempt}, exit=${exitCode}, bad=${bad.length}) — retrying`);
  }
  if (!verified && existsSync(tmpShot)) unlinkSync(tmpShot);
  if ((cap.verify ?? []).length && !verified) exitCode = -1;
  writeFileSync(logFile, out);
  const saved = /Screenshot saved to/.test(out);
  const checks = {
    launcherStarted: out.includes('*** Starting Jace in terminal mode... ***'),
    toolkitInitialized: out.includes('JavaFX toolkit initialized'),
    resetPerformed: out.includes('reset performed'),
    screenshotSaved: saved,
    // Expected true on every fresh run; see preflight comment — in-JVM
    // artifact, not an external connection.
    connectedLinePresent: out.includes('Connected to existing emulator instance'),
    memoryStateVerified: verified,
    verifyAttempts: attempts,
  };
  const freshBoot =
    checks.launcherStarted && checks.toolkitInitialized && checks.resetPerformed && saved;
  if (!freshBoot) console.log(`    FRESH-BOOT CHECK FAILED: ${JSON.stringify(checks)}`);
  console.log(`    exit=${exitCode} screenshot=${saved ? 'yes' : 'NO'} freshBoot=${freshBoot ? 'yes' : 'NO'} log=${logFile}`);
  if (!saved) console.log(out.split('\n').filter((l) => /Error|error|Exception|Could not/.test(l)).slice(0, 10).join('\n'));
  results.push({ cap, exitCode, saved, freshBoot, checks, logFile, args });
}

// manifest.json — one entry per shot, enough to reproduce it and reconstruct
// the exact memory state it was rendered from.
const manifest = {
  generatedBy: 'tools/capture/run.mjs',
  jaceRepo: JACE,
  jaceBuild: {
    repo: JACE,
    head: jaceHead,
    statusShort: jaceStatus,
    clean: jaceStatus === '',
    servedBy:
      'fresh JVM per capture: mvn exec:java loads jace target/classes in-process; Jace terminal mode has no IPC/attach path (the log line "Connected to existing emulator instance" is an in-JVM startup-order artifact — JaceLauncher creates the Emulator singleton before HeadlessTerminal.initializeEmulator runs). See docs/REFSHOTS.md.',
    strayJaceProcesses: { killed: straysKilled, leftAlone: straysLeftAlone },
  },
  notes: [
    'All shots: Apple //e, NTSC, 560x384 PNG (560x192 logical pixels, 2x vertical).',
    'Pokes use Jace wozmon syntax <addr>:<value>. With 80STORE on, Jace routes writes to $400-$7FF (and $2000-$3FFF when HIRES on) via PAGE2 (on=aux, off=main), ignoring RAMWRT for those ranges; see docs/REFSHOTS.md.',
    'Mode 7 does not exist in Jace (no Video7 implementation); skipped.',
    'Every capture log must show a fresh boot served by its own JVM: freshBootChecks.launcherStarted/toolkitInitialized/resetPerformed/screenshotSaved all true, else the capture fails. connectedLinePresent is expected and harmless (in-JVM artifact).',
  ],
  captures: results.map(({ cap, exitCode, saved, freshBoot, checks, logFile, args }) => ({
    id: cap.id,
    mode: cap.mode,
    file: cap.file,
    monitor: cap.monitor,
    jaceArgs: cap.jaceArgs ?? [],
    loadAddress: cap.blobs.map((b) => b.loadAddress),
    memoryWrites: cap.blobs.map((b) => ({
      blobFile: b.file,
      loadAddress: b.loadAddress,
      bank: b.bank,
      sizeBytes: 0, // filled below
    })),
    softSwitchSequence: cap.commands
      .filter((c) => SW[c])
      .map((c) => ({ command: c, ...SW[c] })),
    jaceCommandLog: cap.commands,
    jaceInvocation: `cd ${JACE} && timeout 180 mvn -q exec:java -Dexec.mainClass=jace.JaceLauncher -Dexec.args="${args}"`,
    exitCode,
    screenshotSaved: saved,
    freshBoot,
    freshBootChecks: checks,
    log: logFile,
  })),
};

// attach blob sizes
for (const entry of manifest.captures) {
  const cap = selected.find((c) => c.id === entry.id);
  entry.memoryWrites.forEach((w, i) => {
    w.sizeBytes = cap.blobs[i].file && existsSync(cap.blobs[i].file)
      ? statSync(cap.blobs[i].file).size
      : 0;
  });
}

const manifestPath = join(OUT, 'manifest.json');
if (only.length) {
  // merge into existing manifest when running a subset
  if (existsSync(manifestPath)) {
    const prev = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const byId = new Map(prev.captures.map((c) => [c.id, c]));
    for (const c of manifest.captures) byId.set(c.id, c);
    manifest.captures = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}
manifest.captures.sort((a, b) => a.id.localeCompare(b.id));
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`\nmanifest written: ${manifestPath}`);

const failed = results.filter((r) => r.exitCode !== 0 || !r.saved || !r.freshBoot);
if (failed.length) {
  console.error(`FAILED captures: ${failed.map((f) => f.cap.id).join(', ')}`);
  process.exit(1);
}
console.log('all captures OK');