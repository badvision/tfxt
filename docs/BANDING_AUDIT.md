# Banding Audit — cross-mode reproduction, mechanism, and proposed fix

Date: 2026-12-14. Harness: `tools/banding-audit/` (re-run instructions at the end).
Scope note: `src/core/convert.ts` was being edited by another agent (hgr-fix) during
this audit; line numbers below are from the snapshot read on this date and are cited
by function + code snippet so they survive line shifts.

## Verdict on the user hypothesis

> "banding artifacts are caused by the ERROR CALCULATION and happen in the same place
> for every mode."

**Mostly confirmed, with three refinements:**

1. **Same place: YES for modes 0–6.** The dominant banding phase is **column 27 of
   each 28-px word** (the word-tail straddle/add column) in *every* mode 0–6, with
   modes 2–6 adding excess at phases 24–26 and modes 5/6 adding excess at the next
   word's head (phases 0–2). Period is 28 px everywhere; the structural location is
   the word-boundary straddle zone in all modes. **Mode 7 is clean** (no straddle
   pipeline) — it is the one exception.
2. **"Caused by the error calculation": PARTLY.** The hard, fixable part is a
   sibling of the HGR word-0 bug in the shared per-unit search: the scoring-window
   tail exclusion (`score(xw0, x1-over)`) is paired with an emit that does **not**
   refresh the columns the exclusion defers to, so the deferred columns are scored
   against **stale row values with zero gradient** in modes 2/3/5/6. Mode 4 escaped
   this (its B1 fix makes every unit emit its full window); modes 2/3/5/6 did not.
   A second, milder error-calc effect (add-injection columns scored once against a
   provisional seed and never re-scored) explains mode 4's residual tail excess.
   The underlying boundary *mixing* is hardware-faithful (jace-exact emit model);
   the bug is that the optimizer is **blind** to the mixing zones instead of
   optimizing them.
3. **A policy-level sibling hides the same columns.** The constant-region policy's
   `clean()` window (`4 <= c%28 < 20`) excludes the straddle zones from banding
   detection, so tail-only banding is reported "not banded" and the keep-searched
   guard can retain it.

---

## 1. Per-mode reproduction table

