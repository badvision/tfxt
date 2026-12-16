# DSK Export — Self-Booting Image Display on the Apple II

Design for a one-click **Export DSK** that produces a floppy disk image which,
when booted in [jace](../../jace) (and eventually on real hardware), loads a 6502
program that displays a tfxt-converted image **exactly as the editor shows it**.
Mode Z (the 60 FPS A/B pseudo-color timeline) is the priority; the design also
covers the memory-tab Mode X/Y/Z features and text modes.

Every hardware fact below was verified against the jace source tree
(`../../jace`) during research; file paths and line numbers are cited inline.
The boot, MLI load, aux-write, and field-flip mechanisms were additionally
confirmed empirically in jace's `--terminal` mode (see §8).

---

## 1. TL;DR — recommended approach

- **Disk format:** a *raw* 143,360-byte image (the size of a ProDOS 2.4.3
  `.po`). Block 0 (bytes 0–511) is the boot program; blocks 1+ are frame data.
  No ProDOS volume header is required — jace's slot-7 SmartPort boot reads
  block 0 and jumps to it directly. (§2)
- **Boot:** jace resets → polls slot 7 → SmartPort firmware → `boot0` loads
  block 0 to `$0800`, resets soft switches to a clean state, and sets
  `PC = $0800`. (§2.2)
- **Data load:** the program issues **MLI READ** calls (`JSR $C70A`) to pull
  frame bytes from disk into a buffer. `mliRead` writes through the CPU write
  map, so toggling **RAMWRT** steers the load into **main or aux** at the same
  address — no special "load to aux" machinery needed. (§3)
- **Display flip:** for DHGR/hi-res modes, pre-place frame A in the `$2000`
  page region and frame B in the `$4000` page region (main *and* aux), then
  **toggle PAGE2 once per field** (at VBL start). jace's video scanner fetches
  main and aux from the same PAGE2-selected base, so one switch flips the whole
  frame — **zero per-field CPU work, zero copying**. (§6.3, §7)
- **AUXMOVEM is not needed.** The user's hint ("the OS doesn't load into aux
  for you") is true of the stock OS, but MLI + RAMWRT loads aux directly. (§4)

---

## 2. Disk format and boot mechanism

### 2.1 The raw-image format jace accepts

jace's mass-storage driver computes the block count from the file length
(`LargeDisk.java:185`, `:206` — `physicalBlocks = f.length() / BLOCK_SIZE`,
`BLOCK_SIZE = 512`) and reads block *N* at byte offset `N*512 + dataOffset`.
For a ProDOS/raw image `dataOffset = 0` (`LargeDisk.java:44`; `readHdv` sets it
to 0 at `:205`; the `= 64` case at `:184` is the **2MG** format — `.2mg`/`.hdv`
SmartPort images carrying a 64-byte `2IMG` header, `read2mg` at `:177–186`), so
**block N = bytes `N*512 .. N*512+511`**.

The verified test images were exactly **143,360 bytes** (the ProDOS 2.4.3
`.po` size) with the program in block 0 and data in block 1+. Any image ≥
(program + data) bytes works, but matching 143,360 keeps the file a familiar
`.po`-sized blob and leaves room to grow. Zero-pad the tail.

> **Why not a real ProDOS volume?** A standards-compliant `.po` (volume header +
> file directory + a `TFXT` file) is what `examples/build-examples-disk.sh`
> builds with `cp2` from `examples/prodos-base/ProDOS_2_4_3.po`. That path boots
> to the ProDOS prompt and is the right target for *real hardware* and for
> shipping. But for the jace-only one-click export it is extra machinery, and
> jace's SmartPort boot does not validate a ProDOS header — it reads block 0 and
> executes. Recommend **raw image for v1 (jace)**, with a ProDOS-wrapper option
> added later (the TS writer can emit a minimal ProDOS volume without `cp2`; the
> format is simple and well documented).

### 2.2 The slot-7 boot chain (verified)

On reset jace polls slots 7→0 for a bootable device. Slot 7's firmware lives at
`$C700–$C7FF`; the SmartPort card intercepts accesses through a RAM listener
(`Card.java` firmware listener → `CardMassStorage.handleFirmwareAccess`).

`CardMassStorage.handleFirmwareAccess` (`CardMassStorage.java:182`):
- `offset == 0x00` (i.e. `JSR $C700`) with `TYPE.EXECUTE` → `boot0(slot)`
  (`:194`, `:202`).
- `offset == DEVICE_DRIVER_OFFSET` (`0x0A`, i.e. `JSR $C70A`) → `handleMLI()`
  (`:81`, `:219–220`).

`LargeDisk.boot0` (`LargeDisk.java:108–139`) does, in order:
1. `mliRead(0, 0x0800)` — load **block 0** into `$0800` (`:113`).
2. Reset soft switches to a clean state: `AUXZP`, `LCBANK1`, `LCRAM`, `RAMRD`,
   `RAMWRT`, `CXROM`, `SLOTC3ROM`, `INTC8ROM` all **off**; `LCWRITE` on (`:120–128`).
   **The program therefore starts with RAMRD/RAMWRT off and aux ZP off.**
