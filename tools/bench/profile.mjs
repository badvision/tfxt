#!/usr/bin/env node
// Per-function CPU profile of convertImage per mode, via the inspector
// protocol (inspector Session + Profiler.start/stop). Each mode's profile
// covers exactly its measured conversions after a warm-up conversion (so
// module caches - DHGR word solver, glyph masks - are hot), plus an
// optional --cold flag that profiles the very first conversion in the
// process (to price the one-time caches).
//
// Run: node tools/bench/profile.mjs [--cold] [--iters N]

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Session } from 'node:inspector';
import { PNG } from 'pngjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const patternsDir = join(repoRoot, 'tools', 'test-patterns');

// Profile the esbuild bundle (no tsx transform: real V8-inferred closure
// names, accurate line numbers). Rebuild: esbuild src/core/convert.ts
// --bundle --format=esm --platform=node --outfile=tools/bench/convert.bundle.mjs
const { convertImage } = await import(
  pathToFileURL(join(here, 'convert.bundle.mjs')).href
);

const manifest = JSON.parse(readFileSync(join(patternsDir, 'manifest.json'), 'utf8'));
function readPng(file) {
  const png = PNG.sync.read(readFileSync(join(patternsDir, file)));
  return { width: png.width, height: png.height, data: png.data };
}
const src = readPng('photo-smooth-noise.png');

const cold = process.argv.includes('--cold');
const itersArg = process.argv.find((a) => a.startsWith('--iters'));
const ITERS = itersArg ? Number(itersArg.split('=')[1] ?? 1) : 2;

// (mode, algorithm) combos to profile. Text modes: nearest only.
const only = (process.argv.find((a) => a.startsWith('--modes')) ?? '').split('=')[1];
const COMBOS_ALL = [
  [0, 'nearest'],
  [1, 'nearest'],
  [2, 'nearest'],
  [3, 'nearest'],
  [4, 'nearest'],
  [4, 'floydsteinberg'],
  [5, 'nearest'],
  [6, 'nearest'],
  [7, 'nearest'],
];
const COMBOS = only ? COMBOS_ALL.filter(([m]) => only.split(',').map(Number).includes(m)) : COMBOS_ALL;

const session = new Session();
session.connect();
function post(method, params) {
  return new Promise((resolve, reject) =>
    session.post(method, params ?? {}, (err, res) => (err ? reject(err) : resolve(res))),
  );
}
await post('Profiler.enable');

async function startProf() {
  await post('Profiler.start');
}
async function stopProf() {
  return (await post('Profiler.stop')).profile;
}

function selfTimeByFunction(profile) {
  // Aggregate sample time deltas per node, then per function name.
  const byId = new Map();
  for (const n of profile.nodes) byId.set(n.id, { self: 0, name: n.callFrame.functionName || '(anon)', url: n.callFrame.url || '', line: n.callFrame.lineNumber });
  // timeDeltas[i] is the duration of samples[i]; last delta is unused.
  const deltas = profile.timeDeltas ?? [];
  const samples = profile.samples ?? [];
  const hits = profile.nodes.reduce((m, n) => m + (n.hitCount ?? 0), 0);
  if (samples.length && deltas.length) {
    for (let i = 0; i < samples.length; i++) {
      const node = byId.get(samples[i]);
      if (node) node.self += Math.max(0, deltas[i]) / 1000; // us -> ms
    }
  } else {
    // Fallback: hitCount * (assumed tick period).
    const periodMs = 1;
    for (const n of profile.nodes) {
      const node = byId.get(n.id);
      if (node) node.self += (n.hitCount ?? 0) * periodMs;
    }
  }
  const byName = new Map();
  let total = 0;
  for (const n of byId.values()) {
    if (n.self <= 0) continue;
    const key = `${n.name || '(anon)'} @ ${n.url.split('/').slice(-1)[0]}:${n.line + 1}`;
    byName.set(key, (byName.get(key) ?? 0) + n.self);
    total += n.self;
  }
  return { byName, total, nodes: byId.size, samples: samples.length, hits };
}

