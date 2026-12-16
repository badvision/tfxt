/**
 * Hybrid-mode canvas overlays + interactions for the workflow source canvas:
 *
 *  - Mode X (x1/x2): a solid color bar per scanline (the bound submode's
 *    color) on the LEFT edge, plus a transparently blended tint across the
 *    whole scanline. Hidden when state.overlayBars is false.
 *  - Mode Y: each state.hybridY box gets a submode-color outline + translucent
 *    fill, with 8px resize handles. Boxes are selectable and drag-resizable;
 *    with the Y box tool active, dragging empty space creates a new box.
 *
 * The overlay canvas is stacked exactly over the RESULT canvas (the render
 * side) and is drawn from the redraw loop via redrawOverlays(); pointer input
 * is delegated from workflow.ts via onRenderPointerDown/Move/Up, which return
 * true when the event was consumed (box drag/create/resize) so the source
 * canvas keeps pure drawing.
 */

import { NATIVE_LINES } from '../core/index.ts';
import { state, notify } from './state.ts';
import type { HybridYBox } from './state.ts';

/** Buffer pixels mapped to one native scanline (384 buffer rows / 192). */
const BUF_ROWS_PER_SCAN = 2;
/** Left-edge bar width in buffer pixels. */
const BAR_W = 12;
const HANDLE_SIZE = 8;
const MIN_BOX = 8;

type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLE_CURSORS: Record<HandleKind, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

let overlayCanvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;

// Drag state (pointer interactions below).
type DragState =
  | { kind: 'move'; index: number; dx: number; dy: number }
  | { kind: 'resize'; index: number; handle: HandleKind; orig: HybridYBox }
  | { kind: 'create'; box: HybridYBox; anchorX: number; anchorY: number }
  | { kind: 'xpaint' }
  | null;
let drag: DragState = null;
/** Index of the currently selected box (-1 = none). */
let selected = -1;
/** The tool that turns drag-to-create on; set by the hybrid UI panel. */
let yBoxTool = false;
/** The tool that turns drag-on-result into X scanline painting; set by the
 *  hybrid UI panel (x1/x2 only). */
let xPaintTool = false;
/** Scanline painter installed by hybridui.ts: assigns the picked submode. */
let xPainter: ((scan: number) => void) | null = null;

/** Attach the overlay to a canvas stacked over the result canvas. The canvas
 *  is absolutely positioned to exactly cover it (width:100%/height:auto in
 *  its wrapper). */
export function initOverlays(canvas: HTMLCanvasElement): void {
  overlayCanvas = canvas;
  ctx = canvas.getContext('2d');
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.pointerEvents = 'none';
}

/** Enable/disable the Y box tool (drag-to-create). */
export function setYBoxTool(active: boolean): void {
  yBoxTool = active;
  if (!active && overlayCanvas) overlayCanvas.style.cursor = 'default';
}

export function yBoxToolActive(): boolean {
  return yBoxTool;
}

/** Enable/disable the X paint tool (drag-on-result paints scanlines). */
export function setXPaintTool(active: boolean): void {
  xPaintTool = active;
  if (overlayCanvas) overlayCanvas.style.cursor = active ? 'crosshair' : 'default';
}

export function xPaintToolActive(): boolean {
  return xPaintTool;
}

/** Install the scanline painter used by X-paint drags (hybridui.ts). */
export function setXPainter(fn: ((scan: number) => void) | null): void {
  xPainter = fn;
}

/** True when a hybrid (beam-racing) mode is selected. */
export function hybridModeActive(): boolean {
  return state.mode === 'x1' || state.mode === 'x2' || state.mode === 'y' || state.mode === 'z';
}

function clampBox(b: HybridYBox): HybridYBox {
  return {
    x: Math.max(0, Math.min(560 - MIN_BOX, Math.round(b.x))),
    y: Math.max(0, Math.min(384 - MIN_BOX, Math.round(b.y))),
    w: Math.max(MIN_BOX, Math.min(560, Math.round(b.w))),
    h: Math.max(MIN_BOX, Math.min(384, Math.round(b.h))),
    sub: b.sub,
  };
}

/** Draw every overlay; called from the redraw loop. */
export function redrawOverlays(): void {
  if (!ctx || !overlayCanvas) return;
  ctx.clearRect(0, 0, 560, 384);
  overlayCanvas.style.pointerEvents = hybridModeActive() ? 'auto' : 'none';
  overlayCanvas.style.display = state.overlayBars ? '' : 'none';
  if (!state.overlayBars) {
    selected = -1;
    drag = null;
    return;
  }
  if (state.mode === 'x1' || state.mode === 'x2') drawXOverlay();
  if (state.mode === 'y' || state.mode === 'z') drawYOverlay();
}

// ---- mode X: per-scanline bars + blended tint ------------------------------------

function submodeColor(idx: number): string | null {
  const sub = state.submodes[idx];
  return sub ? sub.color : null;
}

