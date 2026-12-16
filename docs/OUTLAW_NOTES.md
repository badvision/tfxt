# OutlawEditor conversion pipeline — scouting notes for tfxt

Reference: `/Users/brobert/Documents/code/personal/lawless-legends/OutlawEditor/`
(all citations below are `file:line` relative to that repo root).
tfxt citations are relative to `src/core/convert.ts` unless noted.

Key files:

| File | Role |
|---|---|
| `src/main/java/org/badvision/outlaweditor/apple/ImageDitherEngine.java` | error-diffusion + candidate search for HGR/DHGR |
| `src/main/java/org/badvision/outlaweditor/apple/Palette.java` | color distance metric |
| `src/main/java/org/badvision/outlaweditor/apple/AppleNTSCGraphics.java` | YIQ palettes, `hgrToDhgr` neighbor-coupling table |
| `src/main/java/org/badvision/outlaweditor/apple/AppleImageRenderer.java` | `renderScanline`: NTSC-artifact pixel model used for candidate scoring |
| `src/main/java/org/badvision/outlaweditor/ui/impl/ImageConversionWizardController.java` | color controls, diffusion kernel presets |

---

## 1. Perceptual color metric

**It is a redmean-weighted RGB distance — not CIELab/Oklab/CIEDE2000.**

`Palette.distance(int[] c1, int[] c2)` — `Palette.java:79-88`:

```java
double rmean = (c1[0] + c2[0]) / 512.0;      // ∈ [0, ~0.996]
double r = c1[0]-c2[0], g = c1[1]-c2[1], b = c1[2]-c2[2];
double weightR = 2.0 + rmean;
double weightG = 2.0;
double weightB = 3.0 - rmean;
return Math.sqrt(weightR*r*r + weightG*g*g + weightB*b*b) / 1.5275;
```

Notes:

- This is a variant of the classic "redmean" formula (Wikipedia "Color difference"),
  but the weight spread is much narrower than canonical
  (`2 + rmean/256 : 4 : 2 + (255−rmean)/256`); here weights span only ~2–3 with
  green flat at 2. It modestly favors red/blue over green in midtones. The
  `/1.5275` is just a scale normalization (irrelevant for arg-min).
- A plain unweighted Euclidean `distance_linear` also exists (`Palette.java:90-92`)
  but the dither engine uses `distance` exclusively (`ImageDitherEngine.java:428`).
- **Where candidates are scored:** `ImageDitherEngine.getError()`
  (`ImageDitherEngine.java:418-432`) renders a candidate scanline through the real
  NTSC model (`AppleImageRenderer.renderScanline`, `AppleImageRenderer.java:94-151`),
  parses each rendered pixel back to RGB (`Palette.parseIntColor`,
  `Palette.java:56-58`), and sums `Palette.distance` over a sliding window of 6
  pixels (`errorWindow = 6`, `overlap = 3`, `pixelShiftHgr = -1` —
  `ImageDitherEngine.java:62-65`). The summed `double` is **truncated to `int`**
  before return (`:431`) — sub-unit error resolution is discarded.
- **How source colors are converted:** they are *not* transformed into any color
  space. Source pixels are raw sRGB ints from the JavaFX buffer
  (`generateScratchBuffer`, `ImageDitherEngine.java:434-443`), with diffused error
  accumulated into the same int array. Candidate colors are the *actual rendered
  artifact colors*: a YIQ table (`AppleNTSCGraphics.java:68-84`) → RGB
  (`yiqToRgb`, `:44-49`), precomputed into `textPalette`/`solidPalette` indexed
  `[phaseOffset][7-bit pattern]` (`initPalettes`, `AppleNTSCGraphics.java:86-99`).
  Phase offset rotates every pixel (`activePalette[i % 4]` —
  `AppleImageRenderer.java:127,140`); text-mode brightness comes from a
  bit-density "level" (`level = Σ` weighted bits / 10 —
  `AppleNTSCGraphics.java:89,95-97`), simulating dot-density shading.

So the "perceptual" part is (a) the weighted RGB metric and (b) scoring against
phase-accurate rendered artifact pixels rather than an idealized palette swatch.
(b) tfxt already has via `emitRange`/`HGR_TO_DHGR` (convert.ts:770-804, 1018-1022).

---

## 2. Dithering algorithm

**Configurable error diffusion, greedy per-bit candidate search, pure raster order,
no error clamping.**

