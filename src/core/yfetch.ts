/**
 * Mode Y — mid-scanline data alteration: tick-granular fetch simulator.
 *
 * SPEC-ONLY: jace has no mechanism that alters video data mid-fetch beyond
 * ordinary CPU writes racing the fetch (docs/JACE_NOTES.md §e), and no Y
 * oracle exists. This module models the product spec's Y feature:
 *
 *   - memory writes that land mid-scanline and become visible only to bytes
 *     fetched later in the line (byte-granular visibility falls out of
 *     fetch timing: jace fetches one byte per CPU cycle, x = 0..39);
 *   - soft-switch changes honored through the mode-change delay queue
 *     (TEXT/MIXED = 2 ticks, PAGE2/HIRES = 1, 80STORE-with-PAGE2 = 1,
 *     others 0; jace SoftSwitches.java:71-116 / MAME PR #15247);
 *   - char-map / source-bank overrides mid-line (the glyph-bashing use
 *     case: left/right halves of a scanline rendered from different
 *     banks / char maps).
 *
 * The simulator produces, per native scanline, the same 20 x 28-bit word
 * arrays (+ colorActive / useColor group masks) the renderer's
 * renderScanline consumes, so at integration time the existing word-packing
 * and NTSC pixel pipeline is reused untouched.
 *
 * Standalone: this module imports nothing from the browser and does not
 * integrate with renderFrame yet. It never mutates the caller's memory —
 * write/switch events are applied to an internal copy as ticks advance.
 *
 * Scope omissions (see docs/MODE_Y_DESIGN.md):
 *   - no CPU emulation, no floating-bus modeling, no vblank/blanking
 *     scanner-address modeling;
 *   - hblank (ticks 40..64) performs no fetches here; events scheduled in
 *     hblank still apply at their tick (affecting subsequent lines);
 *   - mode 7 is not supported (its 96-row x 80-byte layout does not map to
 *     the 20-word scanline model);
 *   - scheduled X1/X2 modes derive 80STORE/AN3/IOUDIS/DHIRES per-line for
 *     row addressing and bank decode, while live Y switch events are modeled
 *     in the working soft-switch state;
 *   - X2 segment starts at odd bytes take the first byte's packing
 *     (same documented approximation as renderer.ts).
 */

import { AppleIIMemory, defaultSwitches } from './memory.ts';
import {
  CHAR_MAP1,
  CHAR_MAP2,
  CHAR_MAP3,
  HGR_TO_DHGR,
  HGR_TO_DHGR_BW,
  textOffset,
  hiresOffset,
  TIMING,
} from './tables.ts';
import { deriveMode, graphicsModeFor, switchesForScanlineMode, textModeFor } from './modes.ts';
import { loadGlyphSource } from './data-loader.ts';
import {
  scheduleModeForByte,
  scheduleSubScreenForByte,
  schedulePageForScanline,
  schedulePageForByte,
  validateSchedule,
} from './schedule.ts';
import type {
  CharMapId,
  GlyphSource,
  Schedule,
  ScanlineModeId,
  SoftSwitchKey,
  SoftSwitchState,
  YEvent,
  YSourceEvent,
  YSwitchEvent,
  YWriteEvent,
} from './types.ts';

// ---- timing constants (jace Video.java:57-62; JACE_NOTES §e) ----------------

/** CPU cycles (ticks) per scanline. */
export const TICKS_PER_LINE = 65;
/** Fetch window: ticks 0..39 fetch bytes x = 0..39 and deposit words. */
export const FETCH_WINDOW = 40;
/** Hblank: ticks 40..64. No fetches are modeled here (documented choice);
 *  events at these ticks still apply at their tick. */
export const HBLANK_TICKS = TICKS_PER_LINE - FETCH_WINDOW; // 25
/** Visible native scanlines. */
export const VISIBLE_LINES = 192;

/** Modes usable with the Y fetch simulator (mode 7 excluded: different
 *  geometry — 96 data rows x 80 bytes, no 20-word scanline model). */
export type YMode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

// ---- event model -----------------------------------------------------------------

// Event interfaces live in types.ts (shared with RenderOptions.yEvents and
// TimelineFrameSpec.yEvents); re-exported here for the established import path.
export type {
  YEvent,
  YWriteEvent,
  YSwitchEvent,
  YSourceEvent,
  YEventKind,
} from './types.ts';

export class YFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YFetchError';
  }
}

// ---- options / output ---------------------------------------------------------

