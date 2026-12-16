/**
 * Editor state: memory + render options + tool state + undo + Z timeline.
 * All mutation goes through here; modules subscribe with onChange and the
 * notification is rAF-coalesced.
 */

import { AppleIIMemory } from '../core/index.ts';
import { createRGBImage } from './rgb.ts';
import type { RGBImage } from './rgb.ts';
import type {
  ModeId,
  MonitorType,
  CharMapId,
  RenderOptions,
  Schedule,
  SoftSwitchState,
  SparsePatch,
  TimelineFrameSpec,
  MemoryImage,
  YEvent,
  ConvertAlgorithm,
  ConvertMode,
  SourceAdjust,
} from '../core/index.ts';

export type Tool = 'pencil' | 'eraser';
/** Dropdown value: base modes, 'auto', plus the four hybrid kinds. */
export type ModeChoice = ModeId | 'auto' | 'x1' | 'x2' | 'y' | 'z';
/** The hybrid kinds that own a right-hand panel (hybridui.ts). */
export type HybridKind = 'x1' | 'x2' | 'y' | 'z';

export function hybridKind(mode: ModeChoice): mode is HybridKind {
  return mode === 'x1' || mode === 'x2' || mode === 'y' || mode === 'z';
}

/** One hybrid sub-screen: labeled A/B/C/…, rendered in its own mode + color. */
export interface SubMode {
  id: string;
  mode: ModeId;
  color: string;
}

/** Native scanlines in the X schedule model (X1 modeByScanline length). */
export const HYBRID_X_SCANLINES = 192;

const SUB_COLORS = ['#ff3b30', '#34c759', '#0a84ff', '#ffcc00'];

/** Alias kept for the canvas overlay reader. */
export type Submode = SubMode;

/** Mode Y region overlay box (560x384 coords) bound to a submode. */
export interface HybridYBox {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Index into state.submodes. */
  sub: number;
}

const UNDO_MAX = 32;

export const state = {
  mem: new AppleIIMemory(),
  mode: 'auto' as ModeChoice,
  monitor: 'ntsc' as MonitorType,
  charMap: 'normal' as CharMapId,
  textPalette: false,
  schedule: null as Schedule | null,
  scheduleEnabled: false,
  /** Mode Y mid-scanline event stream (SPEC-ONLY; hybridui.ts region model). */
  yEvents: [] as YEvent[],
  yEnabled: false,
  tool: 'pencil' as Tool,
  /** lo-res / mode-7 color index 0..15. */
  color: 0x1,
  /** text placement char code (hi-bit not yet applied). */
  charCode: 0x41,
  hiBit: false,
  /** hires: paint the bit-7 attribute instead of pixel bits. */
  attrPaint: false,
  /** Z timeline playback cursor; -1 = live editing view. */
  timelineCursor: -1,
  timelineFrames: [] as TimelineFrameSpec[],
  /** baseline for sparse patch frames (main+aux+switches snapshot). */
  patchBaseline: null as MemoryImage | null,
  /** Natural-color drawing surface (contract: RGBImage {width,height,data}). */
  rgb: createRGBImage(),
  /** App layout: 'workflow' (source+result canvases, default) or 'memory'. */
  layout: 'workflow' as 'workflow' | 'memory',
  rgbTool: 'pencil' as 'pencil' | 'eraser' | 'eyedropper',
  rgbWidth: 2,
  rgbColor: [255, 255, 255] as [number, number, number],
  /** RGB -> memory conversion controls (workflow.ts / preview.ts). */
  convertMode: 5 as ConvertMode,
  convertAlgorithm: 'nearest' as ConvertAlgorithm,
  convertMonitor: 'ntsc' as MonitorType,
  convertMousetext: false as boolean,
  /** Pre-conversion source adjustment sliders (workflow.ts); {} = neutral. */
  convertAdjust: {} as SourceAdjust,
  /** Last convert result: {mean,max} error stats or an inline error string. */
  convertError: null as { mean: number; max: number } | string | null,
  /** Hybrid sub-screens (hybridui.ts): A/B/C/…, max 4. */
  submodes: [
    { id: 'A', mode: 4 as ModeId, color: SUB_COLORS[0] },
    { id: 'B', mode: 4 as ModeId, color: SUB_COLORS[1] },
  ] as SubMode[],
  /** Mode X: submode index per native scanline (length 192, -1 = none). */
  hybridX: Array<number>(HYBRID_X_SCANLINES).fill(-1) as number[],
  /** Mode Y: regions in 560x384 screen coords; sub = submode index. */
  hybridY: [] as HybridYBox[],
  /** Mode Z reuses timelineFrames (2-4 keyframes). */
  /** Re-convert (and re-optimize) after every draw/import/slider change. */
  autoOptimize: false,
  /** Show the X submode bars on the left of the canvas + transparent blend. */
  overlayBars: true,
  /** Auto-optimize knobs . candidateModes default [2,4,5,6]. */
  optCandidates: [2, 4, 5, 6] as number[],
  optMaxSegments: 10,
  optYBaseMode: 3 as 2 | 3,
  optYMaxEvents: 384,
  optZFrames: 4,
  optZInterleave: false,
};