- **Kernel:** a 5×3 integer matrix `coefficients[x-2..x+2][y..y+2]`
  (`ImageDitherEngine.java:72`), applied per channel in `propagateError`
  (`:367-384`): `error = pixel[i] - newColor[i]`, then
  `scratch[y+dy][x+dx][i] += (int)(error * coeff / divisor)` for dy ∈ 0..2,
  dx ∈ −2..+2. Only rows *y..y+2* (current + two below) are written — error never
  flows upward or leftward-on-arrival except via the matrix's own row-0 taps.
  Row 0 of every preset has zeros in columns 0–2 (`ImageConversionWizardController.java:297-313`),
  i.e. **no left tap in the current row**: error travels right and down only.
- **Presets** (controller `:324-413`, divisor is set independently of kernel sum):

  | Preset | Row0 (y) | Row1 (y+1) | Row2 (y+2) | Divisor | Kernel sum |
  |---|---|---|---|---|---|
  | Floyd–Steinberg | 0,0,0,**7**,0 | 0,**3,5,1**,0 | 0 | 19 | 16 |
  | Fast FS | 0,0,0,3,0 | 0,0,3,2,0 | 0 | 11 | 8 |
  | Jarvis–Judice–Ninke | 0,0,0,7,5 | 3,5,7,5,3 | 1,3,5,3,1 | 57 | 48 |
  | Stucki | 0,0,0,8,4 | 2,4,8,4,2 | 1,2,4,2,1 | 50 | 42 |
  | **Atkinson (default**, set in `initialize` `:149`**)** | 0,0,0,1,1 | 0,1,1,1,0 | 0,**1**,0 | 9 | 7 |
  | Burkes | 0,0,0,8,4 | 2,4,8,4,2 | 0 | 40 | 32 |
  | Sierra (SEC) | 0,0,0,5,3 | 2,4,5,4,2 | 0,2,3,2,0 | 37 | 31 |
  | Sierra 2-row | 0,0,0,4,3 | 1,2,3,2,1 | 0 | 19 | 16 |
  | Sierra Lite | 0,0,0,2,0 | 0,1,1,0,0 | 0 | 5 | 4 |

  Divisor > kernel sum everywhere (FS: 19 vs 16) — a deliberate ~15% error *loss*
  per deposit, which bleeds excess error and prevents saturation blowup, at the
  cost of slight darkening drift on large flat errors.
- **Scan order:** strict raster, left→right, top→bottom (`dither()`
  `ImageDitherEngine.java:161-172`). **No serpentine.** HGR processes 2 bytes
  (byte-pair = 28 px) per step; DHGR processes 4 bytes (nibble) per step
  (`doubleHiresDither` early-returns unless `x % 4 == 0`, `:297-299`).
- **Error clamping:** **none.** The scratch buffers are `int[height][width][3]`
  initialized from source (`:434-443`) and error is added unbounded
  (`:379-380`). Candidate pixels are re-rendered from the (unclamped) scratch, so
  huge residuals can push targets far outside gamut; the only mitigation is the
  divisor bleed above.
- **Candidate search:** greedy, per bit. For each of the 7 bits of a byte, it
  tries `on = cur | (1<<bit)` vs `off = on ^ (1<<bit)` against the running best
  (`:198-235` byte 1; `:249-284` byte 2), picks whichever has lower window error,
  and propagates its error immediately (`propagateError` per pixel, `:231-234`).
  It is *not* a full 256-value enumeration per byte (tfxt does full enumeration,
  convert.ts:1094-1110 — tfxt is strictly stronger here).
- **Periodicity on flat fields:** three compounding causes —
  1. Raster order with no left-tap means each pixel's decision context is
     asymmetric (real left, estimated right), so the pattern is direction-locked;
  2. The NTSC phase model rotates every pixel (`i % 4`), so any mispredicted
     neighbor bit flips the *predicted color phase* of boundary pixels — and
     that misprediction repeats identically at every byte boundary (see §3);
  3. No serpentine + per-row identical edge conditions make the seam pattern
     vertically coherent across rows → visible vertical "beading".
  There is no ordered/Bayer component in this engine (tfxt already has
  bayer4/bayer8, convert.ts:253-259, 886-897 — an advantage to keep).

---

## 3. THE KNOWN BUG: beaded-curtain at byte boundaries

### The coupling that must be respected

In HGR-as-DHGR, the artifact color a pixel takes depends on **bits in adjacent
bytes** because the video fetcher shifts a sliding window across byte
boundaries:

