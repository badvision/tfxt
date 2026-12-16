import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function analyze(dir, label) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.cpuprofile'));
  const prof = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
  const nodes = new Map();
  for (const n of prof.nodes) {
    nodes.set(n.id, n);
  }

  // Filter samples to only those inside convertImage (inclusive) if possible, or all samples
  const selfHits = new Map();
  const inclHits = new Map();
  let totalHits = 0;

  // Build parent map from children
  const parent = new Map();
  for (const n of prof.nodes) {
    if (n.children) {
      for (const c of n.children) parent.set(c, n.id);
    }
  }

  const samples = prof.samples || [];
  const timeDeltas = prof.timeDeltas || [];

  // Use timeDeltas for accurate time weighting
  let totalUs = 0;
  const selfUs = new Map();
  const inclUs = new Map();

  for (let i = 0; i < samples.length; i++) {
    const id = samples[i];
    const dt = timeDeltas[i] ?? 0;
    totalUs += dt;
    totalHits++;

    const key = (n) => {
      const cf = n.callFrame;
      const url = (cf.url || '').replace('file:///Users/brobert/Documents/code/personal/tfxt/', '');
      const fn = cf.functionName || '(anonymous)';
      const line = cf.lineNumber != null && cf.lineNumber >= 0 ? cf.lineNumber + 1 : '';
      return `${fn} @ ${url}:${line}`;
    };

    const leaf = nodes.get(id);
    if (leaf) {
      const k = key(leaf);
      selfUs.set(k, (selfUs.get(k) || 0) + dt);
      selfHits.set(k, (selfHits.get(k) || 0) + 1);
    }

    // Walk up for inclusive
    const seen = new Set();
    let cur = id;
    while (cur != null) {
      const n = nodes.get(cur);
      if (!n) break;
      const k = key(n);
      if (!seen.has(k)) {
        seen.add(k);
        inclUs.set(k, (inclUs.get(k) || 0) + dt);
        inclHits.set(k, (inclHits.get(k) || 0) + 1);
      }
      cur = parent.get(cur);
    }
  }

  console.log(`\n=== ${label} (total ${(totalUs / 1000).toFixed(1)} ms, ${totalHits} samples) ===`);
  console.log('\nTop 20 Self-Time:');
  const sortedSelf = [...selfUs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  for (const [k, us] of sortedSelf) {
    const pct = (us / totalUs) * 100;
    console.log(`  ${pct.toFixed(1).padStart(5)}%  (${(us / 1000).toFixed(1).padStart(6)} ms)  ${k}`);
  }

  console.log('\nTop 25 Inclusive-Time (src/core only):');
  const sortedIncl = [...inclUs.entries()]
    .filter(([k]) => k.includes('src/core/'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25);
  for (const [k, us] of sortedIncl) {
    const pct = (us / totalUs) * 100;
    console.log(`  ${pct.toFixed(1).padStart(5)}%  (${(us / 1000).toFixed(1).padStart(6)} ms)  ${k}`);
  }
}

analyze('tools/speed-profile/prof-m4', 'm4 nearest');
analyze('tools/speed-profile/prof-m5', 'm5 floydsteinberg');
analyze('tools/speed-profile/prof-m6', 'm6 bayer8');
