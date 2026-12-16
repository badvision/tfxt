# Mode Status Report (modes 0–7)

Date: 2026-12-13. Scope: `src/core/convert.ts` (converter), `src/core/renderer.ts` +
`src/core/colors.ts` (render/emit), `src/core/geometry.ts`, `src/core/tables.ts`,
`src/core/blur.ts`, `src/core/__tests__/convert.test.ts`. All findings below were
verified by reading the code and by running probes/tests in this session; line
citations are `convert.ts` unless prefixed.

## 1. Test results

`npm test` (vitest run, full suite): **205 passed / 8 failed (213 total)**, 15 test
files, 2 failed files (convert.test.ts, optimize.test.ts).

| File | Result | Failures |
|---|---|---|
| convert.test.ts | 5 failed | see below |
| optimize.test.ts | 3 failed (timeouts + 1 perf guard) | **pass 13/13 when run alone** — full-run failures are CPU contention with the heavy convert.test.ts run (vitest runs files in parallel), not regressions |
| other 13 files | pass | — |

The 5 genuine convert.test.ts failures:

1. `degenerate fill baselines > solid primaries ... mode 4 blue luma`:
   expected |meanLuma − 122.0| ≤ 10, got **12.07** (actual mean luma 109.93).
2. `photo-like column aliasing (m5/m6 nearest) > mode 5 ... column-flat`:
   column deltaE spike **0.2635** vs bound 0.15 (test comment: pinned at ≤0.003
   after the exact-word solver).
3. Same for mode 6 (0.2635 vs 0.15).
4. `constant-chip blur selection (t39) > m5 orange chip picks chip:word:552a552a`:
   winner is now `chip:cone-dash1`. Blur = 0.3199 ≤ documented bound 0.34, so the
   quality gate passes; only the class anchor is stale.
5. Same for m6 orange.

## 2. Per-mode status table

Solid-color round-trip = convert a full-frame solid (white/black/red/blue/green),
render back through `renderFrame`, mean per-channel error over the interior
(excluding the 8-px frame edge). "Window" = the jace-adjudicated PRIM windows in
convert.test.ts (luma ±10, near% ±15).

