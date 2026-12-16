#!/usr/bin/env node
// DHGR renderer audit harness.
//
// Renders DHGR memory images through the tfxt engine (src/core, loaded via
// node's native TS type-stripping) AND through Jace headless (mvn terminal
// mode, the same pipeline tools/capture/run.mjs uses), then diffs the two
// framebuffers pixel-for-pixel.
//
// Run (from the repo root, node >= 22.6):
//   node --experimental-strip-types tools/dhgr-audit/run.mjs            # all
//   node --experimental-strip-types tools/dhgr-audit/run.mjs --only solid,probe
//   node --experimental-strip-types tools/dhgr-audit/run.mjs --skip-jace # engine-only (conv-*)
//   node --experimental-strip-types tools/dhgr-audit/run.mjs --no-repro  # skip 2nd-run gate
//
// Outputs (tools/dhgr-audit/out/):
//   blobs/<id>-{aux,main}.bin   memory images fed to both renderers
//   engine-<id>.png             engine render (560x384)
//   jace-<id>.png               jace screenshot (560x384), verified + reproducible
//   diff-<id>.png               reference on top / engine+diff-highlight bottom
//   logs/<id>.log               jace command log
//   results.json                machine-readable results

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { buildPatterns, CONV_PATTERNS, PAGE_SIZE } from './patterns.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const JACE = process.env.JACE_DIR ?? '/Users/brobert/Documents/code/personal/jace';
const OUT = join(here, 'out');
const BLOBS = join(OUT, 'blobs');
const LOGS = join(OUT, 'logs');
for (const d of [OUT, BLOBS, LOGS]) mkdirSync(d, { recursive: true });

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const skipJace = args.includes('--skip-jace');
const noRepro = args.includes('--no-repro');

// ---- engine load (native TS type stripping; see run command above) ----------
const engine = await import(pathToFileURL(join(repoRoot, 'src/core/index.ts')).href);
const { AppleIIMemory, renderFrame, defaultSwitches, usingRealGlyphs, usingRealPalettes } = engine;

const W = 560;
const H = 384;

// ---- engine render -----------------------------------------------------------

function memFromPages(auxPage, mainPage) {
  const aux = new Uint8Array(0x10000);
  const main = new Uint8Array(0x10000);
  aux.set(auxPage, 0x2000);
  main.set(mainPage, 0x2000);
  const switches = {
    ...defaultSwitches(),
    textOn: false,
    mixed: false,
    page2: false,
    hires: true,
    dhires: true,
    col80: true,
  };
  return new AppleIIMemory(main, aux, switches);
}

function renderPattern(p) {
  const fb = renderFrame(memFromPages(p.aux, p.main), { mode: p.mode, monitor: p.monitor });
  return fb;
}

function writePng(path, w, h, rgba) {
  const png = new PNG({ width: w, height: h });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  writeFileSync(path, PNG.sync.write(png));
}

// ---- jace capture -------------------------------------------------------------

const sh = (cmd, cmdArgs) => {
  const r = spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: 30000 });
  return (r.stdout ?? '').trim();
};

function jaceCommands(kind, auxBin, mainBin, shotPath) {
  // Fill section. A memaux dump after loadbin 1 acts as a read-sync point:
  // diag-routing.mjs observed the bare toggle->load sequence racing ~30% of
  // runs (second loadbin's writes routed to the wrong bank — the documented
  // write-routing race, docs/REFSHOTS.md), while sequences with a post-load
  // dump or extra settle passed on the first attempt. Verification gates the
  // post-load-2 state regardless; the retry loop absorbs residual races.
  const fill = [
    'runvbl',
    `loadbin ${auxBin} 2000`,
    'memaux 2000 203f', // read-sync + evidence after load 1
    'C054:00', // PAGE2 off -> $2000-$3FFF writes land in main
    'swstate',
    'runvbl',
    `loadbin ${mainBin} 2000`,
    'memaux 2000 203f',
    'memmain 2000 203f',
    // Full-redraw barrier: TEXT on-then-off flips the writer, forcing every
    // row to re-render from current memory before the screenshot
    // (docs/REFSHOTS.md). TEXT ends OFF (DHGR).
    'C051:00',
    'C050:00',
    'runvbl',
    `screenshot ${shotPath} --vbl`,
    'swstate',
  ];
  if (kind === 'mix') {
    // Jace rgbMode=MIX toggle dance (tools/capture/run.mjs mode6-mix):
    // the RGB-state listener watches $C05E/$C05F; this sequence lands MIX.
    return [
      'reset',
      'C050:00', 'C052:00', 'C054:00',
      'C00C:00', // 80COL off
      'C05F:00', // DHIRES off (listener: f2=f1, f1=80COL=F)
      'C00D:00', // 80COL on
      'C05E:00', // DHIRES on (listener: rgbStateChange -> COLOR)
      'C05F:00', // DHIRES off (listener: f2=F, f1=80COL=T -> MIX)
      'C05E:00', // DHIRES on (stays MIX)
      'C057:00', // HIRES on
      'C001:00', // 80STORE on
      'C055:00', // PAGE2 on -> aux
      'swstate',
      ...fill,
    ];
  }
  return [
    'reset',
    'C050:00', 'C052:00', 'C054:00',
    'C057:00', // HIRES on
    'C05E:00', // DHIRES on
    'C00D:00', // 80COL on
    'C001:00', // 80STORE on
    'C055:00', // PAGE2 on -> $2000-$3FFF writes land in aux
    'swstate',
    ...fill,
  ];
}

