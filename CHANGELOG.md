# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.7.2] - 2026-12-29

### Changed

- Cleaned up technical debt in the web, history, and store code

### Fixed

- Code in previews is now shown literally
- Corrected the documented CI platform support for the 0.4.4 release

## [0.7.1] - 2026-12-24

### Changed

- Internal maintenance and tooling updates

## [0.7.0] - 2026-12-24

### Added

- The web board has a search bar above the Board and Table views. It matches text the way the terminal board's search does, shows selected filters as removable pills, and suggests values, including `project:`, `epic:` and `tag:` qualifiers
- Each column shows 20 cards at a time, and filter chip rows collapse to their top values with "+N more"
- `/api/board` reports each task's `section`, the column it is shown in

### Changed

- The web board no longer waits for Git: commit dates are read in the background, so a new commit can take one more refresh to appear
- Web pages are served with a Content-Security-Policy and `X-Frame-Options: DENY`, so they can't be framed or run injected scripts
- The shared stylesheet and fonts are updated to docs-theme 0.9.0
- Board responses from the web board are compressed and revalidated, so repeat loads transfer less data

### Fixed

- The web board and the terminal board now place every task in the same column
- A popup in the terminal board is drawn and resized according to the control that is receiving keys
- A failed or slow Git history read is no longer retried on every board refresh
- The web board's Copy path action works when the site is served over plain HTTP

### Security

- Patched vulnerable transitive dependencies

## [0.6.0] - 2026-12-22

### Changed

- The web board uses the shared Syntax & Syllogism look: the same colors, buttons, tables, and dialogs as other Syntax & Syllogism apps
- The web board's fonts are bundled in the binary, so the page loads no remote assets
- Changing a board filter is faster because the whole board no longer re-renders on each selection

## [0.5.1] - 2026-12-15

### Changed

- Internal maintenance and tooling updates

## [0.5.0] - 2026-12-09

### Added

- The web table has sortable columns, a Latest commit column, and a multi-select status filter. The browser remembers the table sort and status selection.

### Fixed

- The web table's default order follows the configured status columns and task order.

## [0.4.4] - 2026-12-04

### Added

- MIT license
- Web request tests and dependency-free JavaScript tests
- CI runs Go checks on Linux and Windows, with race detection on Linux
- Release builds run vet and tests using the toolchain specified in `go.mod`

### Changed

- The web server binds to `127.0.0.1` by default; use `-host` with a specific address or hostname for network access
- The server validates Host and Origin and caps JSON write requests at 1 MiB
- The web board uses the shared drop ordering and reports archived dependencies
- Web saves use file hashes and write only edited fields; clean cards close without writes, and stale drafts stay open for recovery
- Task metadata updates preserve key order, comments, and scalar styles
- File replacements use a synced temporary file and retain permission bits
- Tasks with Git conflicts are read-only, and symlinked task files are skipped
- MK no longer creates the write-only `.kanban/board.json` cache

## [0.4.3] - 2026-11-30

### Changed

- Release downloads are now listed in the release notes and README

## [0.4.2] - 2026-11-29

### Added

- The docs site now publishes `llms.txt`, an index of every page for coding agents, through docs theme 0.5.0

## [0.4.1] - 2026-11-17

### Added