| Mode | Algorithms | Conversion approach | Solid round-trip (white/black/red/blue/green) | Known issues |
|---|---|---|---|---|
| 0 text 40col | nearest only (others throw `ConvertValidationError`, :1053) | Two-stage per-cell greedy: empirical glyph-render masks (192 codes incl. inverse half), combined text error (asymmetric pixel term + structural-miss penalty + coverage term), band ink-balance post-pass for gap cells | white ✓ 0.00 / black ✓ 0.00 / red ✗ 85 / blue ✗ 85 / green ✗ 170 — **monochrome by design** (jace-faithful text render is 1-bit; fg is an annotation via `fgOut` only) | Color cannot round-trip (by design). White textMean 102.2 is fully explained by the documented jace-faithful dark x=559 edge column. 1-px vertical stripes alias against the 7px cell (documented band-ink test). Glyph ink-fraction gap 0.37–0.63 handled by the band-balance post-pass. |
| 1 text 80col | nearest only | Same as mode 0, aux/main split per column pair | white ✓ / black ✓ / red ✗ / blue ✗ / green ✗ (monochrome by design) | Same as mode 0; aux/main band ink symmetry is pinned by tests. |
| 2 lo-res | all 5 (nearest, floydsteinberg, atkinson, bayer4, bayer8) | Per-cell greedy over 16 nibbles (row-parity split nibble), OKLab scoring, widened ±3 scoring window, neighbour seeding (est23), diffusion in OKLab with clip 0.25 + black stop + rowExactGate; constant-region isotropic policy | white ✓ / black ✓ / red 28.7 (NTSC artifact red-orange (255,86,0)) / blue 24.3 / green 28.7 — **all within jace windows, test passes** | Odd-cell scoring window overshoots the word by 2 cols (bug B1). est23 samples source rows 0–7 only (bug B2). |
| 3 double lo-res | all 5 | Two-pass per-cell greedy (aux nibble pass 1, main nibble pass 2 against its own best), same scoring/policy machinery | white ✓ / black ✓ / red 28.7 / blue 24.3 / green 28.7 — windows pass | Odd-cell overshoot (B1), stale estimator (B2). The pass-2 "own best" fix (rendered white over black units) is in place (:1706–1724). |
| 4 hi-res | all 5 | Per-word two-byte greedy (b1 pass, b2 pass vs own best) with extraHalfBit carry replay (:1109–1124, :1732–1784), word dedupe by rendered result, est4 neighbour seed, diffusion + policy | white ✓ / black ✓ / red 28.7 ✓ / **blue 60.0 ✗** / green 48.4 (window passes) | **Solid blue fails its luma anchor** (B5): renders (0,168,255) cyan with black artifact columns at ≡26–29 mod 28. Every word's window overshoots by 2 cols (B1). Thin 2px diagonals ghost-duplicate one word (28px) left and vanish on some rows (B4). Slowest mode (~3.2 s/frame). |
| 5 DHGR | all 5 | Per-slot byte greedy over slotCands (reps + solved-word field bytes), exact DHGR word solver (28-bit word per palette color, pairwise-compatibility exhaustive search + coordinate-descent fallback, :814–1016), solid-region fallback (uniform tile adopted only if it beats the decided row by 25%, :1833–1880), constant-block blur-chip search (word/flat/phase/cone/cone-dash/checker/tile/parity candidates, blur metric + phase-band discriminator + spike metric, :2269–2651) | white ✓ / black ✓ / **red 57.0 → dark magenta (177,0,93) cone-dash texture** / blue 24.3 ✓ / green 28.7 ✓ — PRIM windows pass | Red-family solids render as a dark-magenta serpentine-dash texture: **hardware-faithful** (the DHGR NTSC phase palette has no red-family color; documented and anchored in the t39 chip tests with blur bounds). Photo-like gradients render as patchwork with black gaps (B1/B3, failing tests). Slot-3 window overshoot (B1). estRep samples rows 0–7 (B2). Odd-row-wins (B3). 1–3px diagonals vanish entirely (B4). |
| 6 DHGR mixed | all 5 | Same as mode 5; monitor='rgb' adds hi-bit gating (useColor per group, :1075, colors.ts:77–90); chip search adds the 0x80 hi-bit variant | Identical to mode 5 on NTSC (default); hi-bit gating only changes RGB-monitor renders | Same as mode 5. |
| 7 chunky 4-bit | all 5 | Per-nibble joint search over all 4 buffer rows of a data row (one byte = two 4-bit pixels, high left), bimodal-nibble blot guards (black-majority and thin-black-minority restricted to luma ≤128, :1480–1505), diffusion with per-row carry, no NTSC straddle (flat 16-color palette, spec-only linear $0400 layout) | white ✓ 0.00 / black ✓ 0.00 / blue ✓ 0.00 / green ✓ 0.00 / red 31.7 (palette red (208,0,48), window passes) | Cleanest mode: exact round-trip for 4 of 5 primaries. Red is the flat palette's red, not pure red (hardware). |

Mode derivation: modes 0–6 auto-derive from soft switches; mode 7 needs an explicit
`{ mode: 7 }` (:387–397). Round-trip auto-derive vs explicit render is pinned by tests.

## 3. Color metric: OKLab (perceptual) — matches/exceeds the outlaw reference

All graphics-mode scoring is **OKLab** (`srgbToOklab`, color.ts): per-unit greedy
scoring (:1431–1442), candidate seeds est4/estRep/est23, the DHGR word solver
(:966–1016), the constant-region policy (phase means, hue gates), diffusion error
accumulation (deposited in OKLab, clipped at 0.25, :351–363), and the blur metric
(blur.ts, linear-light gaussian σ=4 + OKLab deltaE). For reference, the outlaw
editor uses a redmean-weighted RGB distance (docs/OUTLAW_NOTES.md §1) and hgrtool
uses Euclidean YIQ (docs/HGRTOOL_NOTES.md §2) — tfxt's OKLab metric is strictly
more perceptual than both references.