// Memory dump output: each dump command's first line carries a "JACE>" prefix,
// continuation lines (16 bytes each) do not. Group consecutive dump lines into
// one block per command.
const DUMP_LINE_RE = /^(JACE>)?([0-9A-Fa-f]{4}): ((?:[0-9A-Fa-f]{2} )+)\s*\|/gm;
function dumpBlocks(out) {
  const blocks = [];
  let cur = null;
  let m;
  DUMP_LINE_RE.lastIndex = 0;
  while ((m = DUMP_LINE_RE.exec(out))) {
    const bytes = m[3].trim().split(' ').map((h) => parseInt(h, 16));
    if (m[1]) {
      cur = { addr: parseInt(m[2], 16), bytes: [] };
      blocks.push(cur);
    }
    if (cur) cur.bytes.push(...bytes);
  }
  return blocks;
}

// The capture script emits three dump commands: memaux after load 1 (sync,
// unchecked), then memaux + memmain after load 2 (the gates). Blocks arrive in
// command order.
function verifyDumps(log, auxBin, mainBin) {
  const blocks = dumpBlocks(log);
  if (blocks.length < 3) return [`expected >=3 dump blocks, got ${blocks.length}`];
  const wantAux = Array.from(readFileSync(auxBin).subarray(0, 64));
  const wantMain = Array.from(readFileSync(mainBin).subarray(0, 64));
  const bad = [];
  const checks = [
    { block: blocks[1], want: wantAux, label: 'post-load-2 memaux' },
    { block: blocks[2], want: wantMain, label: 'post-load-2 memmain' },
  ];
  for (const c of checks) {
    if (c.block.bytes.length < 64) {
      bad.push(`${c.label}: only ${c.block.bytes.length} bytes dumped`);
      continue;
    }
    if (!c.want.every((b, i) => c.block.bytes[i] === b)) bad.push(`${c.label}: mismatch`);
  }
  return bad;
}

function captureJace(p) {
  const auxBin = join(BLOBS, `${p.id}-aux.bin`);
  const mainBin = join(BLOBS, `${p.id}-main.bin`);
  writeFileSync(auxBin, Buffer.from(p.aux));
  writeFileSync(mainBin, Buffer.from(p.main));
  const shot = join(OUT, `jace-${p.id}.png`);
  const tmpShot = `${shot}.attempt`;
  if (existsSync(shot)) unlinkSync(shot);

  const runOnce = () => {
    const cmds = jaceCommands(p.jace, auxBin, mainBin, tmpShot).join('\n') + '\n';
    return spawnSync(
      'timeout',
      ['180', 'mvn', '-q', 'exec:java', '-Dexec.mainClass=jace.JaceLauncher', '-Dexec.args=--terminal'],
      { cwd: JACE, input: cmds, encoding: 'utf8', timeout: 200000 },
    );
  };

  let out = '';
  let exitCode = -1;
  let verified = false;
  let attempts = 0;
  for (let attempt = 1; attempt <= 4; attempt++) {
    attempts = attempt;
    const res = runOnce();
    out = (res.stdout ?? '') + (res.stderr ?? '');
    exitCode = res.status ?? -1;
    const bad = exitCode === 0 ? verifyDumps(out, auxBin, mainBin) : ['exit ' + exitCode];
    if (bad.length) {
      console.log(`    verify failed (attempt ${attempt}: ${bad.join('; ')}) — retrying`);
      continue;
    }
    if (noRepro) {
      verified = true;
      break;
    }
    // Reproducibility gate: second identical run must produce a byte-identical
    // PNG (jace flakes are intermittent — docs/REFSHOTS.md).
    const shot1 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
    const res2 = runOnce();
    out = (res2.stdout ?? '') + (res2.stderr ?? '');
    exitCode = res2.status ?? -1;
    const bad2 = exitCode === 0 ? verifyDumps(out, auxBin, mainBin) : ['exit ' + exitCode];
    const shot2 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
    const same = !!shot1 && !!shot2 && shot1.equals(shot2);
    if (!bad2.length && same) {
      verified = true;
      break;
    }
    console.log(`    repro gate failed (attempt ${attempt}, exit=${exitCode}, bad=${bad2.length}, png=${same ? 'same' : 'DIFFERS'}) — retrying`);
  }
  writeFileSync(join(LOGS, `${p.id}.log`), out);
  if (!verified) {
    if (existsSync(tmpShot)) unlinkSync(tmpShot);
    return { verified: false, attempts, exitCode };
  }
  renameSync(tmpShot, shot);
  return { verified: true, attempts, exitCode, png: shot };
}