// ---- undo (whole-machine snapshots, one per paint stroke) ------------------

const undoStack: MemoryImage[] = [];

export function pushUndo(): void {
  undoStack.push(state.mem.snapshot());
  if (undoStack.length > UNDO_MAX) undoStack.shift();
}

export function undoAvailable(): boolean {
  return undoStack.length > 0;
}

export function undo(): void {
  const snap = undoStack.pop();
  if (!snap) return;
  state.mem.main.set(snap.main);
  state.mem.aux.set(snap.aux);
  state.mem.switches = { ...snap.switches };
  notify();
}

// ---- RGB layer undo/redo (separate stack from memory undo) -------------------

const rgbUndoStack: Uint8Array[] = [];
const rgbRedoStack: Uint8Array[] = [];

/** Snapshot the RGB surface before a stroke/import; clears the redo stack. */
export function pushRgbUndo(): void {
  rgbUndoStack.push(state.rgb.data.slice());
  if (rgbUndoStack.length > UNDO_MAX) rgbUndoStack.shift();
  rgbRedoStack.length = 0;
}

export function rgbUndo(): boolean {
  const snap = rgbUndoStack.pop();
  if (!snap) return false;
  rgbRedoStack.push(state.rgb.data.slice());
  state.rgb.data.set(snap);
  return true;
}

export function rgbRedo(): boolean {
  const snap = rgbRedoStack.pop();
  if (!snap) return false;
  rgbUndoStack.push(state.rgb.data.slice());
  state.rgb.data.set(snap);
  return true;
}

export function rgbUndoAvailable(): boolean {
  return rgbUndoStack.length > 0;
}

export function rgbRedoAvailable(): boolean {
  return rgbRedoStack.length > 0;
}

// ---- Z timeline helpers ------------------------------------------------------

/** Sparse patch of every byte that differs from the baseline, then advance
 *  the baseline to the current state. */
export function capturePatch(): SparsePatch[] {
  const base = state.patchBaseline ?? state.mem.snapshot();
  const patches: SparsePatch[] = [];
  for (const bank of ['main', 'aux'] as const) {
    const cur = state.mem[bank];
    const old = base[bank];
    for (let a = 0; a < cur.length; a++) {
      if (cur[a] !== old[a]) patches.push({ bank, address: a, value: cur[a] });
    }
  }
  state.patchBaseline = state.mem.snapshot();
  return patches;
}

export function switchDiff(from: SoftSwitchState, to: SoftSwitchState): Partial<SoftSwitchState> {
  const diff: Partial<SoftSwitchState> = {};
  for (const key of Object.keys(to) as (keyof SoftSwitchState)[]) {
    if (from[key] !== to[key]) diff[key] = to[key];
  }
  return diff;
}

// ---- render options ----------------------------------------------------------

/** Mode passed to the renderer: hybrid kinds render through their base
 *  conversion mode (the hybrid layer is UI + schedule/Y/timeline state). */
export function renderModeOf(mode: ModeChoice = state.mode): ModeId | 'auto' {
  return hybridKind(mode) ? state.convertMode : mode;
}

export function currentRenderOptions(): RenderOptions {
  return {
    mode: renderModeOf(),
    monitor: state.monitor,
    charMap: state.charMap,
    textPalette: state.textPalette,
    schedule: state.scheduleEnabled ? (state.schedule ?? undefined) : undefined,
    yEvents: state.yEnabled && state.yEvents.length > 0 ? state.yEvents : undefined,
  };
}

// ---- change notification (rAF-coalesced) --------------------------------------

type Listener = () => void;
const listeners: Listener[] = [];
let scheduled = false;

export function onChange(fn: Listener): void {
  listeners.push(fn);
}

export function notify(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const fn of listeners) fn();
  });
}