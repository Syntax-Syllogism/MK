#!/usr/bin/env bash
# Copy the shared Syntax & Syllogism app UI (ui.css, fonts.css, fonts/) from
# docs-theme into ui/, which the binary embeds and serves at /ui/.
#
#   scripts/sync-ui.sh                 copy from the source
#   scripts/sync-ui.sh --check         exit 1 if ui/ differs from the source
#   scripts/sync-ui.sh --npm [--check] use the pinned published package as the source
#
# The source is ../docs-theme/src/ui, or $SS_UI_SOURCE: a docs-theme checkout's
# src/ui or an installed package's src/ui directory. With --npm it is
# @syntax-syllogism/docs-theme@$DOCS_THEME_VERSION from the public npm registry.
set -euo pipefail

# Bump this when ui/ is synced from a newer docs-theme release.
DOCS_THEME_VERSION=0.8.0

root=$(cd "$(dirname "$0")/.." && pwd)
src=${SS_UI_SOURCE:-$root/../docs-theme/src/ui}
dest=$root/ui
check=0

for arg in "$@"; do
  case $arg in
    --check) check=1 ;;
    --npm)
      tmp=$(mktemp -d)
      trap 'rm -rf "$tmp"' EXIT
      (cd "$tmp" && npm pack --silent --registry=https://registry.npmjs.org \
        "@syntax-syllogism/docs-theme@$DOCS_THEME_VERSION" >/dev/null)
      tar -xzf "$tmp"/*.tgz -C "$tmp"
      src=$tmp/package/src/ui
      ;;
    *) echo "sync-ui: unknown argument $arg" >&2; exit 2 ;;
  esac
done

if [[ ! -f $src/ui.css ]]; then
  echo "sync-ui: no ui.css in $src (set SS_UI_SOURCE or use --npm)" >&2
  exit 2
fi

if (( check )); then
  if diff -r "$src" "$dest" >/dev/null; then
    echo "sync-ui: ui/ matches $src"
    exit 0
  fi
  echo "sync-ui: ui/ differs from $src; run scripts/sync-ui.sh" >&2
  diff -rq "$src" "$dest" >&2 || true
  exit 1
fi

rm -rf "$dest"
cp -R "$src" "$dest"
echo "sync-ui: copied $src to ui/"
