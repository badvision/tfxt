/**
 * Workflow area: the RGB source canvas (left) and the mode-rendered result
 * (right) side by side (stacked on narrow), with mode/monitor/algorithm
 * selectors + pre-conversion adjustment sliders inline above the result and
 * the error/cost line inline below
 * it. Import + drawing tools live on the source toolbar. The core loop
 * (draw -> see it in the target mode) lives above the fold: no scrolling,
 * no clicks between source edit and result update (see preview.ts).
 */

import { buildDsk, loadPaletteSource } from '../core/index.ts';
import type { MemoryImage } from '../core/index.ts';
import {
  state,
  notify,
  pushRgbUndo,
  rgbUndo,
  rgbRedo,
  rgbUndoAvailable,
  rgbRedoAvailable,
} from './state.ts';
import { fillRGB, getPixelRGB, stampLine } from './rgb.ts';
import { el, row } from './dom.ts';
import { downloadBlob, importImageFile, loadDskProgram } from './fileio.ts';
import {
  initPreview,
  sourceEdited,
  refreshPreview,
  preview,
  showPreviewError,
  playbackRelevant,
  isPlaying,
  setPlaying,
} from './preview.ts';
import { buildHybridPanel, syncHybridPanel } from './hybridui.ts';
import { blit } from './render.ts';
import {
  initOverlays,
  redrawOverlays,
  onRenderPointerDown,
  onRenderPointerMove,
  onRenderPointerUp,
} from './canvas.ts';
import { PATTERNS } from './patterns.ts';

const MODES = [0, 1, 2, 3, 4, 5, 6, 7];
/** Visible dropdown labels per numeric mode (option values unchanged). */
const MODE_LABELS: Record<number, string> = {
  0: '0: 40-col text',
  1: '1: 80-col text',
  2: '2: GR (lo-res)',
  3: '3: DGR (double lo-res)',
  4: '4: HGR',
  5: '5: DHGR',
  6: '6: DHGR+BW',
  7: '7: chunky (mode 7)',
};
/** Dropdown-only entries: 'auto' derives from soft switches; x1/x2/y/z mount
 *  the hybrid right panel (hybridui.ts) and keep the base convert mode. */
const HYBRID_ENTRIES: [string, string][] = [
  ['x1', 'X1 scanline hybrid'],
  ['x2', 'X2 mid-scanline'],
  ['y', 'Y beam-race'],
  ['z', 'Z temporal carousel'],
];
/** Text modes use the two-stage greedy glyph fit and honor 'nearest' only. */
function isTextMode(m: number): boolean {
  return m === 0 || m === 1;
}
const ALGORITHMS = ['nearest', 'floydsteinberg', 'atkinson', 'bayer4', 'bayer8'] as const;

let sourceCanvas: HTMLCanvasElement;
const overlayCanvas = el('canvas', { class: 'overlay res' });
let resultCanvas: HTMLCanvasElement;
let errlineEl: HTMLElement;
let sourceStatus: HTMLElement;
let widthSel: HTMLSelectElement;
let modeSel: HTMLSelectElement;
let monitorSel: HTMLSelectElement;
let algoSel: HTMLSelectElement;
let mousetextBox: HTMLInputElement;
let mousetextLabel: HTMLElement;
let freezeRenderBox: HTMLInputElement;

const ADJ_KEYS = ['brightness', 'contrast', 'saturation', 'hue'] as const;
type AdjKey = (typeof ADJ_KEYS)[number];
const adjSliders = {} as Record<AdjKey, HTMLInputElement>;
const adjReadouts = {} as Record<AdjKey, HTMLElement>;
let playRow: HTMLElement;
let playBtn: HTMLButtonElement;
let undoBtn: HTMLButtonElement;
let dskBtn: HTMLButtonElement;
let redoBtn: HTMLButtonElement;
const toolBtns: Record<'pencil' | 'eraser' | 'eyedropper', HTMLButtonElement> = {} as Record<
  'pencil' | 'eraser' | 'eyedropper',
  HTMLButtonElement
