// Task 2: does a DIAGONAL source convert to a clean diagonal in mode 4,
// or does the converter impose staircase artifacts (column-locked
// saturated blocks / band error locked to the word grid)?
// Reference: m5 (DHGR, proven correct) under identical metric.
import { register } from 'tsx/esm/api';
register();
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
const { convertImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { blurFlatDistance } = await import('../../src/core/blur.ts');
const BW = 560, BH = 384;

function diagEdge(dark, light) { // diagonal boundary: light above, dark below
  const d = new Uint8Array(BW*BH*4);
  for (let y=0;y<BH;y++) for (let x=0;x<BW;x++) {
    const c = (x/BW + y/BH) < 1 ? light : dark; // anti-diagonal split
    const o=(y*BW+x)*4; d[o]=c[0];d[o+1]=c[1];d[o+2]=c[2];d[o+3]=255;
  }
  return {width:BW,height:BH,data:d};
}
function diagGrad() {
  const d = new Uint8Array(BW*BH*4);
  for (let y=0;y<BH;y++) for (let x=0;x<BW;x++) {
    const t=((x+y)/(BW+BH-2)*255)|0; const o=(y*BW+x)*4; d[o]=t;d[o+1]=t;d[o+2]=t;d[o+3]=255;
  }
  return {width:BW,height:BH,data:d};
}
const sources = [
  ['diagEdge-128-200', diagEdge([128,128,128],[200,200,200])],
  ['diagGrad', diagGrad()],
];
{
  const png = PNG.sync.read(readFileSync(join('tools/test-patterns','grad-diagonal-gray.png')));
  sources.push(['grad-diagonal-gray', {width:png.width,height:png.height,data:new Uint8Array(png.data)});
}

function metrics(img, fb) {
  // 1. column-locked saturation modulation (staircase bands -> high)
  let satSum=0, satSq=0;
  const n=BW;
  for (let x=0;x<BW;x++){
    let s=0;
    for (let y=0;y<BH;y+=4){ const o=(y*BW+x)*4; const r=fb.data[o],g=fb.data[o+1],b=fb.data[o+2]; s += Math.max(r,g,b)-Math.min(r,g,b); }
    const m=s/(BH/4); satSum+=m; satSq+=m*m;
  }
  const satMean=satSum/n, satStd=Math.sqrt(Math.max(0,satSq/n-satMean*satMean));
  // 2. blur distance (perceptual field match)
  const blur = blurFlatDistance(fb, [img.data[0],img.data[1],img.data[2]]);
  // 3. band error along x (perpendicular to a diagonal): std of per-column error
  //    normalized by mean -> staircase locked to the 28px word grid spikes this
  let eSum=0,eSq=0;
  for (let x=0;x<BW;x++){
    let s=0;
    for (let y=0;y<BH;y+=2){ const o=(y*BW+x)*4; s+=Math.abs(fb.data[o]-img.data[o])+Math.abs(fb.data[o+1]-img.data[o+1])+Math.abs(fb.data[o+2]-img.data[o+2]); }
    const m=s/(BH/2)/3; eSum+=m; eSq+=m*m;
  }
  const eMean=eSum/BW, eStd=Math.sqrt(Math.max(0,eSq/BW-eMean*eMean));
  return {satMean, satStd, blur, eMean, eStd, colErrCv: eStd/eMean};
}
console.log('source algo/mode  satMean satStd  blur   errMean errStd  colErrCV');
for (const [name,img] of sources) {
  for (const [algo,mode] of [['atkinson',4],['nearest',4],['atkinson',5]]) {
    const fb = renderFrame(convertImage(img,{mode,algorithm:algo}),{mode});
    const m = metrics(img,fb);
    console.log(`${name.padEnd(18)} ${algo.padEnd(8)} m${mode}  ${m.satMean.toFixed(1).padStart(6)} ${m.satStd.toFixed(2).padStart(5)}  ${m.blur.toFixed(4)}  ${m.eMean.toFixed(1).padStart(6)} ${m.eStd.toFixed(1).padStart(5)}  ${m.colErrCv.toFixed(3)}`);
  }
}
