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
  const tmp = new Float64Array(w*h*3);
  const out = new Uint8Array(w*h*4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let ch = 0; ch < 3; ch++) {
    let acc = 0;
    for (let d = -rad; d <= rad; d++) {
      const xx = Math.min(w-1, Math.max(0, x+d));
      acc += data[(y*w+xx)*4+ch] * k[d+rad];
    }
    tmp[(y*w+x)*3+ch] = acc;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y*w+x)*4;
    for (let ch = 0; ch < 3; ch++) out[o+ch] = Math.round(tmp[(y*w+x)*3+ch]);
    out[o+3] = 255;
  }
  return out;
}

// horizontal gradient red->blue through magenta, plus a vertical red field band
function makeSrc(kind) {
  const data = new Uint8Array(BW*BH*4);
  for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
    const o = (y*BW+x)*4;
    let r, g, b;
    if (kind === 'hgrad') { const t = x / (BW-1); r = 255; g = 0; b = Math.round(t*255); }
    else if (kind === 'redband') { r = 200; g = 30; b = 60; if (x > 200 && x < 360) { r = 255; g = 0; b = 0; } }
    else { r = 255; g = 0; b = 0; } // solid red
    data[o]=r; data[o+1]=g; data[o+2]=b; data[o+3]=255;
  }
  return { width: BW, height: BH, data };
}

function report(kind, algo) {
  const src = makeSrc(kind);
  const mem = convertImage(src, { mode: 5, algorithm: algo });
  const fb = renderFrame(memoryFromImage(mem), { mode: 5 });
  const bl = gaussBlur(fb.data, BW, BH, 4);
  // sample blur distance at several points vs source
  const pts = kind === 'hgrad' ? [70, 175, 280, 385, 490] : [ [100,192], [280,192], [460,192] ];
  const des = [];
  for (const p of pts) {
    const [x, y] = Array.isArray(p) ? p : [p, 192];
    const o = (y*BW+x)*4, so = (y*BW+x)*4;
    const l1 = new Float64Array(3); srgbToOklab(src.data[so], src.data[so+1], src.data[so+2], l1, 0);
    const l2 = new Float64Array(3); srgbToOklab(bl[o], bl[o+1], bl[o+2], l2, 0);
    des.push(Math.hypot(l1[0]-l2[0], l1[1]-l2[1], l1[2]-l2[2]));
  }
  // column luma amp in interior
  let mn=1e9, mx=-1e9;
  const x0 = kind === 'redband' ? 220 : 100, x1 = kind === 'redband' ? 340 : 460;
  for (let x = x0; x < x1; x++) {
    let sum = 0;
    for (let y = 60; y < 324; y++) { const oo=(y*BW+x)*4; sum += 0.299*bl[oo]+0.587*bl[oo+1]+0.114*bl[oo+2]; }
    const m = sum/264; if (m<mn)mn=m; if(m>mx)mx=m;
  }
  // mean rendered color
  const mr=[0,0,0]; for (let i=0;i<fb.data.length;i+=4){mr[0]+=fb.data[i];mr[1]+=fb.data[i+1];mr[2]+=fb.data[i+2];}
  const n=BW*BH;
  console.log(`${kind} ${algo}: blurDE@[${des.map(d=>d.toFixed(3)).join(',')}] colAmp=${(mx-mn).toFixed(1)} meanRGB=(${Math.round(mr[0]/n)},${Math.round(mr[1]/n)},${Math.round(mr[2]/n)})`);
}

for (const kind of ['solid', 'hgrad', 'redband']) {
  for (const algo of ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8']) {
    report(kind, algo);
  }
}
