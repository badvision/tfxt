import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage, convertErrorOf } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { blurFlatDistance } = await import('../../src/core/blur.ts');
const { rowAddressFor } = await import('../../src/core/colors.ts');
const BW=560,BH=384;
function solidSrc(r,g,b){const d=new Uint8Array(BW*BH*4);for(let i=0;i<d.length;i+=4){d[i]=r;d[i+1]=g;d[i+2]=b;d[i+3]=255;}return{width:BW,height:BH,data:d};}
for(const algo of ['nearest','atkinson']){
  for(const pol of [true,false]){
    const mem=convertImage(solidSrc(128,128,128),{mode:4,algorithm:algo,constantRegionPolicy:pol});
    const m=memoryFromImage(mem);
    const fb=renderFrame(m,{mode:4});
    const blur=blurFlatDistance(fb,[128,128,128]);
    const ra=rowAddressFor(m,4,0);
    console.log(`gray ${algo} policy=${pol}: blur=${blur.toFixed(3)} row0=${[...m.main.slice(ra,ra+10)].map(b=>b.toString(16).padStart(2,'0')).join(' ')}`);
  }
}
// white with policy off (isolate per-word search)
for(const pol of [true,false]){
  const mem=convertImage(solidSrc(255,255,255),{mode:4,algorithm:'nearest',constantRegionPolicy:pol});
  const m=memoryFromImage(mem);
  const ra=rowAddressFor(m,4,0);
  console.log(`white nearest policy=${pol}: row0=${[...m.main.slice(ra,ra+10)].map(b=>b.toString(16).padStart(2,'0')).join(' ')}`);
}
