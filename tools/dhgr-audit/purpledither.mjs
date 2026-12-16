import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const { renderFrame } = await import('../../src/core/renderer.ts');
const { srgbToOklab } = await import('../../src/core/color.ts');
const BW = 560, BH = 384;
function gaussBlur(data, w, h, sigma) {
  const rad = Math.ceil(sigma * 3);
  const k = []; let s = 0;
  for (let i = -rad; i <= rad; i++) { const v = Math.exp(-(i*i)/(2*sigma*sigma)); k.push(v); s += v; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float64Array(w*h*3); const out = new Uint8Array(w*h*4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let ch = 0; ch < 3; ch++) {
    let acc = 0;
    for (let d = -rad; d <= rad; d++) { const xx = Math.min(w-1, Math.max(0, x+d)); acc += data[(y*w+xx)*4+ch]*k[d+rad]; }
    tmp[(y*w+x)*3+ch] = acc;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o=(y*w+x)*4; for (let ch=0;ch<3;ch++) out[o+ch]=Math.round(tmp[(y*w+x)*3+ch]); out[o+3]=255; }
  return out;
}
for (const algo of ['nearest','floydsteinberg','atkinson','bayer4','bayer8']) {
  const data = new Uint8Array(BW*BH*4);
  for (let i = 0; i < data.length; i += 4) { data[i]=210; data[i+1]=41; data[i+2]=255; data[i+3]=255; }
  const src = { width: BW, height: BH, data };
  const mem = convertImage(src, { mode: 5, algorithm: algo });
  const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
  const bl = gaussBlur(fb.data, BW, BH, 4);
  const o = (192*BW+280)*4;
  const l1 = new Float64Array(3); srgbToOklab(210,41,255,l1,0);
  const l2 = new Float64Array(3); srgbToOklab(bl[o],bl[o+1],bl[o+2],l2,0);
  const d = Math.hypot(l1[0]-l2[0],l1[1]-l2[1],l1[2]-l2[2]);
  let mn=1e9,mx=-1e9;
  for (let x=100;x<460;x++){let s=0;for(let y=40;y<344;y++){const oo=(y*BW+x)*4;s+=0.299*bl[oo]+0.587*bl[oo+1]+0.114*bl[oo+2];}const m=s/304;if(m<mn)mn=m;if(m>mx)mx=m;}
  const hist = new Map();
  for (let i=0;i<fb.data.length;i+=4){const k=`${fb.data[i]},${fb.data[i+1]},${fb.data[i+2]}`;hist.set(k,(hist.get(k)||0)+1);}
  const top = [...hist.entries()].sort((a,b)=>b[1]-a[1]).slice(0,3).map(([k,v])=>`${k}(${(100*v/(BW*BH)).toFixed(1)}%)`).join(' ');
  console.log(`purple ${algo}: blurDE=${d.toFixed(4)} colAmp=${(mx-mn).toFixed(1)} top=${top}`);
}