export interface YFetchOptions {
  /** Render mode. Default 'auto': derived per scanline from soft switches
   *  (jace decode; 'mixed' splits at y=160). Mode 7 is not supported. */
  mode?: YMode | 'auto';
  /** X1/X2 hybrid schedule. Composes with Y: X1/X2 pick the mode(s) that
   *  fetches are decoded with; Y events mutate the fetch stream (memory
   *  state over time, char map, source bank) within those modes. */
  schedule?: Schedule;
  /** Per-line default char map; 'source' events override it mid-line.
   *  Default 'normal'. */
  charMap?: CharMapId;
  /** Glyph source for text modes. Default loadGlyphSource(). */
  glyphs?: GlyphSource;
}

/** Per-scanline fetch result — drop-in for the renderer's ScanlineState
 *  fields, consumed by renderScanline (word packing + NTSC pipeline). */
export interface YScanlineOutput {
  /** 20 x 28-bit words. */
  readonly words: Int32Array;
  /** 80 color-group masks (4 groups per word). */
  readonly colorActive: Uint8Array;
  /** 80 hi-bit captures (DHGR source bytes, mode 5/6). */
  readonly useColor: Uint8Array;
  /** Per-word hires flag (2-bit vs 3-bit straddle). Present only under an
   *  X2 schedule; mirrors renderScanline's wordHires parameter. */
  readonly wordHires?: Uint8Array;
  /** The line's base mode after X1/mixed resolution (callers derive
   *  hiresMode/hiBitGating from it exactly as renderFrame does). */
  readonly mode: ScanlineModeId;
}

// ---- delay queue (jace SoftSwitches.java:71-116; TIMING.delays) ---------------

/** Delay (ticks) for a soft-switch change, given the switch state at event
 *  time. 80STORE's delay is conditional on PAGE2 being on. */
export function switchDelay(key: SoftSwitchKey, switches: SoftSwitchState): number {
  switch (key) {
    case 'textOn':
      return TIMING.delays.text; // 2
    case 'mixed':
      return TIMING.delays.mixed; // 2
    case 'page2':
      return TIMING.delays.page2; // 1
    case 'hires':
      return TIMING.delays.hires; // 1
    case 'store80':
      return switches.page2 ? TIMING.delays.store80WithPage2 : 0; // 1 when PAGE2 on
    default:
      // col80, altCharset, dhires, ramReadAux, ramWriteAux, altZp, cxrom,
      // slotC3Rom: no delay.
      return 0;
  }
}

// ---- validation ----------------------------------------------------------------

const CHAR_MAP_IDS: readonly CharMapId[] = ['normal', 'flash', 'altcharset'];

function validateEvents(events: readonly YEvent[]): void {
  const switchKeys = new Set(Object.keys(defaultSwitches()));
  for (const ev of events) {
    if (!Number.isInteger(ev.scanline) || ev.scanline < 0 || ev.scanline >= VISIBLE_LINES) {
      throw new YFetchError(`scanline out of range (0..${VISIBLE_LINES - 1}): ${ev.scanline}`);
    }
    if (!Number.isInteger(ev.tick) || ev.tick < 0 || ev.tick >= TICKS_PER_LINE) {
      throw new YFetchError(`tick out of range (0..${TICKS_PER_LINE - 1}): ${ev.tick}`);
    }
    if (ev.kind === 'write') {
      const { bank, address, value } = ev.payload;
      if (bank !== 'main' && bank !== 'aux') throw new YFetchError(`invalid bank: ${String(bank)}`);
      if (!Number.isInteger(address) || address < 0 || address > 0xffff) {
        throw new YFetchError(`address out of range: ${address}`);
      }
      if (!Number.isInteger(value) || value < 0 || value > 0xff) {
        throw new YFetchError(`value out of range: ${value}`);
      }
    } else if (ev.kind === 'switch') {
      if (!switchKeys.has(ev.payload.key)) throw new YFetchError(`unknown switch key: ${ev.payload.key}`);
      if (typeof ev.payload.on !== 'boolean') throw new YFetchError('switch "on" must be boolean');
    } else {
      const { charMap, bank } = ev.payload;
      if (charMap !== undefined && !CHAR_MAP_IDS.includes(charMap)) {
        throw new YFetchError(`invalid charMap: ${String(charMap)}`);
      }
      if (bank !== undefined && bank !== 'main' && bank !== 'aux') {
        throw new YFetchError(`invalid bank: ${String(bank)}`);
      }
    }
  }
}

// ---- decode helpers (mirror renderer.ts writers; JACE_NOTES §b) ----------------
//
// PREP phase: the byte->word decode is duplicated here because renderer.ts
// writers are module-private. At integration, extract/share one decode
// implementation (see docs/MODE_Y_DESIGN.md "Integration").