- `hgrToDhgr[bb1][bb2]` builds a 28-bit doubled stream for a byte pair and
  explicitly handles cross-boundary coupling: `if ((bb1 & 64) == 64 && (bb2 & 1) != 0)
  b2 |= 1` (`AppleNTSCGraphics.java:113-115`) and the bit-6 carry of `bb2` into
  bit 28 (`:117-119`).
- `renderScanline` pulls the *previous* word's carry bits into the current word's
  left pixels (`scanline[s-1] >> 26 & 3`, `AppleImageRenderer.java:104-106`) and
  injects the *next* word's low 3 bits at pixel 20 (`add = scanline[s+1] & 7`,
  `:113-115`, injected at `:133-135,145-147`).
- Palette phase is `i % 4` per pixel (`:127,140`), so a wrong neighbor bit shifts
  the predicted artifact color by a phase step — a large color error, not a small
  one.

### The buggy code path

`hiresDither(y, x, propagateError)` — `ImageDitherEngine.java:177-294`:

- Byte-1 candidate loop scores its 7 pixels with
  `scanline[1] = hgrToDhgr[carry | on/off][bb2]` (`:205,213`), where
  `bb2` = the **right-neighbor byte read from the screen buffer** (`:183`).
  In a left-to-right single pass, byte `x+1` is **unprocessed (zero)** — a phantom
  black byte. The bit-6 choice and the rightmost pixel of the pair are therefore
  optimized against a wrong neighbor, *at every byte boundary, identically*.
