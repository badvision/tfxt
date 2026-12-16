/**
 * tfxt web editor bootstrap: the workflow view (RGB source canvas + result
 * panel with hybrid right panel) is the whole app; the rAF-coalesced redraw
 * loop drives it, and Ctrl/Cmd+Z / Ctrl+Y undo-redo the RGB layer.
 */

import { state, notify, onChange, rgbUndo, rgbRedo } from './state.ts';
import { saveMemory, loadMemoryFile, exportPng } from './fileio.ts';
import { buildWorkflow, syncWorkflow } from './workflow.ts';
import { preview, sourceEdited } from './preview.ts';
import { el, row } from './dom.ts';

const fileInput = el('input', { type: 'file', accept: '.json,application/json' });
fileInput.style.display = 'none';
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    state.mem = await loadMemoryFile(file);
    state.patchBaseline = null;
    notify();
  } catch (e) {
    window.alert(`Load failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  fileInput.value = '';
});

window.addEventListener('keydown', (ev) => {
  const t = ev.target as HTMLElement;
  if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
    ev.preventDefault();
    if (ev.shiftKey) rgbRedo();
    else rgbUndo();
    // The RGB surface changed: re-run the debounced live conversion.
    sourceEdited();
    notify();
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') {
    ev.preventDefault();
    rgbRedo();
    sourceEdited();
    notify();
  }
});

function buildHeader(): HTMLElement {
  return el(
    'header',
    { class: 'topbar' },
    el('h1', { text: 'tfxt' }),
    row(
      el('button', { text: 'save memory', title: 'Download 64KiB main+aux image + switches as JSON', onclick: () => saveMemory(state.mem) }),
      el('button', { text: 'load memory', onclick: () => fileInput.click() }),
      el('button', { text: 'export PNG', title: 'Current result as 560x384 PNG', onclick: () => {
        if (preview.fb) exportPng(preview.fb);
      } }),
    ),
    fileInput,
  );
}

function build(): void {
  const app = document.getElementById('app');
  if (!app) return;
  app.append(buildHeader(), buildWorkflow());
}

function redraw(): void {
  syncWorkflow();
}

build();
onChange(redraw);
redraw();

// Debug/inspection hook (read-only convenience for smoke tests and tinkering).
(globalThis as Record<string, unknown>).tfxt = { state, notify, preview };