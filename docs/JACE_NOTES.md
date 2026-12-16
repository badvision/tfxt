# JACE Video Rendering — Authoritative Porting Reference for tfxt

Ground truth for the tfxt TypeScript video engine, extracted 2026-12-11 from the jace
emulator (`/Users/brobert/Documents/code/personal/jace`, read-only). Every claim cites
jace source (path + method + lines). **When jace docs and jace source disagree, the
source wins** — discrepancies are flagged inline with `DISCREPANCY`.

**Provenance rule (product-owner boundary).** The Apple //e video display was discrete
solid-state logic (counters, level shifters, NTSC encoder matrix), not firmware. The
character ROM (`font.png` in jace) is the **only** ROM-derived artifact here — glyphs,
nothing else. All video behavior below (geometry, soft-switch decode, NTSC artifact
color, fetch timing) is extracted from jace's Java model of that circuitry:
`jace/core/Video.java`, `jace/apple2e/VideoDHGR.java`, `jace/apple2e/VideoNTSC.java`,
`jace/apple2e/SoftSwitches.java`, `jace/apple2e/RAM128k.java`. No video claim below
comes from ROM data. Where jace is silent or absent, the note says
**"spec-only, no oracle"** — the engine team must not guess those paths as if verified.

Companion data files (both extracted programmatically from jace):

- `src/core/data/textrom.json` — 256 glyphs × 8 bytes (§d)
- `src/core/data/palettes.json` — NTSC/YIQ constants + precomputed 4×128 palettes,
  flat 16-color palette, monochrome colors (§c)

---

## a. Video memory map and soft switches ($C000–$C07F)

### Video memory map

All addresses are physical-bank addresses. **The video scanner always reads the
physical main/aux banks directly, bypassing CPU-side soft-switch bank mapping**
(e.g. `VideoDHGR.displayHires` reads `getMainMemory()`, `displayDoubleHires` reads
`getAuxVideoMemory()`/`getMainMemory()` — `VideoDHGR.java:424-462`).

**Aux-bank identity caveat (capture/verification trap):** the default memory card in
jace is **CardRamworks**, not CardExt80Col (`Apple2e.java:90`; Ext80Col is only the
fallback when no card is selected, `Apple2e.java:197-201`). Under CardRamworks,
`getAuxVideoMemory()` — what the dlores/dhires/text80 writers read — is **hardwired
to bank 0** (`CardRamworks.java:96-100`), while `getAuxMemory()` — what CPU writes
via RAMWRT/80STORE and what the `memaux`/`cmpmem` commands verify — follows
`currentBank`, set by any write to $C073 (`CardRamworks.java:41,102-105,152-155`;
`MonitorMode.java:1654`). The two objects diverge whenever `currentBank ≠ 0`:
unwritten banks read the `00 00 FF FF` pattern (`RAM128k.initMemoryPattern`,
`RAM128k.java:176-184`). Under CardExt80Col there is no split — both return the same
single `auxMemory` (`CardExt80Col.java:56-67`). For capture work, verify aux with
`saveauxbin` (reads `getAuxVideoMemory()` = bank 0 = renderer's view,
`MainMode.java:2375-2415`), not `memaux`.

| Region | Page 1 | Page 2 | Used by |
|---|---|---|---|
| Text 40-col / lo-res | $0400–$07FF | $0800–$0BFF | modes 0, 2 (`textPage1/2`, `loresPage1/2` writers, `VideoDHGR.java:262-347`) |
| 80-col text | $0400–$07FF (main) + $0400–$07FF (aux) | $0800–$0BFF pair | mode 1 (`text80Page1/2`, `VideoDHGR.java:284-315`) |
| Double lo-res | same $0400/$0800 offsets, aux+main read together | — | mode 3 (`dloresPage1/2`, `VideoDHGR.java:348-379`) |
| Hi-res | $2000–$3FFF | $4000–$5FFF | mode 4 (`hiresPage1/2`, `VideoDHGR.java:208-229`) |
| DHGR | same $2000/$4000 offsets, aux+main read together | — | modes 5/6 (`dhiresPage1/2`, `VideoDHGR.java:230-261`) |

Non-linear DRAM row layout (identical for text and hi-res page bases):

```
textOffset(row)   = ((row & 7) << 7) + 40 * (row >> 3)        // Video.java:332-334
hiresOffset(y)    = textOffset(y >> 3) + ((y & 7) << 10)      // Video.java:328-330
```

Reverse maps for dirty-flagging: `identifyTextRow` / `identifyHiresRow`
(`Video.java:336-349`); write listeners on $0400–$0BFF and $2000–$5FFF mark scanlines
dirty (`VideoDHGR.registerDirtyFlagChecks`, `VideoDHGR.java:719-722`).

### Soft-switch table (as implemented)

Definitions: `jace/apple2e/SoftSwitches.java:43-174`. Trigger semantics from
`core/SoftSwitch.java` (listeners fire per `RAMEvent.TYPE`: `WRITE` = write to the
off/on address toggles the switch; `ANY` = **any read or write** to the off/on address
toggles it; `READ` = read). Query (status) addresses return
`0x80 * state | floatingBus` for memory switches (`MemorySoftSwitch.readSwitch`,
`softswitch/MemorySoftSwitch.java:44-51`) but `0x80 * state` **without** floating bus
for video switches (`VideoSoftSwitch.readSwitch`, `softswitch/VideoSoftSwitch.java:67-70`).

