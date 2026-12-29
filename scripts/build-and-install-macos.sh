#!/bin/bash
# Builds the macOS .app from this checkout and replaces the installed copy.
#   scripts/build-and-install-macos.sh [--skip-deps] [--no-install]
# For a release download use scripts/install-macos.sh; for installing an app
# that was already built use scripts/install-macos-build.sh.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
skip_deps=0
no_install=0

fail() {
  echo "AliasMode build failed: $1" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: scripts/build-and-install-macos.sh [--skip-deps] [--no-install]

  --skip-deps   Skip `bun install --frozen-lockfile` and use existing node_modules.
  --no-install  Build the .app only; do not replace the copy in /Applications.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-deps) skip_deps=1; shift ;;
    --no-install) no_install=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option $1" ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || fail "this builder needs a Mac"
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
command -v bun >/dev/null 2>&1 || fail "bun is not installed"
command -v cargo >/dev/null 2>&1 || fail "Rust/cargo is not installed"

cd "$root"

if [[ "$skip_deps" == 0 ]]; then
  bun install --frozen-lockfile
fi
bun run desktop:prepare:macos
bun x tauri build --bundles app

built_app="$root/src-tauri/target/release/bundle/macos/AliasMode.app"
[[ -d "$built_app" ]] || fail "build did not produce $built_app"
codesign --verify --deep --strict "$built_app" || fail "the built app is not signed correctly"

if [[ "$no_install" == 1 ]]; then
  echo "Built $built_app"
  exit 0
fi

exec bash "$root/scripts/install-macos-build.sh" --app "$built_app"