function showBw(words: Int32Array, colorActive: Uint8Array, byteX: number, word: number): void {
  const pos = byteX >> 1;
  colorActive[pos * 4] = 0;
  colorActive[pos * 4 + 1] = 0;
  colorActive[pos * 4 + 2] = 0;
  colorActive[pos * 4 + 3] = 0;
  words[pos] = word;
}

function showDhgr(words: Int32Array, colorActive: Uint8Array, byteX: number, word: number): void {
  const pos = byteX >> 1;
  colorActive[pos * 4] = 1;
  colorActive[pos * 4 + 1] = 1;
  colorActive[pos * 4 + 2] = 1;
  colorActive[pos * 4 + 3] = 1;
  words[pos] = word & 0xfffffff;
}

function loresNibble(data: number, y: number): number {
  return (y & 7) < 4 ? data & 15 : data >> 4;
}

/** Row address for a mode at native scanline y (mirrors renderer rowAddressFor;
 *  80STORE/PAGE2 are derived from the explicit scheduled mode so stale
 *  lo-res/hi-res switch state cannot pin the row to the wrong region). */
function rowAddress(
  mem: AppleIIMemory,
  mode: ScanlineModeId,
  y: number,
  page?: 1 | 2,
): number {
  const switches = switchesForScanlineMode(mem.switches, mode);
  if (mode <= 3) {
    const page2 = page === 2 || (page === undefined && switches.page2 && !switches.store80);
    return textOffset(y >> 3) + (page2 ? 0x0800 : 0x0400);
  }
  const page2 = page === 2 || (page === undefined && switches.page2 && !switches.store80);
  return hiresOffset(y) + (page2 ? 0x4000 : 0x2000);
}

function charMapTable(id: CharMapId): Int32Array {
  return id === 'normal' ? CHAR_MAP1 : id === 'flash' ? CHAR_MAP2 : CHAR_MAP3;
}



function resolveLineMode(y: number, mem: AppleIIMemory, options: YFetchOptions): ScanlineModeId {
  const sched = options.schedule;
  if (sched !== undefined && sched.kind === 'x1') return sched.modeByScanline[y];
  if (options.mode !== undefined && options.mode !== 'auto') return options.mode;
  const d = deriveMode(mem);
  if (d === 'mixed') return y < 160 ? graphicsModeFor(mem) : textModeFor(mem);
  if (d === 7) throw new YFetchError('mode 7 is not supported by the Y fetch simulator'); // unreachable via deriveMode
  return d as ScanlineModeId;
}

interface DecodeCtx {
  mem: AppleIIMemory;
  glyphs: GlyphSource;
  y: number;
  charMap: Int32Array;
  bankOverride: 'main' | 'aux' | undefined;
  extraHalfBit: boolean;
}

/** Decode one fetched byte position into the word arrays. Mirrors the
 *  renderer's per-mode writers exactly (pair writers act on even x only;
 *  lores modes act on every x). */
