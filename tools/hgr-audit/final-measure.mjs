import { register } from 'tsx/esm/api';
register();
const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { blurFlatDistance } = await import('../../src/core/blur.ts');
const BW=560,BH=384;
function solidSrc(r,g,b){const d=new Uint8Array(BW*BH*4);for(let i=0;i<d.length;i+=4){d[i]=r;d[i+1]=g;d[i+2]=b;d[i+3]=255;}return{width:BW,height:BH,data:d};}
for (const [name, rgb] of [['gray128',[128,128,128]], ['white',[255,255,255]]]) {
  for (const algo of ['nearest','atkinson']) {
    const img = solidSrc(...rgb);
    const mem = convertImage(img, { mode: 4, algorithm: algo });
    const fb = renderFrame(mem, { mode: 4 });
    console.log(`m4 ${name} ${algo}: blur ${blurFlatDistance(fb, rgb).toFixed(4)}`);
  }
}
const g5 = convertImage(solidSrc(128,128,128), { mode: 5, algorithm: 'atkinson' });
console.log('m5 gray atkinson (reference): blur', blurFlatDistance(renderFrame(g5,{mode:5}), [128,128,128]).toFixed(4));