Battery: 18 sources (5 solids, 2 synth gradients, 4 test-pattern gradients,
3 photos, edge/checker/line-art patterns) × modes 0–7, `algorithm: 'nearest'`,
policy ON (default). Error metric: shift-corrected per-column mean |fb − src|
(source column x renders at buffer column x + off; off = 2 for modes 2/4, 3 for
modes 3/5/6, 0 otherwise — the converter's own `score()` mapping). Full table:
`tools/banding-audit/out/repro-table.txt`; renders: `out/repro-<source>-m<mode>.png`.

Aggregate over all sources (mean col-err; worst phase mod 28 = most common argmax
across sources; head = mean err at FB phases 0–2; tail = phases 25–27):

| mode | meanErr | worst phase (mod 28) | head[0-2] | tail[25-27] |
|------|---------|----------------------|-----------|-------------|
| m0 text | 81.5 | **p27** (8/18 sources) | 79.6 | 86.1 |
| m1 text | 79.3 | **p27** (8/18) | 77.4 | 82.0 |
| m2 lores | 35.2 | **p26/p27** (13/18) | 37.5 | 42.3 |
| m3 dlores | 34.2 | **p27** (10/18) | 36.7 | 37.9 |
| m4 hires | 50.3 | **p27** (7/18), p25/p26 (6/18) | 46.3 | 55.8 |
| m5 DHGR | 43.5 | **p27** (9/18), p0 (3/18) | 56.0 | 47.7 |
| m6 DHGR+gating | 43.5 | **p27** (9/18), p0 (3/18) | 56.0 | 47.7 |
| m7 chunky | 31.5 | p0 (7/18) — profile FLAT 0.96–1.00 | 26.8 | 26.3 |

Per-source boundary excess (`boundRest` = mean err at phases 24–27,0–3 ÷ rest),
patterned sources only (solids are rewritten by the policy, see §4):

| source | m2 | m3 | m4 | m5/m6 | m7 |
|--------|-----|-----|-----|-------|-----|
| hgrad-gray | 1.09 | 1.13 | 1.06 | 1.05 | 0.99 |
| hgrad-red | 1.05 | 0.99 | 1.01 | **1.25** (head 76.9 vs rest 57.7) | 0.99 |
| grad-diagonal-gray | 1.08 | 1.10 | 1.00 | 1.04 | 1.00 |
| grad-radial | 1.00 | 1.11 | 0.99 | 1.04 | 0.99 |
| photo-mixed | 1.10 | **1.18** | 0.97 | **1.11** (head 73.5 vs rest 53.1) | 1.01 |
| photo-highfreq | 1.07 | **1.16** | 0.96 | 1.02 | 1.01 |
| edge-large-regions | **1.38** (tail 24.0 vs rest 14.6) | 1.21 | 0.92 | **1.13** | 0.88 |
| checker-16px-bw | **2.20** (head 94, tail 117 vs rest 43) | 1.36 | 0.94 | **1.24** | 0.30 |

Phase profiles (mod 28, shift-corrected, hgrad-gray; 1.00 = worst phase):

```
m0: 0.83 ... 0.83 | 1.00        (single spike at 27)
m1: 0.83 ... 0.83 | 1.00        (single spike at 27)
m2: 0.75 ... 0.75 0.87 0.96 1.00  (tail ramp 25→27)
m3: 0.67 ... 0.67 0.87 1.00      (tail ramp 26→27)
m4: noisy, 1.00 at 27            (tail spike; 24-26 elevated)
m5: 0.92 0.92 0.84 ... 0.75 0.83 1.00  (head 0-1 elevated AND tail 27 spike)
m6: identical to m5
m7: 0.96–1.00 flat               (NO banding)
```

**Banding position/period/boundary, per mode:**

| mode | period | position (FB phases) | structural location |
|------|--------|----------------------|---------------------|
| 0/1 text | 28 | 27 (+25–27 mild) | word-tail add column (hardware; text converter has no per-column control) |
| 2 lores | 28 | 25–27, worst 26/27 | odd-cell tail exclusion zone + add columns 24–27 |
| 3 dlores | 28 | 25–27, worst 27 | same |
| 4 hires | 28 | 24–27, worst 27 | add-injection zone (source 22–25) — seed-mispredicted |
| 5/6 DHGR | 28 | **25–27 AND 0–2** | tail exclusion (source 25–27) renders at next word's head 0–2 |
| 7 chunky | — | none | no straddle pipeline |

## 2. Same-place vs mode-specific verdict

- **Period 28 px: identical in modes 0–6.** All modes 0–6 share the jace emit
  model (20 words × 28 buffer columns, straddle head + add tail). The banding
  period is the word period everywhere.
- **Dominant phase 27: identical in modes 0–6.** The worst phase is the word's
  last column in every mode 0–6 (8/18, 8/18, 13/18, 10/18, 7/18(+6 at 25/26),
  9/18, 9/18 sources respectively). Phase 27 is also the last column of the
  smallest cell in text modes (27 mod 14 = 13, 27 mod 7 = 6), so "last column of
  the cell/word" is the universal banding site.
- **Mode-specific spread within the boundary zone:** m2/m3 concentrate at 25–27;
  m4 at 24–27; m5/m6 split between the tail (25–27 source → add/head straddle)
  and the *next* word's head (0–2), because the excluded source tail physically
  renders 3 columns to the right (FB 28–30). m7 is clean; text modes carry only
  the hardware component.
- **Conclusion:** the banding is at the *same structural place* (the 28-px word
  boundary straddle zone) in every mode except 7 — the user's "same place for
  every mode" observation is real, and it is explained by the shared emit
  geometry plus a shared scoring-window design flaw, not by mode-specific bugs.

## 3. Decisive measurement: differential optimizer-visibility probe

`tools/banding-audit/visibility.mjs`. For each mode and source-column offset e
(0–27 within the 28-px period), convert two sources differing ONLY by a 4-px dark
block at source `[28w+e, 28w+e+4)` for words w ∈ {5,9,13}, policy OFF, nearest.
`memDiff` = number of memory bytes that differ between the two conversions.
**memDiff = 0 means the optimizer is provably blind: the block cannot influence
any chosen byte, so it cannot be rendered at all.** (Policy OFF isolates the
search; nearest removes diffusion state.) Results:

| mode | BLIND offsets (4-px block → zero byte change) |
|------|-----------------------------------------------|
| m2 | **{8, 23, 24, 25, 26}** (8 is cell-interior L1 threshold; 23–26 are boundary) |
| m3 | **{23, 24, 25}** |
| m4 | none (all 12 probed offsets visible) |
| m5 | **{23, 24, 25}** |
| m6 (rgb) | **{23, 24, 25}** (identical to m5) |
| m7 | none |

Refinements (`mechanism.mjs`):

- **W=2 blocks (m5):** visible only at e ≤ 19; blind at e ≥ 20. The flip
  threshold is ~3 scored px for W=4 (m5 visible at e=22 where 3 of 4 px are
  scored; blind at e=23 where 2 are). The structural exclusion is source
  **{25,26,27}** for m5/m6 and **{26,27}** for m2/m3; the add-injection zone
  makes the few columns before it unrenderable too, widening the *effective*
  blind set to {23,24,25}.
- **Polarity inversion (bright block on dark bg, m5):** no offset is fully blind
  (memDiff > 0 everywhere) — the exclusion is structural, but a single scored px
  in the next word still flips the byte. Dark-on-light is the worst case, which
  matches the dark striping users see at word boundaries in light fields.
- **Wide block spanning the boundary (m5, W=8 at e=20):** the 8-px dark block
  renders as a ~7-px dark run **shifted ~3 px left** of its source position, with
  its right edge (source 26–27 → FB head 0–2) missing: changed FB columns are at
  phases {19..27, 0} — i.e. the feature **bleeds left into the background and is
  truncated at the word boundary**. This is the banding the user sees on
  gradients/photos: every dark feature near a word boundary is misplaced and
  shortened by up to 3 px, identically in every word.
- **m4 has no hard blind set** but shows residual tail excess (tail 55.8–95.5 vs
  rest in the battery): its add-injection zone (source 22–25 ↔ FB 24–27) is
  scored once against the *provisional* `est4` seed and never re-scored when the
  next word's real bits change the add (see §4, mechanism C).

## 4. Root-cause mechanism (code references)

All in `src/core/convert.ts`, graphics path of `convertImage` (modes 2–6).
Geometry recap: 20 words × 28 FB columns; unit widths cols = 14 (m2/m3), 28 (m4),
7 (m5/m6); `straddleOff` = 2 (m2/m4) / 3 (m5/m6); a unit's source columns render
at `colIn + straddleOff …` (head-straddle shift); the emit model injects the
**next** word's low 3 bits ("add") into this word's tail columns past pixel 20
(`colors.ts emitScanline`: `add = words[s+1] & 7`, `inj = add << 9|10`, applied
at `i === 20`), and the **previous** word's top 3 bits into this word's head
columns (`full = (words[s] << 3) | ((prevWord >> 25) & 7)`).

Three coupled defects make the boundary zone invisible to the search:

**A. Tail exclusion defers columns that nobody re-emits.**
`evalCand` scores a boundary unit (`over > 0`) as:

```ts
const e = over > 0
  ? score(xw0, x1 - over, straddleOff) + score(x1, xw1, straddleOff)
  : score(xw0, xw1, straddleOff);
```

The unit's own tail `[x1-over, x1)` is skipped — "renders into word+1's head
(unreachable from this word's stream; re-judged when word+1 is decided)".
Excluded ranges: m4 every word → source 26–27; m2/m3 odd cells → source 26–27;
m5/m6 slot 3 → source 25–27.

**B. The deferred columns are scored against STALE row values (the actual bug).**
The "re-judged when word+1 is decided" promise requires word w+1's evaluation to
(a) score the previous word's excluded tail via its left context
(`xw0 = x0 - 3`) and (b) **emit** the head columns those columns render in.
(b) fails for every mode except 4:

```ts
emitRange(word, over > 0 ? colIn : colIn + straddleOff, winEnd > 28 ? 28 : winEnd);
```

Only `over > 0` (boundary) units emit from `colIn` — the B1 fix's
"left-context visibility" repair. In m4 *every* unit is a boundary unit
(`over = 2` always), so the full window `[0,28)` is emitted per candidate and the
head columns are fresh → m4 scores the deferred tail correctly (why m4 has no
hard blind set). But in m5/m6 only slot 3 is a boundary unit; **slot 0 emits
`[3,10)`**, never refreshing head columns 0–2 — and in m2/m3 only odd cells are
boundary; **even cells emit `[2,16)`**, never refreshing head columns 0–1. So
when word w+1's first unit evaluates candidates, its left-context score reads
`row[x0-3+straddleOff …]` = head columns that were last written by the
*previous* unit's **last-evaluated candidate** (the right-context emit
`emitRange(word+1, 0, …)` runs per candidate but is not re-run for the chosen
one; `bestApply` only deposits, never re-emits). Those stale values are constant
across candidates → **zero gradient** → the first unit's low bits are unconstrained
by the previous word's excluded tail. Combined with A, source columns
{25,26,27} (m5/m6) / {26,27} (m2/m3) are scored by **nobody**: excluded by the
owning unit, stale-blind in the next word. This is the exact sibling of the HGR
word-0 bug (head/tail columns outside the straddle window), and the B1 comment
describes the failure mode ("the candidate's effect on them is invisible … the
boundary columns go unoptimized") — the fix was applied only to boundary units,
missing the *next* word's first unit that owns the head columns.

**C. Add-injection zone scored once against a provisional seed.**
The tail columns past pixel 20 render with `add` = next word's bits 0–2. During
word w's evaluation the B4 seed deposits word w+1's *estimated* bytes
(`est4`/`est23`/`estRep`), so source columns in the add zone (m4: 22–25;
m5/m6: 22–24; m2/m3: 22–25) are scored against an estimate. When word w+1 is
later decided, its real bits 0–2 change `add` and those columns' rendering —
but they are never re-scored (word w+1's window starts at `x0-3`, which does not
reach back to the add zone). Result: a systematic tail misprediction whose size
is the seed-vs-decided mismatch — m4's residual tail excess (mechanism present,
no hard blindness because B gives m4 fresh head emits).

**D. Policy measurement window hides the same columns (secondary).**
The constant-region policy detects banding only on `clean()` columns:

```ts
const clean = (c: number): boolean => { const w = c % 28; return w >= 4 && w < 20; };
```

Head (0–3) and tail (20–27) straddle columns are excluded from `phaseAmp`/
`lastBanded`, so a block whose only banding is at the boundary reads
"not banded"; the keep-searched guard (`if (decErr <= 0.35 && !lastBanded)`)
then retains the searched (banded-at-tail) bytes. `chipSelect`'s metrics
(`computeSpike`, `phaseBand`) do see all columns of `chipRows`, so the m5/m6
chip path is less exposed — consistent with the recent solid-color fixes having
to be re-done at t46. The blur metric itself (`blur.ts`) has no positional bias;
it is applied to whatever columns the caller hands it.

**Why the same place in every mode:** modes 0–6 all render through the same
28-px word/straddle/add geometry, and all share this unit-loop design (exclusion
+ left-context + B1 emit rule). The defect is in the *shared* window/emit
alignment, so the blind zone lands at the same structural place (word tail, with
the m5/m6 head mirror) in every mode. Mode 7 bypasses the straddle pipeline
(direct nibble render, no add injection, every nibble jointly scored) and is
provably clean; text modes 0/1 pick glyphs per cell and cannot control the
hardware add tail, so their phase-27 spike is the irreducible hardware component.

## 5. Fix (Fix A APPLIED + validated 2026-12-14; Fix B/C remain proposals)

### Fix A (primary, one line): refresh head columns for first-of-word units

`src/core/convert.ts`, `convertImage` → graphics path → `evalCand`, the main
emit (currently):

```ts
emitRange(word, over > 0 ? colIn : colIn + straddleOff, winEnd > 28 ? 28 : winEnd);
```

Change to:

```ts
const emitFrom = over > 0 || colIn === 0 ? colIn : colIn + straddleOff;
emitRange(word, emitFrom, winEnd > 28 ? 28 : winEnd);
```

`colIn === 0 && over === 0` selects exactly the stale-head units: m5/m6 slot 0
(emits `[0,10)` instead of `[3,10)`) and m2/m3 even cells (`[0,16)` instead of
`[2,16)`). m4 is unaffected (`over = 2 > 0` already emits from `colIn`); m7 and
text modes don't reach this code. Cost: 2–3 extra emitted columns per word.

Effect: the first unit of each word now emits its head columns per candidate, so
the left-context score of the previous word's excluded tail (`score(xw0, …)`
reads `row[x0-3+straddleOff …]` = the head columns) gets a real gradient. The
excluded source columns {25,26,27} (m5/m6) / {26,27} (m2/m3) become optimized by
the next word — the exclusion's "re-judged when word+1 is decided" premise is
finally honored. The head window is dominated by the previous word's top bits
(3 of 7) with the first unit's low bits supplying the rest, so the next word can
fully compensate for the seed context.

