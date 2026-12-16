# AGENTS.md — debugging & maintenance guide for tfxt

## What this is

Browser-only Apple //e **temporal / beam-racing graphics editor** (TypeScript + Vite).
Modes beyond the standard 0–7: **X1** (per-scanline mode assignment), **X2** (mid-scanline
mode regions), **Y** (mid-scanline memory writes/switches), **Z** (60 FPS frame-switch
timeline). Renders video memory the way the hardware would — NTSC artifact color,
hybrid beam-racing modes — on a 560×384 canvas, verified pixel-for-pixel against
[jace](../jace) (Java, cycle-accurate).

- `src/core/` — the engine. **DOM-free TypeScript**, shared by the web app and the
  node/vitest suite. Never import DOM/browser APIs here.
- `src/web/` — the SPA (workflow view: SOURCE card + live-converted RESULT card;
  memory view; hybrid right panel for X/Y/Z).
- Web workers `src/web/convert.worker.ts` and `src/web/optimize.worker.ts` run the
  **same engine** off-thread. That's why the engine must stay DOM-free.
- `../jace` is the **ORACLE**. Never modify it. Cite its source for hardware facts
  (file:line citations live in `docs/DSK_EXPORT.md`, `docs/JACE_NOTES.md`).

## How to run / verify

```sh
npx vite              # dev server (port 5199 used locally; vite default 5173)
npx vite build        # production build -> dist/
npm run typecheck     # tsc --noEmit (core); web: npx tsc -p tsconfig.web.json --noEmit
npm test              # vitest run
```

- `node tools/compare/run.mjs` — refshot comparison vs jace captures. **Expect
  IDENTICAL**; any drift is a regression until proven intentional.
- `tools/visual-audit/` — renders PNGs for visual inspection.
- `tools/speed-profile/` — perf profiling (`bench.mjs`, `analyze-prof.mjs`).
- jace headless: `cd ../jace && mvn -q exec:java -Dexec.mainClass=jace.JaceLauncher -Dexec.args=--terminal`
  Commands: `insertdisk`, `reset`, `run`, `mem`, `memaux`, `qq`.
  **Slot 7 = SmartPort, slot 6 = Disk II (100% emulation).** Verify DSKs on slot 6.
- Deploy: push to `main` → `.github/workflows/pages.yml` builds with Vite and
  publishes `dist/` to GitHub Pages. Vite config sets `base: './'` (project-path
  hosting); don't break that.

## Architecture map

**src/core**
- `convert.ts` — per-mode RGB→memory converters; `solveMode4ScanlineViterbi`
  (mode 4), `solveDhgrScanlineViterbi` (modes 5/6, with `preserveBlackStrokes`).
- `optimize.ts` — X1/X2/Y/Z temporal synthesis (`optimizeZTemporal` etc.),
  `swapEvenMemoryRows` (Z interleave).
- `colors.ts` / `renderer.ts` — per-native-pixel Y'UV NTSC LUT render,
  `buildNtscPalettes`; perceptual (OKLab) color distance.
- `memory.ts`, `schedule.ts`, `types.ts` — memory images, scanline schedules,
  shared types. Also `dsk.ts` / `dsk-prodos-template.ts` for DSK export.

**src/web**
- `state.ts`, `workflow.ts` — app state and view orchestration.
- `preview.ts` — debounced **live convert** on every source edit (`sourceEdited()`,
  epoch-guarded timer; conversion runs in `convert.worker.ts`).
- `canvas.ts` — render + render-side overlays (X/Y pickers, drag handles).
- `hybridui.ts` — right panel (sub-screens, X strip, Y regions, Z carousel);
  spawns `optimize.worker.ts` for Auto-optimize.

**tools/dsk** — `display.asm` (6502 display program), `mk-volume.mjs` (ProDOS
volume writer), `build-display.sh`, `make-demo-dsk.mjs`, `verify-jace.sh`.

## Conversion invariants (hard-won)

- Error is **always measured at the mode's NATIVE resolution**. The only degrees of
  freedom are which bits turn on/off (+ the color nibble). Never collapse below
  native — the mode-5 "140x192" bug was a conversion-side prune, not a render bug.
