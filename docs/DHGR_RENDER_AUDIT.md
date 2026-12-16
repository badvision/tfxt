# DHGR Renderer Audit — tfxt vs Jace (modes 5/6)

Date: 2026-12-14. Question: is the tfxt DHGR renderer (modes 5/6, 560x192) correct
against the Jace cycle-accurate emulator, or does "DHGR output still looks very
incorrect" point at the renderer?

## Verdict

**The renderer is correct.** Across five purpose-built memory-image classes — solid
fills, 582 single-bit probes covering every phase/bank/row-edge combination, fully
random pages, bank-split patterns, and mode-6 hi-bit gating — the engine's render is
**pixel-identical (0 / 215,040 px)** to Jace headless screenshots of the exact same
memory, with dump-verified memory state and a byte-identical-reproducibility gate per
capture.

The single known "renderer failure" in `tools/compare/REPORT.md` (`engm5magenta`,
92.679% px differ) is a **defective reference capture**, not a renderer bug: its own
capture log proves the PNG was taken from a corrupted memory state (both loadbins
landed in aux; main held the boot pattern). Rendering that corrupted state through the
engine reproduces the reference PNG with **0 differing pixels**
(`tools/dhgr-audit/adjudicate-magenta.mjs`).

The user-visible "looks very incorrect" symptom is therefore not the renderer. The
evidence points at the scoring/conversion workstream (round-trip m5/m6: 1/30 pass,
including a near-perfect render failing on a tolerance artifact — §5) and, for
content authored against real-hardware DHGR, at the model difference documented in
JACE_NOTES §b (§6).

## 1. Harness

`tools/dhgr-audit/` (run: `node --experimental-strip-types tools/dhgr-audit/run.mjs`;
flags: `--only <ids>`, `--skip-jace`, `--no-repro`):

- `patterns.mjs` — builds 8192-byte aux+main DHGR page-1 images ($2000 layout,
  `hiresOffset(y) = textOffset(y>>3) + ((y&7)<<10)`).
- `run.mjs` — renders each image through the engine (`renderFrame` from
  `src/core/index.ts`, loaded via node native TS type-stripping; real glyphs + real
  palettes confirmed active), captures the same image through Jace headless
  (`mvn exec:java -Dexec.mainClass=jace.JaceLauncher --terminal`, same pipeline as
  `tools/capture/run.mjs`: 80STORE+PAGE2 bank routing, `memaux`/`memmain` dump
  verification, TEXT on/off full-redraw barrier, screenshot), then diffs the two
  560x384 framebuffers per pixel.
- `diag-routing.mjs` — Jace write-routing race diagnostics (§4).
- `adjudicate-magenta.mjs` — engm5magenta capture-defect proof (§3).
- Outputs: `out/results.json`, `out/{engine,jace,diff}-<id>.png`, `out/blobs/`,
  `out/logs/`.

Capture gates per Jace run (a capture is only accepted when all pass, up to 4
attempts): exit 0; post-load-2 `memaux`/`memmain` 64-byte dumps equal the intended
blob bytes (multi-line dump parsing — see §4); second identical run produces a
byte-identical PNG.

### Why the NTSC renderer is the ground truth (method deviation, deliberate)

The assignment suggested preferring Jace's "RGB display mode" to validate geometry
without the artifact-color confound. Jace's RGB-mode path is the legacy `VideoDHGR`
renderer (`-computer.video DHGR`), which uses **different geometry** (nybble→4-px
cells, `FLIP_NYBBLE`) than the authentic `VideoNTSC` path — JACE_NOTES §c and
`docs/REFSHOTS.md` ("Retired captures") establish it as a non-authentic preview that
tfxt deliberately does not port; its screenshots are not valid ground truth. The
authoritative path is `VideoNTSC`, and the engine's DHGR renderer is a direct port of
it (`src/core/renderer.ts` header, `src/core/colors.ts`). A pixel-exact match against
VideoNTSC validates geometry, bit placement, pixel mapping, straddle/tail injection,
and color in one measurement — there is no separate geometry layer to confound.

