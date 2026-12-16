#!/usr/bin/env node
import { register } from 'tsx/esm/api';
register();
// HGR (mode 4) renderer audit: tfxt engine vs Jace headless, pixel-for-pixel.
//
// Renders HGR memory images (main bank only) through src/core renderFrame AND
// through Jace (mvn --terminal, HIRES on / DHIRES off), then diffs.
//
//   node tools/hgr-audit/jace-audit.mjs            # all patterns
//   node tools/hgr-audit/jace-audit.mjs --only solid,probe
//   node tools/hgr-audit/jace-audit.mjs --skip-jace
//
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';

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

const { AppleIIMemory, defaultSwitches, renderFrame } = await import(
  pathToFileURL(join(repoRoot, 'src/core/index.ts')).href
);
const { rowAddressFor } = await import(pathToFileURL(join(repoRoot, 'src/core/colors.ts')).href);
const { convertImage, memoryFromImage } = await import(
  pathToFileURL(join(repoRoot, 'src/core/convert.ts')).href
);

const W = 560, H = 384;
const PAGE_SIZE = 0x2000;

function hiresOffset(y) { const t = (((y >> 3) & 7) << 7) + 40 * (y >> 3); return t + ((y & 7) << 10); }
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

// ---- HGR patterns (main bank only) -----------------------------------------

function solidPattern() {
  const main = new Uint8Array(PAGE_SIZE);
  const values = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x55, 0x7e, 0x7f, 0x80, 0xaa, 0xd5, 0xca, 0xff];
  for (let y = 0; y < 192; y++) {
    const v = values[Math.floor(y / 12) % values.length];
    const off = hiresOffset(y);
    for (let i = 0; i < 40; i++) main[off + i] = v;
  }
  return { id: 'solid', desc: '16 solid-byte bands (single-bit, 0x55/aa/d5/ca, 0x7f/80/ff)', mode: 4, monitor: 'ntsc', main };
}

// Single-set-bit probes at EVERY bit position, concentrated on the last pixels
// of each byte and on even-vs-odd bytes, to catch the byte-boundary defect.
function probePattern() {
  const main = new Uint8Array(PAGE_SIZE);
  const probes = [];
  for (let bit = 0; bit < 8; bit++) {
    for (let kind = 0; kind < 3; kind++) {
      const y0 = (bit * 3 + kind) * 8;
      for (let y = y0; y < y0 + 8 && y < 192; y++) {
        const off = hiresOffset(y);
        for (let i = 0; i < 40; i++) {
          const even = (i & 1) === 0;
          if (kind === 0) main[off + i] |= 1 << bit;
          else if (kind === 1 && even) main[off + i] |= 1 << bit;
          else if (kind === 2 && !even) main[off + i] |= 1 << bit;
        }
        probes.push({ row: y, bit, kind });
      }
    }
  }
  for (const y of [0, 95, 191]) {
    for (const byteOff of [38, 39]) {
      main[hiresOffset(y) + byteOff] |= 0x40;
      probes.push({ row: y, bit: 'tail', kind: 'edge', byteOff });
    }
  }
  return { id: 'probe', desc: 'single-bit probes x8 positions x {all,even,odd} bytes + tail edges', mode: 4, monitor: 'ntsc', main, probes };
}

function randPattern() {
  const main = new Uint8Array(PAGE_SIZE);
  const r = mulberry32(0x484703);
  for (let i = 0; i < PAGE_SIZE; i++) main[i] = (r() * 256) | 0;
  return { id: 'rand', desc: 'deterministic PRNG fill (main)', mode: 4, monitor: 'ntsc', main };
}

// The actual user case: converter-produced gray128 memory (nearest + atkinson).
function convPatterns() {
  const BW = 560, BH = 384;
  const src = new Uint8Array(BW * BH * 4);
  for (let i = 0; i < src.length; i += 4) { src[i] = 128; src[i + 1] = 128; src[i + 2] = 128; src[i + 3] = 255; }
  const out = [];
  for (const algo of ['nearest', 'atkinson']) {
    const mem = convertImage({ width: BW, height: BH, data: src }, { mode: 4, algorithm: algo });
    const m = memoryFromImage(mem);
    const main = new Uint8Array(PAGE_SIZE);
    for (let y = 0; y < 192; y++) {
      const ra = rowAddressFor(m, 4, y);
      for (let i = 0; i < 40; i++) main[hiresOffset(y) + i] = m.main[ra + i];
    }
    out.push({ id: `conv-${algo}`, desc: `converter gray128 ${algo} memory`, mode: 4, monitor: 'ntsc', main });
  }
  return out;
}