>;
const rgbInputs: [HTMLInputElement, HTMLInputElement][] = [];
const swatches: HTMLDivElement[] = [];
const imageInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/*' });
imageInput.id = 'rgb-import';
imageInput.style.display = 'none';

function setColor(r: number, g: number, b: number): void {
  state.rgbColor = [r, g, b];
  notify();
}

function syncColorWidgets(): void {
  const [r, g, b] = state.rgbColor;
  [r, g, b].forEach((v, i) => {
    rgbInputs[i][0].value = String(v);
    rgbInputs[i][1].value = String(v);
  });
  swatches.forEach((sw) => sw.classList.toggle('selected', sw.dataset.rgb === `${r},${g},${b}`));
}

function syncAdjustWidgets(): void {
  for (const k of ADJ_KEYS) {
    const v = state.convertAdjust[k] ?? 0;
    adjSliders[k].value = String(v);
    adjReadouts[k].textContent = v.toFixed(2);
  }
}

// ---- source painting ------------------------------------------------------------

let painting = false;
let rgbLast: [number, number] | null = null;

function srcCoords(ev: PointerEvent): [number, number] {
  const rect = sourceCanvas.getBoundingClientRect();
  return [((ev.clientX - rect.left) / rect.width) * 560, ((ev.clientY - rect.top) / rect.height) * 384];
}

function srcPaint(ev: PointerEvent, down: boolean): void {
  const [bx, by] = srcCoords(ev);
  const x = Math.floor(bx);
  const y = Math.floor(by);
  if (state.rgbTool === 'eyedropper') {
    if (down) {
      const c = getPixelRGB(state.rgb, x, y);
      if (c) {
        state.rgbColor = c;
        state.rgbTool = 'pencil';
        notify();
      }
    }
    return;
  }
  const [r, g, b] = state.rgbTool === 'eraser' ? [0, 0, 0] : state.rgbColor;
  if (down) {
    pushRgbUndo();
    rgbLast = [x, y];
  }
  if (rgbLast) {
    stampLine(state.rgb, rgbLast[0], rgbLast[1], x, y, state.rgbWidth, r, g, b);
    sourceEdited();
    rgbLast = [x, y];
    notify();
  }
}

function srcHover(ev: PointerEvent): void {
  const [bx, by] = srcCoords(ev);
  const x = Math.floor(bx);
  const y = Math.floor(by);
  const c = getPixelRGB(state.rgb, x, y);
  sourceStatus.textContent = c ? `rgb(${c[0]},${c[1]},${c[2]}) @${x},${y}` : '';
}

// Source canvas: pure drawing, no overlay.
sourceCanvas = el('canvas', { class: 'screen src' });
const sourceWrap = el('div', { class: 'canvas-wrap src-wrap' }, sourceCanvas);
sourceWrap.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  painting = true;
  sourceCanvas.setPointerCapture(ev.pointerId);
  srcPaint(ev, true);
});
sourceWrap.addEventListener('pointermove', (ev) => {
  srcHover(ev);
  if (painting) srcPaint(ev, false);
});
sourceWrap.addEventListener('pointerup', () => {
  painting = false;
  rgbLast = null;
});
sourceWrap.addEventListener('pointercancel', () => {
  painting = false;
  rgbLast = null;
});
sourceWrap.addEventListener('dragover', (ev) => {
  ev.preventDefault();
});
sourceWrap.addEventListener('drop', (ev) => {
  ev.preventDefault();
  const file = [...(ev.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'));
  if (file) void importFile(file);
});

async function importFile(file: File): Promise<void> {
  await importImageFile(file);
  sourceEdited();
}

imageInput.addEventListener('change', () => {
  const file = imageInput.files?.[0];
  imageInput.value = '';
  if (file) void importFile(file);
});

// ---- build -------------------------------------------------------------------------

export function buildWorkflow(): HTMLElement {
  for (const t of ['pencil', 'eraser', 'eyedropper'] as const) {
    const btn = el('button', {
      text: t,
      title: t === 'eyedropper' ? 'Pick color from the source canvas' : t === 'eraser' ? 'Paint opaque black' : 'Freehand with the current color',
      onclick: () => {
        state.rgbTool = t;
        notify();
      },
    });
    toolBtns[t] = btn;
  }

  widthSel = el('select', { title: 'Brush width in pixels' });
  for (let w = 1; w <= 4; w++) widthSel.append(el('option', { text: String(w), value: w }));
  widthSel.value = String(state.rgbWidth);
  widthSel.addEventListener('change', () => {
    state.rgbWidth = Number(widthSel.value);
  });

  const colorBox = el('div', { class: 'rgb-color' });
  (['r', 'g', 'b'] as const).forEach((label, i) => {
    const slider = el('input', { type: 'range', min: 0, max: 255 });
    const num = el('input', { type: 'number', min: 0, max: 255 });
    slider.addEventListener('input', () => {
      const c: [number, number, number] = [...state.rgbColor];
      c[i] = Number(slider.value);
      setColor(c[0], c[1], c[2]);
    });
    num.addEventListener('change', () => {
      const c: [number, number, number] = [...state.rgbColor];
      c[i] = Math.max(0, Math.min(255, Number(num.value) || 0));
      setColor(c[0], c[1], c[2]);
    });
    rgbInputs.push([slider, num]);
    colorBox.append(row(el('label', {}, label, slider, num)));
  });

  const palette = el('div', { class: 'palette' });
  const colors: [number, number, number][] = [
    ...loadPaletteSource().flatPalette16RGB.map(([r, g, b]) => [r, g, b] as [number, number, number]),
    [0, 0, 0],
    [255, 255, 255],
  ];
  colors.forEach(([r, g, b]) => {
    const sw = el('div', { class: 'swatch' });
    sw.style.background = `rgb(${r},${g},${b})`;
    sw.dataset.rgb = `${r},${g},${b}`;
    sw.title = `rgb(${r},${g},${b})`;
    sw.addEventListener('click', () => setColor(r, g, b));
    palette.append(sw);
    swatches.push(sw);
  });

  undoBtn = el('button', { text: 'undo', title: 'Ctrl/Cmd+Z while in workflow view', onclick: () => { rgbUndo(); sourceEdited(); notify(); } });
  redoBtn = el('button', { text: 'redo', title: 'Ctrl/Cmd+Shift+Z or Ctrl+Y', onclick: () => { rgbRedo(); sourceEdited(); notify(); } });
  const fillBtn = el('button', {
    text: 'fill',
    title: 'Fill the whole source with the current color',
    onclick: () => {
      pushRgbUndo();
      fillRGB(state.rgb, state.rgbColor[0], state.rgbColor[1], state.rgbColor[2]);
      sourceEdited();
      notify();
    },
  });
  const clearBtn = el('button', {
    text: 'clear',
    title: 'Clear the source to opaque black',
    onclick: () => {
      pushRgbUndo();
      fillRGB(state.rgb, 0, 0, 0);
      sourceEdited();
      notify();
    },
  });
  const importBtn = el('button', { text: 'import image', title: 'PNG/JPEG, scaled to 560x384 (area-average down, nearest up); or drag-drop onto the source', onclick: () => imageInput.click() });

  const patternMenu = el(
    'details',
    { class: 'pattern-menu', title: 'Generate deterministic test images into the source (one undo point each)' },
    el('summary', { text: 'patterns' }),
    ...PATTERNS.map((p) =>
      el('button', {
        text: p.label,
        title: p.title,
        onclick: () => {
          pushRgbUndo();
          p.draw(state.rgb);
          sourceEdited();
          notify();
          patternMenu.open = false;
        },
      }),
    ),
  );

  resultCanvas = el('canvas', { class: 'screen res' });
  errlineEl = el('div', { class: 'errline' });
  sourceStatus = el('div', { class: 'status sub' });

  modeSel = el('select', { title: 'Target mode for the preview conversion (0/1 = ASCII-art text); X/Y/Z open the hybrid panel' });
  for (const m of MODES) {
    modeSel.append(el('option', { text: MODE_LABELS[m], value: m }));
  }
  modeSel.append(el('option', { text: 'auto', value: 'auto' }));
  for (const [value, label] of HYBRID_ENTRIES) modeSel.append(el('option', { text: label, value }));
  modeSel.value = String(state.mode);
  modeSel.addEventListener('change', () => {
    const v = modeSel.value;
    if (v === 'auto' || v === 'x1' || v === 'x2' || v === 'y' || v === 'z') {
      // Hybrid kinds keep the numeric base mode for the conversion.
      state.mode = v;
    } else {
      state.convertMode = Number(v) as typeof state.convertMode;
      state.mode = state.convertMode;
    }
    refreshPreview();
    notify();
  });

  monitorSel = el('select', { title: 'Mode-6 hi-bit color/mono gating model' });
  for (const m of ['ntsc', 'rgb']) monitorSel.append(el('option', { text: m.toUpperCase(), value: m }));
  monitorSel.value = state.convertMonitor;
  monitorSel.addEventListener('change', () => {
    state.convertMonitor = monitorSel.value as typeof state.convertMonitor;
    refreshPreview();
    notify();
  });

  algoSel = el('select', { title: 'Quantization strategy for the preview conversion' });
  for (const a of ALGORITHMS) algoSel.append(el('option', { text: a, value: a }));
  algoSel.value = state.convertAlgorithm;
  algoSel.addEventListener('change', () => {
    state.convertAlgorithm = algoSel.value as typeof state.convertAlgorithm;
    refreshPreview();
    notify();
  });
  mousetextBox = el('input', {
    type: 'checkbox',
    title: 'Text modes 0/1: allow Apple //e MouseText glyphs ($40-$5F with ALTCHARSET)',
  });
  mousetextBox.id = 'conv-mousetext';
  mousetextBox.checked = state.convertMousetext;
  mousetextBox.addEventListener('change', () => {
    state.convertMousetext = mousetextBox.checked;
    refreshPreview();
    notify();
  });
  mousetextLabel = el('label', { title: mousetextBox.title }, mousetextBox, ' mousetext');
  freezeRenderBox = el('input', {
    type: 'checkbox',
    title: 'Freeze the final rendered result: source edits, undo/import, sliders, and new conversions leave the preview untouched',
  });
  freezeRenderBox.id = 'freeze-render';
  freezeRenderBox.checked = state.freezeRender;
  freezeRenderBox.addEventListener('change', () => {
    state.freezeRender = freezeRenderBox.checked;
    if (!state.freezeRender) refreshPreview();
    notify();
  });

  const adjReset = el('button', {
    text: 'reset adj',
    title: 'Reset all adjustment sliders to neutral (0)',
    onclick: () => {
      for (const k of ADJ_KEYS) state.convertAdjust[k] = 0;
      syncAdjustWidgets();
      refreshPreview();
      notify();
    },
  });
  adjReset.id = 'adj-reset';
  const ADJ_DEBOUNCE_MS = 100;
  let adjTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleAdjPreview = () => {
    clearTimeout(adjTimer ?? undefined);
    adjTimer = setTimeout(() => {
      adjTimer = null;
      refreshPreview();
    }, ADJ_DEBOUNCE_MS);
  };
  const adjRow = el(
    'div',
    { class: 'selects adj-row', title: 'Pre-conversion source adjustment, applied by convertImage before scoring/diffusion' },
    el('label', {}, 'adjust'),
    ...ADJ_KEYS.flatMap((k) => {
      const slider = el('input', {
        type: 'range',
        min: -1,
        max: 1,
        step: 0.01,
        title: k === 'hue' ? 'hue rotation, fraction of a turn [-1, 1]' : `${k} [-1, 1]`,
      });
      slider.id = `adj-${k}`;
      slider.addEventListener('input', () => {
        const v = Number(slider.value);
        state.convertAdjust[k] = v;
        adjReadouts[k].textContent = v.toFixed(2);
        scheduleAdjPreview();
        notify();
      });
      slider.addEventListener('change', () => {
        if (adjTimer !== null) {
          clearTimeout(adjTimer);
          adjTimer = null;
          refreshPreview();
        }
      });
      adjSliders[k] = slider;
      const readout = el('span', { class: 'adj-val' }, '0.00');
      readout.id = `adj-${k}-val`;
      adjReadouts[k] = readout;
      return [el('label', { title: k }, k === 'brightness' ? 'bright' : k === 'saturation' ? 'sat' : k, slider), readout];
    }),
    adjReset,
  );

  dskBtn = el('button', {
    text: 'export DSK',
    title: 'Download a self-booting .po image (raw 143,360 bytes) for an Apple //e (jace: slot 7, reset; docs/DSK_EXPORT.md). Z modes export the carousel; other modes export the static conversion.',
    onclick: exportCurrentDsk,
  });

  const sourceCard = el(
    'div',
    { class: 'wf-card' },
    el('h2', { text: 'SOURCE (RGB)' }),
    el(
      'div',
      { class: 'toolbar' },
      importBtn,
      patternMenu,
      ...Object.values(toolBtns),
      el('label', {}, 'width ', widthSel),
      undoBtn,
      redoBtn,
      fillBtn,
      clearBtn,
    ),
    colorBox,
    palette,
    sourceWrap,
    sourceStatus,
  );

  playBtn = el('button', {
    text: 'play',
    title: 'Play the timeline frames into this panel',
    onclick: () => {
      setPlaying(!isPlaying());
      syncPlayControls();
    },
  });
  playRow = el('div', { class: 'playrow' }, playBtn);

  // Render side: result canvas + the hybrid overlay stacked on top of it.
  const resultWrap = el('div', { class: 'canvas-wrap' }, resultCanvas, overlayCanvas);

  const resultCard = el(
    'div',
    { class: 'wf-card' },
    el('h2', { text: 'RESULT (mode render)' }),
    el('div', { class: 'selects' }, el('label', {}, 'mode'), modeSel, el('label', {}, 'monitor'), monitorSel, el('label', {}, 'algo'), algoSel, mousetextLabel, el('label', { title: freezeRenderBox.title }, freezeRenderBox, ' Freeze render'), dskBtn),
    adjRow,
    // Hybrid overlays (X bars + Y boxes) live on the RENDER side: this
    // overlay canvas is stacked exactly over resultCanvas.
    resultWrap,
    errlineEl,
    playRow,
  );

  const hybridPanel = buildHybridPanel();
  initOverlays(overlayCanvas);
  // Pointer delegation on the render side: the overlay consumes box
  // drag/create/resize; everything else is inert (the source does the drawing).
  resultWrap.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    onRenderPointerDown(ev);
  });
  resultWrap.addEventListener('pointermove', (ev) => {
    onRenderPointerMove(ev);
  });
  resultWrap.addEventListener('pointerup', (ev) => {
    onRenderPointerUp(ev);
  });
  resultWrap.addEventListener('pointercancel', () => {
    onRenderPointerUp(new PointerEvent('pointerup'));
  });

  initPreview(resultCanvas, errlineEl);
  return el('div', { class: 'workflow-grid' }, sourceCard, resultCard, hybridPanel, imageInput);
}

/** Download a DSK in the format of the ACTIVE mode: the Z carousel when a
 *  temporal mode with 2+ frames is selected, otherwise the static
 *  single-frame conversion. Gated in syncWorkflow. */
