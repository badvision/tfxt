import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const BW = 560, BH = 384;
const data = new Uint8Array(BW*BH*4);
for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
  const o = (y*BW+x)*4; const t = x/(BW-1);
  data[o]=255; data[o+1]=0; data[o+2]=Math.round(t*255); data[o+3]=255;
}
const src = { width: BW, height: BH, data };
for (const algo of ['nearest', 'floydsteinberg']) {
  const mem = convertImage(src, { mode: 5, algorithm: algo });
  const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
  // column-mean luma of raw render, interior rows
  const colL = [];
  for (let x = 0; x < BW; x++) {
    let s = 0; for (let y = 96; y < 288; y++) { const o=(y*BW+x)*4; s += 0.299*fb.data[o]+0.587*fb.data[o+1]+0.114*fb.data[o+2]; }
    colL.push(s/192);
  }
  // autocorrelation-ish: find dominant period by checking amp at periods
  const amps = [];
  for (const P of [4,7,8,14,28,56]) {
    let mn=1e9,mx=-1e9;
    for (let f=0; f<P; f++) {
      let s=0,c=0;
      for (let x=f; x<BW; x+=P) { s+=colL[x]; c++; }
      const m=s/c; if(m<mn)mn=m; if(m>mx)mx=m;
    }
    amps.push(`P${P}:${(mx-mn).toFixed(0)}`);
  }
  console.log(algo, 'colLuma periods:', amps.join(' '));
  // sample: column means x=100..155 raw
  console.log('  colL[100..155]:', colL.slice(100,156).map(v=>v.toFixed(0)).join(','));
}