| Switch (jace name) | Off | On | Status | Trigger | Delay (ticks) | Effect |
|---|---|---|---|---|---|---|
| `_80STORE` | $C000 | $C001 | $C018 | WRITE | 0 (+1 for video reconfig when PAGE2 on) | Pages $0400–$07FF, and $2000–$3FFF if HIRES on, between main/aux chosen by PAGE2 (`SoftSwitches.java:43-51`; `RAM128k.java:306-315` read / `389-397` write). Page-2 ranges are never remapped. |
| `RAMRD` | $C002 | $C003 | $C013 | WRITE | 0 | CPU read bank main/aux |
| `RAMWRT` | $C004 | $C005 | $C014 | WRITE | 0 | CPU write bank main/aux |
| `CXROM` (INTCXROM) | $C006 | $C007 | $C015 | WRITE | 0 | $C1–$CF to ROM vs slot |
| `AUXZP` (= ALTZP) | $C008 | $C009 | $C016 | WRITE | 0 | Zero page + stack ($0000–$01FF) bank; also LC RAM selection (`RAM128k.java:317-323`) |
| `SLOTC3ROM` | $C00A | $C00B | $C017 | WRITE | 0 | $C300–$C3FF ROM vs slot |
| `INTC8ROM` | — (implicit) | — | — | ANY access $C300–$C3FF | 0 | Slot-3/C8 ROM quirk switch (`softswitch/IntC8SoftSwitch.java`) |
| `LCBANK1`/`LCRAM`/`LCWRITE` | $C080–$C08F matrix | | $C011/$C012 | ANY | 0 | Language card banks; `LCWRITE` needs **2 consecutive reads** to turn on (`softswitch/Memory2SoftSwitch.java:29-44`) |
| `_80COL` | $C00C | $C00D | $C01F | WRITE | 0 | 80-col video + RGB-mode state tracking (§c) |
| `ALTCH` (ALTCHARSET/mousetext) | $C00E | $C00F | $C01E | WRITE | 0 (+ full screen redraw) | Char map swap (§d) |
| `TEXT` | $C050 | $C051 | $C01A | **ANY** | **2** | Text mode; reading it also flips it and returns floating bus via the separate `FLOATING_BUS` listener on $C050–$C054 reads (`SoftSwitches.java:165-174`) |
| `MIXED` | $C052 | $C053 | $C01B | **ANY** | **2** | Mixed mode |
| `PAGE2` | $C054 | $C055 | $C01C | **ANY** | **1** | Hybrid: video page swap, or main/aux page-1 bank swap when 80STORE on (`SoftSwitches.java:95-105`) |
| `HIRES` | $C056 | $C057 | $C01D | **ANY** | **1** | Also triggers memory reconfig when 80STORE on (`SoftSwitches.java:106-115`) |
| `DHIRES` | $C05F | **$C05E** | $C07F | ANY | 0 | Double-hires enable; note on-address $C05E is the same pin as AN3-set (§c) |
| `AN0`–`AN3` | $C058–$C05D | (AN3 on = $C05E, off = $C05F — shared with 80COL/DHIRES as on hardware) | — | ANY | 0 | Annunciators; AN3/80COL writes additionally drive the RGB-monitor model (§c) |
| `VBL` | — | — | $C019 | read | — | Bit7 = 1 during **active display**, 0 in VBL (BPL waits for VBL) (`terminal/VblankSync.java:40-46`) |

Switches **not** implemented in jace: `SETAN80`/`CLRAN80`/`INTC80` (the //e analog
80-column switch-state pins). Jace models 80COL purely digitally and infers RGB-monitor
mode from AN3/80COL write tracking (§c). Keyboard strobe $C010, paddles $C064–$C07B,
pushbuttons $C061–$C063 exist but are I/O, not video.

Read-vs-write trigger summary: **TEXT, MIXED, PAGE2, HIRES, DHIRES, AN0–AN3, LC
switches fire on read or write (`RAMEvent.TYPE.ANY`); 80STORE, RAMRD, RAMWRT, AUXZP,
80COL, ALTCH fire on write only.** This matches `docs/jace/applesoft.md:403-406`
(verified: `SoftSwitches.java:93-94`).

---

## b. Per-mode rendering rules

### Mode selection (the decode logic)

`VideoDHGR.configureVideoMode()` (`VideoDHGR.java:594-621`) runs on every soft-switch
change (via the delay queue, §e):

```
page2   = PAGE2 && !80STORE
dhgrMode = 80COL && DHIRES && HIRES            // true only in mode 5
hiresMode = !DHIRES
text writer     = 80COL ? (page2 ? text80Page2 : text80Page1)
                        : (page2 ? textPage2  : textPage1)
graphics writer = 80COL && DHIRES ? (HIRES ? (page2 ? dhiresPage2 : dhiresPage1)
                                           : (page2 ? dloresPage2 : dloresPage1))
                  : HIRES        ? (page2 ? hiresPage2 : hiresPage1)
                                 : (page2 ? loresPage2 : loresPage1)
currentWriter   = TEXT ? text : MIXED ? mixed : graphics
```

Mixed writer: scanlines y < 160 use the graphics writer, y ≥ 160 the text writer
(`VideoDHGR.java:407-412`) — the classic 160-row split.

### Frame buffer and double height

The render buffer is **560×192** (`Video.java:45-46,158`). Every mode's pixels are
double-height on screen; jace `screenshot` scales 2× vertically only to 560×384
(`docs/jace/advanced-assembly.md:690-692`). There is no per-mode vertical scaling in
the buffer itself — text cells are 8 scanlines, lo-res splits each 8-scanline text row
into two 4-scanline color halves, graphics rows are 1 scanline each (192 rows).

### Mode 0 — 40-col text

