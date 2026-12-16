# tfxt web editor

Vanilla TS + Canvas 2D editor for the tfxt Apple //e temporal-graphics
engine (`src/core`). All browser code lives here; the engine stays DOM-free
and is imported via relative paths (`../core/index.ts`).

## Run

```sh
npx vite            # dev server from the repo root (http://localhost:5173)
npx vite build      # production build -> dist/
npx tsc -p tsconfig.web.json --noEmit   # typecheck (root tsconfig also
                                        # covers src/web via globals.d.ts)
```

## Layout

- `index.html` (repo root) → `src/web/main.ts`
- `state.ts` — memory + render options + tool state, snapshot undo stack
  (32 deep), Z-timeline frames, sparse-patch capture, rAF-coalesced notify
- `paint.ts` — pure (node-testable) buffer-pixel → memory hit-testing and
  byte writes for every mode; address math mirrors the engine's video
  scanner (`rowAddressFor` + writer bank usage)
- `render.ts` — framebuffer → canvas blit; live render or timeline cache
- `rgb.ts` — pure natural-RGB surface helpers (createRGBImage, stampLine,
  fillRGB, scaleToSurface import scaling)
- `workflow.ts` — default workflow view: SOURCE (RGB) card with drawing
  tools + RESULT (mode render) card with live preview
- `preview.ts` — debounced RGB -> memory -> render preview pipeline + vsync-aligned result-panel playback
- `hybridui.ts` — hybrid right panel: submodes, X scanline strip, Y regions, Z carousel + auto-optimize
- `optimize.worker.ts` — off-thread X1/X2/Y/Z optimization
- `fileio.ts` — memory save/load (JSON), PNG export

## What works

- **Canvas**: 560×384 `renderFrame` output, live re-render on every edit;
  wheel zoom, "tall pixels" 2:1 aspect toggle (default square-screen);
  the full screen is reachable at any zoom (scrolling wrapper).
- **Modes**: picker 0–7 plus `auto` (derive from soft switches via
  `deriveMode`). Preset buttons 0–7 set the right soft-switch combo
  (TEXT/MIXED/HIRES/DHIRES/80COL/PAGE2/80STORE checkboxes stay in sync and
  are individually toggleable). Monitor NTSC/RGB toggle; mode 6 shows a
  hint that RGB is needed for hi-bit gating. Char map (normal/flash/
  altcharset) and text-palette options.
- **Painting** (edits go to memory; rendering stays derived):
  - Text (0/1): type-to-place char code (first char of the field), hi-bit
    checkbox; mode 1 routes even columns to aux / odd to main as the
    scanner reads them.
  - Lo-res (2/3): 16-color palette; low nibble = top 4 scanlines of the
    text row, high = bottom 4.
  - Hi-res (4): bit pencil at the correct non-linear DRAM offset
    (`hiresOffset`), inverting the engine's 2-bit straddle word packing;
    "attribute bit" checkbox paints bit 7.
  - DHGR (5/6): bit pencil honoring the aux/main interleave (each byte
    feeds 7 contiguous pixels), inverting the 3-bit straddle.
  - Mode 7: 4-bit nibble pairs in the linear `$0400 + r*80` layout.
  - Pencil/eraser, undo (Ctrl/Cmd+Z, one entry per stroke), clear-page.
- **X1**: paint a mode per native scanline (192-row strip); engine
  validation (`x1Schedule`) runs on every commit. A **char-map brush**
  (brush select: mode / char map, then normal/flash/altcharset) paints
  per-scanline `charMapByScanline` overrides — consecutive rows of a char
  cell can render from different ROM glyph sets (the spec's glyph-row-smash
  path, SPEC-ONLY); overridden rows show a white notch in the strip, and
  Clear resets modes AND overrides.
- **X2**: drag across 40 byte cells to assign mid-scanline modes; runs
  under the engine's 4-byte minimum are widened automatically (with a
  note) and `ScheduleError` messages surface inline.
- **Mode Y events** (`yui.ts`): editable mid-scanline event list — write
  (bank + hex address/value), switch (key + on, delay queue honored by the
  engine), source (charMap/bank glyph-bash primitive) — each with scanline
  (0..191) and tick (0..64) fields, add/delete/reorder, and an
  "apply in render" toggle that feeds `RenderOptions.yEvents`. Validation
  runs the engine's `simulateYFetch`; `YFetchError` messages surface inline
  and the last good frame stays on screen. A "glyph smash preset" loads the
  product-spec example (mode 0, scanline 60: source flip to aux, flip back
  to main + flash map, then a mid-line write). Z frames capture the event
  list (`TimelineFrameSpec.yEvents`).
- **Z timeline**: keyframe (full snapshot), patch (sparse diff since the
  previous frame + switch deltas), reorder/delete, play at 60 FPS, scrub.
  Frames render through `renderTimeline`; playback walks the cursor.
