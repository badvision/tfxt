import { register } from 'tsx/esm/api';
register();
import { writeFileSync, mkdirSync } from 'node:fs';
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const PNG = (await import('pngjs')).PNG || (await import('pngjs')).default?.PNG;
const { PNG: PNGC } = await import('pngjs');
const OUT='tools/hgr-audit/out'; mkdirSync(OUT,{recursive:true});
const BW=560,BH=384;
function solidSrc(r,g,b){const d=new Uint8Array(BW*BH*4);for(let i=0;i<d.length;i+=4){d[i]=r;d[i+1]=g;d[i+2]=b;d[i+3]=255;}return{width:BW,height:BH,data:d};}
function gradSrc(){const d=new Uint8Array(BW*BH*4);for(let y=0;y<BH;y++)for(let x=0;x<BW;x++){const v=Math.round(255*x/(BW-1));const f=(y*BW+x)*4;d[f]=v;d[f+1]=v;d[f+2]=v;d[f+3]=255;}return{width:BW,height:BH,data:d};}
function writePng(path,fb){const png=new PNGC({width:560,height:384});png.data=Buffer.from(fb.data.buffer,fb.data.byteOffset,fb.data.byteLength);writeFileSync(path,PNGC.sync.write(png));}
const cases=[['gray',solidSrc(128,128,128)],['grad',gradSrc()],['white',solidSrc(255,255,255)],['black',solidSrc(0,0,0)]];
for(const [nm,src] of cases){
  for(const algo of ['nearest','atkinson']){
    const mem=convertImage(src,{mode:4,algorithm:algo});
    const fb=renderFrame(memoryFromImage(mem),{mode:4});
    writePng(`${OUT}/m4-${nm}-${algo}.png`,fb);
  }
}
console.log('wrote images');
// Print the actual byte pattern the converter chose for gray nearest, row 0 and row 1
const { rowAddressFor } = await import('../../src/core/colors.ts');
for(const algo of ['nearest','atkinson']){
  const mem=convertImage(solidSrc(128,128,128),{mode:4,algorithm:algo});
  const m=memoryFromImage(mem);
  for(const y of [0,1,2]){
    const ra=rowAddressFor(m,4,y);
    console.log(`gray ${algo} row${y} bytes:`, [...m.main.slice(ra,ra+20)].map(b=>b.toString(16).padStart(2,'0')).join(' '));
  }
}
