import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

// tfxt web editor. Root index.html -> src/web/main.ts.
// The engine (src/core) is imported via relative paths from src/web; no
// alias needed. JSON data imports inside src/core are handled by vite.
// src/core/convert.ts reads process.env.CONV_DEBUG for node-side debug
// logging; browsers have no `process` global, so stub the reference out in
// the browser bundle (debug stays off in the browser). A transform plugin is
// used instead of `define` because vite 8 no longer applies `define` to dev
// source transforms.
const stubProcessEnv: Plugin = {
  name: 'stub-process-env',
  transform(code, id) {
    if (!id.includes('convert.ts')) return null;
    if (!code.includes('process.env.CONV_DEBUG')) return null;
    return code.replaceAll('process.env.CONV_DEBUG', 'false');
  },
};

export default defineConfig({
  plugins: [stubProcessEnv],
  // Relative base so the built site works at both / and /tfxt/ (GitHub Pages).
  base: './',
  build: {
    target: 'es2022',
    outDir: 'dist',
  },
  server: {
    port: 5173,
  },
});