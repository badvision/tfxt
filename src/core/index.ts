/**
 * tfxt rendering core — public API.
 *
 * DOM-free: no document/window/canvas imports anywhere under src/core.
 * Output is plain typed arrays; runs in node tests and the browser alike.
 *
 * See src/core/API.md for the full documented surface.
 */

export { AppleIIMemory, defaultSwitches, SOFT_SWITCHES, MEM_SIZE } from './memory.ts';
export { renderFrame, getPixel } from './renderer.ts';
export { deriveMode, switchesForScanlineMode } from './modes.ts';
export {
  convertImage,
  convertErrorOf,
  memoryFromImage,
  complementFeedbackPair,
  ConvertValidationError,
  hsvHuePerceptual,
} from './convert.ts';
export type { ConvertAlgorithm, ConvertMode, ConvertOptions, ConvertError } from './convert.ts';
export { adjustSource } from './color.ts';
export { blurRenderedDistance, blurFlatDistance, blurTiledDistance, BLUR_SIGMA, BLUR_RADIUS } from './blur.ts';
export type { BlurTarget } from './blur.ts';
export type { SourceAdjust } from './color.ts';
export { optimizeX1, optimizeX2, optimizeY, optimizeZ, optimizeZTemporal, swapEvenMemoryRows, OptimizeError } from './optimize.ts';
export type { OptimizeResult, CostStats } from './optimize.ts';
export type { DerivedMode } from './modes.ts';
export {
  x1Schedule,
  x2Schedule,
  validateSchedule,
  scheduleModeForScanline,
  scheduleModeForByte,
  scheduleSubScreenForByte,
  schedulePageForScanline,
  schedulePageForByte,
  ScheduleError,
  X2_MIN_WIDTH,
} from './schedule.ts';
export { renderTimeline, Z_PLAYBACK_FPS } from './timeline.ts';
export { buildDsk, serializeDskPayload, DSK_SIZE, DSK_MAGIC } from './dsk.ts';
export type { DskExportInput } from './dsk.ts';
export { simulateYFetch, YFetchError, TICKS_PER_LINE, FETCH_WINDOW, HBLANK_TICKS, VISIBLE_LINES } from './yfetch.ts';
export type { YMode, YFetchOptions, YScanlineOutput } from './yfetch.ts';
export { loadGlyphSource, loadPaletteSource, usingRealGlyphs, usingRealPalettes } from './data-loader.ts';
export { provisionalGlyphSource, PROVISIONAL_GLYPH_BYTES, glyphSourceFromJson } from './glyphs.ts';
export {
  provisionalPaletteSource,
  paletteSourceFromJson,
  buildNtscPalettes,
  yiqToRgb,
  setPixel,
  PROVISIONAL_YIQ,
  PROVISIONAL_FLAT16,
} from './palettes.ts';
export {
  BUFFER_WIDTH,
  BUFFER_HEIGHT,
  NATIVE_LINES,
  MODE_GEOMETRY,
  mode7PixelX,
} from './geometry.ts';
export type { ModeGeometry } from './geometry.ts';
export { byteDoubler, textOffset, hiresOffset, CHAR_MAP1, CHAR_MAP2, CHAR_MAP3, TIMING } from './tables.ts';
export type {
  Framebuffer,
  RenderOptions,
  ModeId,
  ScanlineModeId,
  MonitorType,
  CharMapId,
  SoftSwitchState,
  SoftSwitchKey,
  MemoryImage,
  SparsePatch,
  Timeline,
  TimelineFrameSpec,
  Schedule,
  X1Schedule,
  X2Schedule,
  X2Segment,
  GlyphSource,
  PaletteSource,
  YEvent,
  YWriteEvent,
  YSwitchEvent,
  YSourceEvent,
  YEventKind,
} from './types.ts';