3. Pre-set the MLI parameter block: `$042 = READ (1)`, `$043 = slot<<4`
   (`:131–133`) — the program only needs to fill in buffer + block number (§3).
4. Write an RWTS-style read vector to `$048–$049`
   (`0xC000 + DEVICE_DRIVER_OFFSET + slot*0x100`, `:135`) — an alternative read
   path; MLI is simpler and is what we use.
5. `setProgramCounter(0x0800)` — jump to the program (`:137`). `X = slot<<4`.

**Net effect:** a self-booting disk is just *a program at block 0*. No boot
sector chain, no `$0801`/`$0802` stubs, no BOOT13. This is the simplest reliable
mechanism jace supports.

### 2.3 Boot-time side effects to be aware of

- **Zero-page / `$0300` RAM noise:** the boot path leaves junk (observed
  `00 00 FF FF` at `$0300`). Harmless — the program overwrites what it uses.
- **Watchdog:** jace's terminal `reset` runs a "confirm boot" retry loop
  (`MainMode.java:1060` `confirmBootWithRetries`). A boot program that hides the
  video banner immediately can be mistaken for a failed boot and cold-started up
  to 5 times (observed). A program that leaves the banner visible for a moment
  (or delays before touching video) boots cleanly once. **Recommendation:** the
  export program should not blank the screen until after it has loaded its data
  (a few hundred ms), or should otherwise keep the boot visible briefly.

---

## 3. Loading frame data: the MLI READ convention (verified)

ProDOS MLI is reached by `JSR $C70A`. jace's `ProdosDriver.prodosMLI`
(`ProdosDriver.java:79–115`) reads a fixed parameter block (addresses are
`static final`, `ProdosDriver.java:31–34`):

| ZP address | field | notes |
|---|---|---|
| `$042` | command | `0`=STATUS, `1`=READ, `2`=WRITE, `3`=FORMAT (`:45–46`) |
| `$043` | unit number | bit 7 selects slot: `(unit & $80) > 0 ? 1 : 0` (`:88`) |
| `$044–$045` | buffer address (lo/hi) | where the 512 bytes land (`:33`, `:90`) |
| `$046–$047` | block number (lo/hi) | which 512-byte block to read (`:34`, `:89`) |

`handleMLI` (`:70–77`) sets `A = return code` and **clears carry on success**
(`NO_ERROR = 0`; `IO_ERROR = $27`, `NO_DEVICE = $28`, `WRITE_PROTECTED = $2B`,
`:37–41`). So the calling pattern is:

```asm
        lda #$01        ; command = READ   (boot0 already set this, but be explicit)
        sta $42
        lda #$00        ; unit / slot (bit7 = slot select)
        sta $43
        lda #<buffer    ; buffer lo/hi
        sta $44
        lda #>buffer
        sta $45
        lda #<block     ; block lo/hi
        sta $46
        lda #>block
        sta $47
        jsr $C70A
        bcs error       ; carry set = failure
```

### 3.1 MLI writes respect RAMWRT → direct aux load (verified)

`LargeDisk.mliRead` (`LargeDisk.java:62–84`) delivers each byte with
`memory.write(bufferAddress + i, byte, true, false)`. `RAM.write` routes through
the **active write map**: `byte[] page = activeWrite.getMemoryPage(address)`
(`RAM.java:145–146`). The write map is built by `RAM128k.buildWriteConfiguration`
(`RAM128k.java:361–408`):

- `write.fillBanks(RAMWRT ? aux : main)` (`:364`) — **fills the whole 64 KB
  write space** with aux (RAMWRT on) or main (RAMWRT off).
- Overrides *only* for: language card `$C000–$CFFF` (`:367–387`), the 80STORE
  video ranges `$0400–$07FF` / `$2000–$3FFF` (`:389–397`), and aux-ZP
  `$0000–$01FF` (`:400–406`).

**Consequence (empirically confirmed, §8.4):** with **RAMWRT on and 80STORE
off**, a store to `$2000` or `$4000` lands in **aux** at the same address; with
RAMWRT off it lands in main. `mliRead` uses exactly this path, so:

- **RAMWRT off** + `JSR $C70A` (buffer `$2000`) → frame bytes into **main** `$2000…`.
- **RAMWRT on** + `JSR $C70A` (buffer `$2000`) → same bytes into **aux** `$2000…`.

> Note: tfxt's `memory.ts:14` comments that "$4000–$5FFF is never remapped."
> That is true of the *80STORE* path (80STORE only remaps `$0400`/`$2000`), but
> **RAMWRT's `fillBanks` does reach `$4000`** — confirmed by test (§8.4). Trust
> the jace write-map code, not that comment, for the aux-load path.

This is why **no AUXMOVEM / aux-copy routine is required** (§4).

### 3.2 Slot 6 / real hardware: the `$BF00` ProDOS MLI (shipped path)