function drawXOverlay(): void {
  const c = ctx;
  if (!c) return;
  const lines = Math.min(state.hybridX.length, NATIVE_LINES);
  for (let scan = 0; scan < lines; scan++) {
    const idx = state.hybridX[scan];
    if (idx < 0) continue;
    const color = submodeColor(idx);
    if (!color) continue;
    const y = scan * BUF_ROWS_PER_SCAN;
    // Solid bar on the left edge.
    c.fillStyle = color;
    c.fillRect(0, y, BAR_W, BUF_ROWS_PER_SCAN);
    // Transparently blended tint across the rest of the scanline.
    c.globalAlpha = 0.22;
    c.fillRect(BAR_W, y, 560 - BAR_W, BUF_ROWS_PER_SCAN);
    c.globalAlpha = 1;
  }
}

// ---- mode Y: box outlines, fills, handles ---------------------------------------

function drawYOverlay(): void {
  const c = ctx;
  if (!c) return;
  state.hybridY.forEach((box, i) => {
    const color = submodeColor(box.sub) ?? '#ffffff';
    c.globalAlpha = 0.16;
    c.fillStyle = color;
    c.fillRect(box.x, box.y, box.w, box.h);
    c.globalAlpha = 1;
    c.strokeStyle = color;
    c.lineWidth = i === selected ? 2.5 : 1.5;
    c.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);
    if (i === selected) drawHandles(box, color);
  });
}

function handleRects(box: HybridYBox): [HandleKind, number, number][] {
  const s = HANDLE_SIZE;
  const { x, y, w, h } = box;
  const cx = x + w / 2;
  const cy = y + h / 2;
  return [
    ['nw', x - s / 2, y - s / 2],
    ['n', cx - s / 2, y - s / 2],
    ['ne', x + w - s / 2, y - s / 2],
    ['e', x + w - s / 2, cy - s / 2],
    ['se', x + w - s / 2, y + h - s / 2],
    ['s', cx - s / 2, y + h - s / 2],
    ['sw', x - s / 2, y + h - s / 2],
    ['w', x - s / 2, cy - s / 2],
  ];
}

function drawHandles(box: HybridYBox, color: string): void {
  const c = ctx;
  if (!c) return;
  c.fillStyle = color;
  c.strokeStyle = '#000000';
  c.lineWidth = 1;
  for (const [, hx, hy] of handleRects(box)) {
    c.fillRect(hx, hy, HANDLE_SIZE, HANDLE_SIZE);
    c.strokeRect(hx + 0.5, hy + 0.5, HANDLE_SIZE - 1, HANDLE_SIZE - 1);
  }
}

function hitHandle(box: HybridYBox, x: number, y: number): HandleKind | null {
  const pad = 2;
  for (const [kind, hx, hy] of handleRects(box)) {
    if (x >= hx - pad && x <= hx + HANDLE_SIZE + pad && y >= hy - pad && y <= hy + HANDLE_SIZE + pad) {
      return kind;
    }
  }
  return null;
}

function hitBox(x: number, y: number): number {
  // Topmost (last-drawn) box wins.
  for (let i = state.hybridY.length - 1; i >= 0; i--) {
    const b = state.hybridY[i];
    if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return i;
  }
  return -1;
}

// ---- pointer interaction ------------------------------------------------------------

function coords(ev: PointerEvent): [number, number] {
  if (!overlayCanvas) return [0, 0];
  const rect = overlayCanvas.getBoundingClientRect();
  return [((ev.clientX - rect.left) / rect.width) * 560, ((ev.clientY - rect.top) / rect.height) * 384];
}

function applyResize(box: HybridYBox, handle: HandleKind, x: number, y: number): HybridYBox {
  const out = { ...box };
  if (handle.includes('w')) out.w = box.x + box.w - x;
  if (handle.includes('e')) out.w = x - box.x;
  if (handle.includes('n')) out.h = box.y + box.h - y;
  if (handle.includes('s')) out.h = y - box.y;
  // Normalize flipped boxes while keeping the dragged edge under the cursor.
  let { x: nx, y: ny } = box;
  let { w, h } = out;
  if (w < 0) {
    nx = box.x + w;
    w = -w;
  }
  if (h < 0) {
    ny = box.y + h;
    h = -h;
  }
  // clampBox floors w/h at MIN_BOX; a small negative flip past the edge
  // would jump the far edge, so reject sub-minimum results instead.
  if (w < MIN_BOX || h < MIN_BOX) return box;
  return clampBox({ ...box, x: nx, y: ny, w, h });
}

function updateCursor(x: number, y: number): void {
  if (!overlayCanvas) return;
  overlayCanvas.style.cursor = 'default';
  if (yBoxTool) {
    overlayCanvas.style.cursor = 'crosshair';
    return;
  }
  if (selected >= 0 && selected < state.hybridY.length) {
    const h = hitHandle(state.hybridY[selected], x, y);
    if (h) {
      overlayCanvas.style.cursor = HANDLE_CURSORS[h];
      return;
    }
  }
  if (hitBox(x, y) >= 0) overlayCanvas.style.cursor = 'move';
}

/**
 * Handle a pointerdown on the source canvas. Returns true when consumed
 * (box select/resize/create); otherwise the caller runs normal painting.
 * Only active in Y hybrid modes with overlays on.
 */
