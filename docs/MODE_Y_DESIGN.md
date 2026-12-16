# Mode Y — mid-scanline data alteration: design

Status: **integrated**. The renderer consumes `RenderOptions.yEvents` per
`src/core/API.md` (Mode Y section): `simulateYFetch` and the `YEvent` types
are exported from `src/core/index.ts`, `TimelineFrameSpec.yEvents` gives
each Z frame its own mid-line event stream, and the absent/empty-events path
is byte-identical to the static render, pinned by tests. See
`src/core/API.md` for the public contract and timing semantics.

**SPEC-ONLY.** jace has no oracle for Y: no mechanism alters video data
mid-fetch beyond ordinary CPU writes racing the fetch, and there is no
region/event model (JACE_NOTES §e: "Mode Y: no oracle"). Everything here is
defined by the product spec plus jace's *fetch-timing* semantics (§e), which
Y builds on.

---

## 1. Product context

From the product spec:

> Mode Y: data altered mid-scanline (e.g. alternating text banks,
> glyph-bashing). Timing-exact; NOT in scope for this first pass — leave a
> documented extension point only.

The editor's use case: within one scanline, the left half renders from one
memory bank / char map and the right half from another — "drawing new text
glyphs by bashing scanlines of different characters together" — by writing
memory or flipping the fetch source at a precise tick mid-line.

## 2. Hardware model (from JACE_NOTES §e)

- jace ticks the video device **once per CPU cycle**; the scanner fetches one
  byte per tick. Fetch window: x = 0..39 (40 ticks); hblank: 25 ticks
  (jace runs x = −29..−1 there, reading adjacent rows / screen holes).
- 65 cycles/line, 192 visible lines, 262 total.
- **Byte-granular mid-line write semantics fall out of fetch timing**: a CPU
  write during the line affects only bytes fetched *after* the write's tick.
  Each byte is fetched exactly once per scanline, at tick == byte index.
