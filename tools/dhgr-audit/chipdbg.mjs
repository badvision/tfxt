import { register } from 'tsx/esm/api';
register();
const { convertImage, memoryFromImage } = await import('../../src/core/convert.ts');
const BW = 560, BH = 384;
function solidSrc(r, g, b) {
  const data = new Uint8Array(BW*BH*4);
  for (let i = 0; i < data.length; i += 4) { data[i]=r; data[i+1]=g; data[i+2]=b; data[i+3]=255; }
  return { width: BW, height: BH, data };
}
const [r, g, b] = process.argv.slice(2, 5).map(Number);
const po = {};
const mem = convertImage(solidSrc(r, g, b), { mode: 5, algorithm: 'nearest', policyOut: po });
console.log('isoSpec:', po.isoSpec);