`VideoDHGR.displayText` (`VideoDHGR.java:556-571`): per even byte-offset x, reads
**main**[row+x] and **main**[row+x+1] (two char codes), maps each through the flash
char map (§d), fetches 8-row glyph bits from the char ROM table (`Font.getByte`,
row = y&7), combines via `HGR_TO_DHGR_BW[b1][b2]` = `byteDoubler(b1) |
byteDoubler(b2)<<14` (`VideoDHGR.java:122-123`) — each font pixel **doubled**, so a
character is **14 px wide × 8 scanlines**. 40 chars × 14 = 560. Rendered monochrome
(via `showBW` → `colorActive=false`, §c).

### Mode 1 — 80-col text

`VideoDHGR.displayText80` (`VideoDHGR.java:573-586`): per even x, reads
**aux**[x], **main**[x], **aux**[x+1], **main**[x+1] and packs raw (undoubled)
7-bit glyph rows: `b1 | b2<<7 | b3<<14 | b4<<21` → 4 chars per 28-px group, **7 px
per character**. 80 × 7 = 560. Monochrome.

### Mode 2 — lo-res 40×48

`VideoNTSC.displayLores` (`VideoNTSC.java:165-193`, NTSC path — the authoritative
one): per byte-offset x (all 40), reads **main**[row+x] (lo-res has no attribute
memory; the whole byte is color data — `docs/jace/applesoft.md:392-402`). Nibble
selection: `(y & 7) < 4 ? data & 0x0F : data >> 4` — **low nibble colors the top 4
scanlines of the text row, high nibble the bottom 4** (verified, matches
`docs/jace/applesoft.md:392-396`). Two bytes pack into one 28-bit word: even byte
places its nibble at bits 0–3, 4–7, 8–11 and `(data&3)<<12`; odd byte places
`(data&12)<<12`, `data<<16`, `data<<20`, `data<<24` — i.e. the nibble repeats as
4-bit groups; consumed via the `hiresMode` stream branch — lo-res has DHIRES off, so
`hiresMode = !DHIRES` is **true**: `<<2` stream, 2-bit straddle, `add<<9` inject (§c
caveat, `VideoDHGR.java:620`, `VideoNTSC.java:265-269,293`). 14 px per byte,
8 scanlines per row → 560×384 display with 1.75:1 cells
(`docs/jace/applesoft.md:381-385`).

`DISCREPANCY TRAP` (capture incident, Dec 2026): **80COL on with DHIRES off still
renders mode 2** — `configureVideoMode` selects the dlores writers only under
`80COL && DHIRES` (`VideoDHGR.java:604-615`), so a "mode 3" capture that forgets
DHIRES ($C05E) silently renders the main-bank-only mode-2 image (14 px/byte solid
stripes, aux ignored, row-invariant when main bytes match). This matches real //e
behavior — double lo-res requires AN3; 80COL alone never widens lo-res graphics.

### Mode 3 — double lo-res 80×48

**Switch requirement: 80COL on AND DHIRES (AN3, $C05E) on, HIRES off** —
`configureVideoMode` selects `dloresPage1/2` only under `80COL && DHIRES && !HIRES`
(`VideoDHGR.java:604-615`); 80COL alone falls through to the mode-2 `loresPage`
writer (§b mode 2 trap). Rendering: `VideoNTSC.displayDoubleLores`
(`VideoNTSC.java:196-225`): per byte-offset x (all 40), reads **aux**[row+x] (c1)
and **main**[row+x] (c2) at the *same* address; same low/high-nibble-by-half-row
rule; packs into the 28-bit word as two 7-bit runs per 14-px half-word — even x:
`c1 | (c1&7)<<4` (bits 0–6, aux) `| c2<<7 | (c2&7)<<11` (bits 7–13, main); odd x:
`c1` straddle bits at 12–27, `c2` at 19–27. Consumed through the **`<<3`** stream —
dlores has DHIRES **on**, so `hiresMode = !DHIRES` is **false** (3-bit straddle,
`add<<10` inject; §c) — **not** mode 2's `<<2` stream. The visible result is
~7-px aux/main alternating
columns with NTSC artifact fringing at run boundaries (the nibble repeats as 4-px
groups inside the word; bank split is 7 px per bank byte, not 4).

### Mode 4 — hi-res 280×192

`VideoDHGR.displayHires` (`VideoDHGR.java:450-462`): per even x, reads
**main**[x], **main**[x+1]; builds a 28-bit word via the precomputed
`HGR_TO_DHGR[bb1][bb2]` table (`VideoDHGR.java:86,103-125`) which:

- doubles each byte's 7 low bits (`byteDoubler`, `Video.java:296-308`: bit i → bits
  2i and 2i+1; bit 7 skipped);
- shifts a byte's 14 bits left by 1 when its **bit 7** is set (the half-pixel/attribute
  shift);
- carries a half-bit across byte pairs via `extraHalfBit` (`VideoDHGR.java:448,457-458`):
  the previous word's bit-28 flag (set when bb2's bit 6 is set — an H-attribute byte
  ending mid-cell) forces `b1 | 0x0100` on the next byte, shifting it;
- sets bit 0 from `(bb1 & 0x0181) >= 0x0101` (attribute-clash term) and bit 28 as the
  next-byte flag.

The 28-bit word then goes through the NTSC per-pixel decode via the `hiresMode`
branch: mode 4 has DHIRES off, so `hiresMode = !DHIRES` is **true** — `<<2` stream,
2-bit straddle, `add<<9` (`VideoDHGR.java:620`, `VideoNTSC.java:265-269,293`). This
is the *same* branch lo-res/text use, and the *opposite* of DHGR modes 5/6 (§c
caveat). Hi-res stores 1 bit/px; the "color" is entirely an NTSC
artifact of bit position/neighbors (`docs/jace/applesoft.md:351-374` — consistent
with the code: no color table exists for hi-res anywhere in jace).