export function onRenderPointerDown(ev: PointerEvent): boolean {
  if (!hybridModeActive()) return false;
  // X paint: consume the drag on the result canvas in x1/x2 when the tool is
  // on. Deliberately ahead of the overlayBars gate: painting scanlines must
  // work even with the bars hidden (the delegation is on the wrap, not the
  // overlay canvas itself).
  if ((state.mode === 'x1' || state.mode === 'x2') && xPaintTool) {
    const [, y] = coords(ev);
    try {
      overlayCanvas?.setPointerCapture(ev.pointerId);
    } catch {
      // Capture can fail on synthetic events; pointer tracking still works.
    }
    drag = { kind: 'xpaint' };
    xPainter?.(Math.floor(y / BUF_ROWS_PER_SCAN));
    return true;
  }
  if (!state.overlayBars) return false;
  if (state.mode !== 'y' && state.mode !== 'z') return false;
  const [x, y] = coords(ev);
  try {
    overlayCanvas?.setPointerCapture(ev.pointerId);
  } catch {
    // Capture can fail on synthetic events; pointer tracking still works.
  }

  // 1. Handle of the selected box.
  if (selected >= 0 && selected < state.hybridY.length) {
    const handle = hitHandle(state.hybridY[selected], x, y);
    if (handle) {
      drag = { kind: 'resize', index: selected, handle, orig: { ...state.hybridY[selected] } };
      return true;
    }
  }
  // 2. Existing box -> select + move.
  const idx = hitBox(x, y);
  if (idx >= 0) {
    selected = idx;
    const b = state.hybridY[idx];
    drag = { kind: 'move', index: idx, dx: x - b.x, dy: y - b.y };
    notify();
    return true;
  }
  // 3. Empty space with the Y box tool -> drag-to-create. Otherwise nothing
  // is consumed and the caller paints (pencil/eraser must work in every mode).
  if (yBoxTool) {
    const sub = Math.max(0, state.submodes.length - 1);
    const box: HybridYBox = { x, y, w: 0, h: 0, sub };
    state.hybridY.push(box);
    selected = state.hybridY.length - 1;
    drag = { kind: 'create', box: state.hybridY[selected], anchorX: x, anchorY: y };
    notify();
    return true;
  }
  selected = -1;
  return false;
}

/** Pointermove: continue the drag, or update the hover cursor. Returns true
 *  when the event was consumed (caller should not paint). */
export function onRenderPointerMove(ev: PointerEvent): boolean {
  if (!hybridModeActive()) return false;
  if (drag?.kind === 'xpaint') {
    const [, y] = coords(ev);
    xPainter?.(Math.floor(y / BUF_ROWS_PER_SCAN));
    return true;
  }
  if (!state.overlayBars) return false;
  const [x, y] = coords(ev);
  if (!drag) {
    if (xPaintTool && (state.mode === 'x1' || state.mode === 'x2')) {
      if (overlayCanvas) overlayCanvas.style.cursor = 'crosshair';
      return false;
    }
    if (state.mode === 'y' || state.mode === 'z') updateCursor(x, y);
    return false;
  }
  if (drag.kind === 'move') {
    const b = state.hybridY[drag.index];
    if (!b) return true;
    b.x = Math.max(0, Math.min(560 - b.w, Math.round(x - drag.dx)));
    b.y = Math.max(0, Math.min(384 - b.h, Math.round(y - drag.dy)));
  } else if (drag.kind === 'resize') {
    const orig = state.hybridY[drag.index];
    if (!orig) return true;
    state.hybridY[drag.index] = applyResize(orig, drag.handle, x, y);
  } else if (drag.kind === 'create') {
    const { anchorX, anchorY } = drag;
    drag.box.x = Math.min(anchorX, x);
    drag.box.y = Math.min(anchorY, y);
    drag.box.w = Math.abs(x - anchorX);
    drag.box.h = Math.abs(y - anchorY);
  }
  notify();
  return true;
}

/** Pointerup: finalize the drag. Returns true when consumed. */
export function onRenderPointerUp(ev: PointerEvent): boolean {
  if (!drag) return false;
  if (drag.kind === 'create') {
    const box = drag.box;
    if (box.w < MIN_BOX || box.h < MIN_BOX) {
      // Degenerate drag: drop the placeholder box.
      const i = state.hybridY.indexOf(box);
      if (i >= 0) state.hybridY.splice(i, 1);
      selected = -1;
    } else {
      state.hybridY[state.hybridY.indexOf(box)] = clampBox(box);
    }
  }
  drag = null;
  notify();
  return true;
}

/** Index of the currently selected Y box, or -1. */
export function selectedBoxIndex(): number {
  return selected;
}

/** Select a Y box by index (-1 clears). */
export function selectBox(index: number): void {
  selected = index >= 0 && index < state.hybridY.length ? index : -1;
  notify();
}

/** Remove the selected box; returns true when one was removed. */
export function deleteSelectedBox(): boolean {
  if (selected < 0 || selected >= state.hybridY.length) return false;
  state.hybridY.splice(selected, 1);
  selected = -1;
  drag = null;
  notify();
  return true;
}