function decodeByte(ctx: DecodeCtx, words: Int32Array, colorActive: Uint8Array, useColor: Uint8Array, mode: ScanlineModeId, x: number, ra: number): void {
  const { mem, glyphs, y } = ctx;
  const glyphRow = y & 7;
  switch (mode) {
    case 0: {
      if (x & 1) return;
      const bank = ctx.bankOverride ?? 'main';
      const src = bank === 'main' ? mem.main : mem.aux;
      const c1 = ctx.charMap[src[ra + x] & 0xff];
      const c2 = ctx.charMap[src[ra + x + 1] & 0xff];
      const b1 = glyphs.glyph(c1)[glyphRow];
      const b2 = glyphs.glyph(c2)[glyphRow];
      // Raw table word: jace's source text path has no shift (VideoDHGR.java:569-570,
      // VideoNTSC.java:143-151), mirrors renderer.displayText.
      showBw(words, colorActive, x, HGR_TO_DHGR_BW[(b1 & 0xff) * 256 + (b2 & 0xff)]);
      return;
    }
    case 1: {
      if (x & 1) return;
      const c1 = ctx.charMap[mem.aux[ra + x] & 0xff];
      const c2 = ctx.charMap[mem.main[ra + x] & 0xff];
      const c3 = ctx.charMap[mem.aux[ra + x + 1] & 0xff];
      const c4 = ctx.charMap[mem.main[ra + x + 1] & 0xff];
      const bits =
        (glyphs.glyph(c1)[glyphRow] & 0x7f) |
        ((glyphs.glyph(c2)[glyphRow] & 0x7f) << 7) |
        ((glyphs.glyph(c3)[glyphRow] & 0x7f) << 14) |
        ((glyphs.glyph(c4)[glyphRow] & 0x7f) << 21);
      showBw(words, colorActive, x, bits);
      return;
    }
    case 2: {
      const data = loresNibble(mem.main[ra + x] & 0xff, y);
      const pos = x >> 1;
      colorActive[x * 2] = 1;
      colorActive[x * 2 + 1] = 1;
      if ((x & 1) === 0) {
        words[pos] |= data | (data << 4) | (data << 8) | ((data & 3) << 12);
      } else {
        words[pos] |= ((data & 12) << 12) | (data << 16) | (data << 20) | (data << 24);
      }
      return;
    }
    case 3: {
      const pos = x >> 1;
      colorActive[x * 2] = 1;
      colorActive[x * 2 + 1] = 1;
      const c1 = loresNibble(mem.aux[ra + x] & 0xff, y);
      const c2 = loresNibble(mem.main[ra + x] & 0xff, y);
      if ((x & 1) === 0) {
        let pat = c1 | ((c1 & 7) << 4);
        pat |= c2 << 7 | ((c2 & 7) << 11);
        words[pos] = pat;
      } else {
        let extra = ((c1 & 12) << 12) | (c1 << 16) | ((c1 & 1) << 20);
        extra |= ((c2 & 12) << 19) | (c2 << 23) | ((c2 & 1) << 27);
        words[pos] |= extra;
      }
      return;
    }
    case 4: {
      if (x & 1) return;
      const b1 = mem.main[ra + x] & 0xff;
      const b2 = mem.main[ra + x + 1] & 0xff;
      const dhgrWord = HGR_TO_DHGR[(ctx.extraHalfBit && x > 0 ? b1 | 0x0100 : b1) * 256 + b2];
      ctx.extraHalfBit = (dhgrWord & 0x10000000) !== 0;
      showDhgr(words, colorActive, x, dhgrWord);
      return;
    }
    default: {
      // modes 5 and 6 share the DHGR decode (hi-bit gating happens later,
      // in renderScanline, from useColor).
      if (x & 1) return;
      const b1 = mem.aux[ra + x] & 0xff;
      const b2 = mem.main[ra + x] & 0xff;
      const b3 = mem.aux[ra + x + 1] & 0xff;
      const b4 = mem.main[ra + x + 1] & 0xff;
      const useColOffset = x << 1;
      useColor[useColOffset] = (b1 & 0x80) !== 0 ? 1 : 0;
      useColor[useColOffset + 1] = (b2 & 0x80) !== 0 ? 1 : 0;
      useColor[useColOffset + 2] = (b3 & 0x80) !== 0 ? 1 : 0;
      useColor[useColOffset + 3] = (b4 & 0x80) !== 0 ? 1 : 0;
      const dhgrWord = (b1 & 0x7f) | ((b2 & 0x7f) << 7) | ((b3 & 0x7f) << 14) | ((b4 & 0x7f) << 21);
      showDhgr(words, colorActive, x, dhgrWord);
      return;
    }
  }
}

// ---- simulator --------------------------------------------------------------------

interface PendingSwitch {
  dueAbs: number; // absolute tick (scanline * 65 + tick) at which to apply
  key: SoftSwitchKey;
  on: boolean;
}

/**
 * Simulate the video scanner over 192 native scanlines with Y events.
 *
 * Per tick (0..64) of each scanline:
 *   1. apply switch changes due at this tick (start of tick, before fetch);
 *   2. if tick < 40: fetch byte x = tick from the CURRENT memory state and
 *      decode it into the line's word arrays (mode from base/X1/X2);
 *   3. apply write/source events at this tick (after the fetch — a write at
 *      tick T is visible only to fetches at tick > T).
 *
 * The caller's memory is never mutated: writes and switch changes are
 * applied to an internal copy. Returns one YScanlineOutput per visible
 * scanline (192).
 */