### Mode 5 — DHGR 560×192

`VideoDHGR.displayDoubleHires` (`VideoDHGR.java:424-447`): per even x, reads four
bytes — **b1 = aux[x], b2 = main[x], b3 = aux[x+1], b4 = main[x+1]** — and assembles

```
dhgrWord = (b1 & 0x7F) | (b2 & 0x7F) << 7 | (b3 & 0x7F) << 14 | (b4 & 0x7F) << 21
```

(verified identical to `docs/jace/advanced-assembly.md:442-445`). It also records each
source byte's **bit 7** into `useColor[x*2 .. x*2+3]` (`VideoDHGR.java:433-441`) for
the RGB-monitor path (§c). The high bit is otherwise discarded (not a pixel).

`DISCREPANCY` (docs vs source): `CLAUDE.md:93-95` and `docs/jace/advanced-assembly.md:212-217`
say "aux holds the **even** pixel columns, main the **odd**". Jace's actual model has
each bank's byte supply **7 contiguous pixels**: aux[x] → pixels 0–6 of the 28-px
group, main[x] → 7–13, aux[x+1] → 14–20, main[x+1] → 21–27 — a run-length model, not
true even/odd pixel interleave within a byte (real hardware interleaves). For
content authored against jace's decode (e.g. `examples/dhgr-*` packers) this is the
correct and only model; the docs' even/odd phrasing is a simplification. **Source wins:
the TS engine must use the 28-bit-word formula above.**

### Mode 6 — DHGR mixed / RGB monitor

Writer selection: 80COL + DHIRES + !HIRES + MIXED → `dloresPage1/2` graphics writer
with the mixed split at y=160. Color behavior: **jace does NOT implement per-byte
high-bit color/BW gating on the double-lo-res path** — `displayDoubleLores` never sets
`useColor[]` and always sets `colorActive=true` (`VideoNTSC.java:196-225`), so mode 6
renders fully in color regardless of RGB-monitor state. The high-bit gating exists only
on the **mode 5 DHGR path** (condition `enableVideo7 && dhgrMode && graphicsMode==MIX
&& !hiresMode`, which is true only when HIRES is on; `VideoNTSC.java:280-283`). Note
`hiresMode = !DHIRES` (`VideoDHGR.java:620`) and `dhgrMode` requires DHIRES on, so
the `!hiresMode` term is always true wherever `dhgrMode` is true.
The product brief's "mode 6 = per-byte hi bit selects color vs mono" is therefore
**spec-only, no oracle in jace** — do not treat any jace screenshot as verification
for mode 6 hi-bit behavior. Jace's own comment admits the RGB state machine is a
deliberate simplification (`VideoNTSC.java:431-435`).

### Mode 7 — NOT IMPLEMENTED

**Mode 7 (160×192, 4-bit chunky, hi-bit two-pixels-per-byte) does not exist in jace.**
Grep-verified: the only traces are the unused `rgbMode.COL_160` enum constant and the
comment "160-column mode isn't implemented" (`VideoNTSC.java:413,432`), plus
`VideoMode.Mode7*` enum values which merely toggle the RGB-mixed render flag
(`VideoNTSC.java:75-76,121-128`) — misleading names, not a mode-7 renderer.
**Spec-only, no oracle.**

### Double-height / aspect

All modes fill the same 560×192 buffer; display is 560×384 (2× vertical) per §b top.
The 1.75:1 lo-res cell and 2:1 DHGR tall-pixel notes:
`docs/jace/applesoft.md:381-385`, `docs/jace/advanced-assembly.md:678-692`.

---

## c. The NTSC color model (the thing the TS engine must reproduce exactly)

Jace has **two** renderers (`hardware/VideoImpls.java`; default = NTSC,
`Apple2e.java:87-88`):

1. **`VideoNTSC` — the authoritative, authentic path.** Port this.
2. `VideoDHGR` base fallback — flat-RGB `Palette.java` colors, nibble→4-px cells,
   `FLIP_NYBBLE` remap (`VideoDHGR.java:42-47,623-642`). Do **not** port; it is a
   geometry/index preview only (`docs/jace/advanced-assembly.md:704-712`). Note
   `FLIP_NYBBLE` and the `Palette.java` 16 RGB values apply **only** to this fallback
   (the doc solid-color tables in `advanced-assembly.md:600-615` target it).

### Pipeline (VideoNTSC)

Per scanline, bytes are fetched by the scanner (§e) and deposited — not drawn — into a
20-element array of 28-bit words plus per-4-px-group masks:

- `showBW` (text, BW graphics): `scanline[pos] = word`, clears
  `colorActive[pos*4 .. +3]` (`VideoNTSC.java:143-151`)
- `showDhgr` (hires/DHGR color): sets `colorActive` group true, stores word
  (`VideoNTSC.java:153-162`)
- lo-res/dlores writers fill the word + `colorActive` directly (§b)

At **hblankStart** (end of line, `VideoNTSC.java:227-232`) `renderScanline`
(`VideoNTSC.java:249-308`) converts the whole line:

