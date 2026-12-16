/**
 * Public type surface for the tfxt rendering core.
 *
 * HARD CONSTRAINT: this module (and everything under src/core) must never
 * import DOM/browser APIs. Output is plain typed arrays so the engine runs
 * in node tests and the browser alike.
 */

/** Monitor type. Per jace there is no separate RGB color table: the monitor
 *  option only gates the mode-6 per-byte hi-bit color/mono selection (see
 *  docs/JACE_NOTES.md §b/§c). Modes 2/4/5 render through the NTSC YIQ model
 *  either way. */
export type MonitorType = 'ntsc' | 'rgb';

/** Product-spec mode ids. 6 is "DHGR + hi-bit gating" (spec-only, no jace
 *  oracle); it is not derivable from soft switches — pass it explicitly. */
export type ModeId = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Modes usable inside X1/X2 hybrid schedules. Mode 7 is excluded: its
 *  4-buffer-rows-per-data-row geometry is incompatible with the per-scanline
 *  (192-row) schedule model. */
export type ScanlineModeId = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** 560x384 RGBA framebuffer. Every mode fills the full buffer. */
export interface Framebuffer {
  readonly width: 560;
  readonly height: 384;
  /** RGBA, 4 bytes per pixel, row-major. */
  readonly data: Uint8Array;
}

/** Soft-switch state (jace names; docs/JACE_NOTES.md §a). */
export interface SoftSwitchState {
  /** $C000/$C001 — page $0400-$07FF (+$2000-$3FFF when HIRES on) between main/aux by PAGE2 */
  store80: boolean;
  /** $C002/$C003 — CPU read bank $0200-$BFFF */
  ramReadAux: boolean;
  /** $C004/$C005 — CPU write bank $0200-$BFFF */
  ramWriteAux: boolean;
  /** $C006/$C007 — $C100-$CFFF ROM vs slot (state tracked, no video effect) */
  cxrom: boolean;
  /** $C008/$C009 — zero page + stack bank */
  altZp: boolean;
  /** $C00A/$C00B — $C300-$C3FF ROM vs slot (state tracked, no video effect) */
  slotC3Rom: boolean;
  /** $C00C/$C00D — 80-column display */
  col80: boolean;
  /** $C00E/$C00F — alternate character set (char map 3) */
  altCharset: boolean;
  /** $C050/$C051 — text mode */
  textOn: boolean;
  /** $C052/$C053 — mixed text+graphics */
  mixed: boolean;
  /** $C054/$C055 — video page 2 */
  page2: boolean;
  /** $C056/$C057 — hi-res */
  hires: boolean;
  /** $C05E(on)/$C05F(off) — double hi-res */
  dhires: boolean;
  /** $C05E(on)/$C05F(off) — AN3; aliases DHIRES at $C05E/$C05F */
  an3: boolean;
  /** $C07E(on)/$C07F(off) — I/O utility disable for the 80-column/AUX I/O state */
  ioudis: boolean;
}

export type SoftSwitchKey = keyof SoftSwitchState;

/** Full machine memory image (used for Z-timeline keyframes). */
export interface MemoryImage {
  main: Uint8Array;
  aux: Uint8Array;
  switches: SoftSwitchState;
}

/** One sparse memory write applied on top of the previous frame's state. */
export interface SparsePatch {
  bank: 'main' | 'aux';
  address: number;
  value: number;
}

/** Character-map selection for text rendering (docs/JACE_NOTES.md §d).
 *  'normal' = CHAR_MAP1 (flash off), 'flash' = CHAR_MAP2 (flash inverse on),
 *  'altcharset' = CHAR_MAP3. */
export type CharMapId = 'normal' | 'flash' | 'altcharset';

/** X1: per-scanline mode schedule (192 native scanlines). Spec-only: jace has
 *  no per-scanline mode state machine (JACE_NOTES §e). */
export interface X1Schedule {
  kind: 'x1';
  /** One mode per native scanline, length exactly 192. */
  modeByScanline: readonly ScanlineModeId[];
  /** Optional sub-screen identity per native scanline.  Used by X1 lo-res
   *  A/B temporal pages to keep complementary main/aux conversions separate
   *  instead of collapsing to one identical mode conversion. */
  subScreenByScanline?: readonly number[];
  /** Optional hardware page choice per native scanline (1 or 2).  Page 1 and
   *  page 2 are shared by same-family subframe pairs (text/GR/HGR). */
  pageByScanline?: readonly (1 | 2)[];
  /** Optional per-scanline char-map override (SPEC-ONLY): consecutive
   *  scanlines of one char cell may render from different char maps
   *  (normal/flash/altcharset), yielding composite "smashed" glyphs from the
   *  ROM set. Length exactly 192 when present; validated by x1Schedule.
   *  Static writer path only (the Y simulator governs its own char maps). */
  charMapByScanline?: readonly CharMapId[];
}

/** X2: mid-scanline segments. Each region must be at least 4 bytes wide
 *  (opcode execution time). Spec-only (partial oracle): the >=4-byte rule has
 *  no jace equivalent (JACE_NOTES §e). */
