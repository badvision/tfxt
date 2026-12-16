// Types for reconstruct.mjs (plain-JS capture reconstructor shared with the
// vitest refshots pin). Keeps tsc --noEmit happy without `any` at the boundary.

export interface CaptureEntry {
  mode: number;
  id: string;
  file: string;
  blobs?: Array<{ file: string; loadAddress: string; bank: string }>;
  memoryWrites?: Array<{ blobFile: string; loadAddress: string; bank: string; sizeBytes: number }>;
  [key: string]: unknown;
}

export interface Reconstruction {
  id: string;
  main: Uint8Array;
  aux: Uint8Array;
  switches: Record<string, boolean>;
  checks: unknown[];
  warnings: string[];
  loads: unknown[];
}

export declare function reconstructCapture(capture: CaptureEntry): Reconstruction;
export declare const MEM_SIZE: number;
export declare const JACE_RESET_SWITCHES: Readonly<Record<string, boolean>>;
export declare function routeWriteBank(addr: number, sw: Record<string, boolean>): 'main' | 'aux';