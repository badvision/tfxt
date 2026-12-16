#!/bin/sh
# Build tools/dsk/display.bin (headerless binary) from display.asm via ACME.
# ACME is what the jace examples use (jace docs/jace/assembly-quickstart.md);
# install with: brew install acme
set -e
cd "$(dirname "$0")"
if ! command -v acme >/dev/null 2>&1; then
    echo "acme not found - install with: brew install acme" >&2
    exit 1
fi
acme -f plain -o display.bin display.asm
size=$(wc -c < display.bin | tr -d ' ')
if [ "$size" -gt 1024 ]; then
    echo "display.bin is $size bytes - exceeds the 1024-byte sapling cap (two blocks; DSK_EXPORT.md §6.4)" >&2
    exit 1
fi
echo "display.bin: $size bytes"