- **Mode-change delay queue** (MAME PR #15247, jace SoftSwitches.java:71-116):
  TEXT/MIXED = 2 ticks, PAGE2/HIRES = 1, 80STORE-with-PAGE2-on = 1,
  80COL/ALTCH/DHIRES/others = 0. Changes are queued and applied N ticks
  later; they take effect on subsequent scanlines (the current line's
  already-fetched bytes stay in their mode).
- The scanner address is recomputed **every tick** (jace `Video.tick` step 2),
  so page/bank routing switches (PAGE2, HIRES via row addressing) affect
  subsequent fetches of the *same* line immediately once applied.

## 3. Event model

All events are scoped to a native scanline and a tick within it:

```ts
interface YEvent {
  scanline: number;          // native 0..191
  tick: number;              // 0..64 within the line (0..39 fetch window, 40..64 hblank)
  kind: 'write' | 'switch' | 'source';
  payload: ...;              // per kind
}
```

| kind | payload | application | observable effect |
|---|---|---|---|
| `write` | `{ bank: 'main'\|'aux', address, value }` | **after** the fetch of its tick | visible only to fetches at tick > event tick (byte-granular visibility) |
| `switch` | `{ key: SoftSwitchKey, on: boolean }` | queued with delay `switchDelay(key, switches-at-event-time)`; applied at the **start** of tick `eventTick + delay` (may roll into the next line) | mode changes affect subsequent scanlines (line decode fixed at line start); routing effects (PAGE2/HIRES row addressing) apply to subsequent fetches of the same line |
| `source` | `{ charMap?: CharMapId, bank?: 'main'\|'aux' }` | **after** the fetch of its tick | subsequent fetches of the line use the new char map (text glyph lookup) / source bank (mode-0 char bytes) — the glyph-bashing primitive |

Design decisions:

1. **Writes apply after the fetch.** "A write at tick T affects only bytes
   fetched after T" (JACE_NOTES §e) — the fetch of tick T itself still sees
   the old value. This is the exact boundary the tests pin.
2. **Switches apply at the start of their due tick** (jace applies due mode
   changes before the fetch of each tick, `Video.tick` step 1), so a switch
   event at tick T with delay D is visible to the fetch of tick T+D. The
   store80 delay is conditional on PAGE2 being on *at event time* (jace:
   "80STORE (with PAGE2 on) = 1").
3. **Line decode mode is fixed at line start.** A mid-line mode-affecting
   switch (TEXT/HIRES/…) does not change the current line's decode — matching
   jace ("the current line's already-fetched bytes stay in their mode") and
   keeping Y orthogonal to X1/X2 (which own mode selection). Subsequent lines
   derive the new mode (when `mode: 'auto'`).
4. **`source` is Y's glyph-bashing primitive.** It changes *what fetches see*
   (bank + char map), not the mode. `bank` applies to mode 0 only (the sole
   mode whose text path reads a single bank); in modes 1/2/3/4/5/6 it is a
   no-op (documented). `charMap` applies to modes 0/1 glyph lookup.
5. **Events never mutate the caller's memory.** The simulator works on an
   internal copy (main/aux/switches), applying write/switch events as ticks
   advance. Repeated simulations of the same base memory are consistent.
6. Multiple events at the same absolute tick apply in input order.
7. Validation: scanline 0..191, tick 0..64, address 0..0xFFFF, value 0..0xFF,
   known switch keys, valid charMap/bank — otherwise `YFetchError`. Invalid
   X1/X2 schedules throw `ScheduleError` via `validateSchedule`.

## 4. Composition with base mode and X1/X2

Decision: **Y composes on top of X1/X2; it never selects modes.**

- Base mode: `options.mode` (explicit 0–6) or per-scanline derivation from
  soft switches (`deriveMode`, jace decode; `'mixed'` splits graphics/text at
  y=160).
- X1 (`{ kind: 'x1', modeByScanline }`): picks the line's decode mode.
- X2 (`{ kind: 'x2', segments }`): picks per-byte-region decode modes; the
  simulator reproduces the renderer's `wordHires` per-word packing flags and
  the documented odd-start approximation.
- Y events: mutate the **fetch stream** within whatever mode(s) the schedule
  establishes — memory values over time (writes), routing (switches), source
  bank/char map (source).

Rationale: X1/X2 are *static* per-scanline/per-region mode assignments; Y is
*temporal* (data changes at tick granularity). A Y event that wanted to change
the mode mid-line would conflict with X2's region model and the ≥4-byte rule;
keeping mode selection in X1/X2 and data/routing mutation in Y makes the two
orthogonal and composable (an X2 line can still have writes landing mid-region).
Mode changes via Y `switch` events surface on subsequent lines, which is also
the jace-faithful behavior.

Mode 7 is excluded from Y (its 96-row × 80-byte layout has no 20-word
scanline model; `YMode` type-encodes the exclusion).

## 5. Fetch simulator contract

```ts
function simulateYFetch(
  mem: AppleIIMemory,
  events?: readonly YEvent[],
  options?: YFetchOptions, // { mode?, schedule?, charMap?, glyphs? }
): YScanlineOutput[];      // one per visible scanline (192)

interface YScanlineOutput {
  words: Int32Array;        // 20 x 28-bit  — exactly ScanlineState.words
  colorActive: Uint8Array;  // 80           — exactly ScanlineState.colorActive
  useColor: Uint8Array;     // 80           — exactly ScanlineState.useColor
  wordHires?: Uint8Array;   // 20, X2 only  — exactly renderScanline's wordHires
  mode: ScanlineModeId;     // line base mode (for hiresMode/hiBitGating)
}
```

Per tick of each scanline (0..64):

1. apply switch changes due at this tick (start of tick);
2. if tick < 40: fetch byte x = tick from the current memory state and decode
   it into the word arrays (mode from base/X1/X2; row address recomputed per
   fetch so PAGE2 flips reroute subsequent fetches);
3. apply write/source events at this tick (after the fetch).

The byte→word decode mirrors the renderer's per-mode writers exactly
(HGR_TO_DHGR / HGR_TO_DHGR_BW pair tables, lores nibble packing, DHGR
28-bit formula, `showBW`/`showDhgr` group masks, hi-res `extraHalfBit`
carry). Because the output shapes match `ScanlineState` field-for-field,
**integration reuses the existing word-packing + NTSC pipeline
(`renderScanline`) untouched** — no pixel code changes.

Baseline guarantee: with no events, `simulateYFetch` reproduces the static
render's word state; the test suite anchors this against the *documented*
jace formulas (JACE_NOTES §b) computed independently in the test, not against
renderer internals.

## 6. Flash char maps and the 16-frame flash timer

JACE_NOTES §d: the flash char map (CHAR_MAP2, inverse) is selected by the
renderer's char-map state; jace's flash toggle counts **frames/vblanks**, not
scanlines (the "every 16 scans" comment is a known doc discrepancy — the code
counts frames). The current tfxt renderer has **no flash timer**: char map is
a static `RenderOptions.charMap` ('normal' | 'flash' | 'altcharset').

Y interaction, documented:

- A Y `source` event picks the char map **explicitly per line**
  (`charMap: 'flash' | 'normal' | 'altcharset'`), overriding the line default
  from tick T+1 onward. This is the glyph-bashing mechanism and works
  regardless of any flash-timer state.
- If a frame-level flash timer is added later (animation concern, outside Y's
  scanline-granular scope), it would supply the per-frame *default* char map;
  Y `source` events override it mid-frame. The two layers do not conflict:
  the timer sets `options.charMap` per frame, Y events mutate it per line.
- The altcharset switch (ALTCH, $C00E/$C00F, delay 0 + full-screen redraw in
  jace) can also be flipped via Y `switch` events; like other mode-affecting
  switches it affects subsequent lines' derivation, not the current line.

## 7. Scope omissions (deliberate)

- **No CPU emulation / floating-bus modeling.** Y events are scripted; there
  is no instruction timing, no $C0xx read side effects beyond the modeled
  switch semantics.
- **Hblank fetches not modeled.** Ticks 40..64 perform no fetches in the
  simulator (jace's x = −29..−1 reads into adjacent rows / screen holes, and
  its cycle-accurate vblank scanner addresses, are out of scope). Events at
  hblank ticks still apply at their tick — a write during hblank lands before
  the next line's fetches, which is the observable behavior that matters.
- **Vblank/blanking lines** (192..261): not simulated (visible lines only).
- **80STORE has no video effect**, mirroring the current renderer (writers
  read main/aux directly; row addressing honors only PAGE2 via
  `videoPage2 = PAGE2 && !80STORE`). A Y `switch` event on store80 changes
  state only. Flagged: if the renderer later adopts 80STORE-aware video
  routing, yfetch must follow (integration item).
- **X2 odd-byte segment starts** take the first byte's packing (same
  documented approximation as renderer.ts).