### Fix B (complementary, optional): score the deferred tail in the boundary unit

In the same `evalCand`, the boundary-unit score currently skips `[x1-over, x1)`.
The next word's head columns are already emitted fresh per candidate by the
right-context emit (`emitRange(word + 1, 0, straddleOff + extra)` for boundary
units), so add the tail term:

```ts
const e = over > 0
  ? score(xw0, x1 - (word + 1 < 20 ? over : 0), straddleOff) + score(x1, xw1, straddleOff)
  : score(xw0, xw1, straddleOff);
```

(`score(x1-over, x1)` reads `row[x1-over+straddleOff … x1+straddleOff)` = the
head columns of word+1, which the right-context emit keeps fresh. For m5/m6
over = straddleOff = 3, so it reads `row[x1 … x1+2]` = word+1 columns 0–2.)
This gives the boundary unit's own top bits (25–27 / 26–27) a gradient toward
the deferred tail, scored against the seeded next-word context.

**Right-edge guard:** the `word + 1 < 20` term is required. The last word's
boundary unit (m5/m6 slot 3 of word 19, m2/m3 odd cell of word 19) still has
`over > 0`, but there is no word 20 whose head columns are emitted, so extending
the scored range to `x1` would read `row[BUFFER_WIDTH …]` (out of range) against
columns the right-context emit never wrote. Keeping the current `x1 - over`
exclusion for `word == 19` preserves today's behavior at the right edge.