- Byte-2 loop scores against `next` = byte `x+2` (`:190`) — same phantom-zero
  problem one byte further right. At a row end there is no `x+2`, and the code
  falls back to `next = bb2 & 127` (`:184`) — it *guesses the next byte is a copy
  of the current byte with the hi-bit masked* (comment admits "a very minor
  detail"). Wrong at every row end.
- Byte-1 loop also builds its left context as `hgrToDhgr[0][prev]` (`:203,211`) —
  first index hardcoded **0**, discarding the carry-state threading that the
  `(i & 0x010000000) >> 20` extraction exists for (`:205,213` use it between the
  two bytes). The pair's *left* boundary pixel is thus predicted with simplified
  context even though `prev` is fully decided.
- DHGR path is worse and **unpatched**: `doubleHiresDither` reads right context
  `scanline[2] = screen[y*bufferWidth + x + 4]` (`:306-308`) — unprocessed zero
  during the pass — and when deciding byte `byteOffset` of the nibble it uses
  `bytes[byteOffset+1..3]` (`:323-340`) which are not-yet-decided (stale zero,
  since screen bytes are only written back after each byteOffset, `:358-361`).

### What the artifact looks like

On a flat field, the per-boundary misprediction biases bit-6 and the straddling
boundary pixels the same way every 14 px (HGR) / 7 px (DHGR), producing thin
vertical stripes of wrong-hue pixels at regular byte spacing — a "beaded curtain"
hanging down the image. It is most visible on smooth gradients and solid regions.

### The (partial) fix that exists — and why not to port it

Commit `04b50475` ("Fixed beaded-curtain dithering artifact…", 2026-07-17) added
**two preliminary full-image passes without error propagation** whose output
(`prelimScreen`) is used as right-neighbor context (`ctxSrc`) for the real pass
(`ImageDitherEngine.java:141-158, 182-191`). Residual gaps — the "slight bug" that
remains:

1. The prelim passes are **greedy quantization with no diffusion**, so their
   boundary bytes can differ from the final pass's decisions; the context is an
   estimate that is never revisited or corrected.
2. The prelim machinery runs **only for HGR** (`if (platform == Platform.AppleII)`,
   `:141`); DHGR keeps the phantom-zero neighbor bug outright.
3. Row-end `next = bb2 & 127` guess (`:184`) and the `hgrToDhgr[0][prev]` carry
   drop (`:203,211`) are untouched.
4. Cost: 3× the work of one pass, for a second-order approximation.

This is the same failure class as tfxt's word-boundary stripe regressions:
deciding a unit while its neighbor-dependent pixels are scored against
not-yet-decided (zeroed) neighbor state.

### Correct handling (recommendation for tfxt)

- **Score boundary pixels against real neighbor state.** tfxt's `evalCand`
  (convert.ts:1018-1022) already renders through the true fetch model
  (`emitRange`); the fix is to make the *objective* include the neighbor
  straddles: score an overlap window (unit columns ± a few px) like Outlaw's
  `getError` window, and for the right side use the best estimate available
  (current `mem` content or a cheap pre-quantized estimate of the next unit),
  not zeros.
- **Decide pairs with both neighbors real:** e.g. a quick backward pre-pass that
  fixes each byte *given its right neighbor* before the forward pass decides the
  left byte — or, cheaper, an **iterative relaxation sweep** after the main pass:
  rescore each byte against its finally-decided neighbors, flip where it improves
  the objective, and locally re-diffuse the delta. This fixes HGR and DHGR
  uniformly and costs one extra sweep instead of three passes.
- **Thread carry state across the whole row** (don't reset to 0 at pair starts,
  Outlaw `:203`), and handle row ends explicitly (clamp window / edge-replicate
  the last decided byte) instead of the `bb2 & 127` guess.

---

## 4. Color / brightness / contrast controls

**They are a pre-conversion adjustment pass on the source pixels** — the dither
engine never sees the unadjusted image.

- UI: four sliders, range **−1.0 … 1.0**, `snapToTicks`, two-way bound to text
  fields (`imageConversionWizard.fxml`; bindings at
  `ImageConversionWizardController.java:126-129`).
- Composed into a JavaFX `ColorAdjust` on every change
  (`updateImageAdjustments`, `:176-188`): `setContrast`, `setBrightness`,
  `setHue`, `setSaturation`, applied as an *effect* on the source `ImageView`.
- At conversion time the engine snapshots the **adjusted view**:
  `ditherEngine.setSourceImage(sourceImageView.snapshot(null, null))`
  (`prepareForConversion`, `:235-241`). So adjustments sit strictly *before*
  scaling/quantization (`setSourceImage` scales to output size,
  `ImageDitherEngine.java:83-94`).
- Formulas (JavaFX `ColorAdjust` shader semantics, applied in this order):
  1. **Brightness** (additive, per channel, clamped): `c' = c + b`
  2. **Contrast** (pivot at mid-gray): `c' = (c − 0.5) · (1 + k) + 0.5`
  3. **Saturation** (luma-referenced mix, Rec.709 luma):
     `L = 0.212671·R + 0.715260·G + 0.072269·B`; `c' = L + (c − L) · (1 + s)`
  4. **Hue**: rotation of hue in HSL space (matrix form), alpha untouched.
  Only saturation is luminance-preserving; brightness/contrast shift luminance
  directly. Values are doubles in [−1, 1] (hue is a fraction of a turn in the
  shader).
- **Why it improves conversion:** the Apple II's reproducible set is tiny (16
  lores / artifact hues in hires). Pulling the source toward that gamut *before*
  quantization reduces how much error the dither must absorb: +contrast flattens
  midtone gradients that would otherwise dither noisily; brightness lifts dark
  fields that would collapse to black; −saturation avoids chasing hues the
  artifact model cannot render (the metric then stops fighting irreducible color
  error). It is a cheap global knob ahead of an expensive per-pixel search.

---

## 5. Port recommendations for tfxt

tfxt integration sites (all in `src/core/convert.ts`):

- **Candidate scoring:** `score(x0, x1)` at **:898-908** (per-channel L1 RGB abs
  error vs `base + errCur`) — the single choke point for modes 2–6 via
  `evalCand` (**:1018-1022**); mode 7 has its own inline scoring loop
  (**:958-979**).
- **Diffusion accumulation:** `floydsteinberg` / `atkinson` `Diffuse` kernels at
  **:330-346**, `addAt`/`clampErr` with `DITHER_CLIP = 64` at **:301-324**;
  deposit loop after each unit decision at **:1146-1160** (mode 7 variant
  **:983-1000**).
- **Text metric:** `textCellError` at **:196-251** (luma 77/150/29, ink<128,
  coverage deadband).
- **Uniform-row fallback:** modes 5/6 solid-region fallback at **:1177-1211**
  (`repsSolid`, `solidFor` at **:856-879**).

### Adopt

1. **Perceptual metric — yes, but upgrade the formula.** Outlaw's redmean-weighted
   RGB (`Palette.java:79-88`) is a stepping stone, not the target: its weight
   spread (~2–3:2:~2–3) is weaker than even classic redmean. Replace the L1 sums
   in `score()` (**:903-905**) and the mode-7 loop (**:968-970**) with a single
   `colorDistance(predRGB, targetRGB)` helper — implement **Oklab ΔE** (or
   CIEDE2000 if cost allows; Oklab is a few multiplies and matches perceptual
   ordering well for saturated primaries). Keep it arg-min-compatible: one call
   site per mode keeps the swap trivial and testable.