The `$C70A` convention above is **jace's slot-7 SmartPort MLI only**
(`ProdosDriver.prodosMLI`). It does **not** exist on a **slot-6 Disk II**
controller — which is what Apple2TS, ScullinSteel, and real hardware use. There,
jace's `CardDiskII.handleFirmwareAccess` is a no-op ("Do nothing: The ROM does
everything" — no `$C70A`), and the MLI is **real ProDOS code running at `$BF00`**
(ProDOS relocates itself high; its MLI entry stays at `$BF00`).

The real ProDOS MLI calling convention (ProDOS Technical Reference Manual):

- `JSR $BF00`, then **inline** in the code stream: **command byte** + **2-byte
  parameter-list pointer**. The MLI recovers them from the JSR return address;
  it **returns at JSR+3** with **C=0 / A=0 = success** (A≠0 = error code).
- **READ_BLOCK** (command `$80`) reads one or more 512-byte blocks
  **file-independently** by block number. Parameter list: **unit** (1 byte,
  `$60` = slot 6 drive 1), **starting block** (2 bytes, lo/hi), **number of
  blocks** (2 bytes, lo/hi). Data lands at **`$2000 + (block − startBlock)·$200`**
  — so a single-block read (count=1) always targets `$2000`, and the caller
  patches the buffer by choosing the start block, exactly as the `$C70A` path
  patches `$44/$45`.

```asm
MLIREAD:
        lda $52
        sta PBUF        ; buffer lo (patched per call)
        lda $53
        sta PBUF+1
        lda $54
        sta PBLK        ; block lo
        lda $55
        sta PBLK+1
        jsr $BF00
        !byte $80       ; command = READ_BLOCK
        !word PLIST     ; -> unit $60, startBlock, count=1
        rts
PLIST:  !byte 3         ; param count
        !byte $60       ; unit: slot 6, drive 1
PBUF:   !word $2000     ; data buffer (patched per call)
PBLK:   !word $0000     ; block number (patched per call)
```

RAMWRT behaves identically under `$BF00` (it is a CPU store path, §3.1), so the
main/aux flip-load trick is unchanged: **RAMWRT off → main, on → aux**.

The shipped `display.bin` uses this `$BF00` path. The `$C70A` SmartPort branch
was dropped from the binary to stay ≤ 512 bytes (it remains documented here and
in §2.2 as the jace slot-7 reference).

> **Verified on jace slot 6** (Disk II, 100% emulation — the same path
> Apple2TS/ScullinSteel use): a ProDOS volume whose root holds the ProDOS system
> file plus our `.SYSTEM` display program auto-runs it; `$BF00` READ_BLOCK
> delivers 512 B via CPU stores, and RAMWRT-on lands it in AUX (§8).

---

## 4. AUXMOVEM — not needed here

The research brief flagged "the auxmemmove ROM routine." Findings:

- **jace does not bundle Apple II ROM source** (ROMs are binary blobs), and
  there is no `AUXMOVEM`/aux-move routine in the Java tree (searched
  `src/main/java`; only hits are unrelated). The Apple IIe *Extended 80-Column
  Text Card* documentation mentions "built-in auxiliary-memory subroutines," but
  jace does not model them, and no canonical address is citable from this repo.
- **The recommended design never needs it.** The classic reason to want an
  aux-move routine is "the OS loads files into main only." Our loader sidesteps
  that entirely: MLI + RAMWRT writes straight into aux (§3.1).
- **Fallback** (only if data is *already* in main and must be mirrored to aux):
  a plain copy loop with RAMWRT on — `lda (src),y / sta (dst),y` with RAMWRT
  set — costs ~13 cycles/byte. Fine for a one-time load, far too slow for a
  per-field operation, which is exactly why the flip design (§6.3) avoids
  per-field copying altogether.

---

## 5. Video timing — the 60 Hz field rate (verified)

jace's video geometry (`Video.java:57–62`):

| constant | value | meaning |
|---|---|---|
| `CYCLES_PER_LINE` | 65 | CPU cycles per scanline |
| `TOTAL_LINES` | 262 | lines per frame (NTSC field) |
| `APPLE_SCREEN_LINES` | 192 | visible lines |
| `APPLE_CYCLES_PER_LINE` | 40 | Apple-visible cycles |
| `HBLANK` | 25 | `65 − 40` |
| `VBLANK` | `(262−192)*65 = 4550` | vertical-blank cycles per frame |

A frame is `262 × 65 = 17,030` cycles; at the `1.0230 MHz` clock that is
**60.07 fields/sec** — the Apple II field rate. Visible lines are 0–191;
**VBL covers scanlines 192–261** (`Video.java:128–135`), giving 4550 cycles of
slack per frame to do work without tearing.

**VBL query switch:** `VBL` (`SoftSwitches.java:164`) — query address `$C019`
only (no on/off address), `RAMEvent.TYPE.ANY`. `bit $C019` sets N from bit 7:
- **bit 7 = 1 → active display** (lines 0–191)
- **bit 7 = 0 → vertical blank** (lines 192–261)

Reading `$C019` does **not** toggle anything (it is a pure query). The VBL state
is driven by the scanline loop calling `vblankStart()`/`vblankEnd()`
(`Video.java:280–285` → `Motherboard.vblankStart/End`), which flips the switch.