- **Modes 5/6 (DHGR):** fine 1-px edges need the stroke-candidate bytes in
  `solveDhgrScanlineViterbi` **and** `preserveBlackStrokes: true` for dither algos.
  The black-stroke penalty is gated on true blackness (penalty only applies when
  the target pixel is black; see the `rowBlack` / `palLabFlat` checks in convert.ts).
- **Mode 3 (DGR):** 80 interleaved 7-px units; aux = even units, main = odd; the
  aux nibble needs the 1-bit rotation; diffusion uses `straddleOff=3`.
- Color distance is **perceptual (OKLab)**, not RGB.
- Render is **per-native-pixel with Y'UV NTSC LUTs** (jace large-table approach),
  NOT chunky 40/80-column approximation.

## DSK / disk invariants (hard-won)

- Export is a **ProDOS volume**: root dir = ProDOS system file + our `.SYSTEM` as
  the **first non-ProDOS root file** (ProDOS auto-runs it). Standard boot sector
  comes from the template — **do not author one**.
- ProDOS loads the program at `$2000`, then **relocates** it, freeing
  `$2000–$5FFF` for frame data.
- **Aux is loaded AFTER the MLI call returns** (RAMWRT-on copy loop), NOT during
  the MLI call. The RAMWRT-during-MLI trick was a jace SmartPort write-map
  artifact, not real-hardware behavior.
- Loader uses the **real ProDOS MLI `JSR $BF00` READ_BLOCK** on the Disk II path;
  `$C70A` is jace SmartPort firmware only. A DSK that boots on jace slot 7 but not
  on Apple2TS/ScullinSteel usually means the wrong MLI or a missing ProDOS
  boot sector / auto-run file.
- Grab **DEVNUM from `$BF30` early** — chain loaders clobber it.
- jace's SmartPort `boot0` consumes block 0's first byte (a sacrificial NOP); the
  Disk II path does not.
- The display program **self-relocates out of `$2000`** (to `$6000`) because
  ProDOS auto-run loads `.SYSTEM` at `$2000` and frame A would clobber it.
  PAGE2 VBL flip at 60 Hz — **swap every other vsync tick**, one soft-switch write
  per flip, zero per-field copying.
- **Verify on jace slot 6 (Disk II), not just slot 7** — slot 7 hides MLI and
  boot-chain differences.

## UI invariants

- Hybrid right panel; **X/Y overlays and drag handles live on the RENDER canvas**
  (not a third canvas).
- Z carousel = sub-screens with **complement feedback (2S − render)** plus optional
  interleave (`swapEvenMemoryRows`).
- Playback is **vsync-aligned** (`requestVideoFrameCallback`, falling back to rAF),
  advancing every other tick.
- Live convert fires on **every draw** — there is deliberately no dirty/gate
  check. Undo/redo must re-convert (they call `sourceEdited()`).

## Debugging playbook (symptom → where to look)

| Symptom | Look at |
|---|---|
| Vertical bands / stripes in solid color | Per-column error bias: aux/main pairing, nibble rotation, diffusion straddle — `convert.ts` modes 2/3 |
| 1-px lines vanish / 4-px blocks in mode 5 | Stroke candidates + `preserveBlackStrokes` — `convert.ts` `solveDhgrScanlineViterbi` |
| DSK boots on jace slot 7 but not Apple2TS/ScullinSteel | Wrong MLI (`$C70A` vs `$BF00`) or missing ProDOS boot sector / auto-run file — `tools/dsk/` |
| Aux wrong/black in DSK | Aux loaded during MLI instead of after (RAMWRT copy loop) — `display.asm` |
| Flickery Z | Feedback formula (must be `2S − render`) or off-vsync swap — `hybridui.ts` / playback loop |
| Draw doesn't update result | The `sourceEdited` gate was re-added; check `preview.ts` debounce/epoch guard |
| Stale result after undo | Undo path not calling `sourceEdited()` |

## Maintenance rules

- **Never edit `../jace`.** It is the reference oracle.
- Add a **vitest test for every conversion invariant** you touch; keep refshots
  IDENTICAL (`tools/compare/run.mjs`).
- Keep the engine **DOM-free** so workers and node can share it.
- Prefer boring fixes; cite jace source (file:line) for hardware facts.
- Docs live in `docs/` (`DSK_EXPORT.md`, `JACE_NOTES.md`, `MODE_STATUS.md`,
  `REFSHOTS.md`, …) — update them when behavior or format changes.