// Warm up all module caches once (only in warm mode).
if (!cold) {
  convertImage(src, { mode: 5, algorithm: 'nearest' }); // dhgrSolutionsFor
  convertImage(src, { mode: 0, algorithm: 'nearest' }); // glyph masks
  convertImage(src, { mode: 4, algorithm: 'nearest' }); // generic warm
}

function analyze(profile) {
  const nodes = new Map();
  for (const n of profile.nodes) {
    nodes.set(n.id, {
      id: n.id,
      parent: n.parent ?? null,
      children: n.children ?? [],
      self: 0,
      name: n.callFrame.functionName || '(anon)',
      file: (n.callFrame.url || '').split('/').slice(-1)[0],
      line: n.callFrame.lineNumber + 1,
    });
  }
  const deltas = profile.timeDeltas ?? [];
  const samples = profile.samples ?? [];
  if (samples.length && deltas.length) {
    for (let i = 0; i < samples.length; i++) {
      const node = nodes.get(samples[i]);
      if (node) node.self += Math.max(0, deltas[i]) / 1000; // us -> ms
    }
  }
  // Inclusive (self + descendants) per node, memoized.
  const incl = new Map();
  function inclusive(id) {
    if (incl.has(id)) return incl.get(id);
    incl.set(id, 0); // cycle guard
    const n = nodes.get(id);
    let t = n.self;
    for (const c of n.children) t += inclusive(c);
    incl.set(id, t);
    return t;
  }
  const byNameSelf = new Map();
  const byNameIncl = new Map();
  let total = 0;
  for (const n of nodes.values()) {
    const key = `${n.name} @ ${n.file}:${n.line}`;
    if (n.self > 0) {
      byNameSelf.set(key, (byNameSelf.get(key) ?? 0) + n.self);
      total += n.self;
    }
    const it = inclusive(n.id);
    if (it > 0) byNameIncl.set(key, Math.max(byNameIncl.get(key) ?? 0, it));
  }
  return { nodes, byNameSelf, byNameIncl, total, incl };
}

function printTree(node, byId, depth, maxDepth, minMs, total) {
  const pad = '  '.repeat(depth);
  const ms = byId.get(node.id);
  if (ms >= minMs) {
    console.log(`${pad}${((100 * ms) / total).toFixed(1).padStart(5)}% ${ms.toFixed(1).padStart(8)}ms ${node.name || '(anon)'} @ ${node.file}:${node.line}`);
  }
  if (depth >= maxDepth) return;
  const kids = node.children
    .map((id) => ({ id, ms: byId.get(id) ?? 0 }))
    .filter((k) => k.ms >= minMs)
    .sort((a, b) => b.ms - a.ms);
  for (const k of kids) printTree(nodesRef.get(k.id), byId, depth + 1, maxDepth, minMs, total);
}

let nodesRef = new Map();

for (const [mode, algo] of COMBOS) {
  await startProf();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < ITERS; i++) convertImage(src, { mode, algorithm: algo });
  const wall = Number(process.hrtime.bigint() - t0) / 1e6 / ITERS;
  const profile = await stopProf();
  const { nodes, byNameSelf, total, incl } = analyze(profile);
  nodesRef = nodes;
  console.log(`\n### mode ${mode} / ${algo}  wall=${wall.toFixed(1)}ms/iter  profiled=${total.toFixed(1)}ms  samples=${profile.samples.length}`);
  console.log('-- top self time --');
  const top = [...byNameSelf.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [name, ms] of top) {
    console.log(`  ${(100 * ms / total).toFixed(1).padStart(5)}%  ${ms.toFixed(1).padStart(8)}ms  ${name}`);
  }
  // Top-down tree on the root frame.
  const root = nodes.get(profile.root?.id ?? nodes.keys().next().value);
  console.log('-- top-down (inclusive >= 3% of profiled) --');
  const minMs = 0.03 * total;
  printTree(root, incl, 0, 7, minMs, total);
}