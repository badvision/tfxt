# Conversion Hotspot Benchmark

Measured 2026-12-13/14 on Apple M3 Max, Node v22.12.0 (arm64), 560x384 sources.
Question: where is `convertImage` slow, and would webgl/simd speedups pay off?

Reproduce with the harnesses added for this benchmark:

```
tools/node_modules/.bin/esbuild src/core/convert.ts --bundle --format=esm --platform=node --outfile=tools/bench/convert.bundle.mjs
node tools/bench/bench.mjs        # wall-clock table, cold + warm, 3 patterns x 8 modes x 5 algorithms
node tools/bench/profile.mjs      # per-function CPU profile per mode (inspector Profiler API)
node tools/bench/count.mjs        # call counts for the hot inner functions
```

`tools/bench/profile.mjs` profiles the esbuild bundle, not the tsx-transformed
source: the esbuild `__name()` keepNames helper injected by tsx costs up to 11%
on text modes and erases closure names, so profiling through tsx misattributes
time. The bundle is also closer to the production (vite) build.

## 1. Per-mode conversion times (ms)

Warm = steady state (module caches hot), min of 3 runs. Patterns: noise =
`photo-smooth-noise.png`, grad = `grad-vertical-gray.png`, line =
`line-art-scene.png`. `algorithm` barely moves the needle (see §3), so the
nearest-algorithm column stands for all five.

| mode | noise | grad | line | notes |
|------|-------|------|------|-------|
| 0 | 119 | 113 | 114 | +~190ms one-time glyph-mask render, first text conversion in the process |
| 1 | 122 | 118 | 121 | same one-time cost, keyed per mode |
| 2 | 130 | 119 | 133 | |
| 3 | 226 | 220 | 227 | |
| 4 | **2877** | **2912** | **2815** | dominant cost, 10-20x everything else |
| 5 | 329 | 764 | 417 | +~95ms one-time DHGR word solver, first m5 conversion |
| 6 | 285 | 757 | 396 | solver already cached if m5 ran first |
| 7 | 51 | 53 | 29 | +~100ms one-time palette/lab precompute, first m7 conversion |

One-time costs are per-process (browser page-load equivalent) and amortize
across every later conversion; they are not steady-state problems.

Mode 4 is the only mode where conversion time is a UX problem. m5/m6 on
gray gradients (~760ms) are second-worst; everything else is under a quarter
second.

## 2. Hotspots per mode

Self-time CPU profile, warm, `photo-smooth-noise.png`
(`tools/bench/profile.mjs`; profiler adds a few % overhead to everything).

### mode 0 (119ms warm)
| % | function |
|----|----------|
| 92% | `textCellError` (convert.ts) — 184,320 calls = 960 cells x 192 glyph candidates, ~650ns/call |
| ~5% | `convertText` driver (incl. one-time glyph-mask render on first call) |
| ~1% | `convertImage` |

### mode 1 (122ms warm)
Same shape as mode 0 (`textCellError` ~55% of the first-call profile which
includes the one-time 190ms glyph-mask `renderFrame`; steady state matches
mode 0).

### mode 2 (130-150ms)
| % | function (inclusive) |
|----|----------|
| 50% | `evalCand` greedy loop — 245,760 calls (16-nibble passes) |
| 16% | `emitScanline` via `emitRange` (485,696 calls) |
| 15% | `score` OKLab window distance (368,640 calls) |
| 19% | `srgbToOklab` / `srgbChannelToLinear` (source + candidate conversion) |
| 14% | `convertImage` self (unit loop, candidate setup) |

### mode 3 (220-250ms)
| % | function |
|----|----------|
| 72% | `evalCand` (491,520 calls; two 16-nibble passes) |
| 34% | `score` (737,280 calls) |
| 19% | `emitScanline` (971,072 calls) |
| 8% | `srgbToOklab`/`srgbChannelToLinear` |

### mode 4 (2.9s) — the outlier
| % | function (inclusive) |
|----|----------|
| 77.5% | `evalCand` — **3,914,026 calls**, ~1,019 full window evaluations per unit (two-pass greedy over the deduped 256-value HGR->DHGR byte space) |
| 39.1% | `score` — 7,828,052 calls (2 per candidate: split window when straddling), ~290ns/call |
| 24.2% | `emitRange` -> `emitScanline` — 7,634,825 calls (~1.95 per candidate), ~180ns/call |
| 18.8% | `convertImage` self — unit loop, per-unit `Map` dedupe builds (~2 x 256 entries x units), constant-region policy scan |
| ~2% | `stepCarry`, `displayHires`, `depositWord` |
| ~1% | GC |

### modes 5/6 (285-770ms)
| % | function |
|----|----------|
| 57% | `evalCand` — 683,520 calls (683,520/15,360 units ~= 44 candidates/unit) |
| 25% | `score` (859,392 calls) |
| 14% | `emitScanline` (1,504,551 calls) |
| 11% | `srgbToOklab`/`srgbChannelToLinear` |
| 9% | `convertImage` self, `emitRow` |