Two exceptions, both inconsequential for pixels:
- Text stage-2 fg pick uses plain squared-RGB distance (:578–587, :741–754) — fg is
  an editor annotation; the jace-faithful text render is monochrome.
- Text cell error works in luma (77r+150g+29b) space — appropriate for 1-bit ink/paper.

## 4. Scoring-window fix: present, but introduced a word-boundary overshoot bug

**The fix is in the code.** `straddleOff` is computed per mode and used consistently:

- Greedy scoring (:1630–1647): `straddleOff = mode 2|4 ? 2 : mode 3|5|6 ? 3 : 0`;
  `evalCand` emits the window at `colIn + straddleOff .. + cols` and scores
  `row[x + straddleOff]` against the source at `x`.
- Constant-region policy (:1911): same offset; `measureBlock` reads
  `row[x + straddleOff]` (:2162); the blur-chip rows are sampled with the offset
  (`chipRows.set(row.subarray(x0 + straddleOff, ...))`, :2280).
- Infrastructure: `emitScanline` supports windowed emit (`sFrom/sTo/colFrom/colTo`)
  with correct straddle-head and tail-`add` injection for windows starting past
  pixel 20 (colors.ts:244–279).

**Bug B1 (found this session): the shifted window overshoots the 28-px word for
some units, and the overshoot columns are emitted from the WRONG word's stream and
scored as if they were real.** The window `[colIn + straddleOff, colIn + straddleOff +
cols)` exceeds column 27 whenever `colIn + straddleOff + cols > 28`:

- mode 4: every word (colIn=0, cols=28 → [2,30)): columns 28–29 (next word local
  0–1) emitted from this word's stream.
- modes 2/3: odd cells (colIn=14, cols=14 → [16,30)): 2 columns overshoot.
- modes 5/6: slot-3 units (colIn=21, cols=7 → [24,31)): 3 columns overshoot.

`emitScanline` writes those columns into the next word's row territory using the
current word's bit stream, while the true renderer produces them from the NEXT
word's stream (+ this word's straddle). The right-context emit that follows
(:1632–1645) overwrites only the 3 scoring-context columns of word+1 (local 2–4
for m4/m2/m3, local 3–5 for m5/6 slot 3), never the overshoot columns. The score
window includes them, so the unit's own last 2–3 source columns are judged against
unreachable, wrong-stream pixels — systematically biasing byte choice at word
boundaries. This is the most likely cause of:

- the photo-like column-aliasing regression (spike 0.003 → 0.2635, failing tests),
- the ramp patchwork below (the black gaps land exactly on slot-3 units),
- and possibly part of the m4 diagonal ghosting.

Before the fix the window was presumably `[colIn, colIn + cols)` (no overshoot),
which is consistent with the test's "measured after the exact-word solver: spike
≤ 0.003" pin predating the straddleOff change.

## 5. Solid-color round-trip details (sanity run, this session)

Convert solid → `convertImage({algorithm:'nearest'})` → `renderFrame` → mean
per-channel interior error:

| Mode | white | black | red (255,0,0) | blue (0,0,255) | green (0,255,0) |
|---|---|---|---|---|---|
| 0/1 | 0.00 ✓ | 0.00 ✓ | 85 (mono render) | 85 | 170 |
| 2 | 0.00 ✓ | 0.00 ✓ | 28.7 ✓* | 24.3 ✓* | 28.7 ✓* |
| 3 | 0.00 ✓ | 0.00 ✓ | 28.7 ✓* | 24.3 ✓* | 28.7 ✓* |
| 4 | 0.00 ✓ | 0.00 ✓ | 28.7 ✓* | **60.0 ✗ (B5)** | 48.4 ✓* |
| 5 | 0.00 ✓ | 0.00 ✓ | 57.0 (magenta tex.) ✓* | 24.3 ✓* | 28.7 ✓* |
| 6 | 0.00 ✓ | 0.00 ✓ | 57.0 ✓* | 24.3 ✓* | 28.7 ✓* |
| 7 | 0.00 ✓ | 0.00 ✓ | 31.7 ✓* | 0.00 ✓ | 0.00 ✓ |

