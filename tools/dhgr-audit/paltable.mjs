import { register } from 'tsx/esm/api';
register();
const { loadPaletteSource } = await import('../../src/core/data-loader.ts');
const pal = loadPaletteSource();
for (let ph = 0; ph < 4; ph++) {
  const seen = new Map();
  for (let p = 0; p < 128; p++) {
    const a = pal.solidPaletteARGB[ph][p] >>> 0;
    if (!seen.has(a)) seen.set(a, []);
    seen.get(a).push(p);
  }
  console.log(`phase ${ph}: ${seen.size} distinct`);
  for (const [a, ps] of [...seen.entries()].sort((x,y)=>x[0]-y[0])) {
    console.log(`  (${(a>>16)&255},${(a>>8)&255},${a&255}) patterns: ${ps.map(p=>p.toString(16).padStart(2,'0')).join(' ')}`);
  }
}
// key windows: what 7-bit windows do basic bit patterns produce?
console.log('\nkey windows (bits main/aux pairs -> window per phase):');
for (const [name, win] of [['all0', 0x00], ['all1', 0x7f], ['0101..', 0x2a], ['1010..', 0x15], ['0011..', 0x0c], ['1100..', 0x30]]) {
  const row = [];
  for (let ph = 0; ph < 4; ph++) {
    const a = pal.solidPaletteARGB[ph][win] >>> 0;
    row.push(`ph${ph}=(${(a>>16)&255},${(a>>8)&255},${a&255})`);
  }
  console.log(`  window 0x${win.toString(16)} (${name}): ${row.join(' ')}`);
}