```java
// per 28-bit word s (0..19), starting at rowStart:
// hiresMode = !DHIRES (VideoDHGR.java:620) — TRUE for modes 0–2 and 4 (text/lo-res/
// hi-res), FALSE for mode 3 (dlores) and modes 5/6 (DHGR): DHIRES is ON for all
// three. It is NOT the HIRES soft switch.
if (hiresMode) { bits = scanline[s] << 2 | ((scanline[s-1] >> 26) & 3); }   // 2-bit straddle — modes 0–2, 4
else           { bits = scanline[s] << 3 | ((scanline[s-1] >> 25) & 7); }   // 3-bit straddle — modes 3, 5/6
add = (s < 19) ? (scanline[s+1] & 7) : 0;
for i in 0..27:                          // 28 pixels per word
    if (i % 7 == 0) { byteCounter++; isBW = monochromeMode || !colorActive[byteCounter]
                               || (mixed && !hiresMode && !useColor[byteCounter]); }
    pixel = isBW ? ((bits & 8) == 0 ? BLACK : WHITE)
                 : activePalette[i % 4][bits & 0x7F];
    bits >>= 1;
    if (i == 20) bits |= add << (hiresMode ? 9 : 10);   // add-tail inject: shift 9 (modes 0–2, 4) / 10 (modes 3, 5/6), :293
```

Key facts:

- **Every pixel is an independent 7-bit pattern** drawn from a *continuous* bit stream
  that straddles 28-bit word boundaries. The stream shape depends on `hiresMode`,
  which is **`!DHIRES`** (`VideoDHGR.java:620`) — *not* the HIRES soft switch:
  - **Modes 0–2, 4** (text, lo-res, hi-res — DHIRES off, `hiresMode` true):
    stream = `word << 2`, previous-word straddle = **2 bits**
    (`(scanline[s-1] >> 26) & 3`), add-tail inject = `add << 9`
    (`VideoNTSC.java:265-269,293`).
  - **Modes 3, 5/6** (dlores + DHGR — DHIRES on, `hiresMode` false): stream =
    `word << 3`, straddle = **3 bits** (`(scanline[s-1] >> 25) & 7`), inject =
    `add << 10` (`VideoNTSC.java:270-275,293`). Mode 3 belongs here because the
    dlores writer requires DHIRES on (`VideoDHGR.java:604-615`) — treating
    "lo-res-like" modes as a group is the classic mistake (Dec 2026: it made the
    engine consume dlores words with `<<2`, a 1-bit phase error across mode 3).
  - `add` is always the next word's low **3** bits (`scanline[s+1] & 7`,
    `VideoNTSC.java:276-278`), even in the 2-bit-straddle branch (asymmetric by
    design: head straddle 2 bits, tail inject 3 bits there).

  A pixel's color is not confined to one byte or nibble.
- **Phase = `i % 4`** (pixel position mod 4) selects the palette column — the
  color-clock phase rotation is per-pixel, baked into the table index.
- `activePalette` = `SOLID_PALETTE` by default; `TEXT_PALETTE` when the
  "Text palette" config (`useTextPalette`) is on (`VideoNTSC.java:51-55,134,401`).

### Palette construction (`initNtscPalette`, `VideoNTSC.java:354-375`)

```java
maxLevel = 10;
levelWeights (bits 0..5 of pattern) = [1, 1, 2, 4, 2, 1];
for offset (phase) in 0..3:
  for pattern in 0..127:
    level = Σ bit(b)·weight(b)
    col   = (pattern >> 2) & 0x0F;                    // bits 2–5 of the 7-bit pattern
    col   = rotateLeft4(col, offset);                 // phase rotation
    SOLID[phase][pattern] = yiqToRgb(YIQ[col].y,        YIQ[col].i·MAX_I, YIQ[col].q·MAX_Q);
    TEXT[phase][pattern]  = yiqToRgb(level/maxLevel,    YIQ[col].i·MAX_I, YIQ[col].q·MAX_Q);
```

Constants (`VideoNTSC.java:310-333`): `MAX_I = 0.5957`, `MAX_Q = 0.5226`, and the
16-entry `YIQ_VALUES` table (also exported in `palettes.json` as
`ntscModel.yiqValues_16colors`; entries 5 and 10 are identical `{0.5, 0, 0}` — which
is why lo-res grays 5/10 are indistinguishable in composite, matching
`docs/jace/applesoft.md:346-349`).

YIQ→RGB decode (`VideoNTSC.yiqToRgbColor`, `VideoNTSC.java:381-397`):

```
r = (int)(clamp01(y + 0.956·i + 0.621·q) · 255)
g = (int)(clamp01(y − 0.272·i − 0.647·q) · 255)
b = (int)(clamp01(y − 1.105·i + 1.702·q) · 255)     // clamp BEFORE ×255, truncate
```

(`palettes.json` additionally reproduces the JavaFX `Color` float32 round-trip that
`colorToInt` performs, so the exported ARGB values match jace bit-for-bit.)

Sanity property (verified analytically against the source branches): a uniform lo-res
color packs its nibble repeatedly into the word (`W = F·0x0FFFFFFF`); lo-res is
consumed through the `hiresMode` (`<<2`) stream, so the per-pixel bit offset and the
`i%4` phase rotation cancel exactly, and a solid lo-res color F renders at YIQ index
**F** at every pixel (e.g. color 3 → index 3, +Q). Using the wrong branch
(`<<3`/`<<10`, which belongs to the DHIRES-on modes 3, 5/6) rotates every lo-res color one
step (color 3 → index 9, −I) — a visible hue error. This is why the pipeline looks
scrambled if you reimplement only half of it.

### Fidelity assessment (what "matching jace" means)

- Jace's model is a **software model of the NTSC encoder**, not an analog simulation:
  per-pixel phase is exact (4-phase rotation via table index), and artifact color comes
  from a **precomputed 4×128 lookup** over (run-length level, color-clock phase). There
  is no composite filtering, no inter-field mixing, no dot-crawl over time, no beam
  blur, no fringe at screen edges beyond what the pattern bits encode.