export interface X2Segment {
  /** First byte offset in the line (0..39). */
  startByte: number;
  /** Region width in bytes; must be >= 4. */
  width: number;
  mode: ScanlineModeId;
  /** Optional sub-screen identity for text/lo-res pages.  Sub-screen 0 maps
   *  to $0400-$07FF (or aux/main page 1); sub-screen 1 maps to
   *  $0800-$0BFF (or aux/main page 2). */
  subScreen?: number;
  /** Optional hardware page choice for this text/GR/HGR region. */
  page?: 1 | 2;
}

export interface X2Schedule {
  kind: 'x2';
  segments: readonly X2Segment[];
}

export type Schedule = X1Schedule | X2Schedule;

/** Z-timeline frame: memory image (keyframe) or sparse patch, plus optional
 *  schedule/char-map overrides. Patches apply cumulatively on the previous
 *  frame's state. 60 FPS playback rate is metadata for the UI. */
export interface TimelineFrameSpec {
  image?: MemoryImage;
  patch?: readonly SparsePatch[];
  switches?: Partial<SoftSwitchState>;
  schedule?: Schedule;
  charMap?: CharMapId;
  /** Mode Y mid-scanline events for this frame (Z timelines get mid-line
   *  effects; see the YEvent docs below and API.md "Mode Y"). */
  yEvents?: readonly YEvent[];
}

export interface Timeline {
  /** Playback rate; metadata for the UI only (product spec: 30). */
  fps: number;
  frames: readonly TimelineFrameSpec[];
}

/** Glyph source interface. glyph(charCode) returns 8 bytes, top scanline
 *  first; bit 0 = leftmost of 7 pixels, bit 7 always 0, 1 = ink
 *  (docs/JACE_NOTES.md §d). */
export interface GlyphSource {
  glyph(charCode: number): readonly number[];
}

/** Palette source interface: precomputed 4-phase x 128-pattern ARGB tables
 *  (docs/JACE_NOTES.md §c) plus monochrome and flat-16 colors. */
export interface PaletteSource {
  /** solidPaletteARGB[phase][pattern], ARGB (0xAARRGGBB as int). */
  readonly solidPaletteARGB: readonly (readonly number[])[];
  /** textPaletteARGB[phase][pattern] (text-friendly Y). */
  readonly textPaletteARGB: readonly (readonly number[])[];
  readonly blackARGB: number;
  readonly whiteARGB: number;
  /** flat 16-color RGB table (jace Palette.java; used only by mode 7 and as
   *  data for UI — never by the NTSC render path). */
  readonly flatPalette16RGB: readonly (readonly [number, number, number])[];
}

export interface RenderOptions {
  /** Render mode. Default 'auto': derive from soft switches (jace decode).
   *  Mode 6 must be passed explicitly (not derivable). */
  mode?: ModeId | 'auto';
  /** Monitor type; only affects mode 6 hi-bit gating. Default 'ntsc'. */
  monitor?: MonitorType;
  /** Character map for text modes. Default 'normal'. */
  charMap?: CharMapId;
  /** Use the text-friendly (TEXT) palette instead of SOLID. Default false. */
  textPalette?: boolean;
  glyphs?: GlyphSource;
  palette?: PaletteSource;
  /** Hybrid per-scanline / mid-scanline schedule (X1/X2). */
  schedule?: Schedule;
  /** Mode Y mid-scanline event stream. When present and non-empty, renderFrame
   *  runs the Y fetch simulator (simulateYFetch) for the frame and renders its
   *  per-scanline word state instead of the static writer loop. Empty/absent =
   *  byte-identical to the static path. SPEC-ONLY semantics (no jace oracle). */
  yEvents?: readonly YEvent[];
}

// ---- Mode Y event model (SPEC-ONLY; docs/MODE_Y_DESIGN.md) -----------------------

/** Mid-scanline memory write. Applied AFTER the fetch of its tick, so it is
 *  visible only to fetches at tick > event tick (byte-granular visibility). */
export interface YWriteEvent {
  scanline: number; // native 0..191
  tick: number; // 0..64 within the line
  kind: 'write';
  payload: { bank: 'main' | 'aux'; address: number; value: number };
}

/** Soft-switch change. Honors the delay queue: applied at the START of
 *  tick (eventTick + delay), i.e. visible to the fetch of that tick. Mode
 *  changes take effect on subsequent scanlines (the line's decode is fixed
 *  at line start, jace semantics); bank/page routing effects (PAGE2, HIRES
 *  via row addressing) apply to subsequent fetches of the same line. */
export interface YSwitchEvent {
  scanline: number;
  tick: number;
  kind: 'switch';
  payload: { key: SoftSwitchKey; on: boolean };
}

/** Char-map / source-bank override for subsequent fetches of the line
 *  (glyph bashing: e.g. flip to aux bank + flash char map mid-scanline).
 *  Applied AFTER the fetch of its tick. charMap affects text modes (0/1)
 *  glyph lookup; bank affects mode-0 char-byte source only (documented). */
export interface YSourceEvent {
  scanline: number;
  tick: number;
  kind: 'source';
  payload: { charMap?: CharMapId; bank?: 'main' | 'aux' };
}

export type YEvent = YWriteEvent | YSwitchEvent | YSourceEvent;
export type YEventKind = YEvent['kind'];