> **Soft-switch trigger semantics** (tfxt `memory.ts:5–6`, matching jace):
> TEXT/MIXED/PAGE2/HIRES/DHIRES fire on **ANY** access (read *or* write toggles
> them on real hardware); 80STORE/RAMRD/RAMWRT/AUXZP/80COL/ALTCH fire on
> **WRITE** only. **Always use `STA` to set them** — never rely on a read.
> (In jace the query addresses are also readable, but the floating bus makes
> state read-back unreliable; use `mem`/`memaux` in the terminal to inspect.)

---

## 6. The 6502 display program

### 6.1 Memory map

| region | use |
|---|---|
| `$0000–$01FF` | program zero page + stack (**do not load frame data here**) |
| `$002B`, `$0042–$0049` | **reserved by boot/MLI**: `$02B`=SLT16, `$042–$047`=MLI param block, `$048–$049`=RWTS vector (all set by `boot0`). Keep program ZP variables clear of these. |
| `$0050–$00FF` | program scratch / variables (suggested; avoid the reserved bytes above) |
| `$0100–$01FF` | stack (suggested) |
| `$0300–$07FF` | scratch |
| `$0800–$09FF` | **boot program** (loaded by `boot0` from block 0) |
| `$2000–$3FFF` | frame **A** page-1 region: main bitplane (main RAM) |
| `$4000–$5FFF` | frame **B** page-2 region: main bitplane (main RAM) |
| aux `$2000–$3FFF` | frame A aux bitplane (aux RAM, via RAMWRT) |
| aux `$4000–$5FFF` | frame B aux bitplane (aux RAM, via RAMWRT) |

The program is position-independent enough to live at `$0800`; it never loads
frame bytes below `$0200`, so its own ZP/stack are safe. (Hi-res/DHGR screen
data for 80-column is ≤ 7680 bytes main + 7680 aux per page — fits the 8 KB page
regions; 40-column is smaller. Text pages are 1 KB each.)

### 6.2 Data file format

The DSK payload is a sequence of frame records. A small header (kept in block 0
after the program, or in block 1) tells the program what to load and how to set
the video. Recommended layout:

```
Block 0        : boot program (≤ 512 bytes; see §6.4 for the grow-path)
Block 1..      : header + frame data

Header (block 1, first bytes):
  u8   magic            ; e.g. $TZ
  u8   mode             ; tfxt ModeId (0..6) — drives switch setup + layout
  u8   frameCount       ; 2 for Mode Z
  u8   flags            ; bit0: interleave applied (swapEvenMemoryRows)
  ; per frame (frameCount times):
  u16  mainLoadAddr     ; $2000 (frame A) / $4000 (frame B)
  u16  mainLen          ; bytes of main screen data
  u16  mainDiskBlock    ; first disk block of this frame's main data
  u16  auxLoadAddr      ; $2000 / $4000  (ignored if !auxPresent)
  u16  auxLen           ; 0 if mode needs no aux
  u16  auxDiskBlock     ; first disk block of this frame's aux data
  u8   switches         ; packed soft-switch state to apply (see §6.5)

Payload: for each frame, mainLen bytes then auxLen bytes, laid out contiguously
in 512-byte blocks starting at the stated disk blocks.
```

The program reads the header, then for each frame issues MLI READs:
- main: RAMWRT **off**, buffer = `mainLoadAddr`, blocks `mainDiskBlock..`.
- aux (if `auxLen > 0`): RAMWRT **on**, buffer = `auxLoadAddr`, blocks
  `auxDiskBlock..`.

Because the header carries explicit load addresses and lengths, the program is
**mode-agnostic**: it just dumps the byte ranges it is told about. The tfxt side
computes the addresses/lengths from the `MemoryImage` (which already knows which
bank holds what). Only the *switch setup* and *flip strategy* are mode-specific
(§6.5, §7).

### 6.3 Boot sequence and the field-flip loop

```
boot0 → $0800 (RAMWRT/RAMRD off, MLI params pre-set)
  │
  ├─ 1. read header (block 1) → mode, frameCount, per-frame load table
  ├─ 2. load frame A: main (RAMWRT off → $2000), aux (RAMWRT on → $2000)
  ├─ 3. load frame B: main (RAMWRT off → $4000), aux (RAMWRT on → $4000)
  ├─ 4. RAMWRT off (leave clean)
  ├─ 5. apply video soft switches for the mode (§6.5) — TEXT off, HIRES/DHIRES/
  │      80COL as required, 80STORE **off** (so PAGE2 flips video, §5 note),
  │      PAGE2 = off (start showing frame A)
  └─ 6. flip loop (forever):
            flip:   bit $C019 / bmi flip        ; wait for VBL start (bit7 1→0)
                    lda cur / eor #$01 / sta cur
                    beq showA
                    sta $C055                   ; PAGE2 ON  → frame B ($4000)
                    jmp waitAct
            showA:  sta $C054                   ; PAGE2 OFF → frame A ($2000)
            waitAct: bit $C019 / bpl waitAct    ; wait for active (bit7 0→1)
                    jmp flip
```

