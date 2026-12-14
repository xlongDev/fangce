#!/usr/bin/env bash
# create-dmg sets the Finder background with AppleScript against the volume
# name (`disk "方册"`). If a stale 方册 DMG is still mounted, it writes the
# .DS_Store background alias to that old window instead of the fresh one —
# the new DMG then opens with `backgroundType=none` and no arrow.
# Detach leftovers first so the background lands on the volume being built.
set -euo pipefail

for volume in /Volumes/方册 /Volumes/方册\ *; do
  if [ -d "$volume" ]; then
    hdiutil detach "$volume" >/dev/null 2>&1 || true
  fi
done

exec tauri build --bundles dmg
