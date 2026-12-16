// Full-width byte/word boundary scan for mode-4 conversions.
// For every source: per-column render error; spike detection at column x
// vs its 2-px neighborhood; bucket spikes by x%14 (HGR byte) and x%28 (word).
import { register } from 'tsx/esm/api';
register();
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const BW = 560, BH = 384;

function solid(r, g, b) { const d = new Uint8Array(BW*BH*4); for (let i=0;i<d.length;i+=4){d[i]=r;d[i+1]=g;d[i+2]=b;d[i+3]=255;} return {width:BW,height:BH,data:d}; }
function synth(name) {
  const d = new Uint8Array(BW*BH*4);
  for (let y=0;y<BH;y++) for (let x=0;x<BW;x++) {
    let c;
    switch (name) {
      case 'gray': c = [128,128,128]; break;
      case 'hgrad': c = [x*255/559|0,128,128]; break;
      case 'diaggrad': { const t=((x+y)/(BW+BH-2)*255)|0; c=[t,t,t]; break; }
      case 'diagline': { const on = Math.abs((x+y)%112-56)<3; c = on?[255,255,255]:[0,0,0]; break; }
      case 'diagband': { const on = (((x+y)/28)|0)%2===0; c = on?[128,128,128]:[64,64,64]; break; }
    }
    const o=(y*BW+x)*4; d[o]=c[0];d[o+1]=c[1];d[o+2]=c[2];d[o+3]=255;
  }
  return {width:BW,height:BH,data:d};
}
const sources = [];
for (const n of ['gray','hgrad','diaggrad','diagline','diagband']) sources.push([n, synth(n)]);
sources.push(['white', solid(255,255,255)], ['black', solid(0,0,0)]);
const dir = 'tools/test-patterns';
for (const f of readdirSync(dir).filter(f=>f.endsWith('.png')).sort()) {
  const png = PNG.sync.read(readFileSync(join(dir,f)));
  sources.push([f.replace(/\.png$/,''), {width:png.width,height:png.height,data:new Uint8Array(png.data)}]);
}

const globalByWord = new Array(28).fill(0), globalByByte = new Array(14).fill(0);
let totalSpikes = 0;
for (const [name, img] of sources) {
  for (const algo of ['nearest','atkinson']) {
    const mem = convertImage(img, { mode: 4, algorithm: algo });
    const fb = renderFrame(mem, { mode: 4 });
    const err = new Float64Array(BW);
    for (let x=0;x<BW;x++) {
      let s=0;
      for (let y=0;y<BH;y+=2) { const o=(y*BW+x)*4; s += Math.abs(fb.data[o]-img.data[o])+Math.abs(fb.data[o+1]-img.data[o+1])+Math.abs(fb.data[o+2]-img.data[o+2]); }
      err[x] = s/(BH/2)/3;
    }
    // spike: column error exceeds BOTH neighbors 2px away by >25 (0-255 scale)
    const spikes = [];
    for (let x=3;x<BW-3;x++) {
      const nb = Math.min(err[x-3],err[x-2],err[x+2],err[x+3]);
      if (err[x] > nb + 25 && err[x] > 40) spikes.push([x, err[x], err[x]-nb]);
    }
    totalSpikes += spikes.length;
    for (const [x] of spikes) { globalByWord[x%28]++; globalByByte[x%14]++; }
    const worst = [...spikes].sort((a,b)=>b[2]-a[2]).slice(0,3).map(([x,e,d])=>`x${x}(m14=${x%14},m28=${x%28},e=${e.toFixed(0)},d=${d.toFixed(0)})`);
    const maxE = Math.max(...err);
    if (spikes.length || name.length < 9) console.log(`${name} ${algo}: spikes ${spikes.length}, maxColErr ${maxE.toFixed(1)} ${worst.join(' ')}`);
  }
}
console.log('\nTOTAL spikes across all sources/algos:', totalSpikes);
console.log('by x%28 (word position):', globalByWord.join(' '));
console.log('by x%14 (byte position):', globalByByte.join(' '));