export function simulateYFetch(
  mem: AppleIIMemory,
  events: readonly YEvent[] = [],
  options: YFetchOptions = {},
): YScanlineOutput[] {
  validateEvents(events);
  if (options.schedule !== undefined) validateSchedule(options.schedule);
  const glyphs = options.glyphs ?? loadGlyphSource();

  // Internal working copy — events mutate this, never the caller's memory.
  const work = new AppleIIMemory(mem.main.slice(), mem.aux.slice(), { ...mem.switches });

  // Bucket write/source events by absolute tick; queue switch changes with
  // their delay (computed from switch state at event time).
  const eventsAt = new Map<number, (YWriteEvent | YSourceEvent)[]>();
  const pendingSwitches: PendingSwitch[] = [];
  for (const ev of events) {
    const abs = ev.scanline * TICKS_PER_LINE + ev.tick;
    if (ev.kind === 'switch') {
      pendingSwitches.push({ dueAbs: abs + switchDelay(ev.payload.key, work.switches), key: ev.payload.key, on: ev.payload.on });
    } else {
      const bucket = eventsAt.get(abs);
      if (bucket === undefined) eventsAt.set(abs, [ev]);
      else bucket.push(ev);
    }
  }
  pendingSwitches.sort((a, b) => a.dueAbs - b.dueAbs);

  const applyDue = (absTick: number): void => {
    while (pendingSwitches.length > 0 && pendingSwitches[0].dueAbs <= absTick) {
      const ch = pendingSwitches.shift() as PendingSwitch;
      work.switches[ch.key] = ch.on;
    }
  };

  const out: YScanlineOutput[] = [];
  for (let y = 0; y < VISIBLE_LINES; y++) {
    const lineAbs = y * TICKS_PER_LINE;
    applyDue(lineAbs); // changes due at line start apply before mode derivation
    const lineMode = resolveLineMode(y, work, options);

    // X2: per-byte segment modes; wordHires mirrors renderer.ts.
    const segModes: (ScanlineModeId | undefined)[] | null =
      options.schedule !== undefined && options.schedule.kind === 'x2'
        ? Array.from({ length: FETCH_WINDOW }, (_, x) => scheduleModeForByte(options.schedule as Schedule, x))
        : null;
    const wordHires =
      segModes !== null
        ? Uint8Array.from({ length: 20 }, (_, s) => {
            const m = segModes[s * 2];
            // Mirrors renderer.ts: DHIRES-on modes (3/5/6) get the 3-bit flag.
            return m === 3 || m === 5 || m === 6 ? 0 : 1;
          })
        : undefined;

    const words = new Int32Array(20);
    const colorActive = new Uint8Array(80);
    const useColor = new Uint8Array(80);
    let charMap = charMapTable(options.charMap ?? 'normal');
    let bankOverride: 'main' | 'aux' | undefined;
    let extraHalfBit = false;
    const ctx: DecodeCtx = { mem: work, glyphs, y, charMap, bankOverride, extraHalfBit };

    for (let tick = 0; tick < TICKS_PER_LINE; tick++) {
      applyDue(lineAbs + tick);
      if (tick < FETCH_WINDOW) {
        const mode = segModes !== null ? segModes[tick] : lineMode;
        if (mode !== undefined) {
          // Row address recomputed per fetch: PAGE2 flips mid-line take
          // effect on subsequent fetches (jace recomputes the scanner address
          // every tick).
          const subScreen = options.schedule?.kind === 'x1'
            ? options.schedule.subScreenByScanline?.[y]
            : options.schedule?.kind === 'x2'
              ? scheduleSubScreenForByte(options.schedule, tick)
              : undefined;
          const explicitPage = options.schedule?.kind === 'x1'
            ? schedulePageForScanline(options.schedule, y)
            : options.schedule?.kind === 'x2'
              ? schedulePageForByte(options.schedule, tick)
              : undefined;
          const page = explicitPage ?? (subScreen !== undefined
            ? (subScreen > 0 ? 2 : 1)
            : undefined);
          const ra = rowAddress(work, mode, y, page);
          ctx.charMap = charMap;
          ctx.bankOverride = bankOverride;
          ctx.extraHalfBit = extraHalfBit;
          decodeByte(ctx, words, colorActive, useColor, mode, tick, ra);
          extraHalfBit = ctx.extraHalfBit;
        }
      }
      // Events at this tick apply AFTER the fetch (byte-granular visibility).
      const bucket = eventsAt.get(lineAbs + tick);
      if (bucket !== undefined) {
        for (const ev of bucket) {
          if (ev.kind === 'write') {
            work[ev.payload.bank][ev.payload.address & 0xffff] = ev.payload.value & 0xff;
          } else if (ev.kind === 'source') {
            // switch events never reach this bucket (queued above)
            if (ev.payload.charMap !== undefined) charMap = charMapTable(ev.payload.charMap);
            if (ev.payload.bank !== undefined) bankOverride = ev.payload.bank;
          }
        }
      }
    }
    out.push({ words, colorActive, useColor, wordHires, mode: lineMode });
  }
  return out;
}