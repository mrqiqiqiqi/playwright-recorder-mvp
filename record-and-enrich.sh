#!/bin/bash
# record-and-enrich.sh - thin launcher (macOS/Linux). All orchestration lives in enrich-gui.js.
#
# Usage: ./record-and-enrich.sh [record|enrich|upload|check] [spec.js] [--check|--upload] [--yes]
#        No arguments = record: start recording, then DOM enrich + upload --check.
# Keep shell scripts LF-only (CRLF breaks bash) and free of orchestration logic, mirroring the .bat.
set -u
cd "$(dirname "$0")"

# Node: prefer the bundled mac runtime, fall back to PATH
NODE_BIN="node"
if [ "$(uname)" = "Darwin" ]; then
  ARCH=$(uname -m); [ "$ARCH" = "arm64" ] || ARCH=x64
  BUNDLED="mac/runtime/node-darwin-${ARCH}/bin/node"
  [ -x "$BUNDLED" ] && NODE_BIN="$BUNDLED"
fi

if [ $# -eq 0 ]; then
  set -- record
fi
exec "$NODE_BIN" enrich-gui.js "$@"