async function exportCurrentDsk(): Promise<void> {
  const z = state.mode === 'z' && state.timelineFrames.length >= 2;
  // Z exports the carousel's keyframe images; static exports the preview's.
  const frames: MemoryImage[] | null = z
    ? state.timelineFrames.every((f) => f.image)
      ? (state.timelineFrames.map((f) => f.image) as MemoryImage[])
      : null
    : preview.image
      ? [preview.image]
      : null;
  if (!frames) return;
  try {
    const program = await loadDskProgram();
    const dsk = buildDsk({ mode: state.convertMode, frames, interleave: z && state.optZInterleave }, program);
    downloadBlob(new Blob([dsk], { type: 'application/octet-stream' }), z ? 'tfxt.po' : 'tfxt-static.po');
  } catch (e) {
    showPreviewError(e instanceof Error ? e.message : String(e));
  }
}

/** Play/stop row: visible only for temporal modes. Playback auto-starts on
 *  the false->true relevance transition only, so an explicit stop sticks. */
let prevRelevant = false;
function syncPlayControls(): void {
  const relevant = playbackRelevant();
  playRow.style.display = relevant ? '' : 'none';
  if (!relevant) {
    setPlaying(false);
  } else if (relevant && !prevRelevant) {
    setPlaying(true);
  }
  prevRelevant = relevant;
  playBtn.textContent = isPlaying() ? 'stop' : 'play';
}