- **File I/O**: save/load `tfxt-memory-v1` JSON (64 KiB main + aux as hex
  + soft-switch state); export the current frame as 560×384 PNG.
Keyboard: `p`/`e` tool switch, Ctrl/Cmd+Z undo.


## Workflow view (default)

The app opens in the **workflow** layout (topbar buttons switch between
`workflow` and `memory`): two cards side by side.

- **SOURCE (RGB)** — a free natural-color surface, `state.rgb`,
  an `RGBImage { width: 560, height: 384, data: RGBA Uint8Array }`.
  Tools: pencil (current color), eraser (opaque black), eyedropper (pick
  from the surface, then returns to pencil), brush width 1-4 px, free r/g/b
  sliders + number inputs, swatch grid (the engine's flat 16-color palette +
  black/white), fill and clear buttons, undo/redo with a stack separate from
  memory undo (Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z or Ctrl+Y while here).
  "import image" (or drag-drop) accepts PNG/JPEG and replaces the surface
  with an undo point; downscaling uses area-average box filtering,
  upscaling nearest-neighbor (`scaleToSurface` in rgb.ts, node-tested).
- **Patterns gallery** — the "patterns" button in the source toolbar opens
  a small menu of deterministic test images generated in pure typed-array
  code (`patterns.ts`, no assets); each pick replaces the surface as ONE
  RGB undo point and re-triggers the live preview: stroke art (white
  text-like strokes + blue curve on black), 1-px vertical stripes (column
  test), fine 2-px checkerboard, radial white->black gradient, and
  color-on-black hue blocks + curves. The same generators back the node
  characterization harness (`characterize.ts`: `npx tsx
  src/web/characterize.ts`): a pattern x mode x algorithm sweep whose gate
  = blot check (mean < 24, bad-pixel fraction < 0.5%, largest blob < 400)
  on super-cell patterns in graphics modes + the mode-1 even/odd band check
  on all patterns; vstripes/checker2 graphics rows are informational
  (sub-cell period is unrepresentable by construction). Exits non-zero
  while any gated assertion fails.
- **RESULT (mode render)** — `convertImage` of the source rendered through
  `renderFrame`, updated live: debounced 110 ms after the last stroke (and
  immediately on knob changes), plus a full-quality idle re-conversion at
  700 ms. If a full conversion exceeds ~500 ms the preview shows a
  provisional `nearest` render, flags it (`preview: nearest — full: <algo>`)
  and reads `error: n/a (slow)` instead of stale stats; the selected
  algorithm's full conversion then continues in `convert.worker.ts`
  (off the main thread) and swaps the canvas + real stats in when it posts
  back, clearing the flag. Mode 0/1/2/3/4/5/6/7 selects (6/7 passed explicitly - not
  derivable; 0/1 = ASCII-art text), monitor NTSC/RGB, algorithm
  `nearest`/`floydsteinberg`/`atkinson`/`bayer4`/`bayer8`.
- **Adjustment sliders** — brightness/contrast/saturation/hue, each
  [-1, 1] (hue = fraction of a turn), live-applied through
  `ConvertOptions.adjust` (the engine's `adjustSource`, OutlawEditor
  `ColorAdjust` port) before scoring/diffusion. Slider ids
  `adj-brightness`/`adj-contrast`/`adj-saturation`/`adj-hue` with
  `adj-*-val` readouts; `#adj-reset` restores neutral. Neutral omits
  `adjust` entirely, so output stays byte-identical to the no-adjust
  path (core pin).
- **ASCII-art path (modes 0/1)**: the same live preview + Apply pipeline,
  backed by the engine's two-stage greedy text conversion (per-cell glyph
  luminance fit over the full candidate range — 0x20..0x7F normal codes
  plus 0xA0..0xFF inverse-video codes, so dense-ink cells are reachable —
  then fg pick; jace-faithful text render is monochrome, so `fgOut` stays
  an editor-layer annotation with no UI yet).
  Because text modes honor `nearest` ONLY (other algorithms throw
  `ConvertValidationError`), the algorithm select LOCKS to `nearest` while
  the target is 0/1: other options are disabled with an explanatory
  tooltip, and switching the target to a text mode pulls the state's
  algorithm back to `nearest`. A combo forced via direct state writes
  (e.g. mode 0 + bayer4) surfaces the engine's error message inline in the
  error line instead of crashing.
- **Error line** under the result canvas: `convertErrorOf` stats
  (`mean`/`max` per-pixel error, colored by mean: green < 8, yellow < 24,
  red above) plus the conversion time; engine validation failures render
  here as a message instead of crashing.
- **Apply to memory** commits the preview conversion (banks + switch
  state) as ONE undoable action and switches to the memory view; the RGB
  surface stays intact for further edits.

