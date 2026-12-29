---
title: Development
description: Build and run MK from source, run the Go checks, smoke-test against a scratch copy of the fixtures, and find your way around the repository.
---

# Development

This page is for people who change MK. For installing and using it, see
[Getting started](getting-started.md).

## Build and run

Run the whole package from the repository root:

```bash
go run . -dir /tmp/mk-smoke
go run . tui -dir /tmp/mk-smoke
go build -o mk .
```

`go run .` takes the same flags as the binary. See the [command line reference](cli.md).

Without `-dir`, MK uses `docs/`. This repository stores its own documentation
in `docs/`, so use a scratch task folder while you develop. Otherwise MK will
show these pages as cards.

There is no frontend build step. [`main.go`](https://github.com/Syntax-Syllogism/MK/blob/master/main.go)
embeds the page, its stylesheet and its scripts at compile time. Restart `go run .`
after you edit any of them. Only task files
and `.kanban.yml` are watched live.

The shared Syntax & Syllogism stylesheet and fonts in `ui/` are copied from the
[docs-theme](https://github.com/Syntax-Syllogism/docs-theme) package; don't edit them
here. Run `scripts/sync-ui.sh` to copy them from a docs-theme checkout next to
this repo (or set `SS_UI_SOURCE`), or `scripts/sync-ui.sh --npm` to copy them from
the release locked in `docs-site/package-lock.json`. CI runs
`scripts/sync-ui.sh --npm --check` and fails if `ui/` has drifted, so run the
`--npm` form when you upgrade docs-theme in the docs site.

`main.go` declares the `version`, `commit`, and `date` variables that GoReleaser
sets with `-ldflags`. The [GoReleaser config](https://github.com/Syntax-Syllogism/MK/blob/master/.goreleaser.yaml)
builds the package from `.`, which includes `serve.go` and `tui.go`.

## Page security

The web board is served with a `Content-Security-Policy` and
`X-Frame-Options: DENY`. The policy is `contentSecurityPolicy` in
[`serve.go`](https://github.com/Syntax-Syllogism/MK/blob/master/serve.go). It
allows scripts only from the server and the one inline theme script at the top
of `index.html`, which the policy identifies by its SHA-256 hash. Styles come
only from the server. So:

- Don't add inline event handlers (`onclick`, `oninput`, and so on) or inline
  scripts to `index.html`. The browser blocks them. Attach listeners in
  `board.js` instead.
- Don't add a `<style>` block or a `style=` attribute, in `index.html` or in
  markup a script writes. Put the rule in `board.css`. Setting `element.style`
  from a script is allowed.
- If you change the theme script, update the `sha256-` value in the policy too.
  `TestIndexSecurityHeaders` in `main_test.go` fails until the two match.

## Page scripts

The web board has no build step, framework or bundler. `index.html` loads plain
scripts, which share one global scope:

| File | Holds |
| --- | --- |
| `search.js` | Text search, filter facets and suggestions |
| `markdown.js` | HTML escaping and the card preview's Markdown renderer |
| `table.js` | Table sorting and relative dates |
| `board.js` | Page state, rendering and event listeners; loaded last |

The first three touch neither the DOM nor the page state, and end with a guarded
`module.exports` so `board.test.cjs` can import them. Its page tests run every
script in the order `index.html` loads them. A new file goes in `index.html`, the
`go:embed` line in `main.go` and `pageAssets` in `serve.go`.

## Automated checks

```bash
go test ./...
go vet ./...
```

CI and the aloop gate skip the Go tests listed in `.ss-bot/quarantine.json`,
which the quarantine bot uses for tests it has found to be flaky. To apply the
same skip locally, run `bash scripts/go-test.sh`. It passes the listed names to
`go test -skip`, and a missing or empty file skips nothing. CI also runs the
quarantined tests in a separate step that cannot fail the build. Plain
`go test ./...` runs every test, quarantined or not. The quarantine file is
maintained by `ss-maint bot`; edit it by hand only to release a test you fixed.

CI also runs `go mod tidy` and fails if it changes `go.mod` or `go.sum`. The
release workflow runs `bash scripts/go-test.sh`, so it skips the same tests. It
also runs the web tests and the shared UI drift check, as CI does.

The test files cover these areas:

- `internal/board/*_test.go`: parsing, config, writes, batches, guarded restores,
  snapshots, watching, ordering, filters, and dependencies.
- `internal/gitlog/*_test.go`: commit dates from Git history, the cache keyed by
  `HEAD`, incremental reads after new commits and full reads after a merge or a
  history rewrite, reads that don't wait for Git, remembered failures, and folders
  outside a repository.
- `main_test.go`: the HTTP handlers and SSE, including error mapping, the
  CONFLICT and OTHER write guards, `lastCommit` on `/api/board`, and the page's
  security headers.
- `tui_test.go`: TUI flag errors, and that `-version` does not open a store.
- `internal/tui/*_test.go`: layout, navigation, reloads, dependencies,
  preferences, terminal sizes, card actions, undo, the keymap help and command
  palette, the scrollable filter panel and chip find, and a check that keys
  which don't write never modify task files.
- `scripts/quarantine_test.go`: the quarantine command's output for a missing,
  empty, or mixed-adapter quarantine file, regex escaping, and a malformed file.

Run the search and mouse checks alone with:

```bash
go test -count=1 ./internal/tui -run 'Test(Search|Mouse|NoMouse|HelpBinding)'
```

Run the store filter checks alone with:

```bash
go test -count=1 ./internal/board -run TestFilter
```

Run the TUI filter-panel checks alone with:

```bash
go test -count=1 ./internal/tui -run TestFilter
```

Board and table snapshots live in `internal/tui/testdata/`. After an intentional
rendering change, regenerate them and review the diff:

```bash
UPDATE_GOLDEN=1 go test ./internal/tui -run TestSampleScreens
```

Run `go test -race ./...` when you change the store or the TUI's
concurrency.

The JavaScript tests exercise Markdown, search and filters, column paging, table
sorting, the table status filter, saved table preferences, modal saves and
reloads, button listeners, and card click and drag events. They use Node's
built-in test runner with [linkedom](https://github.com/WebReflection/linkedom) as the DOM. Both the Go and
JavaScript tests read `testdata/sections.json`, so the column rules can't drift
apart.

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci
node --test board.test.cjs
```

CI runs them on Linux. linkedom has no layout or native drag, so check those
with the smoke test below.

The docs site has its own checks, `cd docs-site && npm test`. Pull request CI
builds the site and runs only the sidebar test, so run `npm test` before you
commit changes to `docs/` or `docs-site/`. See [Documentation site](docs-site.md).

## Manual smoke testing

[`test-work-items/`](https://github.com/Syntax-Syllogism/MK/blob/master/test-work-items)
is the committed sample board and QA fixture set. Don't run MK against it
directly. Dragging, tagging, TUI card actions, undo, and saving all rewrite
files. Copy it to a new scratch folder first:

```bash
cp -r test-work-items /tmp/mk-smoke
go run . -dir /tmp/mk-smoke
```

Pick a path that does not exist yet. If the folder already exists, the copy nests
the fixtures inside it instead of replacing them. To start over, delete the
scratch copy and copy the fixtures again.

Follow the [smoke-test plan](https://github.com/Syntax-Syllogism/MK/blob/master/test-work-items/document_smoke_test_plan.md)
on the scratch board. The plan is also a card there, in the `QA` epic.

For the terminal board, follow the checklist in
[Implementation and smoke testing](terminal-ui.md#implementation-and-smoke-testing).

Change `test-work-items/` only to add or change a QA scenario on purpose.

## Repository layout

- `main.go`: the CLI entry point, the embedded frontend, and the build version
  variables.
- `serve.go`: the web flags, the HTTP handlers, and the SSE clients. Each server
  owns its store and its clients.
- `tui.go` and `internal/tui/`: the terminal flags and the terminal board.
- `internal/board/`: the shared task store, file writes, config, watching, and
  view helpers. See [Board store](board-store.md).
- `internal/gitlog/`: Git commit dates for the web table's Latest commit column.
  It stays outside `internal/board`, so the store never runs Git. See
  [Board store](board-store.md#git-commit-dates).
- `index.html`, `board.css` and the [page scripts](#page-scripts) hold the web
  board, and `board.test.cjs` tests the scripts.
- `ui/`: the shared stylesheet and fonts, served at `/ui/`. `scripts/sync-ui.sh`
  updates them.
- `docs/`: this documentation. It is also the site source for
  [the docs site](docs-site.md).
- `docs-site/`: the Astro project that builds the docs site. It only renders
  `docs/`.
- `test-work-items/`: the QA fixtures. Copy them before you run MK.
- `.github/workflows/`: `ci.yml` for the Go and web checks, `release.yml` for
  releases, `docs-check.yml` for the docs site build on pull requests, and
  `docs.yml` for publishing the docs site.
