# tfxt core — public API

DOM-free rendering core for the Apple //e's esoteric graphics modes. Everything
under `src/core/` imports nothing browser-specific; output is plain typed arrays,
so the same code runs in node (tests) and the browser (UI, built later on top of
this surface).

Import everything from the package entry: `import { renderFrame, AppleIIMemory } from './core/index.ts'`
(or the built package). Re-exports are listed below.

## Provenance legend

- **jace-exact** — ported from the jace emulator source and verified against
  `docs/JACE_NOTES.md` (which cites jace file + line for every claim).
- **spec-only** — defined by the product spec with no jace oracle (jace does not
  implement the feature). Marked `SPEC-ONLY` in code comments; behavior may need
  revisiting if an oracle ever appears.
- **provisional** — placeholder data/algorithm shipped so tests pass without the
  real data files; replaced automatically when `src/core/data/*.json` validate.

---

## Framebuffer

```ts
interface Framebuffer {
  readonly width: 560;
  readonly height: 384;
  readonly data: Uint8Array; // RGBA, 4 bytes/px, row-major
}
```

**jace-exact geometry** (except mode 7, spec-only): the //e renders 192 native
scanlines; every mode draws each native line into 2 buffer rows (double-height
aspect), always filling the full 560x384 buffer regardless of mode.

Constants: `BUFFER_WIDTH` (560), `BUFFER_HEIGHT` (384), `NATIVE_LINES` (192),
`BYTES_PER_PIXEL` (4), `MODE_GEOMETRY`, `mode7PixelX(k)` (spec-only; x of mode-7
pixel k via cumulative rounding of 3.5px cells).

`MODE_GEOMETRY: readonly ModeGeometry[]` — explicit per-mode mapping table:

| mode | pixel W×H (buffer px) | data rows | bytes/row | note |
|---|---|---|---|---|
| 0 | 14×16 | 192 | 40 | text 40col, char cell |
| 1 | 7×16 | 192 | 40 | text 80col, char cell |
| 2 | 14×8 | 192 | 40 | lo-res cell (48 half-rows) |
| 3 | 7×8 | 192 | 40 | double lo-res cell |
| 4 | 2×2 | 192 | 40 | hi-res pixel |
| 5 | 1×2 | 192 | 40 | DHGR pixel |
| 6 | 1×2 | 192 | 40 | DHGR + hi-bit gating (spec-only gating) |
| 7 | 3.5×2 | 96 | 80 | chunky; 4 buffer rows per data row (spec-only) |

## Rendering

```ts
type ModeId = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
type MonitorType = 'ntsc' | 'rgb';
type CharMapId = 'normal' | 'flash' | 'altcharset';

interface RenderOptions {
  mode?: ModeId | 'auto';   // default 'auto' (derive from soft switches)
  monitor?: MonitorType;    // default 'ntsc'; affects mode 6 hi-bit gating only
  charMap?: CharMapId;      // default 'normal'
  textPalette?: boolean;    // use TEXT palette instead of SOLID; default false
  glyphs?: GlyphSource;     // default: loadGlyphSource()
  palette?: PaletteSource;  // default: loadPaletteSource()
  schedule?: Schedule;      // X1/X2 hybrid (spec-only)
  yEvents?: readonly YEvent[];   // Mode Y mid-scanline stream (spec-only)
}

function renderFrame(mem: AppleIIMemory, options?: RenderOptions): Framebuffer;
function deriveMode(mem: AppleIIMemory): ModeId | 'mixed';
function getPixel(fb: Framebuffer, x: number, y: number): [r, g, b, a];
```