The memory view keeps the classic paint-to-memory workflow described
below, plus collapsible drawers for tools, soft switches, mode, X1/X2
schedules, Mode Y, the Z timeline and the auto-optimizers. The status line
shows the hovered pixel's RGB in both views (memory view samples the
rendered framebuffer); PNG export exports the displayed view.

## Auto-optimize

The "AUTO-OPTIMIZE" panel (right column, collapsible "knobs" drawer) lets
the engine FIND the temporal representation; nothing is hand-built:

- **X1** `optimizeX1` → replaces the X1/X2 schedule state with a
  per-scanline mode schedule (192 entries) and enables it; cost = `writes`
  (bank bytes committed into the composed image).
- **X2** `optimizeX2` → replaces the schedule state with a mid-scanline
  segment schedule (regions ≥ 4 bytes); cost = `segments · writes`.
- **Y** `optimizeY` → replaces the Y event list (mid-line PAGE2 switch
  events) and enables Y; cost = `events · writes` (writes are 0 — the PAGE2
  strip is preloaded into the composed image).
- **Z** `optimizeZ` → replaces the timeline frames (full keyframe images);
  cost = `frames`. Playback renders them through `renderTimeline`.

Knobs: candidate modes 0/1/2/3/4/5/6 (default 2,4,5,6; 0/1/3 opt-in —
  text candidates let a source optimize per row between glyph-art and
  graphics rows), X2 maxSegmentsPerScanline 1–10 (default 10), Y baseMode
  2/3 (default 3) and maxEvents (default 384), Z frames (default 4, ≤
  candidateVariants).

Each row shows a render-exact error chip (green mean < 8, yellow < 24, red
above — same thresholds as Convert) plus its cost line; engine
`OptimizeError` validation messages (e.g. bad Z frame count or empty
candidates) appear inline in the chip and never crash the app.

Apply semantics: each button atomically replaces only its representation
state (schedule / yEvents / timelineFrames). The optimizer's composed
MemoryImage is NOT applied to memory — the canvas shows current memory
under the new representation; run Convert RGB -> memory first for
meaningful bytes. These replaces have **no undo** (the undo stack covers
memory snapshots only).

## Notes / deviations

- **Bank routing**: the engine's video scanner reads *physical* main/aux
  directly (CPU-side 80STORE/RAMWRT remapping never affects video), so
  paint targets follow the scanner: page selection is `PAGE2 && !80STORE`
  (page 1 `$0400`/`$2000` vs page 2 `$0800`/`$4000`), and DHGR/DLGR paint
  the aux or main byte each pixel belongs to. There is no user-selectable
  write bank because there is nothing for it to route to.
- **Straddle approximation**: hires/DHGR pixel→bit inversion ignores the
  attribute-carry shift inside `HGR_TO_DHGR`; ink lands within ~1 pixel of
  the click (the NTSC artifact phase is a rendering effect, not geometry).
- **Mixed mode** (`auto` → mixed): painting targets the lo-res graphics
  half; the text half is reachable by toggling switches or picking a mode.
- Mode 7 and X1/X2 are spec-only (no emulator oracle) — they render and
  edit, but nothing external validates them.
- **Mode Y** is SPEC-ONLY (no emulator oracle — nothing external validates
  Y rendering; see docs/MODE_Y_DESIGN.md). Observed engine semantics the UI
  relies on: write/source events apply after their tick's fetch; in text
  modes a char-pair word is finalized by re-reading both bytes at the odd
  tick, so a write lands in its own pair's cell (2 chars) regardless of
  where in the pair the tick falls; in single-byte modes (hires/DHGR)
  visibility is byte-granular (a write to byte B is seen only by fetches at
  tick > event tick). Switch events queue with the jace delays.
- Undo is memory+switches only (not schedules/timeline frames).
- **NTSC monitor ceiling**: under the `ntsc` monitor model, uniform fills
  render as jace-faithful per-pixel phase stripes (all-white source ->
  render mean ~145, not 255); the flat RGB color model for modes 2-6 is a
  renderer feature gap, not a convert bug (the monitor option only gates
  mode-6 hi-bit color-vs-mono selection, per the engine docs).

## Engine API

Code targets only the exports of `src/core/index.ts`: `AppleIIMemory`,
`renderFrame`, `deriveMode`, `x1Schedule`/`x2Schedule`/`ScheduleError`/
`X2_MIN_WIDTH`, `simulateYFetch`/`YFetchError`, `renderTimeline`/
`Z_PLAYBACK_FPS`, `loadPaletteSource`, `textOffset`/`hiresOffset`/
`mode7PixelX`, buffer constants, and the types. No gaps were hit. `main.ts`
also exposes `window.tfxt = { state, view, notify, preview }` as a debug
hook for smoke tests.