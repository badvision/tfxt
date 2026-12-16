/**
 * Pixel -> buffer geometry. The framebuffer is always 560x384 RGBA; every
 * mode's unique scanlines (192, or 96 for mode 7) are shown double-height
 * (the Apple // displays the same image on both interlaced NTSC fields).
 *
 * Mapping table (buffer pixels per mode pixel/cell):
 *
 *  Mode  0 text 40col : char cell 14x16  (40 cols x 14 = 560; 24 rows x 16 = 384)
 *  Mode  1 text 80col : char cell  7x16  (80 cols x  7 = 560)
 *  Mode  2 lo-res     : cell      14x8   (40 cells x 14 = 560; 48 half-rows x 8 = 384)
 *  Mode  3 dlo-res    : cell       7x8   (80 cells x  7 = 560)
 *  Mode  4 hi-res     : pixel      2x2   (280 x 2 = 560; 192 x 2 = 384)
 *  Mode  5/6 DHGR     : pixel      1x2   (560 x 1 = 560)
 *  Mode  7 chunky     : pixel    3.5x2   (160 x 3.5 = 560; 96 unique rows x 4 = 384)
 *
 * Modes 0-6 are rendered as 192 native scanlines through the jace NTSC
 * pipeline (renderer.ts) and each scanline occupies 2 buffer rows. Mode 7
 * bypasses that pipeline: 96 data rows, each occupying 4 buffer rows
 * (2 native scanlines double-height x 2), pixels 3.5 px wide via cumulative
 * rounding (widths alternate 4,3,4,3...).
 *
 * Mode 7 memory layout is a SPEC-ONLY choice (no jace oracle): 96 rows of
 * 80 bytes linearly from $0400 (row r at $0400 + r*80). See API.md.
 */

import type { ModeId } from './types.ts';

export const BUFFER_WIDTH = 560;
export const BUFFER_HEIGHT = 384;
export const NATIVE_LINES = 192;

/** Buffer bytes per pixel. */
export const BYTES_PER_PIXEL = 4;

export interface ModeGeometry {
  readonly mode: ModeId;
  /** Buffer pixels per mode pixel horizontally. */
  readonly pixelWidth: number;
  /** Buffer pixels per unique data row vertically (mode 7: 4; others: 2). */
  readonly rowsPerData: number;
  /** Unique data rows. */
  readonly dataRows: number;
  /** Bytes per data row. */
  readonly bytesPerRow: number;
  readonly note: string;
}

export const MODE_GEOMETRY: readonly ModeGeometry[] = [
  { mode: 0, pixelWidth: 14, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'text 40col: char cell 14x16' },
  { mode: 1, pixelWidth: 7, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'text 80col: char cell 7x16' },
  { mode: 2, pixelWidth: 14, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'lo-res: cell 14x8, 48 half-rows' },
  { mode: 3, pixelWidth: 7, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'double lo-res: cell 7x8' },
  { mode: 4, pixelWidth: 2, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'hi-res: pixel 2x2' },
  { mode: 5, pixelWidth: 1, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'DHGR: pixel 1x2' },
  { mode: 6, pixelWidth: 1, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: 'DHGR + hi-bit gating: pixel 1x2' },
  { mode: 7, pixelWidth: 3.5, rowsPerData: 4, dataRows: 96, bytesPerRow: 80, note: 'chunky: pixel 3.5x2 (4 buffer rows per data row)' },
];

/** x-coordinate of mode-7 pixel k (0..160) in buffer pixels: round(k*3.5).
 *  Cell widths alternate 4,3,4,3... and sum to 560. */
export function mode7PixelX(k: number): number {
  return Math.round(k * 3.5);
}