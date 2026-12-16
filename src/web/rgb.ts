/**
 * Natural-RGB drawing surface: pure helpers (node-testable) over a plain
 * RGBA image. The surface mirrors the conversion engine's contract:
 * RGBImage { width, height, data: RGBA Uint8Array }.
 */

export interface RGBImage {
  readonly width: number;
  readonly height: number;
  /** RGBA, 4 bytes per pixel, row-major, alpha always 255. */
  readonly data: Uint8Array;
}

export const RGB_WIDTH = 560;
export const RGB_HEIGHT = 384;

/** Opaque black surface. */
export function createRGBImage(width = RGB_WIDTH, height = RGB_HEIGHT): RGBImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width, height, data };
}

export function setPixelRGB(img: RGBImage, x: number, y: number, r: number, g: number, b: number): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  img.data[i] = r;
  img.data[i + 1] = g;
  img.data[i + 2] = b;
  img.data[i + 3] = 255;
}

export function getPixelRGB(img: RGBImage, x: number, y: number): [number, number, number] | null {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return null;
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}

/** Fill the whole surface with one opaque color. */
export function fillRGB(img: RGBImage, r: number, g: number, b: number): void {
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = r;
    img.data[i + 1] = g;
    img.data[i + 2] = b;
    img.data[i + 3] = 255;
  }
}

/** Stamp a width x width top-left-anchored square (brush). */
export function stampBrush(img: RGBImage, x: number, y: number, width: number, r: number, g: number, b: number): void {
  for (let dy = 0; dy < width; dy++) {
    for (let dx = 0; dx < width; dx++) {
      setPixelRGB(img, x + dx, y + dy, r, g, b);
    }
  }
}

/** Bresenham line with a square brush of the given width. */
export function stampLine(
  img: RGBImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width: number,
  r: number,
  g: number,
  b: number,
): void {
  let x = x0;
  let y = y0;
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    stampBrush(img, x, y, width, r, g, b);
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
}

/**
 * Scale source RGBA into dstW x dstH.
 *  - downscale (src larger on either axis): area-average (box filter over the
 *    exact source footprint of each destination pixel);
 *  - upscale or equal: nearest-neighbor.
 * Documented in README; this is the import path for PNG/JPEG files.
 */
export function scaleToSurface(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH * 4);
  const down = srcW > dstW || srcH > dstH;
  if (!down) {
    for (let y = 0; y < dstH; y++) {
      const sy = Math.min(srcH - 1, Math.floor((y * srcH) / dstH));
      for (let x = 0; x < dstW; x++) {
        const sx = Math.min(srcW - 1, Math.floor((x * srcW) / dstW));
        const s = (sy * srcW + sx) * 4;
        const d = (y * dstW + x) * 4;
        dst[d] = src[s];
        dst[d + 1] = src[s + 1];
        dst[d + 2] = src[s + 2];
        dst[d + 3] = 255;
      }
    }
    return dst;
  }
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor((y * srcH) / dstH);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * srcH) / dstH));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor((x * srcW) / dstW);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * srcW) / dstW));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        const rowOff = sy * srcW;
        for (let sx = x0; sx < x1; sx++) {
          const s = (rowOff + sx) * 4;
          r += src[s];
          g += src[s + 1];
          b += src[s + 2];
          n++;
        }
      }
      const d = (y * dstW + x) * 4;
      dst[d] = Math.round(r / n);
      dst[d + 1] = Math.round(g / n);
      dst[d + 2] = Math.round(b / n);
      dst[d + 3] = 255;
    }
  }
  return dst;
}