Jace build: HEAD `4b93628a5a43a72afaed9bc261f94f375e78ee2f` (same as the refshots
manifest's recorded build; dirty tree, same as manifest).

## 2. Results

| Pattern | Content | Engine options | Jace mode | Result |
|---|---|---|---|---|
| solid | 12 solid-byte bands (0x00–0x07, 0x55, 0x7E, 0x7F, 0xAA), aux==main — palette phase mapping at every i%4 phase + word-19 tail columns (x=558/559) | mode 5, ntsc | DHGR | **IDENTICAL** (0 px; 2 attempts) |
| probe | 582 single-set-bit probes: 3/row cycling kinds — aux-only bit0, main-only bit6, both bit3, aux-only bit7, main-only bit7, both bit6 — at byte offsets spanning 0..37, plus byte-38/39 row-tail edge probes on rows 0/95/191 | mode 5, ntsc | DHGR | **IDENTICAL** (0 px; 1 attempt) |
| rand | deterministic PRNG fill (mulberry32, two independent streams), all 8192 bytes x 2 banks | mode 5, ntsc | DHGR | **IDENTICAL** (0 px; 1 attempt) |
| phase | aux-only 0x7F / main-only 0x7F fills, byte-alternating complementary aux/main 0x00/0x7F | mode 5, ntsc | DHGR | **IDENTICAL** (0 px; 2 attempts) |
| mix | mode-6 hi-bit gating: hi set in aux (rows 0–95) / in main (rows 96–191), values cycling 1–6/0x55/0xAA | mode 6, rgb | MIX (toggle dance) | **IDENTICAL** (0 px; 1 attempt) |
| conv-red | existing engine-converted blob `eng-m5red-*.bin` vs existing refshot | mode 5, ntsc | (existing capture) | **IDENTICAL** |
| conv-yellow | `eng-m5yellow-*.bin` | mode 5, ntsc | (existing capture) | **IDENTICAL** |
| conv-blue | `eng-m5blueconv-*.bin` | mode 5, ntsc | (existing capture) | **IDENTICAL** |
| conv-magenta | `eng-m5magenta-*.bin` vs `engm5magenta.png` | mode 5, ntsc | (existing capture) | DIFFERS 92.679% — **capture defect, renderer exonerated** (§3) |

All comparisons: 560x384, RGB equality, engine alpha anomalies = 0. Memory blobs for
every pattern are persisted in `tools/dhgr-audit/out/blobs/` for exact repro.

What each class exercises:

- **solid**: 7-bit color index → `activePalette[phase][index]` mapping at all four
  i%4 phases, including 0x7F (all bits set) and the add=0 tail injection that makes
  x=558/559 dark — behavior previously adjudicated jace-faithful
  (`src/core/colors.ts` emitScanline comment, 2026-12-13).
- **probe**: every bit position's placement within the 28-px word (byte offsets 0, 1,
  mid, 37, and row-tail 38/39), aux-vs-main bank assignment, row-boundary handling
  (rows 0, 95, 191 straddle the 8-row memory interleave), and hi-bit discard
  (bit-7-only probes render black in NTSC COLOR — a renderer that wrongly consumed
  bit 7 would diverge here).
- **rand**: maximal stress of word assembly `(aux|x&0x7F) | (main&0x7F)<<7 | ...`,
  straddle bits across all 20 words, and palette indexing — 16,384 random bytes.
- **phase**: bank separation (aux-only vs main-only vs byte-alternating complements).
- **mix**: per-byte hi-bit gating polarity (hi set = color) in both banks under Jace
  rgbMode=MIX vs engine `{mode:6, monitor:'rgb'}`.

## 3. engm5magenta: capture defect, not a renderer bug

`tools/compare/REPORT.md` lists `engm5magenta` as the one non-identical capture
(199,296/215,040 px differ, 92.679%). Evidence chain:

1. **The capture log proves corrupted memory at screenshot time.**
   `tools/refshots/logs/engm5magenta.log` lines 89–92:
   - `memaux 2000` → `34 0C 34 0C ...` = the first bytes of
     `eng-m5magenta-main.bin` (the MAIN blob, in aux);
   - `memmain 2000` → `00 00 FF FF ...` = the RAM128k unwritten-bank init pattern
     (main never written); same at `$2228`.
   Both loadbins landed in aux — the exact write-routing race documented in
   `docs/REFSHOTS.md`. The `eng*` captures come from `tools/capture/extra.json`,
   which clones base captures with `verify: undefined` — this capture was never
   dump-gated, so the race slipped through. (The manifest entry has
   `memoryStateVerified: null`.)
2. **Rendering the corrupted state reproduces the reference exactly.**
   `node --experimental-strip-types tools/dhgr-audit/adjudicate-magenta.mjs`:
   engine render with aux = main-blob, main = `00 00 FF FF` repeating over the DHGR
   page vs `engm5magenta.png` → **0 differing pixels of 215,040**
   (`out/diff-adjudicate-magenta.png`).
3. The engine rendering the *intended* memory differs from that PNG by exactly the
   92.679% the compare harness reported — i.e. the compare harness's reconstruction
   was faithful; the reference PNG itself is the broken input.

Conclusion: re-capture `engm5magenta` with dump verification (or retire it); no
renderer change is warranted. The compare harness's own retry/verify infrastructure
(`tools/capture/run.mjs`) already handles this race when enabled — `extra.json`
captures bypass it.

**RESOLVED 2026-12-14**: `extra.json` captures now inherit their base capture's
memaux/memmain verify spec (blob paths remapped) and repro gate instead of
`verify: undefined` (`tools/capture/run.mjs`); the `engm5magenta` manifest
load-address metadata was corrected to $2000. Re-captured via
`node tools/capture/run.mjs engm5magenta` (races hit attempts 1-2, attempt 3
passed dump verify + reproducible-PNG gate). Fresh compare: engm5magenta
**IDENTICAL** (0/215,040 px), 0 recon checks failed — all 24 captures now
identical.

