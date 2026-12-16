#!/bin/bash
# Copy the assembled boot program into vite's public dir so browser Export
# DSK can embed it (fetch('dsk-display.bin')). Run after rebuilding
# tools/dsk/display.asm (see tools/dsk/build-display.sh).
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p public
cp tools/dsk/display.bin public/dsk-display.bin
echo "synced tools/dsk/display.bin -> public/dsk-display.bin ($(wc -c < public/dsk-display.bin | tr -d ' ') bytes)"