Mode 6 is **not derivable** from soft switches (it is DHGR rendering plus the
spec's hi-bit color/mono gating); pass `{ mode: 6 }` explicitly.

**Framebuffer contract:** `renderFrame` allocates and returns a fresh
framebuffer on every call and writes **every pixel of every row on every
path** (text, lo-res, hi-res, DHGR, mode 7; dither, exact-fill, and
hue-faithful-policy fills alike): RGB and alpha are fully written, so a
buffer can never carry bytes from a previous render. The engine never reuses
an output buffer; callers that pool a `Uint8Array` across `putImageData`
calls must clear or overwrite it themselves. The pin
`consecutive conversions leave no stale pixels in the framebuffer` enforces
full-frame writes (alpha 255 everywhere, re-render determinism, and edge
columns equal to the memory-driven emit expectation across consecutive
conversions). Note for viewers: the DHGR last-word tail (add=0 inject) is
memory-driven and content-dependent — a solid fill's x=558/559 columns show
the tail color of that fill's own word, which can coincide with another
fill's field color without being stale data.

`deriveMode` is **jace-exact**: textOn → 0/1 (col80), mixed → `'mixed'`,
col80+dhires+hires → 5, col80+dhires → 3, hires → 4, else 2. `'mixed'` renders
the top 160 scanlines in the graphics mode and the bottom in text (jace
behavior); with an X1 schedule attached, the schedule wins per scanline.

Mode selection summary:

- Modes 0–5: **jace-exact** ports of `VideoNTSC`/`VideoDHGR` (word packing,
  28-bit straddle injection, char maps, HGR_TO_DHGR pair table, lo-res nibble
  halves, aux/main interleave). The lo-res artifact-color model (absolute-position
  nibble deposit, straddle/add tails, 4-px phase rotation) is resolved in
  JACE_NOTES §c. See JACE_NOTES §a–§d.
- Line edges, jace-exact per-line render: word 0 has no previous straddle
  source and word 19's tail inject uses add 0 (`add = (s < 19) ? scanline[s+1]
  & 7 : 0`, VideoNTSC.java), so the straddle-only head/tail columns stay at
  their zero-window values — matching the jace captures, which leave those
  edge columns unwritten. On solid white the convert-side uniform-row choice
  keeps the head white; only the x=559 column may darken.
- Convert (modes 5/6): beyond the per-slot search, a uniform-row fallback
  scores solid-stable reps (the tiled word stream through the full emit window,
  inject bits included) over the whole row; a flat rep is adopted only when it
  beats the decided row outright, so solid fills convert to all-on bytes
  everywhere while patterned content keeps per-slot decisions.
- Mode 6: DHGR pixel path is jace-exact; the per-byte hi-bit color/mono gating
  is **spec-only** (jace gates only the mode-5 path under HIRES+MIXED; there is
  no jace oracle for "mode 6 as a mode"). With `monitor: 'ntsc'` mode 6 renders
  identically to mode 5.
- Mode 7: **spec-only** (not implemented by reference emulators). 96 data rows ×
  80 bytes linear from $0400 (layout choice documented in `geometry.ts`); each
  byte = two 4-bit pixels (high nibble left), flat 16-color palette, no artifact
  color, 4 buffer rows per data row.
- X1/X2/Z: **spec-only** (see below).

## Memory + soft switches

```ts
const MEM_SIZE = 0x10000;

class AppleIIMemory {
  readonly main: Uint8Array;      // 64 KiB
  readonly aux: Uint8Array;       // 64 KiB
  readonly switches: SoftSwitchState;
  constructor(main?, aux?, switches?: Partial<SoftSwitchState>);
  read(addr: number): number;              // CPU read (RAM/soft-switch space)
  write(addr: number, value: number): void; // CPU write
  readVideo(bank: 'main' | 'aux', addr: number): number; // 80STORE/HIRES/PAGE2-aware video read
  accessSwitch(addr: number, isWrite: boolean): number;  // soft-switch access result bit
  readStatus(addr: number): number;        // $C01x/$C07F status read
  snapshot(): MemoryImage;
  applyPatch(bank: 'main' | 'aux', address: number, value: number): void;
}

function defaultSwitches(): SoftSwitchState;
const SOFT_SWITCHES: readonly SwitchDef[]; // off/on address, key, trigger, status addr
```

Implemented soft switches (**jace-exact** addresses/names per JACE_NOTES §a;
`SwitchDef = { off, on, key, trigger: 'write' | 'any', status }`):

| off | on | key | effect |
|---|---|---|---|
| $C000 | $C001 | `store80` | 80STORE: video page $0400–$07FF (+$2000–$3FFF w/ HIRES) from main vs aux |
| $C002 | $C003 | `ramReadAux` | CPU reads $0200–$BFFF from aux |
| $C004 | $C005 | `ramWriteAux` | CPU writes $0200–$BFFF to aux |
| $C006 | $C007 | `cxrom` | $C100–$CFFF ROM vs slot (state tracked) |
| $C008 | $C009 | `altZp` | zero page + stack bank |
| $C00A | $C00B | `slotC3Rom` | $C300–$C3FF ROM vs slot (state tracked) |
| $C00C | $C00D | `col80` | 80-column display |
| $C00E | $C00F | `altCharset` | alternate character set (char map 3) |
| $C050 | $C051 | `textOn` | text mode |
| $C052 | $C053 | `mixed` | mixed text+graphics |
| $C054 | $C055 | `page2` | video page 2 |
| $C056 | $C057 | `hires` | hi-res |
| $C05E | $C05F | `dhires` | double hi-res (note inverted addresses) |

`SoftSwitchState` carries all thirteen as booleans. `read`/`write` dispatch RAM
access through `ramReadAux`/`ramWriteAux`/`altZp`; `accessSwitch`/`readStatus`
model the $C05x/$C01x/$C07x switch space. Video addressing (page/bank/main-aux
selection per mode) is done by the renderer via `readVideo` + the offset tables
below — the renderer never trusts raw addresses for video data.

Tables (**jace-exact**, `tables.ts`): `CHAR_MAP1/2/3` (screen→ROM char maps:
normal / flash-inverse / altcharset), `textOffset(y)`, `hiresOffset(y)` (the
interleaved $0400/$2000/+40 row layouts), `byteDoubler(b)` (hi-res byte →
14-bit doubled pattern), `HGR_TO_DHGR`, `HGR_TO_DHGR_BW` (pair tables),
`TIMING` (informational cycle constants; the renderer is scanline-based, not
cycle-based).

## Hybrid schedules (X1/X2) — SPEC-ONLY

jace has no per-scanline mode state machine and no region model (JACE_NOTES §e);
these types exist solely for the product spec's X1/X2/Z features.

```ts
type ScanlineModeId = 0 | 1 | 2 | 3 | 4 | 5 | 6; // mode 7 excluded (geometry)

interface X1Schedule {
  kind: 'x1';
  modeByScanline: readonly ScanlineModeId[]; // len 192
  subScreenByScanline?: readonly number[]; // optional sub-screen identity, len 192
  pageByScanline?: readonly (1 | 2)[]; // shared family page pair, len 192
}

interface X2Segment {
  startByte: number;
  width: number;
  mode: ScanlineModeId;
  subScreen?: number; // sub-frame identity within a shared family pair
  page?: 1 | 2; // $0400/$0800 text/GR or $2000/$4000 HGR/DHGR pair
}
interface X2Schedule { kind: 'x2'; segments: readonly X2Segment[]; }

type Schedule = X1Schedule | X2Schedule;

function x1Schedule(
  modeByScanline: readonly ScanlineModeId[],
  charMapByScanline?: readonly CharMapId[],
  subScreenByScanline?: readonly number[],
): X1Schedule;
function x2Schedule(segments: readonly X2Segment[]): X2Schedule;
function validateSchedule(schedule: Schedule): void; // throws ScheduleError
class ScheduleError extends Error {}
const X2_MIN_WIDTH = 4; // opcode-execution minimum region width
function scheduleModeForScanline(schedule: Schedule, y: number): ScanlineModeId | undefined;
function scheduleModeForByte(schedule: Schedule, x: number): ScanlineModeId | undefined;
```

- X1: one mode per native scanline (length exactly 192, values 0–6). Each
  scanline renders entirely in its mode.
- X2: mid-scanline segments; every region must be ≥ 4 bytes wide
  (`X2_MIN_WIDTH`), otherwise `x2Schedule`/`validateSchedule` throw
  `ScheduleError`. Bytes outside all segments render black. Per-word packing
  follows the segment containing the word's first byte (DHIRES-on modes
  3/5/6 use the 3-bit straddle stream, DHIRES-off modes 0-2/4 the 2-bit one);
  word-aligned (even) segment
  starts pack cleanly, odd starts are a documented approximation.
- Mode 6 segments gate hi-bit color/mono only when `monitor: 'rgb'` (same
  spec-only caveat as standalone mode 6).

## Timelines (Z) — SPEC-ONLY

```ts
interface MemoryImage { main: Uint8Array; aux: Uint8Array; switches: SoftSwitchState; }
interface SparsePatch { bank: 'main' | 'aux'; address: number; value: number; }

interface TimelineFrameSpec {
  image?: MemoryImage;                    // keyframe: replace all state
  patch?: readonly SparsePatch[];         // applied on previous frame state
  switches?: Partial<SoftSwitchState>;    // switch deltas
  schedule?: Schedule;                    // per-frame X1/X2 override
  charMap?: CharMapId;
  yEvents?: readonly YEvent[];                 // Mode Y stream for this frame
}

interface Timeline { fps: number; frames: readonly TimelineFrameSpec[]; }

function renderTimeline(timeline: Timeline, options?: RenderOptions): Framebuffer[];
const Z_PLAYBACK_FPS = 60; // metadata for the UI; core never times anything
```

Frames render in order; `image` frames reset state, `patch`/`switches` frames
apply cumulatively on top. `fps` is metadata only (product spec: 60). Mode Z
(60 FPS pseudo-color switching between modes) is expressed as a Timeline whose
frames carry different `schedule`/`mode`-relevant switches.

## Mode Y (mid-scanline events) — SPEC-ONLY

```ts
interface YWriteEvent {
  scanline: number;              // native 0..191
  tick: number;                  // 0..64 within the line
  kind: 'write';
  payload: { bank: 'main' | 'aux'; address: number; value: number };
}
interface YSwitchEvent {
  scanline: number; tick: number; kind: 'switch';
  payload: { key: SoftSwitchKey; on: boolean };
}
interface YSourceEvent {
  scanline: number; tick: number; kind: 'source';
  payload: { charMap?: CharMapId; bank?: 'main' | 'aux' };
}
type YEvent = YWriteEvent | YSwitchEvent | YSourceEvent;

function simulateYFetch(
  mem: AppleIIMemory,
  events?: readonly YEvent[],
  options?: YFetchOptions,      // { mode?, schedule?, charMap?, glyphs? }
): YScanlineOutput[];           // 192 x { words, colorActive, useColor, wordHires?, mode }
class YFetchError extends Error {}
const TICKS_PER_LINE = 65;      // jace Video.java:57-62
const FETCH_WINDOW = 40;        // ticks 0..39 fetch bytes 0..39
const HBLANK_TICKS = 25;        // ticks 40..64 (no fetches modeled; events still apply)
const VISIBLE_LINES = 192;
```

`renderFrame(mem, { yEvents })` runs `simulateYFetch` once per frame and renders
its per-scanline word state instead of the static writer loop. Absent or empty
`yEvents` is **byte-identical** to the static path (pinned by tests). The
simulator never mutates the caller's memory or switches (internal working copy).
`TimelineFrameSpec.yEvents` gives each Z frame its own mid-line effects.

Timing semantics (fetch-simulator model, not CPU-exact execution):

- **Write/source events** apply AFTER the fetch of their tick: a write at tick
  T is visible to fetches at tick > T only (byte-granular visibility). Text
  modes fetch char pairs at even ticks, so a mid-line change lands at the next
  pair fetch (2 chars), not the single char at tick T.
- **Switch events** honor the delay queue (jace SoftSwitches delays: TEXT/MIXED
  = 2 ticks, PAGE2/HIRES = 1, others 0): applied at the START of tick
  T + delay, so the fetch of that tick sees the new state. Mode-affecting
  switches (TEXT/MIXED/80COL/HIRES-decode) take effect on subsequent
  scanlines (the line's decode is fixed at line start); routing effects
  (PAGE2, source bank) apply to subsequent fetches of the same line.
- **Mode 7 is excluded** (different geometry: 96 data rows x 80 bytes);
  `renderFrame` returns the mode-7 image regardless of `yEvents`.
- X1/X2 schedules compose: the schedule picks per-scanline/per-byte modes,
  Y events mutate the fetch stream within those modes.

Invalid events (scanline/tick out of range, bad bank/key/charMap, value > 0xff)
throw `YFetchError` from `simulateYFetch` and from `renderFrame`.

**Provenance: SPEC-ONLY.** jace has no oracle for Y (no mechanism alters video
data mid-fetch beyond ordinary CPU writes racing the fetch; JACE_NOTES §e).
Fetch *timing* constants come from jace; the event model is the product spec's.
Full design rationale: `docs/MODE_Y_DESIGN.md`.

## Glyph + palette sources

```ts
interface GlyphSource { glyph(charCode: number): readonly number[]; } // 8 bytes, bit 0 = leftmost, 1 = ink

interface PaletteSource {
  readonly solidPaletteARGB: readonly (readonly number[])[]; // [phase 0..3][pattern 0..127]
  readonly textPaletteARGB: readonly (readonly number[])[];
  readonly blackARGB: number;
  readonly whiteARGB: number;
  readonly flatPalette16RGB: readonly (readonly [number, number, number])[]; // mode 7 + UI data
}

function loadGlyphSource(): GlyphSource;   // real JSON if present+valid, else provisional
function loadPaletteSource(): PaletteSource;
function usingRealGlyphs(): boolean;
function usingRealPalettes(): boolean;
function glyphSourceFromJson(json: unknown): GlyphSource | null;   // null = invalid
function paletteSourceFromJson(json: unknown): PaletteSource | null;
function provisionalGlyphSource(): GlyphSource;  // outlined-box placeholder per code
const PROVISIONAL_GLYPH_BYTES: readonly number[];
function provisionalPaletteSource(): PaletteSource;
function yiqToRgb(y: number, i: number, q: number): [number, number, number];
function buildNtscPalettes(yiq, maxI?, maxQ?, maxLevel?): { solid: number[][]; text: number[][] };
function setPixel(data: Uint8Array, offset: number, argb: number): void;
const PROVISIONAL_YIQ, PROVISIONAL_FLAT16, PROVISIONAL_MAX_I/Q/LEVEL,
      PROVISIONAL_LEVEL_WEIGHTS, PROVISIONAL_BLACK_ARGB, PROVISIONAL_WHITE_ARGB;
```

Data files (owned by another worker — the core imports, never writes):

- `src/core/data/textrom.json` — `{"format":"apple2-textrom-v1","glyphs":[256×8 bytes]}`,
  bit 0 = leftmost pixel, bit 7 always 0, 1 = ink (JACE_NOTES §d).
- `src/core/data/palettes.json` — `{"format":"jace-colors-v1", ...}` jace-exact
  color data (schema self-describing).

Loading is defensive: missing/invalid/malformed files fall back to the
provisional implementations and `usingReal*()` reports false. Provisional
palette = jace's NTSC artifact-color algorithm (YIQ table + solid/text tables,
**jace-exact** algorithm per JACE_NOTES §c) with provisional YIQ constants;
provisional glyphs = identical outlined box for every code (structure-only).

## RGB -> mode conversion

- `convertImage(src: Framebuffer, options?: ConvertOptions): MemoryImage` —
  quantizes a 560x384 RGBA image into target mode memory (graphics modes
  2-7; text modes 0/1 use the two-stage greedy below) with the same per-byte
  state machine the renderer uses, under a greedy or dithering search (`algorithm`: `nearest` |
  `floydsteinberg` | `atkinson` | `bayer4` | `bayer8`, default `nearest`;
  `monitor` only gates mode-6 hi-bit; `palette`/`glyphs` override sources).
  The returned `MemoryImage` switches auto-derive the target mode for modes
  2-5; mode 6 needs explicit `{ mode: 6 }` and mode 7 `{ mode: 7 }` (neither
  is derivable from soft switches).
- `convertErrorOf(src, img: MemoryImage, options?: { mode?, monitor? }):
  ConvertError` — renders `img` back and reports the exact per-pixel error
  `{ mean, max, perRow }` (0-255 per-channel absolute; perRow = 384 entries).
- `memoryFromImage(img: MemoryImage): AppleIIMemory` — loads banks + switch
  state into a live memory model.
- `adjustSource(pixels: Uint8Array, adj: SourceAdjust): Uint8Array` —
  pre-conversion source adjustment (OutlawEditor `ColorAdjust` port, see
  `docs/OUTLAW_NOTES.md` §4); also exposed as `ConvertOptions.adjust` and
  applied by `convertImage` to the source before any scoring or diffusion.
  `SourceAdjust = { brightness?, contrast?, saturation?, hue? }`, each a
  double in [-1, 1] (hue is a fraction of a full turn). Stages apply in
  Outlaw's order, each clamped to [0, 1] before the next:
  1. brightness (additive, per channel): `c' = c + b`
  2. contrast (pivot at mid-gray): `c' = (c - 0.5) * (1 + k) + 0.5`
  3. saturation (luma-referenced mix, Rec.709 luma
     `L = 0.212671*R + 0.715260*G + 0.072269*B`): `c' = L + (c - L) * (1 + s)`
  4. hue: rotation in HSL space (`h' = h + hue`, fraction of a turn).
  Alpha is copied untouched; a new buffer is returned. Only saturation is
  luminance-preserving; brightness and contrast shift luma directly. With
  `adjust` omitted, `convertImage` is byte-identical to the unadjusted path.

Search design: per unit (lo-res/dlo-res cell, hi-res word pair, DHGR 7-px
group, mode-7 nibble) each candidate byte is applied in place, re-deposited
through the shared `WRITERS`, and scored through `emitScanline` restricted to
the unit's own columns. Dithering diffuses per-pixel error across buffer rows
(Floyd-Steinberg 7/16 + 3/16/5/16/1/16; Atkinson 6x1/8; Bayer ordered bias
+/-24). Conversion is deterministic; converting an exact mode-7 render is
lossless.

Gray fields (hi-res modes 4-6): jace's phase table gives every 7-bit byte
pattern four distinct artifact hues (green/orange/purple/blue across the
color-clock phases), so a neutral gray source cannot be rendered as a
two-hue complementary dither inside hi-res memory - every candidate byte
emits all four hues within its unit. `nearest`/`floydsteinberg` therefore
approximate gray with an artifact-color mixture; mode 4 keeps mean luma
within ~3/255 of the source, modes 5/6 skew darker because the artifact
palette's luma centroid sits below mid-gray. This is a palette-semantics
limitation, not a search bug; revisit if the solid/text phase tables change.

Diffusion / search notes (probe-verified): (1) deposited residuals and the
accumulated error buffer are clamped to +/-64 per channel (classic FS
clipping). Without the clamp, unit-granular decisions cannot absorb a
mixed unit's residual intra-unit, error piles up along row edges and
flips downstream black regions white (blotches on stroke art). (2) The
two-pass coordinate searches (mode 3 aux/main nibbles, mode 4 b1/b2
bytes) track pass 2's own best and apply it explicitly: comparing pass 2
against pass 1's bestErr with strict `<` left memory at the LAST
evaluated candidate whenever nothing beat pass 1, so the rendered word
differed from the scored one (white over fully-black units: 748-1263 px
blobs adjacent to saturated regions and ring counters). (3) With correct
per-unit search, error diffusion does not beat nearest on any surveyed
source (smooth noise, radial, color blocks, stroke art); the dither
algorithms remain available as bounded-overhead variants (test pins
<=1.25x on a noisy gradient). (4) Sources whose period is finer than the
mode unit (1px stripes, 2px checker) are unrepresentable at any
granularity: white-on-black frac stays high by representability while
bad pixels never connect into blobs (test locks blob < 400).

Text modes (0/1, ASCII art): `algorithm` must be `nearest`; anything else
throws `ConvertValidationError` (the UI should disable those combos up
front). Two-stage per-cell greedy: stage 1 picks, per char cell (mode 0:
14x16, mode 1: 7x16 buffer px), the candidate code — 0x20-0x7F (normal)
plus 0xA0-0xFF (inverse video: the classic Apple II high-bit mechanism,
stored code | 0x80 swaps ink/paper; verified empirically: 0xC1 renders as
the inverse of 0x41, 0xA0 as 100% ink) — whose *rendered* cell minimizes
per-pixel luma error
against the source (luma = (77r+150g+29b)>>8; ties to the lowest code).
Masks are derived empirically, not from the raw ROM bitmap: every candidate
code is rendered once through the REAL text path (renderFrame with the
mode's switches and CHAR_MAP1) as a uniform screen, and each cell's
rendered luma becomes that code's mask (cached per glyph source + mode).
Deriving from the render makes the fit immune to char-map inverse
conventions: under the real char ROM + CHAR_MAP1 some codes display as
inverse content relative to naive ASCII expectations, and the mask records
exactly what a cell with that code draws, whatever polarity the writers
apply. Stage 2 picks fg = nearest text-palette color to the source mean
over the chosen glyph's inked pixels (inked = mask luma < 128); bg is the
fixed white paper by construction. Because the jace-faithful text render is
monochrome (showBW -> black/white), fg has no pixel effect: it is exposed
via `ConvertOptions.fgOut` (Int32Array, cols*24 ARGB entries) as an
editor-layer annotation value.
Known text-render limits (verified by probes, not guessed):
*- The inverse half supplies dense ink (0xA0 = 100% ink), so the combined
*  text metric (below) gives solid-black sources a near-zero mean and solid
*  white sources the space code; thin strokes on black get inked glyphs
*  along the stroke (structural-miss penalty). Selection is
*  source-polarity sensitive (tests pin this).
*- Mode 0 packs char pairs through HGR_TO_DHGR_BW with a straddle carry,
*  so a cell's rendered pixels depend slightly on its pair partner;
*  uniform-screen masks approximate this context exactly only for uniform
*  screens. Mode 1 packs four raw 7-bit rows per word (no carry).
*- Text renders leave buffer column 559 unwritten (black in the framebuffer)
*  in every mode-0/1 frame; convertErrorOf includes it as a constant
*  ~0.46 mean floor for text modes.

Text error metric (stage-1 fit and `convertErrorOf().textMean` share one
function): per cell, a pixel term of |srcLuma - rendLuma| weighted by
`underWeight` (source inked, render paper) / `overWeight` (source paper,
render inked) / 1 (agree); plus `structuralMissPenalty` when a zero-ink
glyph renders an inked cell; plus `cellWeight` x a coverage term =
|inked-fraction difference| x 255 at `coverageGranularity` ('cell' or the
mean of four quadrants). Defaults: under 2, over 1, cellWeight 0.5,
structural 255, granularity 'cell'. Configurable via
`ConvertOptions.textError` and `convertErrorOf` options; negative or
non-finite values throw `ConvertValidationError`. The coverage term lets
sub-cell structure (shifted strokes) score even when pixel alignment is
imperfect. `textMean` is reported only for text modes 0/1; graphics keep
the symmetric mean/max/perRow.

Error-model tolerances (all in `TextErrorOptions`, defaults shown):
`coverageTolerance` **0** (deadband off by default: the coverage term charges
`max(0, |renderedFrac - sourceFrac| x 255 - coverageTolerance)`. The
acceptance harness showed a deadband of 24 worsened stroke-art mode-1
textMean 2.28 -> 2.30 with no gain elsewhere while the shape-tolerance pins
pass without it; the knob remains for experimentation),
`bandBalance` **true** (the band ink-balance post-pass below; false forces
pure per-cell greedy selection),
`diffuse` **false** (experimental Floyd-Steinberg residual across cell
boundaries; empirically harmful for text - the cell is the minimum renderable
unit and the coverage term already dithers tonal sources by density-matching:
probe-measured gradient cost +1.8/255 mean luma with diffusion vs +1.2
without, while stripe-source band balance degrades ~1.5:1 -> ~2.3:1 - kept
as a documented knob, off by default).

After per-cell glyph choice a **band ink-balance post-pass** runs, scoped to
sources where >= 25% of char cells fall in the mask ink-fraction gap
(~0.37-0.63; stripe/checker patterns qualify at ~100%, sparse or blocky
sources at <= 3% and are skipped - on those the mix of few gap cells shifts
band ink the wrong way: stroke-art mode-1 even band 132 -> 78 px,
color-blocks textMean +1.9). For gap cells (no mask within GAP_EPS of the
source coverage) it mixes the best low/high-coverage masks across the
column-parity band so band ink tracks the source; cuts the vstripes mode-1
band ratio from ~3.0:1 to ~1.2:1 and checker2 from ~1.8:1 to ~1.0:1. Pinned
both directions by the band-balance scope gate tests in convert.test.ts.

Shape-tolerance pins (convert.test.ts): a vertical line one cell-column off
the bar still selects the {|,!,l,1} class in mode 1; diagonal strokes never
distort to dense (inverse-half) masks. Caveat: with the empirical CHAR_MAP1
masks a 1px diagonal selects sparse punctuation rather than {/,\} outright -
{/,\}-class membership is mask-shape dependent; the enforced invariant is
no-distortion-to-dense-masks.

Mode-1 band-ink imbalance is representability, not a bank bug (audited):
the glyph mask set cannot place ink on arbitrary column parity inside a
7-px cell, so thin strokes spill across even/odd buffer bands (a
parity-restricted stripe source renders ~1.6:1, not 1:1; sparse thin
strokes worse). Evidence: converter bank handling is exactly symmetric
  (parity-flipped sources mirror the band split within ~1% - the coverage-mix
post-pass breaks exact mirror symmetry; renderer
column->bank parity matches the converter's even->aux / odd->main), and
per-cell ink is preserved (max 36 of 112 cell px on 1-px stripes). Pinned
by the vstripes band test + mirror test in convert.test.ts.

Output switches: `textOn` (+ `col80` for mode 1); char map = normal;
page-1 text layout (`textOffset`). Mode 1 stores left cells in aux, right
cells in main.
`convertErrorOf` accepts the same `glyphs` override so error measurement
uses the conversion's font.

### Constant-region isotropic policy (modes 2-6)

`convertImage` post-processes constant-colour blocks (28x8 px, 56x8 for mode
4, 28x16 for lo-res) that would render as vertical banding through jace's
emit model. Candidates per block, each measured through the real emit model
with the metrics restricted to each 28-px word's clean window (head/tail
straddle columns show neighbour colours and are not content banding):

- `flat`: one palette colour fills the block (exact when the source matches
  a hardware colour);
- `checker1`: unit-scale checker between the two candidate reps whose
  linear-light 50/50 mean lands closest to the source, split by row parity;
- `ordered<S>`: diagonal offset tiles (S = 4 or 8 at quarter/three-quarter
  density), column- and row-balanced so phase means stay flat.
- `parityTexture`: when no single 50/50 pair brackets the source hue, split
  row parities between two bracketing pairs: an isotropic, hue-faithful
  ordered texture.

Pair and tile candidates failing a hue-faithfulness gate (rendered hue more
than 30 deg off a saturated source, or achromatic pairs for chromatic
sources) are never adopted even when inside deltaE tolerance; the fallback
leg respects the same gate. A uniform render already inside tolerance wins
over texture legs, keeping boundary columns matched to the interior (isotropic
texture adds hardware straddle mixing at word tails, measured 17 luma on
mode 5).

A candidate is adopted when the block's column modulation stays under the
6-luma stripe threshold and its phase-averaged rendered colour matches the
source within OKLab deltaE 0.12; the lowest per-pixel error wins. Mode 6
writes set the hi bit so solid colours use the color region (no artifact
mixing on RGB monitors).

Blocks with no in-tolerance candidate fall back to the least-modulated
non-banded candidate (deltaE breaks 1-luma modulation ties): stripes are
suppressed at the cost of some colour accuracy (`fallback:` specs,
`PolicyReport.fallback` count). Blocks where even the least-modulated
candidate still bands - mode 4's inherent 28-px artifact phase, for one -
keep the uniform rep and are reported as hardware-faithful banding (jace
itself renders uniform phase-emissive memory banded at the 28-px fetch
period).

`ConvertOptions.policyOut` (PolicyReport) reports per conversion:
`isotropic` / `fallback` / `banded` block counts; `isoSpec` lists adopted
specs when any block adopted one; `isoBestDE` / `isoBestMod` are the best
phase deltaE and column modulation seen across evaluated candidates, so a
caller can see how close a blocked block came to tolerance.
`ConvertOptions.constantRegionPolicy = false` skips the policy (A/B evidence
renders).

**Known residual - mode-4 carry-phase memory drift.** Mode 4's byte search
replays the hi-res carry bit (`replayCarry`) across each memory row's units,
so the byte pattern a row settles on can phase-shift between rows (a white
fill's row 3 holds one extra distinct byte value than rows 0-2). This is a
memory-image artifact only: the carry chain is intra-row and identical in
jace, and the rendered result stays flat (column and row means uniform; the
solid-white gate passes). Do not "fix" it by forcing identical bytes across
rows - that breaks the carry-consistent byte choices the solid-white and
stripe gates pin. Treat per-row phase differences in mode-4 constant fills as
expected.

## Auto-optimizers (temporal modes)

The editor FINDS the representation; the UI never hand-builds schedules,
events or timelines. All four are SPEC-ONLY in provenance (no jace oracle for
X1/X2/Y/Z — see JACE_NOTES §e); every reported `error` is render-exact
(the composed result is rendered through the real render path and diffed).

- `optimizeX1(src: Framebuffer, opts?: { candidateModes?: readonly
  ScanlineModeId[]; glyphs?: GlyphSource }): OptimizeResult<X1Schedule>` —
  choice minimizing total nearest-conversion error. For the default candidate
  set `[2,3,4,5,6]`, per-row argmin over per-mode `convertErrorOf().perRow`
  is the schedule choice for the ground-truth composed render. Lo-res mode-2
  and mode-3 layouts merge in independent 4-native-row low/high bands so
  alternating fine vertical detail is retained in the main/aux nibbles.
  `cost.writes` = bank bytes committed into the composed image.
- `optimizeX2(src, opts?: { candidateModes?; maxSegmentsPerScanline?; glyphs? }):
  OptimizeResult<X2Schedule>` — mid-scanline segmentation (global across
  scanlines by type), regions >= `X2_MIN_WIDTH` bytes, word-aligned
  boundaries, via DP over byte partitions; costs from per-column errors of
  the per-mode conversions. `maxSegmentsPerScanline` default 10 (40/4);
  `cost.segments` = region count; error <= X1's on the same source (strictly
  more freedom; tested on striped sources).
- `optimizeY(src, opts?: { baseMode?: 2 | 3; maxEvents?: number }):
  OptimizeResult<readonly YEvent[]>` — per-scanline mid-line PAGE2
  alternation for a lo-res base: the PAGE2 strip (cells 20..39, fetched after
  tick 19) is optimized per text row; each enabled scanline emits two switch
  events (page2 on at tick 19, off at tick 63) so the two fetch windows read
  their own strip. The strip is preloaded into the composed image banks
  (`cost.writes` = 0; `cost.events` = switch count, <= `maxEvents`, default
  384; rows are enabled biggest-benefit-first when the budget is smaller).
  Why Y is the honest tool only for mid-line data alteration: any static
  byte-per-line control X1/X2 already reach is not new pixels for Y; Y's
  value is timing-exact mid-line changes (bank/page alternation, glyph
  bashing) that a single per-line byte set cannot express with one memory
  image. Error <= the single-mode baseline (the optimized candidate space
  contains the baseline bytes).
- `optimizeZ(src, opts?: { frames?: number; candidateVariants?: number }):
  OptimizeResult<Timeline>` — greedy K-frame temporal blend over convert
  variants (`Z_VARIANTS`, cheap modes first); the per-pixel temporal mean of
  the rendered frames approximates src better than any single frame on
  out-of-palette sources (tested). `frames` default 4, `candidateVariants`
  default 4 (prefix of the 8-entry variant list); `frames` may not exceed
  `candidateVariants`. `cost.frames` = K. The returned Timeline renders via
  `renderTimeline` (frames are full keyframe images; 60 FPS is metadata).

`OptimizeResult<T>` = `{ result: T; image?: MemoryImage; error: ConvertError;
cost: CostStats }`. `image` carries the composed memory where the result
alone is not renderable (X1/X2/Y: render with `renderFrame(memoryFromImage(
result.image), { schedule })` / `{ yEvents }`); Z timelines are self-contained.
`CostStats` = `{ writes; events?; segments?; frames? }` (see per-optimizer
notes). Invalid options throw `OptimizeError` (typed, exported).

`candidateModes` may include text modes 0|1 (defaults unchanged `[2,4,5,6]`),
so a source can optimize per row between text art and graphics rows (e.g.
glyph-art body rows over hi-res edge rows; tested). `glyphs` overrides the
font for the per-mode conversions. Text-mode strips share addresses with the
lo-res strips (and 0/1 share them with each other in main), so mixing them
with graphics candidates is compose-order dependent; the reported `error`
stays render-exact ground truth either way.

## Per-scanline char maps: charMapByScanline (SPEC-ONLY)

`X1Schedule.charMapByScanline?: readonly CharMapId[]` (length exactly 192,
validated by `x1Schedule` / `validateSchedule`) lets consecutive scanlines of
one char cell render from different char maps (normal/flash/altcharset): the
static writer path swaps the context char map per scanline, so the 8 rows of
a cell can compose from different ROM glyph sets - composite "smashed"
glyphs from the ROM set. Static writer path only; the Y simulator governs
its own char maps.

Why bank-based VERTICAL glyph smashing is NOT achievable (honest note, jace
sources): the char generator fetches char CODE bytes from RAM per pair
(VideoDHGR.java:556-571 `displayText` reads `rowAddress + xOffset` from
main/aux), maps them through `currentCharMap` (VideoDHGR.java:552-554
`getFontChar`), then selects the ROM row with `Font.getByte(c, yOffset)`
(core/Font.java:36-42: `font[c][yOffset]`, a precomputed 256x8 table).
`yOffset = y & 7` comes from the video scanline counter (VideoDHGR.java:562),
never from memory: no RAM-readable or RAM-writable value changes which ROM
row a cell row reads. Mid-line memory writes can only change the char codes
fetched at later ticks (horizontal effects - Y's write/switch events), and a
char-map switch changes which glyph set a code maps to (per-scanline, above).
Stacking glyph rows from different banks into one cell would require the
char generator's row index to jump mid-row; no memory-controlled input does
that. Achievable instead: (a) the per-scanline char-map override above
(vertical composite smashing within the ROM set); (b) mid-line bank/charMap
switches for horizontal effects (Y); (c) per-cell glyph choice via text
conversion stage 1.

## Testing invariants

- Every mode yields a 560×384 RGBA framebuffer with opaque alpha (255).
- Soft-switch dispatch: 80STORE/HIRES/PAGE2 read paths select the correct bank/page.
- Fill-based geometry tests per mode (byte pattern → expected buffer coordinates).
- DHGR aux/main even/odd interleave, 80-byte rows, jace 28-bit word formula.
- X1 per-scanline output; X2 ≥4-byte validation and segment boundaries; Z frame
  order and cumulative patches.
- Conversion: dithering reduces mean error vs nearest on a noisy gradient;
  auto-derived render equals explicit-mode render; mode-7 round-trip lossless.
- Optimizers: X1 per-row argmin equals the separable lower bound (exact);
  X2 error <= X1 with word-aligned >=4-byte segments; Y events within budget
  and error <= single-mode baseline; Z 2-frame blend beats the best single
  frame; each optimizer completes 560x384 under ~3s.
- Text modes: box/uniform-art round-trips near-exactly in modes 0/1;
  non-`nearest` algorithms throw `ConvertValidationError`; `fgOut` filled.
- charMapByScanline: length/value validation; one cell's rows render from
  two char maps; X1 text candidates mix with graphics rows on banded
  sources.