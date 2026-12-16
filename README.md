# tfxt

A browser-based graphics editor for Apple //e *temporal* graphics: modes beyond
the standard 0–7 that race the beam — **X1** (per-scanline mode assignment),
**X2** (mid-scanline mode regions), **Y** (mid-scanline memory writes/switches),
and **Z** (60 FPS frame-switch timelines). It renders Apple II video memory the
way the hardware would — NTSC artifact colors, hybrid beam-racing modes — on a
560×384 canvas, verified pixel-for-pixel against the cycle-accurate
[jace](https://github.com/whscullin/jace) emulator. No back end: everything
runs client-side, and the engine is DOM-free TypeScript shared with a node test
suite.

## TRY IT NOW

**[Try it now](https://badvision.github.io/tfxt/)** — runs entirely in your
browser, no install.

## Drawing and live conversion

The app opens in the **workflow** view: a **SOURCE** card (free natural-color
RGB surface) beside a **RESULT** card (the mode render). Draw with pencil,
eraser, eyedropper, brush widths 1–4, color sliders, and a palette/swatch grid,
or **import** a PNG/JPEG (or drag-drop it in). Every edit re-converts RGB into
the selected mode live — greedy or dithering, artifact-aware — so you see the
NTSC result as you paint. The topbar switches between the workflow view and a
**memory** view where you paint video memory directly (text, lo-res, hi-res,
DHGR, mode 7, with per-mode tools), plus save/load of `tfxt-memory-v1` JSON and
PNG export of the current frame.

## Modes and the hybrid right panel

The mode picker covers **0–7** plus an `auto` option that derives the mode from
the soft switches (TEXT/MIXED/HIRES/DHIRES/80COL/PAGE2/80STORE are toggleable
and kept in sync with the preset buttons). The **hybrid right panel** adds the
temporal modes:

- **Sub-screens** — up to four (A, B, C, …), each with its own mode and color.
- **X — scanline pick** — a 192-row strip; click or drag to assign a sub-screen
  per scanline (X1), with engine validation on every commit.
- **Y — regions** — mid-scanline memory events: writes, soft-switch flips, and
  glyph-source smashes, each with scanline/tick fields, validated by a
  cycle-based fetch simulator.
- **Z — carousel** — the 2–4 frame carousel (one frame per sub-screen) with
  play/scrub at 60 FPS, plus a **Z interleave** toggle for the optimized
  timeline.

**Auto-optimize** runs off-thread (web workers) and synthesizes the temporal
representation itself — X1 schedules, X2 segmentations, Y events, and Z
timelines — from the RGB source, with error/cost metrics. The direction is
intentional: you draw naturally and the engine picks the representation.

## Export

**Export DSK** writes a self-booting ProDOS `.po` image (the render embedded,
with a 6502 boot program that displays it); Z-timeline exports use `tfxt.po`,
static frames `tfxt-static.po`. In jace, mount it and boot from **slot 6** (or
slot 7) drive.

## Run locally

```sh
npm install
npx vite          # dev server -> http://localhost:5173
npx vite build    # production build -> dist/
```

Tests/typechecks: `npm test`, `npm run typecheck`,
`npx tsc -p tsconfig.web.json --noEmit`.

## Deploy

Pushing to `main` runs `.github/workflows/pages.yml`, which builds with Vite
and publishes `dist/` to GitHub Pages. The Vite config sets `base: './'` so the
site works from a project path like `https://badvision.github.io/tfxt/`.