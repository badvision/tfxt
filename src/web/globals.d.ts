/**
 * Pulls lib.dom into any TypeScript program that includes the src/web
 * directory (including the root tsconfig.json, which globs all of src and
 * has no "lib" set). Without this, root tsc --noEmit would fail on browser
 * globals used by the editor.
 */
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />