import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const BW = 560, BH = 384;
const data = new Uint8Array(BW*BH*4);
for (let i = 0; i < data.length; i += 4) { data[i]=255; data[i+1]=0; data[i+2]=0; data[i+3]=255; }
const mem = convertImage({ width: BW, height: BH, data }, { mode: 5, algorithm: 'nearest' });
const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
const hist = new Map();
for (let i = 0; i < fb.data.length; i += 4) {
  const k = `${fb.data[i]},${fb.data[i+1]},${fb.data[i+2]}`;
  hist.set(k, (hist.get(k)||0)+1);
}
console.log([...hist.entries()].sort((a,b)=>b[1]-a[1]).slice(0,6).map(([k,v])=>`${k} x${v}`).join(' | '));
// row 0 first 56 px
const row = [];
for (let x = 0; x < 56; x++) { const o = x*4; row.push(`${fb.data[o]},${fb.data[o+1]},${fb.data[o+2]}`); }
console.log('row0[0..55]:', row.join(' '));
