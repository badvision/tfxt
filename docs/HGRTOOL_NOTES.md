# HGRTool Study Notes

Reference: https://github.com/badvision/hgrtool (clone studied at /tmp/hgrtool, read-only).
An image→HGR converter/editor by faddenSoft, "based on the implementation from
The 8-Bit Bunch's Outlaw Editor, which was originally adapted from
literateprograms.org" (hgrtool/docs/src/lib/image-dither.js:23-24). HGR/DHGR
only — no lo-res, no text modes. ~300 vitest assertions across ~30 files,
much of it regression tests for specific rendering bugs.

## 1. Stack and structure

- Plain ES-module JavaScript (no TS), single-page web app; the app lives in
  `docs/src/` and is served statically (package.json `start` = http-server on
  docs/). Build tooling is vitest + happy-dom for unit tests, Playwright for
  an (apparently absent) e2e dir, browser-sync for dev.
- Conversion path: `ImageDither.ditherToHgr(source, 40, 192, algorithm)`
  (image-dither.js:503). Source is rescaled to exactly 280×192 first
  ("CRITICAL: Always rescale source to exact HGR resolution … prevents noisy
  output from dithering high-resolution source images", image-dither.js:517-521).
- Eight interchangeable scanline algorithms behind one dispatcher
  (image-dither.js:549-800): `hybrid` (default: exhaustive-byte greedy +
  Floyd-Steinberg), `threshold`, `viterbi` (beam DP over whole scanline),
  `greedy` (same as hybrid + 5-scanline history), `viterbi-byte`,
  `nearest-neighbor`, `two-pass`, `structure-aware` (viterbi + region hints),
  `buckels` (3-pass palette test, from Bill Buckels' bmp2dhr).
- Key libs: `ntsc-renderer.js` (DHGR bit expansion + precomputed NTSC color
  palettes, tables "matching OutlawEditor lines …", ntsc-renderer.js:39-148),
  `image-dither.js` (core metric + diffusion), `viterbi-*.js`,
  `greedy-dither.js`, `buckels-dither.js`, `structure-hints.js`,
  `nearest-neighbor-dither.js`.

## 2. Color metric and dithering

### Metric

- **Perceptual distance = plain Euclidean in NTSC YIQ space** (image-dither.js:91-122):
  - `rgbToYiq` (:91-104): standard YIQ matrix (0.299/0.587/0.114 rows for Y,
    0.596/−0.275/−0.321 for I, 0.212/−0.523/0.311 for Q), all normalized 0-1.
  - `perceptualDistance` (:112-122): `sqrt(dy² + di² + dq²)`, equal weights —
    "let NTSC color space do the work". No Lab, no channel weighting.
- **The real trick is not the metric — it's what's fed to it.** Candidate
  error is computed against the *actually rendered* NTSC color, not the
  nominal palette color (`calculateNTSCError`, image-dither.js:134-190):
  1. Expand prev/curr/next HGR bytes to a 28-bit DHGR word via the
     precomputed `NTSCRenderer.hgrToDhgr[prev][curr]` table (:137-138).
  2. For each of the 7 pixels, extract a 7-bit sliding-window pattern from
     the current byte's DHGR region (bits 14-27); **bitPos 6 pulls 2 context
     bits from the *next* byte** to avoid a phase error at the byte's right
     edge (:158-172, "BYTE BOUNDARY FIX").
  3. Phase = `((pixelX * 2) + 3) % 4` (:180) — the −1 mod 4 aligns with the
     renderer's DHGR coordinate space.
  4. Look up the true rendered RGB from `NTSCRenderer.solidPalette[phase][pattern]`
     (:182) and sum YIQ distances to the 7 error-diffused targets (:187).
- Candidate choice: **exhaustive search of all 256 byte values** per position
  (`findBestBytePattern`, :223-239). The comment block (:200-221) documents
  why greedy bit-flipping failed: NTSC color depends on bit *patterns*, so
  single-bit flips get stuck in local minima; multi-start greedy still turned
  0x7F off toward 0x03 for white. Exhaustive 256×40 per scanline is the
  accepted cost.
- First byte of a scanline: test best-from-`prev=0x00` **and** best-from-
  `prev=0x80`, then re-evaluate both under the real `prev=0` context to
  avoid hi-bit palette bias (:408-419).

### Dithering

- Floyd-Steinberg is the default kernel (:44-49); JJJ and Atkinson matrices
  are defined (:52-64) but the diffusion actually run is hard-coded FS in
  `propagateErrorToBuffer` (:325-378): right 7/16, down-left 3/16, down
  5/16, down-right 1/16, per-channel, into a 2D `[y][x] = [r,g,b]` buffer
  with clamping to 0-255 at target assembly (:289-296).
- Scan order: strict left-to-right, top-to-bottom, **byte-granular** (7 px
  decided at once). Error is per-pixel but quantization decisions are per-byte.
- **Boundary handling — the signature idea:** error is *not* diffused
  rightward across a byte boundary (`isCrossingByteRight` skip,
  :349-363). Rationale (:350-358): NTSC color bleed between bytes is already
  modeled by the sliding-window context, so diffusing right would
  double-correct and create artifacts; downward diffusion still happens
  because scanlines have no inter-line bleed.
- Two-pass refinement exists (`ditherScanlineHybrid` `enableTwoPass`,
  :397-489): pass 2 re-optimizes every byte with the real `nextByte` from
  pass 1, using a fresh cloned error buffer. **Disabled by default** —
  "Currently disabled by default due to instability with error diffusion"
  (:437-440). `viterbi-byte-dither.js:146-150` does the same nextByte-aware
  evaluation inside its beam.
- HGR-specific tricks:
  - **Artifact-color awareness everywhere**: every cost uses rendered color
    through `solidPalette`, so "orange" is scored as the stripes it actually
    becomes at each phase (:182, :274).
  - **Phase handling**: explicit `(pixelX*2 + 3) % 4` per pixel position;
     tests pin phase at byte 0/1 (viterbi-phase-alignment.test.js:57,116).
  - **Palette selection (hi-bit)**: Buckels 3-pass (buckels-dither.js:18-46):
    dither the row restricted to hi-bit=0, then hi-bit=1, record per-byte
    error, pick the lower-error palette per byte, then a real dither pass
    restricted to the chosen palettes. A preliminary no-diffusion greedy pass
    first supplies realistic `nextByte` context for bit-6 evaluation, "the
    primary cause of byte-boundary (beaded curtain) artifacts"
    (buckels-dither.js:62-69).
  - **Structure hints** (structure-hints.js:44-47): 3×3 local-variance
    classification SMOOTH(<50)/TEXTURE/EDGE(>1000) modulates a pattern-change
    penalty in the viterbi cost (viterbi-cost-function.js:52-58) — but
    `SMOOTHNESS_WEIGHT = 0.0` currently, "DISABLED - was causing beam search
    to prune good paths" (viterbi-cost-function.js:40). Same story in
    greedy-dither.js:57 (`SMOOTHNESS_PENALTY = 0`, a 1e6 value "destroyed
    solid color rendering"). Lesson learned the hard way: smoothness
    penalties fight color accuracy and lose.
  - No text/glyph awareness at all — HGRTool never converts text.

## 3. Its tests

Harness: vitest + happy-dom (`vitest.config.js`), globals on, alias
`@` → `docs/src`, `test/setup.js` monkey-patches `document.createElement('canvas')`
to return a mocked 2D context (mock getImageData/putImageData) so the
DOM-coupled engine runs headless. Note: package.json has **no `test` script**
for vitest (only Playwright `test:e2e`, whose `testDir: ./test/e2e` doesn't
exist) — you run `npx vitest run` manually. Tests import modules dynamically
in `beforeAll` (white-rendering-bug.test.js:28-36). Quality oracle:
`test/lib/visual-quality-tester.js` computes PSNR/SSIM of rendered-vs-source;
`test/reference-images/` holds 7 golden PNGs (black 0x00, white 0xFF,
orange 0x7F, blue 0xAA, green 0x2A, purple 0x55, checkerboard 55/AA).
~300 `it()` total. Non-vitest scratch scripts also live in test/
(generate-*-test.js, verify-interleaving*.js, etc.).

| Suite (file) | Invariant asserted | Portable to tfxt? |
|---|---|---|
| white-rendering-bug.test.js:41-61 | Pure white input renders white: PSNR > 20 dB, SSIM > 0.5 (bug was PSNR 0.00 — white→black) | **Yes — white-fill bit loss.** Direct analog: tfxt solid white/bright fill must not collapse; assert via renderFrame luma, port PSNR-style check into vitest |
| white-rendering-bug.test.js:63-88,220-241 | White produces all-bits-set bytes (0x7F); cost(white target, 0x7F) < cost(white, 0x00) | **Yes** — cheap unit-level invariant on candidate scoring |
| image-import-baseline.test.js:6-44,45+ | All-white image → only 0x7F/0xFF bytes; all-black → only 0x00/0x80 | **Yes** — degenerate-input baseline; catches dither oscillation on flat fills (solid-fill banding class) |
| image-import-bugfix.test.js:37-99,103-128,131-176 | ImageData of any size accepted without crash (bug: putImageData doesn't scale); output always exactly 40×192=7680 bytes; all kernels + wide/tall/square aspects | **Yes** — resize/aspect fuzz for convertImage input handling |
| viterbi-byte-boundary.test.js:16-82 | Solid white → ≥95% of 560 rendered px white (no horizontal stripes at byte boundaries) | **Yes — word-boundary stripes.** Same bug class: assert boundary columns don't differ from interior on uniform input |
| viterbi-byte-boundary.test.js:85-116,118-160 | Cost calc uses consistent byte context; error is not diffused rightward across byte boundary | **Yes** — diffusion-kernel unit test with spy on deposits at boundary |
| viterbi-solid-colors.test.js:139-244 | Solid orange/blue/skin-tone/gray patches have **no vertical banding**; consistent byte patterns within a region; line detail not over-smoothed (counter-test) | **Yes — solid-fill dither banding.** Pattern-change counting within a patch = exactly tfxt's band-ratio gate, but per vitest case |
| viterbi-solid-colors.test.js:281-305 | Pattern-change counter is correct on known buffers; ignores hi-bit-only changes when counting | **Yes** — test the metric itself, not just outputs |
| viterbi-cost.test.js:46-77,79-111,113-151,224-249 | Cost: 0 for perfect match, monotone in mismatch; phase continuity across byte positions; white favors 0x7F at all phases; boundary positions handled | **Yes** — property tests for the new perceptual metric (symmetry, identity, phase-dependence) |
| image-dither.test.js:73-89,171-193 | Distance: identity=0, symmetric, black-white > 0, green weighted per YIQ | **Yes** — minimal property set for any metric swap |
| ntsc-outlaw-comparison.test.js:191-333 | Golden-render parity with OutlawEditor for 7 solid colors + checkerboard | Adapt: golden-reference PNGs per mode |
| ntsc-consecutive-pixels.test.js:400-497 | Run-length bit patterns render matching OutlawEditor reference values | Moderate |
| ntsc-color-accuracy.test.js:66-124,246+ | Solid orange shows no rainbow stripes; phase/palette lookup consistency; repeating bytes don't cycle colors | **Yes** for tfxt modes 5/6 artifact logic |
| hybrid-phase-aware-solid / hybrid-pixel-aware-solid / ntsc-phase-fix / viterbi-phase-alignment | Known solid colors produce known bytes (0xAA orange, 0xD5 blue, 0x55 purple, 0x2A green) at correct phases | **Yes** — pins phase math with exact expected bytes |
| two-pass-hybrid.test.js:53-84,137-205 | Pass 2 actually passes nextByte into cost; edge bytes handled; error buffer preserved after two-pass | Moderate (if tfxt adopts two-pass) |
| structure-hints.test.js:42-135,144-183,184-352 | Variance=0 on uniform, high on edges; classification thresholds; boundary pixels of the hint map | Moderate — maps to tfxt's uniform-region detection |
| viterbi-trellis.test.js:6-242 | Trellis data structure: pruning keeps K lowest, ties deterministic, backpointer reconstruction | Only if tfxt adopts beam search |
| picture-width-properties.test.js:37-169 | logicalWidth stays 280 while physicalWidth is 560 in NTSC mode; ImageData resized on mode switch | N/A (renderer concern) but the "logical vs physical width" separation is a nice invariant style |
| viterbi-hibit-diagnostic.test.js:92-265 | Beam explores both hi-bit palettes for solid colors; palette diversity maintained | Moderate — relates to Buckels idea |
| rgb-rendering-bugs / ntsc-visual-rendering-bugs / initialization-bugs / file-input-handler / render-mode-radio-buttons | UI-level regressions (mode-switch color persistence, DOM init order, file validation) | N/A for tfxt core |
| Diagnostic-only files (viterbi-byte-diagnostic, viterbi-byte-no-smoothness, ntsc-rainbow-bug, ntsc-real-orange, mono-vs-rgb-orange, generate-*/verify-* scripts) | Mostly console.log investigations, weak assertions | **No** — avoid this pattern; keep diagnostic output out of the suite |

Notably absent (gaps tfxt should not copy): no determinism test (same input
twice → same bytes), no round-trip test (HGR→RGB→HGR), no text-mode tests,
no performance budget tests, and several "tests" are really bug write-ups.

## 4. Comparison

**HGRTool advantages over OutlawEditor** (as reflected in its code/comments):
- Scores candidates against NTSC-*rendered* color through precomputed
  phase×pattern palettes instead of nominal palette RGB → solid fills don't
  rainbow-stripe (ntsc-color-accuracy.test.js guards exactly this).
- Exhaustive 256-byte candidate search fixes the local-minima white bug that
  greedy bit-flipping suffered (image-dither.js:200-239).
- Explicit byte-boundary handling: nextByte context for bit 6, no
  rightward diffusion across byte edges, preliminary pass for realistic
  context (buckels-dither.js:62-69) — targets the "beaded curtain" artifact.
- Buckels 3-pass per-scanline palette selection, which per-pixel diffusion
  fundamentally cannot fix ("no amount of per-pixel error diffusion can fix"
  wrong palette choice, buckels-dither.js:21-24).
- A regression suite organized around actual bug reports with numeric gates
  (PSNR/SSIM, 95% white, banding counts).

**OutlawEditor advantages / HGRTool weaknesses:**
- Simplicity and speed: Outlaw's per-pixel palette lookup is O(palette);
  HGRTool's exhaustive search is 256 palette lookups + YIQ per byte, and its
  viterbi path is K×256 per byte position. HGRTool compensates with async
  yielding every few scanlines (image-dither.js:816+).
- Outlaw is an *editor* integrated with a text workflow; HGRTool is
  import-oriented and never converts text — for tfxt's text modes (0/1) and
  glyph fitting, HGRTool offers nothing directly.
- HGRTool's diffusion is deliberately hobbled at byte boundaries (no rightward
  diffusion), which trades horizontal smoothness for artifact avoidance —
  visible in its own banding complaints. The smoothness-penalty fixes it
  tried (viterbi-cost-function.js:40, greedy-dither.js:57) are both disabled
  because they destroyed solid colors; the tension is unresolved there.
- HGRTool carries an algorithm zoo (8 algorithms, several dead/experimental)
  and DOM coupling that forces a mocked-canvas test harness — friction tfxt
  (pure core + vitest) doesn't need.

**For tfxt specifically:** HGRTool is stronger on artifact-aware scoring,
byte/unit boundary handling, and test discipline; tfxt is stronger on text
modes, glyph fitting, mode coverage (0-7), and has an end-to-end
characterization gate HGRTool lacks. The solid-fill banding and white-fill
bugs are the exact territory where HGRTool's tests and Buckels idea apply.

## 5. Recommendations for tfxt

Integration sites in tfxt/src/core/convert.ts:
- **Candidate scoring**: the sequential per-slot search + `score()` loop
  (convert.ts:1140-1176) and the mode 5/6 candidate-pattern setup
  (convert.ts:831), black-majority nibble restriction (convert.ts:938).
- **Diffusion**: `floydsteinberg`/`atkinson` kernels (convert.ts:330-346),
  `DITHER_CLIP` clamp (convert.ts:316-327).
- **Text metric**: `textCellError` (convert.ts:196-250), options resolution
  (convert.ts:160-193), `convertText` stage 1 (convert.ts:438+).
- **Uniform-row fallback**: solid-region rep tiling and adoption test
  (convert.ts:1178-1200); consumed by characterize via `convertErrorOf`
  (convert.ts:1228, 1257).

Algorithmic ideas to adopt:
1. **Score against rendered output, not nominal color** — for modes 4-7,
   evaluate candidate bytes by the color the *combined* byte context
   actually produces (HGRTool's sliding-window palette idea generalized to
   whatever artifact model tfxt's renderer has). This is the single biggest
   lesson and dovetails with the perceptual-distance switch.
2. **Buckels-style palette pre-pass for solid regions** — before the
   uniform-row fallback (convert.ts:1178), test each candidate rep as a
   full uniform row (tfxt already emits tiled rows there) and pick the
   lowest-error rep *per region* rather than accepting first-better;
   HGRTool's per-byte palette test is the finer-grained version.
3. **Context bits across decision-unit boundaries** — when scoring a unit's
   edge pixels, include the neighboring unit's known/planned bits
   (HGRTool's bitPos-6 nextByte fix, image-dither.js:158-172), and consider
   suppressing intra-row diffusion rightward across word/cell boundaries as
   the anti-word-boundary-stripe lever (image-dither.js:349-363).
4. **Two-pass refinement with real neighbor context** — cheap to try behind
   a flag; HGRTool found it unstable with error diffusion, so gate it
   (two-pass-hybrid.test.js:168 error-buffer-integrity invariant is the
   safety test).
5. Skip: smoothness/pattern-change penalties as a primary fix (both
   disabled in HGRTool after destroying solid colors); the algorithm zoo
   pattern; DOM coupling.

Test ideas to adopt (map to src/core/__tests__ + characterize.ts):
1. **Degenerate-fill baselines** (image-import-baseline + white-rendering-bug
   style): all-white/all-black/pure-primary images through convertImage →
   assert rendered luma via renderFrame (PSNR-style threshold, or reuse
   characterize's frac/blob gates at unit level). Catches white-fill bit loss
   and solid-fill banding.
2. **Boundary-column uniformity**: on solid input, render and assert
   columns at word/cell/byte boundaries have the same bad-pixel fraction as
   interior columns (viterbi-byte-boundary style; tfxt's characterize band
   check generalized per-position). Catches word-boundary stripes.
3. **Metric property tests**: identity=0, symmetry, and one saturation/order
   probe for the new perceptual metric (image-dither.test.js:73-89,171-193).
4. **Known-solid-color golden bytes** (hybrid-phase-aware-solid style): pin
   exact expected output bytes for solid primaries per mode — a
   characterization snapshot tfxt's harness can extend with reference PNGs.
5. **Diffusion-kernel boundary unit tests**: spy on deposits and assert no
   rightward crossing of the decision-unit boundary when that policy is on
   (viterbi-byte-boundary.test.js:118 style).
6. **Aspect/size fuzz** (image-import-bugfix.test.js:37-99): arbitrary source
   dimensions → exact expected memory size, no crash.
7. Gaps to fill that HGRTool didn't: determinism test (run convertImage
   twice, byte-compare) and a round-trip render test — cheap, and their
   absence left bugs like the phase-alignment ones undetected longer.
