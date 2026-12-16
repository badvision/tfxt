# tfxt Conversion Speed Profile

Measured on Node `v22.12.0` (Apple Silicon arm64) against `tools/test-patterns/photo-mixed.png` (`560x384` RGBA).
Each cell ran 1 warmup pass followed by 3 timed runs (or 1 timed run when warmup exceeded `2000 ms`).

## 1. `convertImage` Wall-Clock Latency (ms/frame)

| Mode | `nearest` | `floydsteinberg` | `atkinson` | `bayer8` |
| --- | ---: | ---: | ---: | ---: |
| **m0** (Text 40) | 164.35 ms (3 runs) | unsupported | unsupported | unsupported |
| **m1** (Text 80) | 203.12 ms (3 runs) | unsupported | unsupported | unsupported |
| **m2** (Lo-Res) | 157.51 ms (3 runs) | 168.11 ms (3 runs) | 157.16 ms (3 runs) | 260.02 ms (3 runs) |
| **m3** (Double Lo-Res) | 264.18 ms (3 runs) | 251.30 ms (3 runs) | 257.74 ms (3 runs) | 379.41 ms (3 runs) |
| **m4** (Hi-Res) | 2421.49 ms (1 run) | 2114.46 ms (1 run) | 2130.58 ms (1 run) | 2508.38 ms (1 run) |
| **m5** (Double Hi-Res) | 415.60 ms (3 runs) | 359.45 ms (3 runs) | 371.20 ms (3 runs) | 490.96 ms (3 runs) |
| **m6** (DHGR Mixed) | 379.16 ms (3 runs) | 360.46 ms (3 runs) | 366.75 ms (3 runs) | 489.78 ms (3 runs) |
| **m7** (160x192x16) | 70.03 ms (3 runs) | 44.68 ms (3 runs) | 42.49 ms (3 runs) | 177.93 ms (3 runs) |

Notes:
- Modes 0 and 1 only accept `'nearest'` (`ConvertValidationError` for other algorithms).
- First-ever `m5`/`m6` call in a process pays a one-time ~90 ms cost for `dhgrSolutionsFor` (`src/core/convert.ts:1069`), which is cached module-wide afterward.
- `bayer8` adds **~85–130 ms** over `nearest`/`floydsteinberg`/`atkinson` in every graphics mode (see `srgbChannelToLinear` hotspot below).

---

## 2. Web UI Invocation & Pipeline Overhead (`src/web/`)

- **Main-thread synchronous conversion first (`src/web/preview.ts:153-202`, `runPreview`)**:
  - `runPreview(full)` always executes `convertImage(...)` **synchronously on the main thread** first (unless `!full && !knobsChanged && preview.convertMs > 500`, in which case it drops directly to `'nearest'`).
  - If the synchronous run takes `> FALLBACK_MS` (`500 ms`) and `algo !== 'nearest'`, `runPreview` **re-runs `convertImage(..., 'nearest')` synchronously on the main thread** on the same tick. In Mode 4 (~2.1–2.5 s for all algorithms including `'nearest'`), a non-`nearest` conversion stalls the main thread for **~4.5 s** (slow algo + `'nearest'` fallback) before posting to the worker.
  - When `ms <= 500`, `runPreview` also runs `convertErrorOf(...)` synchronously on the main thread (which performs a full `renderFrame` pass).
- **Web Worker fallback (`src/web/preview.ts:70-95`, `src/web/convert.worker.ts:51-70`)**:
  - Only used when `preview.fallback` is triggered (`ms > 500 ms`).
  - `worker.postMessage({ id: epoch, src: state.rgb.data, opts })` structured-clones the `860,160`-byte `Uint8Array` on every job.
  - The worker runs `convertImage`, `convertErrorOf` (a full `renderFrame`), and `renderFrame` again.
- **Input / slider / mouse-move triggers (`src/web/workflow.ts`)**:
  - **Canvas painting (`pointermove` -> `srcPaint` at `workflow.ts:112-117`)**: Does **not** call `convertImage` on every mouse move; it calls `sourceEdited()` (`preview.ts:136-146`), which debounces with `DEBOUNCE_MS = 110 ms` (`runPreview(false)`) and `IDLE_MS = 700 ms` (`runPreview(true)`). However, `srcPaint` calls `notify()` on every `pointermove`.
  - **Adjustment sliders (`workflow.ts:331-337`)**: The `brightness`, `contrast`, `saturation`, and `hue` `<input type="range">` listeners bind to the **`input` event** and call `refreshPreview()` (`runPreview(true)`) **synchronously on every drag tick with no debounce**. Dragging any slider in Mode 4 or Mode 5/6 blocks the main thread on every event.
- **Extra copies & duplicate work**:
  - `blit(canvas, fb)` (`src/web/render.ts:43-49`) copies `fb.data` into `new Uint8ClampedArray(fb.data)` (`860,160` bytes) + `new ImageData(...)` on every canvas blit.
  - `applyPreview()` (`src/web/preview.ts:236-252`) re-runs `convertImage` + `convertErrorOf` synchronously on the main thread even when `preview.image` already holds the result for the current source and settings.

---

## 3. CPU Hotspots (`node --experimental-strip-types --cpu-prof`)

Profiled with native TypeScript type-stripping so V8 stack frames retain exact `.ts` line numbers.

### Mode 4 (`nearest`, 3 runs, 2478 ms/frame)