## 4. Jace write-routing race — measurements

While building the harness it was necessary to characterize the race that §3's
capture hit (`tools/dhgr-audit/diag-routing.mjs`, distinct A5/5A fill blobs so every
dump self-classifies):

- Bare sequence `loadbin aux / C054 / swstate / runvbl / loadbin main`: second
  loadbin's writes route to aux (main keeps boot pattern) on a substantial minority
  of runs — observed 1/3 failures on the identical sequence that
  `tools/capture/run.mjs mode5` also failed on its first attempt minutes earlier
  ("memory-state verify failed (attempt 1, bad=3)"), then passed attempt 2.
- Inserting a `memaux` dump (a memory read) after loadbin 1, or extra
  `swstate`/`runvbl` settling after the PAGE2 toggle: passed first attempt in all
  diagnostic runs (small samples — the read appears to act as a sync point, but the
  mechanism is not proven; retries remain the guarantee).
- The harness therefore uses a post-load-1 `memaux` dump plus dump-verified retries
  (4 attempts) plus the byte-identical repro gate. With that, all five patterns
  captured clean (2 needed the retry loop: solid, phase).
- Harness bug found and fixed during the audit (recorded for honesty): the first
  harness version parsed only the first 16-byte line of multi-line `memaux`/`memmain`
  dumps, producing false "aux dump mismatch" verdicts; `dumpBlocks()` in `run.mjs`
  now groups continuation lines. The initial "20/20 capture failures" was mostly this
  parser bug on top of the real ~30% race.

## 5. Round-trip evidence on converted images (scoring workstream — noted, not fixed)

No Apple //-generated DHGR memory images or PNGs exist in this repo
(`tools/test-patterns/manifest.json`: the patterns are synthetic 560x384 RGBA PNGs
generated for conversion round-trip validation). The available evidence is
`tools/test-patterns/round-trip-report.json` (source → convert → render → score
against source):

- **m5: 1/30 pass; m6: 1/30 pass** (m6 == m5 path under ntsc; identical numbers).
- **solid-white fails with mean OkLab dE = 0.0015** (0.15% — essentially perfect),
  badPct 0.54%, maxBlob 768 px against `maxBlobPx: 64` tolerance (768 = 2 columns x
  384 rows — the right-edge dark columns). Those edge columns are jace-faithful
  tail-injection behavior (§2 solid): the renderer reproduces the ground truth
  exactly, yet the score fails the pattern on the blob-size tolerance. The only
  passing solid is solid-black (dE 0).
- Idempotence (re-conversion diff) is non-zero for most m5/m6 entries (up to 15,360
  bytes of 131,072) — the report itself notes losslessness is only guaranteed for
  mode 7.

Since §2 proves the renderer reproduces Jace pixel-exactly on the same memory, any
round-trip failure is attributable to (a) the greedy converter's DHGR memory content
selection or (b) the scoring tolerances — e.g. solid-white's near-zero dE failing on
maxBlob, and the jace-faithful edge columns having no exclusion for DHGR modes (the
report excludes column 559 for text modes only). This is the scoring workstream's
scope; per the assignment it is noted here, not fixed.

## 6. Hardware-interleave caveat (context for "looks very incorrect")

The audit's ground truth is Jace, per the repo's provenance rule. JACE_NOTES §b
(mode 5, `DISCREPANCY`) records that real Apple II hardware interleaves main/aux bits
per pixel (M A M A ...), while Jace's `VideoDHGR.displayDoubleHires` model supplies
**7 contiguous pixels per bank byte** (`aux[x] | main[x]<<7 | aux[x+1]<<14 |
main[x+1]<<21`), and that "source wins: the TS engine must use the 28-bit-word
formula". The tfxt renderer implements the Jace model (colors.ts
`displayDoubleHires`) and now matches it pixel-exactly.

For solid-color content the two models agree; for content with differing bit values in
adjacent bytes they diverge. If DHGR output is judged against real-hardware captures
or Apple //-authored DHGR art rather than Jace, that model difference — not a defect
against the designated oracle — would be visible. Changing it would be a deliberate
re-target away from the Jace-faithful port, decided elsewhere.

## Repro

```bash
node --experimental-strip-types tools/dhgr-audit/run.mjs                    # full audit
node --experimental-strip-types tools/dhgr-audit/run.mjs --only probe,rand  # subset
node --experimental-strip-types tools/dhgr-audit/adjudicate-magenta.mjs     # §3 proof
node tools/dhgr-audit/diag-routing.mjs                                      # §4 race diags
```

Results JSON: `tools/dhgr-audit/out/results.json` (per-pattern diff counts, bounding
boxes, capture attempts, Jace HEAD, round-trip evidence extract).