2. **Neighbor-aware boundary scoring — the important one.** Extend the scored
   window in `evalCand` (**:1018-1022**) beyond `[x0, x1)` by an overlap margin
   on both sides (Outlaw uses window 6 / overlap 3 / shift −1,
   `ImageDitherEngine.java:62-65, 418-432`), scoring left straddles against
   decided columns and right straddles against the current estimate — never
   against zeroed neighbor state. Then add a **relaxation sweep** after the row
   (rescore each unit against final neighbors, flip on improvement, re-diffuse
   the delta locally). This is the correct fix for the class of bug Outlaw only
   patched with 3 passes (§3) and the direct answer to tfxt's word-boundary
   stripe history. The existing uniform-row fallback (**:1177-1211**) stays as
   the solid-fill special case; the relaxation sweep is its patterned-field analog.
3. **Adjustment pre-pass — yes.** Add optional brightness/contrast/saturation/
   hue applied to source pixels once, before `base[]` is built (per-row target
   construction **:886-897** and mode-7 `tgt()` **:923-929**), using the exact
   formulas in §4 (JavaFX order: brightness → contrast → saturation → hue;
   Rec.709 luma for saturation). Prefer a luminance-preserving contrast variant
   (pivot 0.5 with clamping, as above) and document that brightness/contrast
   shift luma deliberately. This gives users the same "pull toward reproducible
   gamut" lever without touching the search.

### Avoid / do not port

- **The prelim-pass hack** (3× cost, HGR-only, estimate-never-revisited — §3).
  The relaxation sweep supersedes it.