The one-time `dhgrSolutionsFor` word solver is ~92ms (profiled: `dhgrSolveWord`
87ms, mostly `dhgrDescentWord`'s approximate-descent cost loop) and is cached
module-wide — it is not a steady-state cost.

### mode 7 (29-53ms)
| % | function |
|----|----------|
| 27% | `convertImage` self (per-pixel 16-color scoring loop) |
| 24% | `srgbChannelToLinear` (source pixel conversion) |
| 5% | `srgbToOklab` |

## 3. Algorithm breakdown

Time is essentially flat across `nearest` / `floydsteinberg` / `atkinson` /
`bayer4` / `bayer8` (within ±10% per cell of the table above; e.g. m4 nearest
2877 vs floydsteinberg 2983 vs bayer8 2862). Diffusion (`floydsteinberg`,
`atkinson`) and ordered dither (`bayer4/8`) do not appear anywhere in the top
hotspots: error accumulation is a handful of Float32Array adds per pixel.
The cost is the **candidate search**, which all algorithms share; the
algorithm only changes the error term that feeds into it.

The constant-region isotropic policy (`chipSelect` / blur metric) is
negligible on real sources: 0 chip selections on noise and gradient, 4 on
line art (m5/m6), 791 `blurTiledDistance` calls total. The blur metric is
not where the time goes.

## 4. Bottleneck answers (per the task's candidate list)

- **Greedy per-unit search (`evalCand` loop): YES, the dominant bottleneck.**
  77.5% of mode 4 inclusive, 50-72% of modes 2/3/5/6. Mode 4 runs ~1,019
  full render+score window evaluations per unit (3.9M per image).
- **Blur metric (`chipSelect`): NO.** 0-4 invocations per image on these
  patterns; invisible in profiles.
- **DHGR word solver (`dhgrSolutionsFor`): NO for steady state.** ~92ms
  once per process, cached in a module-wide Map.
- **Diffusion error accumulation: NO.** Not in any top-10; ≤1%.
- **`emitScanline` prediction: YES, second-largest.** 24% of mode 4 (7.6M
  calls), ~14-22% of modes 2/3/5/6. It is called *from* the greedy loop, so
  it is really "render-per-candidate" cost, not an independent stage.
- **`score` (OKLab window distance): the single largest function in mode 4**
  (39% self). Also render-per-candidate cost.
- **`convertImage` self-time (18.8% of mode 4)** is unit-loop overhead
  including the per-unit `Map` dedupe builds for the two passes.

## 5. Are webgl / simd worth it?

**WebGL: no.** The hot path is inherently sequential bit manipulation
(`emitScanline`'s per-pixel sliding-window decode, per-byte deposit, carry
replay) interleaved with a greedy argmin over ~1,000 candidates per unit
where each pass-2 evaluation depends on pass 1's chosen byte. There is no
large data-parallel kernel to move to the GPU; candidate evaluation mutates
shared screen memory and re-renders through a bit-serial pipeline that is the
opposite of GPU-shaped. Kernel-launch and readback overhead would dominate.

**SIMD: not worth it as a project.** JS has no SIMD; it would mean a WASM
port. The only genuinely vectorizable pieces are the `score` window loop
(34-pixel OKLab distance) and sRGB conversion — together ~40-50% of mode 4
and ~25% of m5/m6, and the surrounding candidate loop stays sequential JS
either way. A WASM port of the whole converter is a large, risky rewrite
against a 214/214-test correctness gate for a best-case ~2x on the parts it
touches. Not worth it.

**What is worth it (measured, cheapest first):**

1. **sRGB->linear 256-entry LUT (trivial, exact).** `srgbChannelToLinear`
   is a pure function of one byte: measured 40.5ns/call vs 3.9ns for a
   Float64Array lookup — **10.5x**, and bit-identical (verified: LUT[i] ===
   f(i) for all 256 inputs, same double arithmetic). It is 24% of mode 7,
   16% of mode 2, 10% of mode 5, 8% of mode 3. Do this.
2. **Kill the per-unit `Map` dedupe in mode 4 (small, exact).** Two Maps of
   up to 256 entries are built per unit (3,840 units x 2). The dedupe result
   depends only on `(cur2, carry)` — precompute per value of those (or use a
   preallocated array + seen-bits). Attacks part of the 18.8% `convertImage`
   self-time.
3. **Cut mode 4's candidate count (the real lever, changes search).** ~1,019
   exact render+score evaluations per unit is the 2.9s. Ideas, in increasing
   risk: (a) restrict `score` to the pixel span a byte change can affect
   instead of the full 34px widened window; (b) cheap approximate prefilter
   (e.g. squared-distance without emit, or single-pixel delta) with exact
   evaluation of only the top-K; (c) incremental window scoring — candidates
   in a pass differ by one byte, so most of the re-rendered window is
   unchanged. All three change which candidate wins unless proven
   output-identical, so each needs the full 214/214 suite + round-trip gate
   + refshots before landing. This is where any real mode-4 speedup lives;
   micro-optimizations cap out around 1.3-1.5x.
4. **`textCellError` precomputation for modes 0/1 (optional).** 184,320
   calls at ~650ns; per-glyph mask contributions could be partially
   precomputed. Low priority: already ~120ms.
5. **`srgbToOklab` palette memo (small).** Palette entries (16-64 colors)
   are already cached per call via `labOf`, but source-pixel conversion is
   per-pixel; the LUT in (1) covers most of it. A full ARGB->OKLab memo is
   only worth it if sources repeat colors (they mostly don't).

**Bottom line:** the conversion is slow in exactly one place — mode 4's
greedy two-pass search doing ~3.9M full render+score evaluations per image,
of which `score` (39%) and `emitScanline` (24%) are the two hot kernels.
Everything else (diffusion, dither, blur metric, DHGR solver) is already
fast or one-time. WebGL and SIMD are not worth it; a 256-entry LUT and
de-Maping are free wins, and any serious mode-4 speedup must come from
evaluating fewer candidates exactly, validated against the correctness gate.