**Why toggle at VBL *start*:** VBL is 4550 cycles of slack (scanlines 192–261);
the PAGE2 write lands within a few cycles of VBL start, long before the next
field's visible lines are fetched, so the new page is used cleanly for the whole
next field — no tearing. Toggling once per field yields frame A for one field
(1/60 s) and frame B for the next — exactly the editor's `Z_PLAYBACK_FPS = 60`
alternation (`timeline.ts:30`), i.e. 30 A↔B alternations per second.

**This loop does zero memory copying per field** — the entire A/B alternation is
one soft-switch write. That is what makes 60 Hz feasible on a 1 MHz 6502 (a
per-field 8–16 KB copy would need ~64 K+ cycles against a 17 K-cycle budget —
impossible; see §6.6).

### 6.4 Program size / the >512-byte case

The flip loop + MLI loader + switch setup fits comfortably in 512 bytes for the
common case, but if the program outgrows block 0, give the boot block a tiny
trampoline: block 0 = a few instructions that MLI-read the *real* program from
block 1 into `$0300`/`$2000`-free scratch and `JMP` to it. (Keep the trampoline
out of `$2000–$5FFF` so it doesn't clobber frame data.) v1 can assume the
program fits in one block.

### 6.5 Soft-switch setup per mode

Apply with `STA` to the *on* address (write-triggered; §5). Addresses from
`SoftSwitches.java`:

| switch | off | on | query |
|---|---|---|---|
| 80STORE | `$C000` | `$C001` | `$C018` (`:43`) |
| RAMRD | `$C002` | `$C003` | `$C013` (`:52`) |
| RAMWRT | `$C004` | `$C005` | `$C014` (`:53`) |
| 80COL | `$C00C` | `$C00D` | `$C01F` (`:85`) |
| MIXED | `$C052` | `$C053` | `$C01B` (`:94`) |
| PAGE2 | `$C054` | `$C055` | `$C01C` (`:95`) |
| HIRES | `$C056` | `$C057` | `$C01D` (`:106`) |
| DHIRES | `$C05F` | `$C05E` | `$C07F` (`:116`) — note on/off reversed |
| TEXT | — | — | (set via MIXED/TEXT in the mode table) |

The header's `switches` byte (or a mode-driven table) selects which of these to
turn on. **80STORE must be OFF** for the PAGE2 flip to switch video (§5,
`VideoDHGR.java:596` — `page2 = PAGE2.isOn() && !80STORE.isOff()`).

### 6.6 Why not copy per field (and where AUXMOVEM *would* fit)

A 6502 store loop runs ~4–6 cycles/byte; copying an 8 KB page costs ~40 K cycles
— more than a whole 17 K-cycle field. Even 4 KB barely fits one field. So any
"copy the active frame into the display region each field" scheme (the brief's
first idea) is infeasible at 60 Hz for hi-res/DHGR. The pre-place + PAGE2-flip
design (§6.3) is the only approach that hits 60 Hz. AUXMOVEM/a copy loop would
only help for a *one-time* main→aux mirror (§4), which we don't need.

---

## 7. Per-mode-class notes

Mode IDs are tfxt's `ModeId`, derived from soft switches exactly as jace decodes
them (`modes.ts:16–24` `deriveMode`).

| mode | description | banks needed | flip strategy |
|---|---|---|---|
| **0** | 40-column text | main char page | PAGE2 flips text page 1 (`$400`) ↔ page 2 (`$800`); pre-place A/B, no aux |
| **1** | 80-column text | main char page(s) | same PAGE2 text-page flip; 80-col layout |
| **2** | 40-col DHGR | **main + aux** | PAGE2 flips `$2000`↔`$4000`, **main+aux in tandem** (§7.1) |
| **3** | DHGR (80COL, no HIRES) | **main + aux** | same tandem flip |
| **4** | hi-res (HIRES, no DHIRES) | **main only** | PAGE2 flips `$2000`↔`$4000` main; no aux load |
| **5** | 80-column DHGR | **main + aux** | tandem flip — **the Mode Z priority** |
| **6** | mode 5 + RGB hi-bit gating | **main + aux** | tandem flip; gating is a render-time detail, data layout = mode 5 |

### 7.1 Why DHGR flips cleanly with one switch (verified)

jace's DHGR video writer fetches **both bitplanes from the same address base**:

```java
// VideoDHGR.java:424-432  displayDoubleHires(screen, xOffset, y, rowAddress)
int b1 = getAuxVideoMemory().readByte(rowAddress + xOffset);      // aux bitplane
int b2 = getMainMemory()    .readByte(rowAddress + xOffset);      // main bitplane
int b3 = getAuxVideoMemory().readByte(rowAddress + xOffset + 1);  // aux
int b4 = getMainMemory()    .readByte(rowAddress + xOffset + 1);  // main
```

`rowAddress` is `hiresOffset[y] + 0x2000` (page 1) or `+ 0x4000` (page 2),
selected by PAGE2 in `configureVideoMode` (`VideoDHGR.java:596–614`:
`dhiresPage1`/`dhiresPage2`, writers at `:229–256`). Because main and aux are
read from the *same* `rowAddress`, **PAGE2 switches the entire DHGR frame
(main + aux) in one step**. Pre-place frame A at `$2000` (main+aux) and frame B
at `$4000` (main+aux); toggle PAGE2; done. The aux halves are written via RAMWRT
(§3.1) and are physically separate aux RAM, so both pages coexist.

The video scanner reads physical main/aux **directly**, bypassing the CPU memory
map (tfxt `memory.ts:15`; `getMainMemory()`/`getAuxVideoMemory()` above) — so the
`$4000` aux page is fetchable by video even though 80STORE can't remap it for
the CPU. We don't need the CPU remap for `$4000` aux anyway: RAMWRT reaches it
(§3.1).

### 7.2 Modes that can page-flip vs. need aux

- **Page-flippable (pre-place + PAGE2):** modes 0, 1 (text pages), 4 (hi-res
  main pages), 2, 3, 5, 6 (DHGR main+aux tandem). **All of them** — no mode
  requires per-field copying.
- **Need aux:** 2, 3, 5, 6 (DHGR — second bitplane). Modes 0, 1, 4 are main-only.
- **Mode Z (priority):** the timeline is `[A, B]` MemoryImages alternated at
  `Z_PLAYBACK_FPS = 60` (`timeline.ts:30`); each is a full `MemoryImage`
  (`types.ts:65–68`: `main`, `aux`, `switches`). The DSK builder serializes both
  frames' main+aux into the two page regions; the program flips PAGE2.

### 7.3 Interleave

`optimize.ts:677` `swapEvenMemoryRows(a, b, mode)` swaps even scanlines/nibbles
between the two frames *before* serialization. The DSK writer applies it (if the
user enabled interleave) to the byte arrays before laying them into the page
regions, and sets header `flags.bit0` so the program/verifier knows. The flip
mechanism is unchanged — interleave only reshuffles which bytes go where.

---

## 8. Verification procedure

### 8.1 Headless (jace `--terminal`) — what is proven here

Run with `mvn -q exec:java -Dexec.mainClass="jace.JaceLauncher"
-Dexec.args="--terminal"` (see `CLAUDE.md`, `docs/jace/commands.md`). Commands
used (by name; `MainMode.java`): `insertdisk d1 <file> 7`, `reset`, `run <ticks>`,
`runvbl`, `screenshot <file> --vbl`, `mem <a> <b>`, `memaux <a> <b>`, `qq`.

Verified empirically during this research:

1. **Slot-7 self-boot:** a raw 143,360-byte image with a program at block 0
   boots — `boot0` loads it to `$0800` and executes (PC = `$0800`).
2. **MLI READ:** `JSR $C70A` with `$42=1`, buffer `$044–$045`, block `$046–$047`
   returns `A=0`/carry-clear and delivers the block's 512 bytes to the buffer
   (observed `$5A` pattern at `$0300`).
3. **Both banks fill:** `mem` shows main, `memaux` shows aux; a fill loop with
   RAMWRT toggled populates both (`memaux $2000 = $2A`, `mem $2000 = $55`, etc.).
4. **RAMWRT reaches `$2000`/`$4000` aux:** with RAMWRT on, `sta $2000`/`sta $4000`
   land in **aux** (`memaux $2000 = $22`, `memaux $4000 = $22`) while main keeps
   its RAMWRT-off values (`mem = $11`). **This is the load+flip enabler.**
5. **VBL timing:** `$C019` bit 7 toggles ~60 Hz during `run`; reads don't toggle
   it; VBL ≈ 4550 cycles.
6. **PAGE2 flip alternates:** a VBL-synced loop toggling `$C054`/`$C055` produced
   clean 28-off/30-on alternation over 59 flips with the loop's flags intact.
7. **PAGE2 affects the display:** a one-shot `sta $C055` moved the visible hi-res
   region to `$4000`; the on→off sequence returned it (directional change
   confirmed).

### 8.2 Headless caveat — screenshots are not reliable for A/B

Multi-flip terminal runs produced framebuffer screenshots that did **not**
faithfully alternate (all captured one page), and short `run <ticks>` windows
(< ~1.1 s) can capture mid-load garbage because the load + a deliberate boot
delay exceed the run window. **Treat terminal `screenshot` as unreliable for
verifying the A/B alternation.** The program-level proof points above (counters,
`mem`/`memaux`, the one-shot PAGE2 test) are the reliable headless evidence.

### 8.3 GUI verification (recommended for visual A/B)

Open the DSK in the jace GUI, insert it in slot 7, and `Reset`. The display
should show frame A and frame B alternating once per field (60 Hz) — at 60 Hz the
alternation reads as a stable pseudo-color image (the intended Z effect), not a
flicker. Confirm the rendered image matches the tfxt editor preview for the same
source. This is the definitive visual check that the headless counters can't give.

### 8.4 Real hardware (eventual)

The same disk boots on a real //e with a 3.5"/5.25" SmartPort or via a ProDOS
wrapper (§2.1) + slot-7 boot. The MLI/RAMWRT/PAGE2 mechanisms are standard //e
behavior; the only jace-specific reliance is the raw-image SmartPort boot (no
ProDOS header), which real hardware's ProDOS would not accept — hence the
ProDOS-wrapper option for shipping.

---

## 9. Implementation plan

### (a) 6502 assembly program + assembler tooling

- **`tools/dsk/display.asm`** — the boot program: header parse → MLI load
  (main/aux, RAMWRT toggled) → switch setup → VBL-synced PAGE2 flip loop (§6.3).
  Mode-driven switch table (§6.5). Keep ≤ 512 bytes for v1 (one block); add the
  block-0 trampoline (§6.4) only if it grows.
- **Assembler:** ACME (`brew install acme`), as the jace examples use
  (`docs/jace/assembly-quickstart.md`). Build with `acme -f plain -o display.bin
  display.asm` (headerless binary; the jace CLAUDE.md notes the `plain` mode).
  Commit the `.asm` + a small build script mirroring
  `examples/build-examples-disk.sh` conventions.
- **Reference test program:** the research already produced a working flip loop +
  MLI loader (verified §8.1); promote it into `display.asm`.

### (b) TypeScript DSK writer — `src/core/dsk.ts`

Pure function, no DOM (testable in vitest):

```ts
export interface DskExportInput {
  mode: ModeId;
  frames: MemoryImage[];        // [A, B] for Mode Z; length 1 for static modes
  switches: SoftSwitchState;    // final switch state to embed in the header
  interleave: boolean;          // apply swapEvenMemoryRows before serializing
}
export function buildDsk(input: DskExportInput): Uint8Array;  // 143360 bytes
```

Steps:
1. If `interleave`, run `swapEvenMemoryRows` (from `optimize.ts`) on the frame
   pair.
2. For each frame, extract the screen-data byte ranges for main and aux (the
   converter already knows the addresses; reuse the same address math the
   renderer uses). Compute `mainLoadAddr`/`auxLoadAddr` (`$2000` for A, `$4000`
   for B), lengths, and assign disk blocks.
3. Emit the header (§6.2) + payload into a zero-filled 143,360-byte buffer;
   place the assembled `display.bin` at block 0.
4. Return the buffer. (A later variant can wrap it in a ProDOS volume — §2.1.)

Add `src/core/__tests__/dsk.test.ts`: round-trip a known `MemoryImage`, assert
block 0 = program, header fields, and that frame A bytes land at the `$2000`
offset and frame B at `$4000` (main and aux sections).

### (c) UI wiring

- **Data available at the button:** the optimize panel already holds the
  composed frames — `applyZ()` (`optimizeui.ts:109–120`) sets
  `state.timelineFrames = [...r.result.frames]` (each a `TimelineFrameSpec` with
  `image?: MemoryImage`, `types.ts` TimelineFrameSpec). The workflow tab
  (`workflow.ts:172` `buildWorkflow`, apply button at `:377`) and the Z timeline
  UI (`timelineui.ts`, imports `Z_PLAYBACK_FPS` at `:8`, renders
  `state.timelineFrames` at `:34`) are the two hook points the brief calls out.
- **Button:** add an **"Export DSK"** button next to the optimize/apply controls
  in `optimizeui.ts` (`buildOptimizePanel`, `:147`) and/or the workflow toolbar
  (`workflow.ts`). On click:
  1. Resolve the frames to export: for Mode Z use `state.timelineFrames` (map
     each `TimelineFrameSpec.image` to a `MemoryImage`; patches would need
     applying — v1 can require keyframe `image` frames). For the memory tab, use
     the single composed `MemoryImage`.
  2. Call `buildDsk({ mode, frames, switches, interleave })`.
  3. Trigger a browser download of the `.po`/`.dsk` blob (same pattern as the
     existing import/export UI in `workflow.ts:248`).
- **Gating:** enable the button only when a valid frame set exists (e.g. Mode Z
  has ≥ 2 frames, or a static mode has 1). Show the mode + frame count on the
  button/chip for clarity.

### 9.1 Suggested order of work

1. `display.asm` + ACME build + a hand-built test DSK → verify in jace GUI
   (§8.3) with a hardcoded two-frame payload.
2. `src/core/dsk.ts` + unit tests → generate the DSK from real tfxt `MemoryImage`s.
3. UI button + download wiring.
4. (Later) ProDOS-wrapper variant for real hardware; memory-tab Mode X/Y/Z
   generalization beyond Mode Z.

### 9.2 Shipped slot-6 / real-hardware path (supersedes the raw-image plan above)

The v1 plan in (a)/(b) assumed a **raw 143,360-byte image** booted by jace's
slot-7 SmartPort (`boot0` → block 0 → `$0800`, MLI via `$C70A`). The **shipped**
implementation targets a **slot-6 Disk II** (Apple2TS / ScullinSteel / real HW),
where that boot chain and `$C70A` do not exist. Differences:

- **Volume, not raw image:** `tools/dsk/mk-volume.mjs` `buildVolume()` emits a
  clean ProDOS 2.4.3 volume whose ROOT holds only the ProDOS system file (from
  `../jace/examples/prodos-base/ProDOS_2_4_3.po`), then **`TFXT.SYSTEM`** (the
  display program, ProDOS file type `$FF`) as the **first non-ProDOS `.SYSTEM`
  file** — ProDOS auto-runs it on boot — then **`FRAMES.DAT`** (frame payload).
  `make-demo-dsk.mjs` builds `demo-m4.po`/`demo-m5.po` this way.
- **Loader, `$BF00` not `$C70A`:** `display.asm` loads via the real ProDOS MLI
  `JSR $BF00` + inline command/param pointer, **READ_BLOCK** (`$80`), per §3.2
  (ProDOS TechRef). The `$C70A` SmartPort branch was dropped to stay ≤ 512 B.
- **Auto-run loads at `$2000`, program self-relocates:** ProDOS auto-run ignores
  the entry load address and loads `TFXT.SYSTEM` at `$2000`. The program copies
  itself (`$2000–$2200` → `$6000–$6200`, 512 B, no src/dst overlap) and jumps to
  the relocated copy, so frame A at `$2000` does not clobber the running code.
  `$6000` is free (clear of `$400–$BFF` text and `$2000–$5FFF` frames).
- **Verified on jace slot 6** (Disk II, 100% emulation): boot → auto-run →
  relocate → `$BF00` READ_BLOCK loads frame A/B main+aux → four banks byte-exact
  → ~60 Hz PAGE2 flip → PAGE2 parity → CPU alive (§8).

Citations: jace `CardDiskII.handleFirmwareAccess` (slot-6 firmware no-op — "The
ROM does everything", no `$C70A`); ProDOS Technical Reference Manual, MLI
READ_BLOCK (`$80`) parameter list and `$2000`-relative delivery.

---

## 10. Citation index (jace source)

| fact | location |
|---|---|
| `dataOffset = 0` (raw image), block = `N*512` | `hardware/massStorage/LargeDisk.java:44`, `:67`, `:91` |
| block count from file length | `LargeDisk.java:185`, `:206` |
| `mliRead` writes via write map (`memory.write(...,true,false)`) | `LargeDisk.java:62–84` |
| `boot0`: block 0 → `$0800`, reset switches, preset MLI, `PC=$0800` | `LargeDisk.java:108–139` |
| SmartPort firmware offsets (`$00`→boot0, `$0A`→MLI) | `hardware/massStorage/CardMassStorage.java:81`, `:182–235` |
| MLI param addresses (`$42`/`$43`/`$44`/`$46`) | `hardware/ProdosDriver.java:31–34` |
| MLI command types (READ=1), return codes | `ProdosDriver.java:37–46` |
| `prodosMLI` dispatch, unit/slot, block, buffer | `ProdosDriver.java:79–115` |
| `handleMLI` sets A + carry | `ProdosDriver.java:70–77` |
| write map: `fillBanks(RAMWRT?aux:main)` + overrides | `apple2e/RAM128k.java:361–408` |
| 80STORE remap (`$0400`/`$2000`, PAGE2-selects aux) | `RAM128k.java:389–397` (read: `:306–313`) |
| `RAM.write` routes through `activeWrite` map | `core/RAM.java:145–146` |
| soft-switch addresses (RAMRD/RAMWRT/PAGE2/HIRES/DHIRES/80COL/80STORE/VBL) | `apple2e/SoftSwitches.java:43,52,53,85,94,95,106,116,164` |
| video timing constants (262×65, VBL=4550) | `core/Video.java:57–62` |
| VBL = scanlines 192–261; `vblankStart/End` | `Video.java:128–135`, `:212–218`, `:280–285` |
| DHGR fetch: main+aux from same `rowAddress` | `apple2e/VideoDHGR.java:424–432` |
| PAGE2 selects dhiresPage1 (`$2000`) / dhiresPage2 (`$4000`) | `VideoDHGR.java:229–256`, `:595–614` |
| hi-res page bases (`+$02000`/`+$04000`) | `VideoDHGR.java:207–227`; `Video.java:375` |
| terminal boot watchdog | `terminal/MainMode.java:1060` |

tfxt references:

| fact | location |
|---|---|
| `MemoryImage { main, aux, switches }` | `src/core/types.ts:65–68` |
| `TimelineFrameSpec` (image/patch/switches) | `src/core/types.ts` (TimelineFrameSpec) |
| `Z_PLAYBACK_FPS = 60` | `src/core/timeline.ts:30` |
| `optimizeZTemporal` / `swapEvenMemoryRows` | `src/core/optimize.ts:710`, `:677` |
| mode derivation (ModeId 0–6) | `src/core/modes.ts:16–24` |
| memory map + trigger semantics | `src/core/memory.ts:5–15` |
| `applyZ` → `state.timelineFrames` | `src/web/optimizeui.ts:109–120` |
| workflow build/apply + import UI | `src/web/workflow.ts:172`, `:377`, `:248` |
| Z timeline UI | `src/web/timelineui.ts:8`, `:34` |