- **Mode 7** unsupported (geometry mismatch; type-level exclusion).
- Switch changes due beyond the last visible line are dropped (no line after
  191 to apply them to).

## 8. Integration status (DONE)

The integration plan below shipped; the shipped contract is documented in
`src/core/API.md` (Mode Y section) and is not restated here. What landed:

1. `renderFrame` accepts `RenderOptions.yEvents` and runs the simulator per
   frame; absent/empty events are byte-identical to the static path (pinned
   by tests). `YEvent`/`YFetchError` are re-exported from
   `src/core/index.ts`.
2. `deriveMode`/mixed-mode helpers were moved to `modes.ts`, resolving the
   renderer <-> yfetch import cycle the plan anticipated.
3. Timeline forwarding: `TimelineFrameSpec.yEvents` feeds each Z frame's
   event stream through `renderTimeline`.
4. The simulator's output shapes match `ScanlineState` field-for-field, so
   `renderScanline`'s word-packing + NTSC pipeline is reused unchanged.

## 9. Test coverage (yfetch.test.ts, 19 tests)

- Baseline anchors (no events), each computed independently from the
  documented jace formulas: mode 5 DHGR word formula + useColor parity +
  colorActive; mode 2 lores nibble packing; mode 0 text via HGR_TO_DHGR_BW +
  CHAR_MAP1; mode 4 via the HGR_TO_DHGR pair table.
- Byte-granular visibility: write at tick T visible to fetches > T only;
  write at tick T does NOT affect the byte fetched at tick T; cross-line
  visibility; hblank-tick writes.
- Delay queue: `switchDelay` unit table (TEXT/MIXED=2, PAGE2/HIRES=1,
  store80 conditional, others 0); PAGE2 event reroutes fetches from tick T+1;
  TEXT event takes effect on subsequent scanlines (line decode fixed).
- Source events: bank override (glyph-bash left/right halves), charMap
  override (normal → flash mid-line).
- X1/X2 composition: per-scanline mode selection; X2 per-region decode +
  wordHires flags; invalid (<4-byte) schedule rejected.
- Validation (ranges, payloads) and purity (caller memory/switches never
  mutated).