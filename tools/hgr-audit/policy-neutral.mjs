import { register } from 'tsx/esm/api';
register();
const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { blurFlatDistance } = await import('../../src/core/blur.ts');
const BW=560,BH=384;
function solidSrc(r,g,b){const d=new Uint8Array(BW*BH*4);for(let i=0;i<d.length;i+=4){d[i]=r;d[i+1]=g;d[i+2]=b;d[i+3]=255;}return{width:BW,height:BH,data:d};}
const gray=solidSrc(128,128,128);
const on = convertImage(gray,{mode:4,algorithm:'atkinson'});
const off = convertImage(gray,{mode:4,algorithm:'atkinson',policy:false});
let diff=0; for(let i=0;i<on.main.length;i++) if(on.main[i]!==off.main[i]) diff++;
console.log('policy on vs off main-bank byte diffs:', diff);
console.log('on  blur', blurFlatDistance(renderFrame(on,{mode:4}),(  [128,128,128])).toFixed(4));
console.log('off blur', blurFlatDistance(renderFrame(off,{mode:4}),[128,128,128]).toFixed(4));