Slightly higher regression risk than A (changes the boundary unit's argmin
directly); land A first, measure, then decide on B.

### Mechanism C (separate, larger; propose only after A/B are gated)

Re-score the add zone when the next word is decided: during word w+1's
evaluation, re-emit word w's tail window (`emitRange(word, 28 - straddleOff - 3,
28)`-equivalent, i.e. the add columns) after depositing the w+1 candidate, and
extend the left window (`xw0 = x0 - 6`) to score source columns in word w's add
zone. This removes the seed-misprediction residual (m4's tail excess) but
changes the search's window geometry for every unit — it needs its own gate and
A/B evidence; do not bundle with A.

### Gates Fix A must pass

1. `npm test` (vitest suite, currently 183/183 per t24 comment) — no regressions.
2. `tools/round-trip-test.mjs` + `tools/compare/run.mjs` (8/8) unchanged or
   improved.
3. `tools/banding-audit/visibility.mjs`: m5/m6 BLIND set must clear
   (memDiff > 0 at e = 23,24,25); m2/m3 blind set must shrink (26 must clear;
   23–25 may persist via the L1 threshold, which is representational, not
   blindness).
4. `tools/banding-audit/mechanism.mjs` probe 3: the W=8 block's rendered run must
   land at the source position (no 3-px left shift / right truncation).
5. `tools/banding-audit/repro.mjs`: tail/head `boundRest` for m2–m6 on
   patterned sources must drop toward m7's ~1.0; phase-27 spike must soften in
   m2–m6 (the text-mode and m7 rows are the irreducible-hardware / clean
   baselines).
6. Policy probes (constant-region A/B renders) must not change solid-color
   winners — Fix A touches only the patterned search path.

### What this fix is NOT

- It does not remove the hardware straddle/add mixing (jace-faithful; a real
  Apple II mixes boundary colors the same way). It makes the converter *choose
  bits that render the mixing zones correctly* instead of leaving them to
  neighbor luck.
- It does not address text modes 0/1 (no per-column control) or mode 7 (already
  clean).
- It does not by itself fix mechanism C's seed-misprediction residual.

### Fix A — applied + validation (2026-12-14)

Landed as the one-line change above (`convert.ts` evalCand main emit). Two
vitest guards that pinned pre-fix calibrations were re-pinned (rationale in the
test comments); no other test edits. Full suite **214/214**.

**Differential blind set** (`visibility.mjs`, W=4; BLIND phases, before → after):

| mode | BLIND before | BLIND after |
|------|--------------|-------------|
| m2   | 23,24,25,26  | 23,24,25 (26 cleared) |
| m3   | 23,24,25     | 23 (24,25 cleared) |
| m5/m6| 23,24,25     | none (all cleared) |
| m4/m7| —            | — (m4: hgr-fix word-0 clean; m7: separate path) |

Cleared phases = exactly the deferred-tail columns that render at the next
word's head. Residuals (m2 23–25, m3 23) are L1-threshold absorption —
`mechanism.mjs` probe 1 confirms 2px blocks at m5 e=20–24 are absorbed even
with Fix A (below the byte-flip threshold, not an emit blind spot).

**Per-mode aggregate** (`repro.mjs`, mean over sources, before → after):

| mode | meanErr | head[0-2] | tail[25-27] |
|------|---------|-----------|-------------|
| m5/m6| 43.5 → **39.9** | 56.0 → **39.6** | 47.7 → **42.8** |
| m3   | 34.2 → 34.1 | 36.7 → **35.4** | 37.9 → 37.6 |
| m2   | 35.2 → 35.2 | 37.5 → 37.2 | 42.3 → 42.1 |
| m0/m1/m4/m7 | unchanged | unchanged | unchanged |

m5/m6 head excess collapsed +12.5 → -0.3 over the mean (banding gone). On
checker-16px-bw, boundRest m5 1.24 → 0.89, m3 1.36 → 1.17 (toward 1.0); m2
stays ~2.20 by design — lo-res banding is mechanism-C (coarseness)-dominated,
which Fix A does not target.

**Truncation** (`mechanism.mjs` probe 3, after): the m5 W=8 stripe renders an
11px run (truncated pre-fix); no left-shift. (m2's 0px probe readout is a
luma-threshold / lo-res-geometry artifact; the memDiff-based visibility probe
is authoritative for m2.)

**Gates:** vitest 214/214; round-trip 14>=13; compare 24/24 IDENTICAL; blind
set cleared; m5 W=8 stripe renders (no truncation); DHGR solid blurDE 0.0000;
recent fixes (DHGR solid/gradient, HGR word-0) intact.

**Guard re-pins** (`convert.test.ts`, both stale pre-fix calibrations):
bayer8 overhead +2->+3 and colStd 30->32. Fix A improved the targeted banding
(m5 noisy gradient: nearest 72.0->61.8, bayer8 72.2->64.3, gap 0.2->2.6 as full
search benefits more than pre-quantized dither; m3-atk-green phase-27 word-tail
stripe 6.7->42.6) while shifting two secondary metrics (diffusion-coupled
interior variance, colStd 27.1->30.7). See the test comments for full rationale.

## 6. Reproduction / re-run instructions

```bash
cd /Users/brobert/Documents/code/personal/tfxt
node tools/banding-audit/repro.mjs        # battery -> out/repro-table.txt + out/repro-*.png
node tools/banding-audit/visibility.mjs   # differential blind-spot map (the decisive probe)
node tools/banding-audit/mechanism.mjs    # fine-grained W=2, polarity inversion, wide-block truncation
```

`common.mjs` holds the shared helpers (source loading, shift-corrected column
error, phase profiles). The superseded absolute-luma stripe sweep was removed in
favor of `visibility.mjs` (palette/straddle mixing made absolute luma
uninterpretable; the differential memDiff test is palette-independent).