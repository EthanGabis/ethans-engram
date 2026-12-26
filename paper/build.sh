#!/usr/bin/env bash
# Renders engram.md to engram.pdf. Needs pandoc and Chrome or Chromium (set CHROME to its path).
set -euo pipefail
cd "$(dirname "$0")"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pandoc engram.md --standalone --embed-resources --mathml --css style.css -o "$TMP/engram.html"
"$CHROME" --headless --disable-gpu --no-first-run --user-data-dir="$TMP/profile" \
  --no-pdf-header-footer --print-to-pdf="$PWD/engram.pdf" "file://$TMP/engram.html"