- TUI `A` archives cards into configurable `archive_dir` (default `archive`), with guarded undo. Archived dependencies remain known and display as archived
- TUI `c` collapses board columns into persisted name/count strips. Navigation skips strips; quick moves and grab can still drop into them
- TUI cards show the first Markdown H1 below the filename in both densities; the table adds a TITLE column. Search fuzzy-matches and highlights headings, ranking table results by the better filename or heading score. Task JSON exposes the optional `heading` field
- TUI chip find (`/` or `ctrl+f` in filters), first/last chip navigation, page navigation, and mouse-wheel scrolling over each filter group
- Command palette in the TUI (`:`): fuzzy-search current-mode and global actions from the shared help keymap, then press Enter to run one
- Task dependencies: an optional `depends_on` frontmatter list renders clickable dependency badges, with warnings for missing targets and dependency cycles
- Terminal board via `mk tui` with filters, Markdown previews, and card actions: grab-and-move, quick column/neighbour moves, tag editing, `$EDITOR` handoff, copy path (OSC 52 over SSH), hash-guarded undo of TUI moves and tag edits, board/table views, live fuzzy search combined with chips, mouse selection and scrolling (`-no-mouse`), and generated mode-specific help
- Find within a `mk tui` preview (`ctrl+f` or `/`): live case-insensitive literal matches in the displayed body, all occurrences highlighted, Enter/Shift+Enter navigation with wraparound, and current/total or no-match feedback

### Changed

- TUI filter groups now scroll by wrapped lines, show hidden-chip counts, remember focus per group, and give the focused group more space. Selected chips are pinned first while keyboard focus stays on the toggled value
- TUI keys: `p` replaces `ctrl+f` for filter-panel collapse; `ctrl+f` opens board/table search or preview find. Preview `u` now undoes actions; plain `d`, `u`, and `f` no longer scroll previews or overlays. Use `ctrl+d/u` for half pages and Space/PageDown or b/PageUp for full pages
- The TUI hint line prioritises actions per mode and expands with terminal width
- Shared store extracted into `internal/board`; README and GoReleaser build the whole package (`.`)
- Renamed the pristine QA fixture folder to `test-work-items/`

### Fixed

- Corrected the J/K reorder label in the TUI help

## [0.4.0] - 2026-10-10

### Added

- Read-only terminal board with filters and Markdown previews
- Card actions in the terminal UI
- Guarded undo for card actions in the terminal UI
- Fuzzy search in the terminal UI
- Mouse controls in the terminal UI
- Generated help in the terminal UI
- Task dependencies are now rendered
- Restructured documentation with a new Starlight docs site

### Fixed

- Stale documentation corrected

## [0.3.4] - 2026-08-17

### Removed

- `scripts/reset-smoke-fixtures.sh`, `scripts/reset-smoke-fixtures.ps1`, and
  `scripts/test-reset-smoke-fixtures.ps1`.

## [0.3.3] - 2026-08-17

### Removed

- `test-docs/` smoke-test fixture copies.

## [0.3.2] - 2026-08-17

### Changed

- Sample task fixtures moved from `docs/` to `sample-docs/`.

## [0.3.1] - 2026-08-17

### Changed

- Internal maintenance and tooling updates

## [0.3.0] - 2026-08-17

### Added

- Copy path to file button in the card modal.

### Fixed

- Dragging a card into the CONFLICT column no longer writes `status: CONFLICT` into its
  frontmatter.

## [0.2.0] - 2026-07-21

### Added

- Dynamic board columns, defined by a committed `docs/.kanban.yml` (auto-bootstrapped on
  first run from whatever statuses are already in your task files).
- Manual card ordering within and across columns via drag-and-drop, persisted as an
  `order:` float in frontmatter.
- Collapsible filter bar with an active-filter count and clear-all control.
- Project frontmatter field with filtering.

### Changed

- Any task whose `status` is not one of your configured columns (including tasks with no
  `status` at all, or frontmatter that fails to parse) now renders in a diagnostic `OTHER`
  column instead of disappearing. If you upgrade with statuses outside the old
  `TODO / IN PROGRESS / DONE` set, add them to `docs/.kanban.yml` to give them a real
  column. See [USER_GUIDE.md](USER_GUIDE.md) for day-to-day usage of all of the above.
- Expanded README with platform-specific setup instructions and project sample

## [0.1.0] - 2026-05-23

### Added

- Version flag and build metadata
- Epic filtering
- Connection loss feedback
- ESC key support
- Strict path validation
- Header and list styling
- Additional markdown format support