\* Within the jace-adjudicated PRIM windows (the suite's solid-primaries test
passes for all of these; only m4 blue fails). The residual errors are NTSC
artifact-palette limits, not converter bugs: lo-res red emits (255,86,0),
DHGR red-family has no exact color, mode-7 red is (208,0,48).

Notes on the user-reported "modes 5/6 broken on solid colors": white/black are
pixel-exact; blue/green/yellow/cyan land inside the documented jace windows.
Solid red-family colors render as a dark-magenta (177,0,93) serpentine-dash
texture (chip winner `cone-dash1`, 99.8% of pixels + 0.2% dark dashes) because
the DHGR NTSC phase palette contains no red-family color — the same hardware
limitation the outlaw editor faces. The t39 chip tests anchor this behavior with
blur bounds (red (250,15,0) ≤ 0.15 passes; the pure (255,0,0) chip is worse but
unanchored). This is "working as documented", though it will keep reading as
"broken" to users expecting red.

## 6. Specific bugs found and root causes

**B1 — scoring-window word-boundary overshoot (see §4).** convert.ts:1631.
Affects m2/3 odd cells, m4 every word, m5/6 slot-3 units. Failing photo-aliasing
tests are the observable symptom. Fix: clamp the emit window to the word and emit
the remainder from word+1 with its true carry (the right-context path already does
this for the 3 scoring columns; extend it to the overshoot columns), or score only
columns this word actually renders.

**B2 — neighbour estimators sample only source rows 0–7.** est4 (:1284–1291),
estRep (:1253–1260) and est23 (:1312–1319) each average source buffer rows
`yy = 0..7` and are computed once per convert call, before the row loop. Every
row's right-neighbour seed therefore reflects the TOP of the image. For any
vertically-varying content (diagonals, photos, the photo-test ramp whose rows
0–7 are pure black background) the seeds are wrong on most rows, mis-scoring the
3 tail columns of every unit. The ramp's black gaps coincide with these bad seeds.
Fix: compute seeds per row (or per row pair) inside the `by` loop, or accept the
cost of an per-row estimate.

**B3 — odd-row-wins discards even source rows (modes 2–6).** The row loop scores
buffer row `by` against source row `by` and writes memory; for `by = 2k+1` the
decision overwrites `by = 2k`'s (:1403–1410, :1817–1831). Verified empirically:
a source with black even rows / white odd rows converts to white memory, and both
buffer rows render white — the black source rows are lost. Effectively a vertical
decimation with odd phase and no blending. Contributes to perceived vertical
aliasing on photos. (Mode 7 is unaffected: it scores all 4 buffer rows jointly,
:1447–1548. Text modes are unaffected: convertText handles rows directly.)
Whether odd-wins is intentional needs a product decision; if so it should be
documented, and blending (or even-row preference) is worth evaluating.

**B4 — thin lines / diagonals (matches the user's "duplicates on diagonal lines"
report).** Measured this session (policy off, nearest):
- m5, 1-px white diagonal on black: **renders nothing** (rows 100/140/180: zero
  bright pixels). A 1-px line inside a 7-px unit is a minority → the unit picks
  the background byte.
- m5, 3-px diagonal: almost entirely lost (2 bright px at one sampled row).
- m4, 2-px diagonal: renders as a ~5-px segment at the correct position PLUS a
  ghost duplicate **one word (28 px) to the left** (e.g. line at src x=141 →
  white at 140–144 and 109–113), and is missing entirely on other rows
  (native rows 70/90: no line at all). The user's "14px-left duplicates" is the
  same class (word-period ghosting; exact offset depends on line position).
Root cause: per-unit majority behavior for minority features + the straddle-offset
scoring model judging features at shifted positions + B1/B2. The photo test
already excludes 2-px stroke windows as a "pre-existing unit-quantization limit",
so total loss of 1-px lines in m5 is known; the m4 ghost duplicate is not pinned
anywhere and looks like a genuine defect.