function buildPatterns() {
  return [solidPattern(), probePattern(), randPattern(), ...convPatterns()];
}

// ---- engine render -----------------------------------------------------------

function memFromMain(mainPage) {
  const main = new Uint8Array(0x10000);
  const aux = new Uint8Array(0x10000);
  main.set(mainPage, 0x2000);
  const switches = { ...defaultSwitches(), textOn: false, mixed: false, page2: false, hires: true, dhires: false, col80: true };
  return new AppleIIMemory(main, aux, switches);
}
function renderPattern(p) { return renderFrame(memFromMain(p.main), { mode: p.mode, monitor: p.monitor }); }
function writePng(path, rgba) {
  const png = new PNG({ width: W, height: H });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  writeFileSync(path, PNG.sync.write(png));
}

// ---- jace capture -------------------------------------------------------------

function jaceCommands(mainBin, shotPath) {
  return [
    'reset',
    'C050:00', // TEXT off
    'C052:00', // PAGE1
    'C054:00', // PAGE2 off
    'C057:00', // HIRES on
    'C05F:00', // DHIRES off (explicit)
    'C00C:00', // 80COL off
    'swstate',
    'runvbl',
    `loadbin ${mainBin} 2000`,
    'memmain 2000 203f', // dump-verify gate
    'C051:00',
    'C050:00',
    'runvbl',
    `screenshot ${shotPath} --vbl`,
    'swstate',
  ];
}

const DUMP_LINE_RE = /^(JACE>)?([0-9A-Fa-f]{4}): ((?:[0-9A-Fa-f]{2} )+)\s*\|/gm;
function dumpBlocks(out) {
  const blocks = [];
  let cur = null; let m;
  DUMP_LINE_RE.lastIndex = 0;
  while ((m = DUMP_LINE_RE.exec(out))) {
    const bytes = m[3].trim().split(' ').map((h) => parseInt(h, 16));
    if (m[1]) { cur = { addr: parseInt(m[2], 16), bytes: [] }; blocks.push(cur); }
    if (cur) cur.bytes.push(...bytes);
  }
  return blocks;
}
function verifyDump(log, mainBin) {
  const blocks = dumpBlocks(log);
  if (blocks.length < 1) return ['no dump block'];
  const want = Array.from(readFileSync(mainBin).subarray(0, 64));
  const blk = blocks[blocks.length - 1];
  if (blk.bytes.length < 64) return [`only ${blk.bytes.length} bytes dumped`];
  if (!want.every((b, i) => blk.bytes[i] === b)) return ['memmain mismatch'];
  return [];
}