| Self % | Inclusive % | Function | Location | Notes |
| ---: | ---: | --- | --- | --- |
| **58.2%** | **93.0%** | `evalCand` | `src/core/convert.ts:1709` | Per-unit closure created inside the `u` loop; called for every `by1`/`by2` candidate (`7,680` units × up to ~256+256 candidates/unit), invoking per-candidate anonymous closures (`convert.ts:1895`, `1915`), `depositWord`, `emitRange`, `score`, and `seedSave` restore. |
| **26.3%** | **26.3%** | `emitScanline` | `src/core/colors.ts:218` | Called twice per candidate via `emitRange` (`convert.ts:1765,1769`) to render the word + right-context window. |
| **2.9%** | **97.5%** | `convertImage` | `src/core/convert.ts:1085` | Outer row/unit loops, `seedSave` array setup, and `m4` candidate iteration. |
| **2.4%** | **2.4%** | `depositWord` | `src/core/convert.ts:1134` | `WRITERS[4]` + `rowAddressFor` called per candidate and right-context seed. |
| **2.0%** | **2.0%** | `stepCarry` | `src/core/convert.ts:1170` | Computes `extraHalfBit` leaving word `w` on every candidate with `xw1 > x1`. |
| **1.9%** | **1.9%** | `(anonymous)` | `src/core/convert.ts:1915` | Pass-2 (`b2`) candidate closure passed to `evalCand`. |
| **1.7%** | **1.7%** | `(anonymous)` | `src/core/convert.ts:1895` | Pass-1 (`b1`) candidate closure passed to `evalCand`. |

### Mode 5 (`floydsteinberg`, 10 runs, 355 ms/frame)

| Self % | Inclusive % | Function | Location | Notes |
| ---: | ---: | --- | --- | --- |
| **32.4%** | **32.5%** | `score` | `src/core/convert.ts:1520` | Hot inner loop over scoring window pixels (`row[x + rowOffset]`): performs `labOf(...)` (`Map<number, number[]>.get`) + `Math.sqrt(...)` per pixel per candidate (`30,720` units/frame). |
| **19.0%** | **19.0%** | `emitScanline` | `src/core/colors.ts:218` | Sliding 7-bit window render for each candidate's unit + right-context window. |
| **9.0%** | **9.5%** | `srgbChannelToLinear` | `src/core/color.ts:45` | Called via `srgbToOklab` (`10.0%` incl.) for source pixels (`convert.ts:1514`) and `computeEstRep` (`10.3%` incl., `convert.ts:1309`). |
| **8.5%** | **45.5%** | `evalCand` | `src/core/convert.ts:1709` | Candidate evaluation wrapper (`depositWord` + `emitRange` + `score` + `seedSave` restore). |
| **7.8%** | **90.8%** | `convertImage` | `src/core/convert.ts:1085` | Per-row setup, `base`/`baseLab` conversion, unit loop. |
| **2.5%** | **2.6%** | `blurLinearDistance` | `src/core/blur.ts:64` | Separable Gaussian blur over `Float64Array` for `chipSelect` (`5.8%` incl., `convert.ts:2429`) on constant/smooth blocks. |
| **2.4%** | **2.5%** | `depositWord` | `src/core/convert.ts:1134` | `WRITERS[5]` + `rowAddressFor` per candidate. |
| **1.9%** | **1.9%** | `floydsteinberg` | `src/core/convert.ts:384` | OKLab error diffusion per unit. |
| **1.5%** | **10.3%** | `computeEstRep` | `src/core/convert.ts:1309` | Per-row right-neighbour estimator (`srgbToOklab` + palette argmin). |

### Mode 6 (`bayer8`, 8 runs, 487 ms/frame)

| Self % | Inclusive % | Function | Location | Notes |
| ---: | ---: | --- | --- | --- |
| **25.3%** | **25.5%** | `score` | `src/core/convert.ts:1520` | Same `labOf` Map lookup + `Math.sqrt` per pixel per candidate. |
| **23.6%** | **25.6%** | `srgbChannelToLinear` | `src/core/color.ts:45` | **Bayer LUT miss**: `bayer8` adds fractional bias (`(bayer[...] / 64 - 0.5) * 48`) to `base[i + ch]` (`convert.ts:1506-1514`). `SRGB_LINEAR_LUT[c]` returns `undefined` for non-integer `c`, falling back to `srgbComputeLinear` (`Math.pow(..., 2.4)`) 3× per pixel (`645,120` `Math.pow` calls/frame). |
| **17.3%** | **17.3%** | `emitScanline` | `src/core/colors.ts:218` | Sliding 7-bit window render per candidate. |
| **8.0%** | **92.8%** | `convertImage` | `src/core/convert.ts:1085` | Per-row setup, Bayer bias + `base`/`baseLab`, unit loop. |
| **7.2%** | **39.4%** | `evalCand` | `src/core/convert.ts:1709` | Candidate evaluation wrapper. |
| **2.0%** | **2.0%** | `srgbComputeLinear` | `src/core/color.ts:29` | Direct `Math.pow` fallback hit by fractional Bayer values. |
| **2.0%** | **2.1%** | `depositWord` | `src/core/convert.ts:1134` | `WRITERS[6]` + `rowAddressFor` per candidate. |
| **2.0%** | **2.0%** | `blurLinearDistance` | `src/core/blur.ts:64` | `chipSelect` blur metric for constant/smooth blocks. |