- **Unclamped error accumulation** (Outlaw `propagateError` has no clamp;
  tfxt's `DITHER_CLIP = 64` at **:316-324** is better — keep).
- **Divisor > kernel-sum error bleed** (FS ÷19 vs sum 16,
  `ImageConversionWizardController.java:327-332`): causes darkening drift;
  tfxt's exact 7/16… fractions are cleaner. If anything, offer JJJN/Stucki as
  new `Diffuse` entries beside `floydsteinberg`/`atkinson` (**:330-346**,
  registered in `ALGORITHMS` **:253-259**).
- **`(int)` truncation of the window error** (`ImageDitherEngine.java:431`) and
  **greedy per-bit search** (`:198-235`): tfxt's full 256-value enumeration
  (**:1094-1110**) dominates both.
- **`next = bb2 & 127` row-end guess** and **`hgrToDhgr[0][prev]` carry drop**
  (`:184, 203, 211`): handle row ends by clamping the window / replicating the
  last decided byte, and thread carry state across the row.
- **Raster-only order:** Outlaw has no serpentine; if flat-field direction lock
  shows up in tfxt after the metric swap, alternating scan direction per row is
  a cheap experiment (Outlaw gives no precedent either way).

### Optional later

- **Phase-accurate text metric:** Outlaw scores text cells against rendered
  artifact pixels with per-pixel phase rotation and density-based brightness
  (`AppleNTSCGraphics.java:89-97`; `AppleImageRenderer.java:127,140`). tfxt's
  `textCellError` (**:196-251**) uses flat luma; scoring against the actual
  rendered cell (tfxt already renders glyphs) would close the last idealization
  gap. Lower priority than 1–3.

## §6 Dither error-space details (addendum)

Follow-up on the owner's report: FS and ordered-dither modes misbehave on solid
fills in the DHGR family. All citations `ImageDitherEngine.java` unless prefixed.

### Q1 — Error space and read-back

- **Accumulation space: source sRGB.** Scratch buffers are `int[height][width][3]`
  filled with raw `Palette.parseIntColor(argb)` from the source image
  (`generateScratchBuffer` :434-443). Diffusion adds per-channel error into these
  same RGB arrays (`propagateError` :367-384: `error = scratch[i] − newColor[i]`,
  `scratch += error·coeff/divisor`, cast to int per tap). No YIQ-space error, no
  clamping, no gamut projection — error can grow unbounded.
- **Candidate side of the error is the RENDERED color, not nominal.** In
  `hiresDither` the two artifact pixels a bit controls are read out of the
  fake-writer pixel list — `pixels.get(c*2 + 28 + pixelShiftHgr)` and `+29…`
  (:208-209, 216-217) — parsed to RGB (`Palette.parseIntColor`, :223-229) and
  used as `newColor` in `propagateError` (:231-234, 280-283). So the deposited
  residual is `(source + accumulated error) − rendered artifact color`.
- **Read-back at scoring:** `getError(imageXStart, y, scanlineXStart, 6, scratch,
  scanline)` (:418-432) renders the candidate's 3-word scanline (84 rendered px)
  through `AppleImageRenderer.renderScanline` via `fakeWriter` (:420), then sums
  `Palette.distance(renderedPixel, scratchPixel)` over a **6-rendered-px window**
  starting at `imageXStart = xx − overlap` (xx = the render column the bit
  controls, :199/250), with `scanlineXStart = 28 + c*2 − overlap + pixelShiftHgr`
  (:207/257) — i.e. 3 px of overlap each side, shifted −1 px (HGR; −2 for DHGR,
  :64-65) to align the rendered window with the source columns. Target color =
  scratch RGB (source + error); out-of-range window pixels are silently skipped
  (:423-425); the double sum is truncated to int (:431).
- **Buffer choreography (HGR):** per hi-bit variant, primary→tertiary copy
  (:195); each bit's error is propagated into tertiary as it is decided; the best
  variant is kept in secondary (:237) and tertiary→primary before the next byte
  (:242). So within-byte decisions see their own emerging error, and the winning
  byte's error survives into the next byte.

### Q2 — Rendered vs nominal in the score

**Rendered, always.** Path: candidate bits → `hgrToDhgr[carry|on/off][neighbor]`
builds the 28-bit doubled word *with cross-byte coupling* (`AppleNTSCGraphics
.java:100-123`; bit6↔bit0 merge :113-115, bit-6 carry into bit 28 :117-119) →
`renderScanline` (`AppleImageRenderer.java:94-151`) applies prev-word carry
(`scanline[s-1] >> 26 & 3`, :104-106), injects next-word bits at pixel 20
(`add = scanline[s+1] & 7`, :113-115, 133-135), rotates artifact phase `i % 4`
(:127, 140) → fakeWriter collects the ARGB pixels (:386-416) → `getError`
scores those exact pixels (:426-429). A nominal palette swatch is never scored;
straddle/phase pixels get their true coupled color. (The coupling is only as
good as the neighbor bytes fed into `hgrToDhgr` — see Q3/Q4.)

### Q3 — HGR vs DHGR: same space, weaker machinery

`doubleHiresDither` (:296-363) uses the **same** error space (primaryScratchBuffer,
RGB) and the **same** `getError`/`renderScanline` window scoring (:331, 342), but:

1. **No prelim context.** The two-pass `prelimScreen` machinery is gated
   `if (platform == Platform.AppleII)` (:141) — HGR only. DHGR right context is
   `scanline[2] = screen[y*bufferWidth + x + 4]` (:306-308), an **unprocessed
   zero** during the pass.
2. **Undecided intra-nibble context.** When deciding byte `byteOffset` of a
   4-byte nibble, the window uses `bytes[byteOffset+1..3]` (:323-340) — bytes not
   yet decided (stale zeros; screen write-back happens only after each byteOffset,
   :357-361).
3. **No variant rollback / no hi-bit pair search.** Greedy per-bit: pick on/off,
   propagate immediately (:346-355), no primary/secondary/tertiary dance, no
   second-pass-over-both-hi-variants like HGR's `:194-241`.
4. Left context `screen[x−1] << 21` (:301-303) is decided (fine); row-start
   `x < 4` → left context 0.

So DHGR has strictly weaker neighbor handling than HGR — the zeroed-neighbor
beading is unmitigated there. This matches the owner's symptom (solid fills bad
in the DHGR family) and mirrors tfxt's own comment that its per-slot search
"scores each byte against not-yet-decided neighbours" (convert.ts:1178-1182).

### Q4 — Row end / row start

- **Last byte pair of a row:** `next` is initialized `bb2 & 127` (:184) and only
  overwritten with `ctxSrc[x+2]` when `(x+startX) < bufferWidth − 2`
  (:189-191). At the row end the byte-2 loop scores against a *guess*: the
  current byte copied with the hi-bit masked. The `getError` window likewise
  silently shrinks at the right edge (skips out-of-range px, :423-425).