- The `SOLID` palette uses fixed nominal Y per color; the `TEXT` palette replaces Y
  with the 6-bit run-length "level" (text-friendly brightening). Both are in
  `palettes.json` — the TS engine should export/embed both and reproduce the decode.
- Reproducing `renderScanline` + palette construction + the byte→word packing of §b
  yields **bit-identical output to jace's NTSC screenshots**. That is the fidelity
  target; a "textbook NTSC" encoder will differ.

### Lo-res artifact-color model (resolved — engine now matches jace source)

Controlled probe captures (single-byte blobs loaded via jace `loadbin`/`runvbl` +
screenshot, Dec 2026) confirmed the lo-res output is the `VideoNTSC`
scanline-word model, not a flat per-cell fill. The engine (`renderer.ts`
`displayLores`/`displayDoubleLores`, `yfetch.ts` case 2) implements:

- **Word stream**: per scanline, 20 28-bit words. Each byte deposits its nibble
  pair at **absolute** bit positions — even bytes fill bits 0–13
  (`c | c<<4 | c<<8 | (c&3)<<12`), odd bytes bits 14–27
  (`(c&12)<<12 | c<<16 | c<<20 | c<<24`). There is **no pre-shift**: an earlier
  `<<3` pre-shift experiment was wrong and has been reverted.