function captureJace(p) {
  const mainBin = join(BLOBS, `${p.id}-main.bin`);
  writeFileSync(mainBin, Buffer.from(p.main));
  const shot = join(OUT, `jace-${p.id}.png`);
  const tmpShot = `${shot}.attempt`;
  if (existsSync(shot)) unlinkSync(shot);
  const runOnce = () => {
    const cmds = jaceCommands(mainBin, tmpShot).join('\n') + '\n';
    return spawnSync('timeout', ['180', 'mvn', '-q', 'exec:java', '-Dexec.mainClass=jace.JaceLauncher', '-Dexec.args=--terminal'],
      { cwd: JACE, input: cmds, encoding: 'utf8', timeout: 200000 });
  };
  let out = '', exitCode = -1, verified = false, attempts = 0;
  for (let attempt = 1; attempt <= 4; attempt++) {
    attempts = attempt;
    const res = runOnce();
    out = (res.stdout ?? '') + (res.stderr ?? '');
    exitCode = res.status ?? -1;
    const bad = exitCode === 0 ? verifyDump(out, mainBin) : ['exit ' + exitCode];
    if (bad.length) { console.log(`    verify failed (attempt ${attempt}: ${bad.join('; ')}) — retry`); continue; }
    if (noRepro) { verified = true; break; }
    const shot1 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
    const res2 = runOnce();
    out = (res2.stdout ?? '') + (res2.stderr ?? '');
    exitCode = res2.status ?? -1;
    const bad2 = exitCode === 0 ? verifyDump(out, mainBin) : ['exit ' + exitCode];
    const shot2 = existsSync(tmpShot) ? readFileSync(tmpShot) : null;
    const same = !!shot1 && !!shot2 && shot1.equals(shot2);
    if (!bad2.length && same) { verified = true; break; }
    console.log(`    repro gate failed (attempt ${attempt}, exit=${exitCode}, bad=${bad2.length}, png=${same ? 'same' : 'DIFFERS'}) — retry`);
  }
  writeFileSync(join(LOGS, `${p.id}.log`), out);
  if (!verified) { if (existsSync(tmpShot)) unlinkSync(tmpShot); return { verified: false, attempts, exitCode }; }
  renameSync(tmpShot, shot);
  return { verified: true, attempts, exitCode, png: shot };
}

// ---- compare -------------------------------------------------------------------

function readPngRgb(path) {
  const png = PNG.sync.read(readFileSync(path));
  if (png.width !== W || png.height !== H) throw new Error(`${path}: ${png.width}x${png.height}`);
  return png;
}
function compareFb(engineFb, refPng) {
  const eng = engineFb.data, ref = refPng.data;
  let diff = 0, minX = W, maxX = -1, minY = H, maxY = -1;
  const first = [];
  const byXmod = new Array(14).fill(0);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) << 2;
    const same = eng[i] === ref[i] && eng[i + 1] === ref[i + 1] && eng[i + 2] === ref[i + 2];
    if (!same) {
      diff++; byXmod[x % 14]++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (first.length < 40) first.push({ x, y, ref: [ref[i], ref[i + 1], ref[i + 2]], got: [eng[i], eng[i + 1], eng[i + 2]] });
    }
  }
  return { total: W * H, diff, pct: (100 * diff) / (W * H), bbox: maxX < 0 ? null : { minX, maxX, minY, maxY }, byXmod, first };
}

// ---- main ------------------------------------------------------------------------

const patterns = buildPatterns().filter((p) => !only || only.includes(p.id));
const results = [];
for (const p of patterns) {
  console.log(`\n=== ${p.id} (${p.desc}) ===`);
  const fb = renderPattern(p);
  writePng(join(OUT, `engine-${p.id}.png`), fb.data);
  writeFileSync(join(BLOBS, `${p.id}-main.bin`), Buffer.from(p.main));
  if (skipJace) { results.push({ id: p.id, result: 'engine-only' }); continue; }
  const cap = captureJace(p);
  if (!cap.verified) { results.push({ id: p.id, result: 'CAPTURE FAILED', attempts: cap.attempts }); console.log(`  capture FAILED after ${cap.attempts}`); continue; }
  const refPng = readPngRgb(cap.png);
  const cmp = compareFb(fb, refPng);
  results.push({ id: p.id, result: cmp.diff === 0 ? 'IDENTICAL' : 'DIFFERS', attempts: cap.attempts, diff: cmp.diff, pct: cmp.pct, bbox: cmp.bbox, byXmod: cmp.byXmod, first: cmp.first });
  console.log(`  ${cmp.diff === 0 ? 'IDENTICAL' : `DIFFERS ${cmp.diff}/${cmp.total} (${cmp.pct.toFixed(3)}%)`} bbox=${JSON.stringify(cmp.bbox)}`);
  if (cmp.diff) {
    console.log(`  diff by x%14: ${cmp.byXmod.join(' ')}`);
    console.log(`  first diffs: ${cmp.first.slice(0, 8).map((d) => `(${d.x},${d.y}) ref=${d.ref} got=${d.got}`).join(' | ')}`);
  }
}
writeFileSync(join(OUT, 'jace-results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
console.log(`\nwrote ${join(OUT, 'jace-results.json')}`);