// ---- compare -------------------------------------------------------------------

function readPngRgb(path) {
  const png = PNG.sync.read(readFileSync(path));
  if (png.width !== W || png.height !== H) throw new Error(`${path}: ${png.width}x${png.height}, expected ${W}x${H}`);
  return png;
}

function compareFb(engineFb, refPng) {
  const eng = engineFb.data;
  const ref = refPng.data;
  let diff = 0;
  let alphaAnomaly = 0;
  let minX = W, maxX = -1, minY = H, maxY = -1;
  const first = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) << 2;
      if (eng[i + 3] !== 255) alphaAnomaly++;
      const same = eng[i] === ref[i] && eng[i + 1] === ref[i + 1] && eng[i + 2] === ref[i + 2];
      if (!same) {
        diff++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (first.length < 40) {
          first.push({
            x, y,
            ref: [ref[i], ref[i + 1], ref[i + 2]],
            got: [eng[i], eng[i + 1], eng[i + 2]],
          });
        }
      }
    }
  }
  return { total: W * H, diff, pct: (100 * diff) / (W * H), alphaAnomaly, bbox: maxX < 0 ? null : { minX, maxX, minY, maxY }, first };
}

function writeDiffPng(path, refPng, engineFb) {
  const out = new PNG({ width: W, height: H * 2 });
  const ref = refPng.data;
  const eng = engineFb.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) << 2;
      const o = (y * W + x) << 2;
      // top: reference
      out.data[o] = ref[i]; out.data[o + 1] = ref[i + 1]; out.data[o + 2] = ref[i + 2]; out.data[o + 3] = 255;
      // bottom: engine, differing px magenta
      const same = eng[i] === ref[i] && eng[i + 1] === ref[i + 1] && eng[i + 2] === ref[i + 2];
      const b = ((H + y) * W + x) << 2;
      if (same) {
        out.data[b] = eng[i]; out.data[b + 1] = eng[i + 1]; out.data[b + 2] = eng[i + 2]; out.data[b + 3] = 255;
      } else {
        out.data[b] = 255; out.data[b + 1] = 0; out.data[b + 2] = 255; out.data[b + 3] = 255;
      }
    }
  }
  writeFileSync(path, PNG.sync.write(out));
}

// Probe mapping: which probe (if any) explains a differing pixel?
function mapProbeDiffs(probes, cmp) {
  if (!probes || !cmp.bbox) return null;
  const near = [];
  const unmatched = [];
  for (const px of cmp.first) {
    const ny = px.y >> 1;
    let hit = null;
    for (const p of probes) {
      if (p.row !== ny) continue;
      const g = p.byteOff >> 2;
      const within = p.byteOff & 3;
      const x0 = g * 28 + within * 7;
      if (px.x >= x0 - 4 && px.x <= x0 + 10) { hit = p; break; }
    }
    if (hit) near.push({ ...px, probe: hit });
    else unmatched.push(px);
  }
  return { near, unmatched };
}

// ---- round-trip evidence (scoring workstream; read-only) ----------------------

