#!/usr/bin/env bash
# Copy the shared Syntax & Syllogism app UI (ui.css, ui-fonts.css, fonts/) from
# docs-theme into ui/, which the binary embeds and serves at /ui/.
#
#   scripts/sync-ui.sh                 copy from the source
#   scripts/sync-ui.sh --check         exit 1 if ui/ differs from the source
#   scripts/sync-ui.sh --npm [--check] use the pinned published package as the source
#
# The source is ../docs-theme/src/ui, or $SS_UI_SOURCE: a docs-theme checkout's
# src/ui or an installed package's src/ui directory. With --npm it is the
# @syntax-syllogism/docs-theme release that docs-site/package-lock.json locks,
# downloaded from the public npm registry.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
src=${SS_UI_SOURCE:-$root/../docs-theme/src/ui}
dest=$root/ui
check=0

for arg in "$@"; do
  case $arg in
    --check) check=1 ;;
    --npm)
      lock=$root/docs-site/package-lock.json
      version=$(node -p 'require(process.argv[1]).packages["node_modules/@syntax-syllogism/docs-theme"]?.version ?? ""' "$lock") || version=
      if [[ -z $version ]]; then
        echo "sync-ui: no @syntax-syllogism/docs-theme version in $lock" >&2
        exit 2
      fi
      tmp=$(mktemp -d)
      trap 'rm -rf "$tmp"' EXIT
      (cd "$tmp" && npm pack --silent --registry=https://registry.npmjs.org \
        "@syntax-syllogism/docs-theme@$version" >/dev/null)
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