- **Group render** (per `renderScanline`): 20 groups of 28 px. Pixel i of group
  g takes its 7-bit pattern from `(W << 2) >>> i` of the group's word W — lo-res
  runs with `hiresMode = !DHIRES` **true** (`VideoDHGR.java:620`), i.e. the `<<2`
  branch: the previous word's top **2** bits (26–27) straddle in at the group head,
  and the next word's low 3 bits are injected at stream bit **9** (after pixel 20;
  `add << (hiresMode ? 9 : 10)`, `VideoNTSC.java:293`). *(Dec 2026 correction: an
  earlier version of this bullet said `<<3`/bit-10 — that is the `else` branch,
  which applies to the DHIRES-on modes 3, 5/6 (mode 3 = dlores requires DHIRES on).
- **Color window**: color index = pattern bits 2–5 after the per-group 4-px
  phase rotation, indexed into `SOLID_PALETTE` (palettes.json). Consequence:
  uniform fills repeat every 4 px and adjacent groups agree (phase cancels
  across nibble repetition), while isolated bytes show the asymmetric
  straddle/add signatures seen in the probes.

### RGB-monitor path (mode-6-adjacent behavior)

- State: `rgbMode graphicsMode` ∈ {COLOR, MIX, BW} derived from the last two writes
  among 80COL($C05F-off… actually 80COL on/off $C00D/$C00C) and AN3($C05E/$C05F):
  `graphicsMode = f1 ? (f2 ? COLOR : MIX) : (f2 ? COLOR : BW)`
  (`VideoNTSC.java:425-436`, listeners `registerStateListeners`
  `VideoNTSC.java:440-466`, including a reset hook at $FA62 forcing COLOR). This is a
  documented simplification of the Brodener RGB-card protocol (comment cites patent
  4631692, `VideoNTSC.java:404-408`). Default = COLOR.
- In MIX mode with `enableVideo7` (config "Video 7", default true) and mode-5 DHGR
  (`dhgrMode && !hiresMode`): each 7-px group whose **source byte's bit 7 is 0**
  (`useColor[]`, set per-byte in `displayDoubleHires`, `VideoDHGR.java:433-441`)
  renders monochrome; the rest render color (`VideoNTSC.java:280-290`).
- Monochrome pixels use `BLACK`/`WHITE` statics; the Monochrome/Amber/Green video
  modes retint `WHITE` (`VideoNTSC.java:102-116`: amber `#FF8000`, green `#0CCC68`;
  exported in `palettes.json → monochrome`). BW decision also uses `colorActive`
  (false for all text) — bit 3 of the 7-bit pattern (`bits & 8`) picks white vs black.
- There is **no separate RGB-monitor color table** anywhere in jace; "RGB monitor"
  only changes which of these gates apply.

---

## d. Text ROM (character generator)

### Where it lives in jace

There is no byte-array ROM. The character generator is a **PNG image resource**:
`src/main/resources/jace/data/font.png` (209×209, black ink on white), decoded at
runtime by `jace/core/Font.java:43-62` into `font[256][8]`:

```
glyph i: x = (i >> 4)·13 + 2,  y = (i & 15)·13 + 4     // 16×16 grid, 13-px stride
row j (0..7): for k in 0..6: pixel at column (7−k)+x    // reads x+7 down to x+1
              bit = (pixel white) ? 0 : 1                // Font.java:54-56 — INVERTED
```

### Glyph byte format (verified by rendering — see spot-check below)

- 8 bytes per glyph, **top scanline first** (row index = scanline within the 8-line
  text cell; `displayText` uses `y & 7`, `VideoDHGR.java:561`).
- Each byte uses **7 pixel bits**: **bit 0 = leftmost** pixel column, bit 6 =
  rightmost, **bit 7 = always 0**. (Font.java reads columns right-to-left into the
  accumulator, so the leftmost column ends in bit 0; verified against the PNG.)
- **1 = ink** (the pixel renders as white in monochrome); 0 = background. This is the
  inverted //e video-ROM polarity — `VideoDHGR.java:567-568` comment ("the //e video
  ROM is inverted").
- **There is no flash bit in the glyph data.** Flashing is emulated by swapping the
  whole char map every 16 frames (§below), not by a ROM bit.
- `textrom.json` stores these bytes raw (`glyphs[charCode] = [8 bytes]`), indexed by
  **char-ROM address order** — the same order as the //e text ROM, which is what
  `Font.java` indexes.

### Screen code → ROM index translation (CHAR_MAP)

Because jace has no per-bit flash hardware, `VideoDHGR.initCharMap`
(`VideoDHGR.java:136-204`) precomputes three 256-entry maps; `getFontChar`
(`VideoDHGR.java:552-554`) applies the current one. With `mod = code & 0x1F`:

| Screen code | MAP1 (flash off / normal) | MAP2 (flash on) | MAP3 (ALTCHARSET on) |
|---|---|---|---|
| $00–$1F | $C0+mod | $C0+mod | $C0+mod |
| $20–$3F | $A0+mod | $A0+mod | $A0+mod |
| $40–$5F | $C0+mod | $40+mod | mousetext: mod 6→$11, mod 7→$12, else $80+mod |
| $60–$7F | $A0+mod | $20+mod | $E0+mod |
| $80–$9F | $40+mod | $40+mod | $40+mod |
| $A0–$BF | $20+mod | $20+mod | $20+mod |
| $C0–$DF | $40+mod | $40+mod | $40+mod |
| $E0–$FF | $60+mod | $60+mod | $60+mod |

(USE_GS_MOUSETEXT = false, `VideoDHGR.java:48`.) Practical consequence: keyboard 'A'
is stored as screen code $C1 → renders ROM $41 ('A'); code $41 *flashes* between
inverse ROM $C1 and normal ROM $41; lowercase 'a' is $E1 → ROM $61.

Flash timing: `vblankStart` decrements `flashTimer` each frame; every
`FLASH_SPEED = 16` frames it flips `flashInverse` and swaps MAP1↔MAP2; ALTCHARSET on
pins MAP3 and disables flash (`VideoDHGR.java:128-134,526-546`).
`DISCREPANCY` (minor, internal comment): the comment at `VideoDHGR.java:130` says
"FLASH toggles every 16 scans" but the code counts **frames** (vblanks), not scanlines.

### ROM block contents (verified by decoding font.png)

$20–$3F normal punctuation/control-set glyphs ('!', '"', '#'…); $40–$5F normal
uppercase; $60–$7F normal lowercase; $80–$9F arrows/specials; $A0–$BF = inverse of
the $20–$3F set; $C0–$DF = inverse of $40–$5F; $E0–$FF = inverse of $60–$7F;
$00–$1F mostly blank/special. (Inverse blocks exist so flash/inverse is just a map
swap — no runtime inversion code.)

### Spot-check (rendered from `textrom.json` with the documented semantics)

`'@'` ROM $40 (rows `1C 22 2A 3A 1A 02 3C 00`):

```
..###..
.#...#.
.#.#.#.
.#.###.
.#.##..
.#.....
..####.
.......
```

`'A'` ROM $41 (rows `08 14 22 22 3E 22 22 00`):

```
...#...
..#.#..
.#...#.
.#...#.
.#####.
.#...#.
.#...#.
.......
```

`'a'` ROM $61 (rows `00 00 1C 20 3C 22 3C 00`):

```
.......
.......
..###..
.....#.
..####.
.#...#.
..####.
.......
```

All three are the expected glyphs (@, capital A, lowercase a) — confirming bit 0 =
leftmost, 1 = ink, top row first.

---

## e. Timing constants and fetch model

All timing in **CPU cycles (ticks)**. Jace ticks the video device **once per CPU
cycle**: the video device is a child of the motherboard and every `doTick()` advances
all children one cycle (`core/Device.java:139-147`; confirmed by
`mcp/DeterministicExecutor.java:36-46` "each doTick() advances the device cascade by
exactly one CPU cycle" and the comment at `SoftSwitches.java:83-84`).

Constants (`core/Video.java:57-62`, `core/TimedDevice.java:34-36`,
`terminal/VblankSync.java:47-58`):

| Constant | Value | Source |
|---|---|---|
| Cycles per scanline | **65** (`CYCLES_PER_LINE`) | `Video.java:57` |
| Cycles per line used for pixel fetch | **40** (`APPLE_CYCLES_PER_LINE`), x = 0..39 | `Video.java:59,252` |
| H-blank | **25** ticks (`HBLANK = 65−40`) | `Video.java:61` |
| Total lines per frame | **262** (`TOTAL_LINES`), 192 visible + 70 vblank | `Video.java:58,62` |
| Cycles per frame | **17,030** = 65×262 | `VblankSync.java:57` |
| VBL cycles | 4,550 = 70×65 | `Video.java:62` |
| CPU clock | 1,020,484 Hz (`NTSC_1MHZ`) | `TimedDevice.java:34` |
| hblank start offset | x = −29 (`hblankOffsetX = -29`) | `Video.java:312` |
| Line-wrap offset | `hblankOffsetY = 1` | `Video.java:314` |

### Per-tick scanner behavior (`Video.tick`, `Video.java:227-292`)

Each tick:

1. Apply due pending mode changes (`applyDueModeChanges`, `Video.java:107-121`).
2. Scanner address = `currentWriter.getYOffset(scannerLine)` — the row-offset table
   entry + page base (§a).
3. **Memory fetch every tick**: `floatingBus = memory.readRaw(scannerAddress + x)`
   (`Video.java:244`). During h-blank x runs −29..−1, so the scanner keeps reading —
   into adjacent rows / screen holes — exactly like hardware. This value is what
   $C050–$C054 / $C061–$C064 / keyboard reads return (floating bus, §a).
4. For x in 0..39 (and not vblank): `draw(x)` → the active `VideoWriter.displayByte`
   consumes the byte(s) at that offset (§b). Note hires/text/DHGR writers consume
   **pairs** (they act only on even x and read x and x+1); lo-res consumes every x.

Because each byte is fetched exactly once per scanline, at the tick where scanner
x = byte index, a CPU write during the line **naturally affects only bytes fetched
later in that line** — jace gets byte-granular mid-line write semantics for free from
fetch timing (plus dirty-flag tracking of the currently-scanned row,
`VideoWriter.java:50-63`).

### Mid-frame / hybrid-mode support status

- **Mode-change latency is modeled**: `scheduleModeChange(delayTicks, ...)` queues
  changes applied after N ticks (`Video.java:80-121`); per-switch delays derived from
  MAME PR #15247: TEXT/MIXED = 2, PAGE2/HIRES = 1, 80STORE(with PAGE2 on) = 1,
  80COL/ALTCH/DHIRES = 0 (`SoftSwitches.java:71-116`). Changes can land mid-frame and
  take effect on subsequent scanlines (the global `currentWriter` swaps; the current
  line's already-fetched bytes stay in their mode).
- **Vertical-blank scanner addresses are cycle-accurate** (MAME port) for lines
  192–261, sufficient for vaporlock-style probes at offsets 0–6
  (`Video.calculateBlankingScannerOffset`, `Video.java:351-419`; known limitation
  documented there: not valid for full x=0..39 of blanking lines).
- **X1 (per-scanline mode switching): no oracle.** Jace has no per-scanline mode state
  machine; mode changes are global with a tick-granular delay queue. A faithful X1
  implementation in tfxt must go beyond jace (per-scanline writer selection is not
  modeled). Spec-only.
- **X2 (mid-scanline switching, ≥4-byte regions): partial.** Byte-level fetch timing
  exists (§above), but there is no region/minimum-width rule and no switch-position
  within the line beyond the global delay. Spec-only for the ≥4-byte rule.
- **Y (mid-scanline data alteration): no oracle.** No mechanism alters video data
  mid-fetch beyond ordinary CPU writes racing the fetch.
- **Z (60 FPS pseudo-color): absent.** Nothing in jace implements or models it.
  Spec-only.

---

## f. Jace video source file map

| File | Role |
|---|---|
| `src/main/java/jace/core/Video.java` | Scanner/timing loop, 560×192 frame buffer, row-offset tables, floating bus, mode-change delay queue, vblank handling, blanking-address port |
| `src/main/java/jace/core/VideoWriter.java` | Per-mode writer abstraction (displayByte/getYOffset) + per-scanline dirty flags |
| `src/main/java/jace/core/Font.java` | Char ROM decode from `font.png` → `font[256][8]` |
| `src/main/java/jace/core/Palette.java` | Flat 16-color RGB — fallback renderer only |
| `src/main/java/jace/apple2e/VideoDHGR.java` | All mode writers, byte→28-bit-word decode for every mode, mode selection (`configureVideoMode`), flash char maps, HGR attribute tables |
| `src/main/java/jace/apple2e/VideoNTSC.java` | **The authoritative renderer**: scanline word buffer, per-pixel NTSC decode, YIQ palette construction, RGB-monitor state, monochrome modes |
| `src/main/java/jace/apple2e/SoftSwitches.java` | All $C000–$C07F switch definitions, trigger types, hardware-measured delays |
| `src/main/java/jace/apple2e/softswitch/VideoSoftSwitch.java` | Video switch base: delayed mode-change scheduling, read value |
| `src/main/java/jace/apple2e/softswitch/MemorySoftSwitch.java` | Memory switch base: bank reconfig on change, floating-bus read value |
| `src/main/java/jace/apple2e/softswitch/Memory2SoftSwitch.java` | LC-write switch (2 consecutive reads to enable) |
| `src/main/java/jace/apple2e/softswitch/IntC8SoftSwitch.java` | Slot-3/C8 ROM quirk switch |
| `src/main/java/jace/apple2e/RAM128k.java` | CPU-side bank routing: 80STORE/RAMRD/RAMWRT/AUXZP read+write configs (`:285-410`) |
| `src/main/java/jace/apple2e/Apple2e.java` | Machine wiring; renderer selection (default NTSC, `:87-88`); reset behavior for video switches (`:133-166`) |
| `src/main/java/jace/hardware/VideoImpls.java` | Renderer enum (DHGR fallback / NTSC) |
| `src/main/java/jace/hardware/CardExt80Col.java` | Aux bank; `getAuxVideoMemory()` (`:56-58`) |
| `src/main/java/jace/core/TimedDevice.java` | `NTSC_1MHZ = 1020484` (`:34`) |
| `src/main/java/jace/core/Device.java` | Device cascade tick (video ticks once per CPU cycle, `:139-147`) |
| `src/main/java/jace/terminal/VblankSync.java` | Frame geometry constants, $C019 VBL polarity notes |
| `src/main/resources/jace/data/font.png` | The character generator image (only ROM-derived asset) |

### Doc-vs-source discrepancy log (source wins)

1. DHGR "aux = even columns, main = odd columns" (`CLAUDE.md:93-95`) — jace actually
   treats each bank byte as 7 **contiguous** pixels (§b mode 5). The 28-bit word
   formula is the truth.
2. "FLASH toggles every 16 scans" (`VideoDHGR.java:130` comment) — code counts
   frames/vblanks (§d).
3. Product-brief mode 6 per-byte hi-bit gating — not implemented on jace's
   double-lo-res path; exists only on the mode-5 DHGR path (§b mode 6). Spec-only.
4. `VideoNTSC` class javadoc calls its mixed rendering "mode 7"
   (`VideoNTSC.java:37`) — misleading; that is RGB-mixed rendering, not Apple mode 7.