function roundTripEvidence() {
  try {
    const rt = JSON.parse(readFileSync(join(repoRoot, 'tools/test-patterns/round-trip-report.json'), 'utf8'));
    const pick = (m) => {
      const e = rt.byMode?.[String(m)];
      return e ? { combos: e.combos, passed: e.passed } : null;
    };
    const m56 = [];
    for (const r of rt.results ?? []) {
      for (const m of ['5', '6']) {
        const mm = r.modes?.[m];
        if (mm) m56.push({ pattern: r.pattern, mode: Number(m), pass: mm.pass, deMean: mm.oklab?.mean, badPct: mm.oklab?.badPct, idempotenceDiff: mm.idempotence?.diff, idempotenceTotal: mm.idempotence?.total });
      }
    }
    return { summary: { m5: pick(5), m6: pick(6), overall: rt.summary }, perPattern: m56 };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// ---- main ------------------------------------------------------------------------

// Preflight: list stray jace automation processes (informational).
const psOut = sh('ps', ['-eo', 'pid=,args=']);
const strays = psOut.split('\n').filter((l) => /JaceLauncher|exec:java/.test(l) && !/grep|ps -eo/.test(l));
if (strays.length) console.log(`note: ${strays.length} stray jace automation process(es) present:\n${strays.join('\n')}`);

const patterns = buildPatterns().filter((p) => !only || only.includes(p.id));
const results = [];

// conv-* : engine-only adjudication of existing refshots.
for (const c of CONV_PATTERNS) {
  if (only && !only.includes(c.id)) continue;
  const auxBlob = join(repoRoot, 'tools/capture/blobs', c.auxBlob);
  const mainBlob = join(repoRoot, 'tools/capture/blobs', c.mainBlob);
  if (!existsSync(auxBlob) || !existsSync(mainBlob)) {
    console.log(`skip ${c.id}: blob missing`);
    continue;
  }
  const fb = renderPattern({
    mode: 5,
    monitor: 'ntsc',
    aux: new Uint8Array(readFileSync(auxBlob).subarray(0, PAGE_SIZE)),
    main: new Uint8Array(readFileSync(mainBlob).subarray(0, PAGE_SIZE)),
  });
  writePng(join(OUT, `engine-${c.id}.png`), fb.width, fb.height, fb.data);
  const refPath = join(repoRoot, 'tools/refshots', c.ref);
  const refPng = readPngRgb(refPath);
  const cmp = compareFb(fb, refPng);
  writeDiffPng(join(OUT, `diff-${c.id}.png`), refPng, fb);
  results.push({
    id: c.id,
    kind: 'conv (engine render vs existing jace refshot)',
    ref: refPath,
    result: cmp.diff === 0 ? 'IDENTICAL' : 'DIFFERS',
    cmp,
  });
  console.log(`${c.id}: ${cmp.diff === 0 ? 'IDENTICAL' : `DIFFERS ${cmp.diff}/${cmp.total} (${cmp.pct.toFixed(3)}%)`}`);
}

for (const p of patterns) {
  console.log(`\n=== ${p.id} (${p.desc}) ===`);
  const fb = renderPattern(p);
  writePng(join(OUT, `engine-${p.id}.png`), fb.width, fb.height, fb.data);
  // Persist the memory images for repro even when jace is skipped.
  writeFileSync(join(BLOBS, `${p.id}-aux.bin`), Buffer.from(p.aux));
  writeFileSync(join(BLOBS, `${p.id}-main.bin`), Buffer.from(p.main));

  if (skipJace) {
    results.push({ id: p.id, kind: 'engine-only (jace skipped)', result: 'NOT RUN' });
    continue;
  }
  const cap = captureJace(p);
  if (!cap.verified) {
    results.push({ id: p.id, kind: `jace ${p.jace}`, result: 'CAPTURE FAILED', attempts: cap.attempts, exitCode: cap.exitCode });
    console.log(`  capture FAILED after ${cap.attempts} attempts`);
    continue;
  }
  const refPng = readPngRgb(cap.png);
  const cmp = compareFb(fb, refPng);
  writeDiffPng(join(OUT, `diff-${p.id}.png`), refPng, fb);
  const entry = {
    id: p.id,
    kind: `jace ${p.jace}`,
    desc: p.desc,
    result: cmp.diff === 0 ? 'IDENTICAL' : 'DIFFERS',
    attempts: cap.attempts,
    cmp,
  };
  if (p.probes) entry.probeMapping = mapProbeDiffs(p.probes, cmp);
  results.push(entry);
  console.log(`  ${cmp.diff === 0 ? 'IDENTICAL' : `DIFFERS ${cmp.diff}/${cmp.total} (${cmp.pct.toFixed(3)}%)`}, bbox=${JSON.stringify(cmp.bbox)}`);
  if (entry.probeMapping) {
    console.log(`  probe-mapped diffs: near=${entry.probeMapping.near.length}, unmatched=${entry.probeMapping.unmatched.length} (of first ${cmp.first.length})`);
  }
}

const out = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  engine: {
    realGlyphs: usingRealGlyphs(),
    realPalettes: usingRealPalettes(),
  },
  jaceHead: sh('git', ['-C', JACE, 'rev-parse', 'HEAD']),
  jaceDirty: sh('git', ['-C', JACE, 'status', '--short']) !== '',
  roundTripEvidence: roundTripEvidence(),
  results,
};
writeFileSync(join(OUT, 'results.json'), JSON.stringify(out, null, 2));
console.log(`\nwrote ${join(OUT, 'results.json')}`);