/**
 * File I/O:
 *  - Save/load the 64 KiB main + aux memory image and soft-switch state as
 *    JSON ("tfxt-memory-v1"; binary bytes as hex strings).
 *  - Export the current frame as PNG.
 */

import { AppleIIMemory } from '../core/index.ts';
import type { Framebuffer, SoftSwitchState } from '../core/index.ts';
import { BUFFER_WIDTH, BUFFER_HEIGHT } from './render.ts';
import { scaleToSurface } from './rgb.ts';
import { state, notify, pushRgbUndo } from './state.ts';

interface MemoryFile {
  format: 'tfxt-memory-v1';
  main: string;
  aux: string;
  switches: SoftSwitchState;
}

function toHex(bytes: Uint8Array): string {
  const out: string[] = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = (bytes[i] as number).toString(16).padStart(2, '0');
  return out.join('');
}

function fromHex(hex: string, expect: number): Uint8Array {
  const bytes = new Uint8Array(expect);
  for (let i = 0; i < expect; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function saveMemory(mem: AppleIIMemory): void {
  const file: MemoryFile = {
    format: 'tfxt-memory-v1',
    main: toHex(mem.main),
    aux: toHex(mem.aux),
    switches: { ...mem.switches },
  };
  downloadBlob(new Blob([JSON.stringify(file)], { type: 'application/json' }), 'tfxt-memory.json');
}

export async function loadMemoryFile(file: File): Promise<AppleIIMemory> {
  const parsed = JSON.parse(await file.text()) as Partial<MemoryFile>;
  if (parsed.format !== 'tfxt-memory-v1') throw new Error('Not a tfxt-memory-v1 file');
  if (typeof parsed.main !== 'string' || parsed.main.length !== 0x20000) {
    throw new Error('Memory image missing or wrong length');
  }
  const aux =
    typeof parsed.aux === 'string' && parsed.aux.length === 0x20000
      ? fromHex(parsed.aux, 0x10000)
      : undefined;
  return new AppleIIMemory(fromHex(parsed.main, 0x10000), aux, parsed.switches);
}

export function exportPng(fb: Framebuffer, name = 'tfxt-frame.png'): void {
  const canvas = document.createElement('canvas');
  canvas.width = BUFFER_WIDTH;
  canvas.height = BUFFER_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(fb.data), BUFFER_WIDTH, BUFFER_HEIGHT), 0, 0);
  canvas.toBlob((blob) => {
    if (blob) downloadBlob(blob, name);
  }, 'image/png');
}

/** The 6502 boot program embedded at DSK block 0 (public/dsk-display.bin,
 *  synced from tools/dsk/display.bin via tools/dsk/sync-public.sh). */
export async function loadDskProgram(): Promise<Uint8Array> {
  const res = await fetch('dsk-display.bin');
  if (!res.ok) {
    throw new Error(`Could not load the DSK boot program (dsk-display.bin, HTTP ${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** Decode an image file and replace the RGB surface (area-average down,
 *  nearest up; see rgb.ts scaleToSurface). One rgb-undo point. */
export async function importImageFile(file: File): Promise<void> {
  try {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bmp, 0, 0);
    const src = ctx.getImageData(0, 0, c.width, c.height);
    const scaled = scaleToSurface(new Uint8Array(src.data.buffer, src.data.byteOffset, src.data.byteLength), c.width, c.height, state.rgb.width, state.rgb.height);
    pushRgbUndo();
    state.rgb.data.set(scaled);
    notify();
  } catch (e) {
    console.error('image import failed', e);
  }
}