// Per-source: mean per-column render error at byte-tail columns (x%14 in {12,13})
// vs all other columns. Ratio ~1 => no residual byte-tail defect.
import { register } from 'tsx/esm/api';
register();
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const BW = 560, BH = 384;
function synth(name) {
  const d = new Uint8Array(BW*BH*4);
  for (let y=0;y<BH;y++) for (let x=0;x<BW;x++) {
    let c;
    switch (name) {
      case 'gray': c=[128,128,128]; break;
      case 'hgrad': c=[(x*255/559)|0,128,128]; break;
      case 'diaggrad': { const t=((x+y)/(BW+BH-2)*255)|0; c=[t,t,t]; break; }
      case 'diagline': c = Math.abs((x+y)%112-56)<3 ? [255,255,255] : [0,0,0]; break;
    }
    const o=(y*BW+x)*4; d[o]=c[0];d[o+1]=c[1];d[o+2]=c[2];d[o+3]=255;
  }
  return {width:BW,height:BH,data:d};
}
const sources = [['gray',synth('gray')],['hgrad',synth('hgrad')],['diaggrad',synth('diaggrad')],['diagline',synth('diagline')]];
for (const f of ['grad-horizontal-gray.png','grad-diagonal-gray.png','photo-smooth-noise.png','checker-8px-bw.png','line-orthogonal-grid.png']) {
  const png = PNG.sync.read(readFileSync(join('tools/test-patterns',f)));
  sources.push([f.replace(/\.png$/,''), {width:png.width,height:png.height,data:new Uint8Array(png.data)}]);
}
console.log('source algo  tailMean  restMean  ratio');
for (const [name,img] of sources) {
  for (const algo of ['nearest','atkinson']) {
    const fb = renderFrame(convertImage(img,{mode:4,algorithm:algo}),{mode:4});
    const err = new Float64Array(BW);
    for (let x=0;x<BW;x++){ let s=0; for(let y=0;y<BH;y+=2){const o=(y*BW+x)*4; s+=Math.abs(fb.data[o]-img.data[o])+Math.abs(fb.data[o+1]-img.data[o+1])+Math.abs(fb.data[o+2]-img.data[o+2]);} err[x]=s/(BH/2)/3; }
    let tail=0,tn=0,rest=0,rn=0;
    for (let x=0;x<BW;x++){ if(x%14===12||x%14===13){tail+=err[x];tn++;} else {rest+=err[x];rn++;} }
    const tm=tail/tn, rm=rest/rn;
    console.log(`${name.padEnd(22)} ${algo.padEnd(9)} ${tm.toFixed(1).padStart(7)} ${rm.toFixed(1).padStart(8)}  ${(tm/rm).toFixed(2)}`);
  }
}
