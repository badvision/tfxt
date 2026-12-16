# Reference Screenshots (Jace ground truth)

Ground-truth PNGs for the Apple II graphics/text modes, captured headlessly
from the Jace emulator (`/Users/brobert/Documents/code/personal/jace`, treated
READ-ONLY — only `mvn exec:java` terminal mode is ever run against it).
These are the pixel-compare baseline for the TypeScript renderer.

## Re-running

```bash
node tools/gen/gen.mjs              # regenerate pattern blobs (tools/capture/blobs/*.bin)
node tools/capture/run.mjs          # run every capture (or: node tools/capture/run.mjs mode4)
node tools/pngdiff.mjs a.png b.png  # pixel-compare; exit 0 = identical
```

`tools/capture/run.mjs` drives Jace via
`timeout 180 mvn -q exec:java -Dexec.mainClass=jace.JaceLauncher -Dexec.args="--terminal …"`
from the jace directory, feeding it a command script over stdin. Every run
logs to `tools/refshots/logs/<id>.log` and results are written to
`tools/refshots/manifest.json` (command log, soft-switch sequence, blob
files + load addresses + bank, exit codes). Re-running a capture reproduces
its PNG byte-for-byte (verified for mode 4: two runs → 0 differing pixels).

All shots are 560x384 PNGs: 560x192 logical pixels scaled 2x vertically
(Jace's `screenshot` output format).

## Output inventory

| File | Mode | Content |
|---|---|---|
| mode0.png | 0 (40-col text) | Text page 1 (main): 5 known lines, `showtext`-verified in the log |
| mode1.png | 1 (80-col text) | 80-column text, **page-1 main+aux pair**: 80COL on, aux bytes = letters (A-Z cycling), main bytes = digits (0-9 cycling); Jace `displayText80` renders screen column 2i from aux, 2i+1 from main, so the PNG shows `A0B1C2D3…` — bank interleave verifiable. `showtext` in the log confirms 80 columns. Final switches: store80, col80, textOn, page2 **off** (page-1 pair, not page 2) |
| mode2.png | 2 (lo-res 40x48) | 16-color grid incl. both grays; color = (4·band+group) mod 16 so each color appears 4x down the screen; 3-row bands straddle lo-res memory-row nibble boundaries on purpose |
| mode3.png | 3 (dlo-res 80x48) | Same grid in aux; main rotated +8 colors → each 14-px double column shows a distinct (aux,main) pair |
| mode4.png | 4 (hi-res 280x192) | Band 0: 6 vertical color bars (colors 1-6). Band 1: $28/$2B alternating (artifact pair). Band 2: $55/$D5 alternating (hi-bit quirk: identical 7-bit patterns, one with color bit). Band 3: $7F/$FF/$00 columns (hi-bit ignored proof). Rest black |
| mode5.png | 5 (DHGR 560x192) | Rows 0-47: solid-color bands (20 four-byte groups). Rows 48-95: color runs of length 1,2,3,5,6,7 bytes — deliberately non-multiples of 4, rotated per row. Rows 96-119: aux=color 1 / main=color 2 (bank-split proof). Rest black |
| mode6-ntsc.png | 6 (DHGR mixed) | Default NTSC renderer, rgbMode=COLOR: hi bit ignored, all bytes render color. Bands: half/half $C5/$45, byte-alternating, group-alternating, aux/main split |
| mode6-mix.png | 6 | NTSC renderer forced into rgbMode=MIX: hi-bit-**set** bytes render color, hi-bit-**clear** bytes render black/white |
| ~~mode6-rgb.png~~ | 6 | **RETIRED** — see "Retired captures" below; no longer produced or listed in the manifest |

Mode 7 (DHGR mixed on an RGB monitor) **does not exist in Jace** — there is no
Video7 implementation; the `VideoImpls` enum only has `NTSC` and `DHGR`.
The mode-6 captures above cover DHGR-mixed under the authentic NTSC renderer.

## Retired captures

**mode6-rgb** (legacy VideoDHGR flat-RGB renderer via `-computer.video DHGR`)
was captured once and then retired. The engine verification report
(tools/compare/REPORT.md, finding #5) and JACE_NOTES §c establish that Jace's
legacy renderer is a non-authentic fallback path the tfxt engine deliberately
does not port — "do not port" is a settled decision, not a gap to fill. Its
screenshot (~50% pixel mismatch vs the engine, by construction) is therefore
not a valid ground truth. DHGR-mixed coverage lives in **mode6-ntsc**
(rgbMode COLOR) and **mode6-mix** (rgbMode MIX), both under the authentic
VideoNTSC renderer. The capture definition was removed from
tools/capture/run.mjs and the PNG/log deleted; the mechanism itself is still
documented under "RGB vs NTSC" below because it is how Jace selects the path.

## RGB vs NTSC: how Jace selects the render path

Three distinct mechanisms, all exercised by the mode-6 shots:

1. **Renderer selection (config, per emulator invocation).**
   `Apple2e.videoRenderer` is a `DeviceSelection<VideoImpls>`
   (`@ConfigurableField shortName = "video"`), default `NTSC` (VideoNTSC,
   YIQ/NTSC color simulation). The alternative `DHGR` is the legacy
   VideoDHGR renderer that draws with `Palette.color` directly — the
   RGB-monitor-style path. It is set with an emulator config argument:
   `-computer.video DHGR` (device short name `computer`, field short name
   `video`; Jace echoes `Set property Computer (Apple //e).videoRenderer to DHGR`).
   The corresponding capture (`mode6-rgb.png`) is **retired** — see
   "Retired captures" above; the mechanism remains documented for
   completeness.

2. **VideoNTSC rgbMode (COLOR vs MIX).** After reset, `graphicsMode` is
   COLOR (hi bit ignored → everything color). In MIX mode (`enableVideo7`
   && DHGR && MIX), rendering is per byte: hi-bit **set** → color,
   hi-bit **clear** → black/white (VideoNTSC `useColor`/`colorActive`).
   Reaching MIX from a cold start requires the toggle dance in the
   `mode6-mix` capture: because Jace's RGB-state listener watches writes at
   **$C05E/$C05F (the DHIRES addresses)** for its "AN3"/"80COL" events
   (real hardware uses AN3 = $C054/$C055 — this looks like a Jace bug),
   the sequence `C00C, C05F, C00D, C05E, C05F, C05E` lands f1=true, f2=false
   → MIX. → `mode6-mix.png`.

3. **Monochrome/greenscreen/amber** exist as `@InvokableAction` UI hotkeys
   only — not reachable from terminal mode, so not captured.

Note the polarity: on Jace's NTSC renderer in MIX, hi-bit set = **color**
(the opposite of what some Apple II literature describes for real RGB
monitors). Jace is the ground truth here; the manifest records the exact
memory bytes ($C5 = hi set, $45 = hi clear) behind each band.

## Jace quirks that matter for reproduction

- **Video-range bank switching uses PAGE2, not RAMWRT.** With 80STORE on,
  Jace routes CPU writes to $400-$7FF (and, when HIRES is on, $2000-$3FFF)
  through PAGE2: on = aux, off = main. RAMWRT is ignored for those ranges
  (`RAM128k.buildWriteConfiguration`); it only affects the generic fill.
  All aux fills in these captures use the 80STORE+PAGE2 route, verified with
  `memaux`/`memmain` dumps (e.g. mode 5 row 96: aux=$01, main=$02).
  Using RAMWRT instead silently loads into main — a first attempt at the
  mode-5 capture failed exactly this way.
- **Jace's RAMWRT on/off addresses are swapped vs real hardware**
  (Jace: on=$C005/off=$C004; Apple //e: on=$C004/off=$C005). Not used by
  these captures, but relevant if you port 6502 code that pokes RAMWRT.
- **Soft-switch pokes are processed asynchronously** relative to `loadbin`.
  A `swstate` command is inserted after every toggle in the capture scripts:
  it serializes the ordering and leaves switch-state evidence in the log.
  Without it, one probe run showed the second loadbin racing the preceding
  poke and landing in the wrong bank.
- **Row interleaving**: text/lo-res memory rows live at
  `(m&7)*128 + (m>>3)*40` (Jace `Video.calculateTextOffset`); a lo-res
  memory row covers 8 scanlines (low nibble = pixel rows 2m, high = 2m+1).
  Hi-res/DHGR rows use `calculateHiresOffset(y)`. The blob generators in
  `tools/gen/gen.mjs` encode all of this.
- **Artifact colors are not true NTSC artifacting.** The $28/$2B band in
  mode 4 renders as sparse colored specks, not a solid orange field —
  Jace's NTSC model quantizes color by pixel-position mod 4 within each
  28-bit word (`activePalette[i % 4][bits & 0x07f]`), so even a solid
  color byte shows 4 palette variants per 7-pixel group. The PNGs capture
  Jace's behavior as-is; that is the point of the reference shots.
- **80-column text row layout**: same 24-row interleave as 40-col text, but
  each row is 40 bytes **per bank**; Jace `displayText80` renders screen
  column 2i from aux byte i and column 2i+1 from main byte i. The mode-1
  pattern exploits this (aux letters / main digits) so a bank swap or an
  interleave error is visible immediately.
- **Stale write-routing race (root-caused 2026-12-11)**: a softswitch poke
  updates the latch synchronously, but the memory bank-routing configuration
  that `loadbin`'s write path consults can lag it — even after `swstate`
  (which prints the latch, not the config) and even after a full `runvbl`
  frame. Observed: both `loadbin`s landing in aux while main keeps boot
  garbage (`00 00 FF FF …`), nondeterministically across runs. Captures for
  modes 3 and 5 therefore embed `memaux`/`memmain` dumps and
  `tools/capture/run.mjs` verifies them against the blob bytes, re-running
  the whole capture (up to 3 attempts) until the dumps prove the intended
  memory state. `manifest.json` records `memoryStateVerified` /
  `verifyAttempts` per capture.
- **Full-redraw barrier**: after the loads, modes 3/5 poke TEXT on then off
  (`C051:00`, `C050:00`). The writer flip sets `forceRedrawRowCount = 193`
  (`Video.setCurrentWriter`), forcing every row to re-render from current
  memory before the screenshot; without it, rows whose dirty flag never
  fired can keep stale framebuffer content.

## Verification performed this session

- All 8 captures: exit 0, `Screenshot saved to …` in each log; manifest has
  8 entries (mode6-rgb retired).
- `pngdiff` self-test (file vs itself): exit 0.
- Mode 4 reproducibility: re-ran the manifest's mode-4 invocation and
  diffed against the original — 0 differing pixels.
- Mode 1 (80-col) reproducibility: four consecutive runs + one full-set run,
  all pixel-identical (0 differing pixels); earlier one-off 28-px flake
  documented under quirks above.
- Mode 1 80-col verification: `showtext` log shows `=== Text Screen
  (80 columns) ===` with the `A0B1C2D3E4F5…` aux/main interleave; PNG has
  glyph ink beyond x=400 (impossible in 40-col mode); final switch state in
  log: 80Store ON, 80COL ON, Text ON, Page2 OFF.
- Mode 5 aux/main landing verified via `memaux`/`memmain` ($2228: aux $01,
  main $02); mode 6 MIX chroma check: left half (hi set) 84% chromatic,
  right half (hi clear) 0%; mode6-ntsc: both halves chromatic.

## Incident log — 2026-12-11 capture-pipeline defect report

**Claim under investigation**: capture logs' "Connected to existing emulator
instance" line meant captures were served by a pre-existing stray Jace
process, not the repo build.

**Verdict: the stray-instance mechanism does not exist.** The line is an
in-JVM startup-order artifact: `JaceLauncher --terminal` calls
`Emulator.getInstance()` (creating the JVM-static singleton) *before*
`HeadlessTerminal.initializeEmulator()` runs, which then sees
`Emulator.instance != null` and prints "Connected to existing emulator
instance" while using that same singleton via `EmulatorAdapter`. Every fresh
`mvn exec:java` JVM prints it; there is no IPC/lockfile/attach path in
terminal mode (`CyreneIPCServer` is `enabled=false` by default), and `ps`
showed no stray Jace processes. Freshness is now *proven* per capture
instead of assumed: pre-flight ps scan (strays listed/killed; GUI-like
processes never killed), per-capture log checks (`launcherStarted`,
`toolkitInitialized`, `resetPerformed`, `screenshotSaved` — else the capture
fails), and `manifest.json jaceBuild` records the jace git HEAD, dirty
state, and the stray-process snapshot.

**Real capture defects found and fixed while investigating**:
1. *Stale write-routing race* (above): nondeterministic bank misrouting of
   `loadbin`. Fixed by dump verification + retry; modes 3/5 captures are now
   reproducible (two runs, pngdiff 0) and memory-proven.
2. *mode5 pattern-encoding regression*: an interim generator version encoded
   solid bands for the nybble-wise `FLIP_NYBBLE` model of
   `VideoDHGR.showDhgr` — the retired legacy renderer's path. The NTSC path
   decodes DHGR as contiguous 7-px-per-byte (`displayDoubleHires`: word =
   aux[x] | main[x]<<7 | aux[x+1]<<14 | main[x+1]<<21), where a solid band
   is just the color value repeated across the group's bytes. Reverted;
   mode5 now compares IDENTICAL against the source-faithful engine.

3. *Verify-spec case bug*: `dumpMatches` matched dump lines with a
   lowercase-hex regex, but Jace prints UPPERCASE hex and uppercases any
   address containing letters (`memaux 20a8` prints `JACE>20A8:`). Specs on
   letter-free addresses (0400, 2228) worked; `20a8` never matched. Fixed
   with a case-insensitive regex; mode6 specs verify on the first attempt.
4. *Batch-B racy mode1/mode6 captures*: the run-B PNGs for mode1 and
   mode6-mix were captured before verification existed and landed in a bad
   bank-routing state (mode1's aux/main interleave wrong; compare reported
   57040 px while the engine matched the earlier batch-A PNG). Recaptured
   mode1, mode6-ntsc, mode6-mix with the dump-verify + retry loop and the
   full-redraw barrier; all three now verify on attempt 1 and reproduce
   bit-identically across two runs, and compare reports all of mode0/1/2/4/
   5/6-ntsc/6-mix IDENTICAL against the refreshed ground truth.
5. *Stale verified flag*: a later gate-success attempt broke out of the
   retry loop without resetting `verified`, so runs whose PNG was promoted
   from a verified reproducible pair still reported exit=-1 and the
   manifest recorded memoryStateVerified=false (observed on mode2/5/
   6-ntsc). Fixed: gate success sets verified=true.
6. *Shipping policy*: screenshots land on `<shot>.attempt` and are renamed
   onto the ground-truth path only after both gates pass; a failed attempt
   can never clobber a shipped PNG; the temp file is unlinked on
   exhaustion.
7. *Write-routing settle*: `runvbl` after each softswitch toggle that
   precedes a `loadbin`, plus up to 5 attempts, absorbs the intermittent
   bank-routing / framebuffer flakes (observed multi-attempt rates on
   mode5/mode6-ntsc under back-to-back load).

**Mode 3 — resolved (2026-12-11)**: three layers, fixed in order.
(1) Capture dispatch: the original capture missed the DHIRES write, so
Jace fell back to mode-2 lores (main-only) and rendered 140-px solid
bands; $C05E added after $C00D (VideoDHGR.configureVideoMode:604-615).
(2) Aux-bank divergence ruled out: the decisive saveauxbin-vs-memaux test
under the post-fix switch state shows bank 0 (getAuxVideoMemory — the
renderer's view) == currentBank (getAuxMemory) == aux blob bytes; the
capture gate now embeds saveauxbin (logs/mode3-saveaux.bin) so a future
divergence fails the run instead of rendering the wrong bank. (3) Engine
stream selection: jace `hiresMode = !DHIRES` (VideoDHGR.java:620) is TRUE
for mode 3, so dlores 28-bit words consume the <<3 stream
(VideoNTSC.java:270-275,293); the engine had given mode 3 the <<2 mode-2
stream (1-bit phase error). core-engine applied the predicate (hiresMode
false exactly for DHIRES-on modes 3/5/6) and mode3 now compares
IDENTICAL. Pre-fix render-time evidence: tools/refshots/logs/mode3-render-
probe.{png,log}.

**Final state (2026-12-11)**: all eight captures (mode0, 1, 2, 3, 4, 5,
6-ntsc, 6-mix) pass both gates — memory dumps plus byte-identical
reproduction across two runs — and `tools/compare/run.mjs` reports all
eight IDENTICAL against the engine reconstructing the manifest memory
state.