/** Sync toolbar widgets to state (called from the redraw loop). */
export function syncWorkflow(): void {
  blit(sourceCanvas, { width: 560, height: 384, data: state.rgb.data });
  redrawOverlays();
  for (const [t, btn] of Object.entries(toolBtns)) btn.className = state.rgbTool === t ? 'active' : '';
  widthSel.value = String(state.rgbWidth);
  syncColorWidgets();
  syncAdjustWidgets();
  undoBtn.disabled = !rgbUndoAvailable();
  redoBtn.disabled = !rgbRedoAvailable();
  if (modeSel !== document.activeElement) modeSel.value = String(state.mode);
  syncHybridPanel();
  syncPlayControls();
  if (monitorSel !== document.activeElement) monitorSel.value = state.convertMonitor;
  const textTarget = isTextMode(state.convertMode);
  for (const opt of Array.from(algoSel.options)) {
    opt.disabled = false;
    opt.title = opt.value === 'nearest'
      ? 'Nearest/glyph-matched quantization'
      : 'Dithering algorithm; ignored for text sub-screens and applied to graphics sub-screens';
  }
  if (algoSel !== document.activeElement) algoSel.value = state.convertAlgorithm;
  if (mousetextBox !== document.activeElement) mousetextBox.checked = state.convertMousetext;
  if (freezeRenderBox !== document.activeElement) freezeRenderBox.checked = state.freezeRender;
  const zMode = state.mode === 'z' && state.timelineFrames.length >= 2;
  dskBtn.disabled = state.convertMode === 7 || (zMode ? false : !preview.image);
  mousetextBox.disabled = !textTarget;
  mousetextLabel.style.opacity = textTarget ? '' : '0.45';
}