#!/bin/bash
# Installs the macOS app this checkout just built over the installed copy.
#   bun run desktop:build:macos            (or: ... && bunx tauri build --bundles app)
#   scripts/install-macos-build.sh [--app <path>]
# For a GitHub Release use scripts/install-macos.sh; that script downloads, this one installs a build.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
source_app="$root/src-tauri/target/release/bundle/macos/AliasMode.app"

fail() {
  echo "AliasMode install failed: $1" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) [[ $# -ge 2 ]] || fail "--app needs a value"; source_app="$2"; shift 2 ;;
    *) fail "unknown option $1" ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || fail "this installer needs a Mac"
[[ -d "$source_app" ]] || fail "no built app at $source_app; run: bun run desktop:build:macos"
codesign --verify --deep --strict "$source_app" || fail "the built app is not signed correctly"

applications="/Applications"
[[ -w "$applications" ]] || applications="$HOME/Applications"
app="$applications/AliasMode.app"

# Replacing the bundle under a running app leaves the old process holding the dashboard port.
if pgrep -x aliasmode >/dev/null; then
  osascript -e 'quit app "AliasMode"' >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5; do
    pgrep -x aliasmode >/dev/null || break
    sleep 1
  done
  pgrep -x aliasmode >/dev/null && fail "AliasMode is open. Quit AliasMode, then run this command again"
fi
for pid in $(lsof -nP -iTCP:50400 -sTCP:LISTEN -t 2>/dev/null || true); do
  # Only the desktop sidecar, never an unrelated program that happens to hold the port.
  [[ "$(ps -o comm= -p "$pid" 2>/dev/null)" == *aliasmode-sidecar ]] && kill "$pid" 2>/dev/null || true
done

mkdir -p "$applications"
rm -rf "$app"
ditto "$source_app" "$app"
xattr -dr com.apple.quarantine "$app" 2>/dev/null || true
codesign --verify --deep --strict "$app" || fail "the installed app is damaged"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null || true)"
echo "AliasMode $version is installed in $applications. Open it from there."
open "$app"