**B5 — m4 solid blue fails its luma anchor.** Solid blue converts to a field of
(0,168,255) (cyan-ish NTSC artifact color) with **black artifact columns at
≡26–29 mod 28** (luma 0) and 63-luma columns at ≡2/30; full-frame mean luma
109.93 vs the 2026-12-12 jace-capture anchor 122.0 ± 10 → fails by 2.07.
Policy on/off makes no difference (the greedy search itself writes these bytes;
isoSpec empty). Either the anchor is stale (memory changed after the straddleOff
fix) or the search regressed; adjudicate against a fresh jace capture of the
current memory, then re-anchor or fix. The black boundary columns are also a
visible word-boundary artifact class on any blue-ish content.

**B6 — t39 orange chip class anchor stale.** Winner flipped from
`chip:word:552a552a` to `chip:cone-dash1` (blur 0.3199 ≤ 0.34 bound — the quality
gate still passes). The t43 comment claimed orange was unaffected by the
texture-preference tiebreak, so a later change (t45 spike weighting or the
straddleOff fix) flipped it. Re-adjudicate and re-anchor the test, or gate the
tiebreak so orange keeps its word.

**B7 — m5 Floyd-Steinberg gradient luma skew.** 560-px horizontal gray gradient:
m4 FS mean luma 124.5 vs source 127.3 (Δ2.8, fine); **m5 FS 109.7 vs 127.3
(Δ17.6 dark)**; m5 bayer4 119.9 (Δ7.4). Diffusion on the 4-phase DHGR palette
biases dark on smooth gradients — relevant to the user's "dithering issues"
report. (Flat gray(128) with policy off is pinned at 120–134 and passes; the skew
appears on gradients.)

**Non-bugs worth stating explicitly:**
- Text modes 0/1 are monochrome renders by design (jace-faithful); solid color
  cannot round-trip. fg colors are an annotation layer (`fgOut`).
- White-source textMean (102.2 / 51.2) is fully explained by the single
  documented jace-faithful dark x=559 edge column (the solid-fill gate test pins
  that no interior column may darken).
- m5/6 red-family solids → magenta texture is hardware-faithful (no red in the
  DHGR NTSC palette), anchored by the t39 blur-bound tests.
- optimize.test.ts full-run failures are parallel-execution contention; the file
  passes 13/13 alone (45 s).

## 7. Recommendations (prioritized)

1. **Fix B1 (window overshoot)** — clamp/complete the evalCand emit window at the
   word boundary; re-run the photo-like column-aliasing tests (target: restore
   spike ≤ 0.15, ideally the pinned ≤ 0.003) and the ramp probes. This is the
   highest-impact fix: it explains the failing photo tests and the worst
   photo-quality symptom (patchwork gradients with black gaps at word boundaries).
2. **Fix B2 (stale row-0–7 estimators)** — per-row seeds; measure on the ramp and
   diagonal probes together with fix 1.
3. **Adjudicate B5 (m4 blue)** — fresh jace capture of the current m4-blue memory;
   re-anchor the PRIM window or fix the search. The black ≡26–29-mod-28 columns
   are a visible artifact worth its own gate once resolved.
4. **Decide B3 (odd-row-wins)** — document or change; if changed, evaluate
   even-row preference vs blending on photo sources and re-pin the gray-field and
   aliasing gates.
5. **Re-anchor B6 (orange chip)** after re-adjudication; cheap.
6. **B7 (m5 FS gradient skew)** — investigate the diffusion bias on the 4-phase
   palette (e.g. luma-aware error scaling); medium priority, affects dithered
   photos.
7. **Thin-line handling (B4)** — known unit-quantization limit for m5; the m4
   ghost duplicate should get a regression test and a fix pass (likely falls out
   of fixes 1–2).
8. **Test hygiene** — run optimize.test.ts with `fileParallelism: false` (or a
   larger timeout) so its perf guards don't fail under contention; the X1 guard
   (6000 ms) measured 6024 ms under load and passes comfortably alone.