- **First unit of a row:** `prev = 0` whenever `(x+startX) == 0` (:185-188) —
  the previous row's last byte is *not* carried as screen context; every row
  starts with a phantom-black left neighbor.
- **Error state does carry across rows:** scratch is height-wide and
  `propagateError` writes rows y..y+2 (:374), so the last rows' residuals flow
  into the next row's first units. Only the *byte context* resets per row.
- With prelim context (HGR), `bb2`/`next` come from `prelimScreen` (:182-191) —
  an estimate from the greedy no-diffusion passes, never revisited.

### Q5 — Does anything prevent column-band lock on solid fields?

**Mostly no.** What exists: 6-px overlap window (local smoothing), downward
error taps (breaks vertical coherence slightly), and — HGR only — the prelim
context passes. What is absent: any ordered/Bayer threshold component (the
engine has none at all), serpentine, row-start jitter or error reset, and real
right-neighbor state. On a constant-color field the per-byte decision is
identical every byte (same source, same phantom/estimated right neighbor, same
`prev=0` at row start), so the bit-6/straddle misprediction repeats at byte
pitch and the right-only/down-only diffusion reinforces rather than cancels it.
Output: thin vertical stripes of wrong artifact hue at byte-pair pitch (14
rendered px per byte in HGR's 2× oversampled render; 7 px in DHGR), coherently
aligned down the image — the "beaded curtain". In DHGR it is worst (no prelim,
zeroed nibble neighbors, Q3), matching the owner's solid-fill report; HGR shows
only the residual after prelim estimation (greedy-pass bytes ≠ final
diffusion-pass bytes near boundaries).

### Q6 — Port recommendations for tfxt's dither path

tfxt already diffuses in **rendered** space: the deposit loop takes
`pred = row[x]` from `emitRange` output (convert.ts:1146-1160, mode-7 variant
:983-1000), i.e. residual = `base + errCur − emitted color`. That is the same
contract as Outlaw's rendered-`newColor` diffusion — **keep it**; it is the one
major mechanic Outlaw gets right that we must not regress.

Adopt:

1. **Window-context objective (rendered space).** Widen `score(x0, x1)`
   (:898-908) behind `evalCand` (:1018-1022) to `[x0 − m, x1 + m)`, m ≈ 3 px
   (Outlaw: window 6 / overlap 3 / shift −1/−2, :62-65), scoring right straddles
   against the *current estimate* of the next unit (existing `mem` content or a
   pre-quantized estimate), never zeros. This is the direct fix for the
   solid-fill/DHGR-family misbehavior and the word-boundary stripe class.
2. **Relaxation sweep as the boundary oracle.** After a row's units are decided,
   rescore each unit with the final neighbors; flip when the objective improves;
   deposit the delta through the existing clamped `Diffuse` kernels
   (:330-346, `DITHER_CLIP=64` :316-324). Run it for modes 4/5/6 (and 7's
   nibbles); it subsumes most of what the uniform-row fallback (:1177-1211)
   hand-fixes for solids, without the HGR-only asymmetry.
3. **Explicit row-end/row-start context.** Clamp or edge-replicate the last
   decided byte at row ends instead of Outlaw's `bb2 & 127` guess (:184) and
   `prev=0` (:185-188); keep error state continuous across rows (tfxt already
   rotates `errCur/errNext/errNN` per row — same property).

Skip:

- Unclamped error accumulation and divisor>sum bleed (:367-384;
  ImageConversionWizardController.java:327-332) — tfxt's clip + exact fractions
  are strictly better.
- The zeroed-neighbor DHGR path and the prelim-pass hack (:141-158) — the
  relaxation sweep fixes both paths uniformly at 1/3 the passes.
- `(int)` truncation of window error (:431) and greedy per-bit search
  (:346-355) — tfxt's exact-word enumeration over `HGR_TO_DHGR` (:1094-1110)
  remains the candidate oracle; diffusion state stays per-unit in emitted-color
  space, exactly as today.

Combination contract: solver = candidate oracle (full enumeration, rendered
emit via `emitRange`); diffusion = per-unit residual in emitted-RGB space with
clamp; objective = overlap-window rendered distance (metric swap per §5.1);
relaxation sweep = boundary correction pass feeding deltas back through the same
kernels. Ordered dither (bayer bias in `base[]`, :886-897) is untouched and
composes: it perturbs targets before scoring, and the sweep rescores with the
same biased targets.