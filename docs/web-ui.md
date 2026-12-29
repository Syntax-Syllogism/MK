---
title: Web board
description: Use the browser board to move and reorder cards, edit tasks, search and filter, sort the table view, and read special cards.
---

# Web board

The web board is the browser front end, started with `mk`. It shows the task
files in your task folder as cards in columns. Every change you make on the
board is written to a task file, and every change to a file appears on the board
without a refresh.

For the terminal front end, see the [terminal board guide](terminal-ui.md).

## Columns

Each column matches one line in `.kanban.yml`, in the order listed there. See
[Columns](columns.md) to change them.

Two more sections can appear:

- **CONFLICT** appears first, when a task file contains Git conflict markers.
- **OTHER** appears last, when a task has a `status` that matches no column, has
  no `status`, or has frontmatter MK cannot parse.

Your configured columns are always visible, even when empty. Search and filters
hide cards, not columns.

Each column, including CONFLICT and OTHER, shows its first 20 matching cards.
Below them, **Show 20 more** reveals the next batch and says how many are still
hidden, **all** shows the rest, and **Show first 20** folds the column back. A
column header shows its number of cards, or `matching / total` while you search
or filter. A column that has cards but none that match says `no matches`.

A column stays expanded when the board refreshes. Changing the search text or
the selected filters returns every column to 20.

## Move and reorder cards

Drag a card to:

- **Another column** to change its `status:`.
- **A new position in its column** to change its `order:`. Cards are sorted by
  `order`, and cards without one sort to the bottom by filename.
- **Both at once**, by dropping it in another column at a specific height. MK
  writes both fields in one save.

You don't need to set `order:` yourself. Leave it out of new task files.

You cannot drop a card into CONFLICT or OTHER. Fix the file instead, as described
below.

## Edit a card

Click a card to open it. The modal has two tabs:

- **Preview** shows the rendered Markdown. It opens first. Fenced code blocks
  and inline code show exactly as written.
- **Edit** shows the raw Markdown. Edits save about a second after you stop
  typing. The header shows `typing...`, `saving...`, and `saved` as this happens.

Manage tags in the footer of the modal. Type a tag and press Enter to add it.
Click the `×` on a tag to remove it. Tag changes save at once.

`status` and `order` cannot be edited in the modal. Drag the card to change them.

Close the modal with the **Close** button, the Escape key, or a click outside the
card. Closing saves pending edits and keeps the editor open if a save fails.
If the file changes on disk, an open card refreshes automatically while the
editor is clean. If you have unsaved edits, MK keeps your draft visible and
prompts you to copy it before discarding it and reopening the card. The
**Copy path** button copies the card's file path.

## Dependencies

Cards with `depends_on` show a badge for each dependency. Select a badge to open
its target. For the rules, see [Dependencies](dependencies.md).

## Search and filters

The search bar stays above the board and filters the Board and Table views as you
type. Press `/` to jump to it. A tally shows how many tasks match. Archived tasks
are not searched.

### What text matches

Search text follows the same rules as [terminal board search](terminal-ui.md#search).
Spaces separate terms, and a task must match every term. A term matches a task
through any one of these, ignoring case:

- A fuzzy match on the filename or the first `#` heading: the letters of the term
  appear in order, not necessarily next to each other.
- The exact characters of the term anywhere in the body, project, epic, a tag, or
  a dependency.

Matched characters are underlined in card titles.

### Filter chips and pills

The filter panel below the search bar lists projects, epics, and tags as chips.
Click `filters` to collapse or expand the panel; MK remembers the choice in your
browser. Select a chip to filter by it. You can also click the project, epic, or
a tag on a card.

Each selected filter appears as a pill in the search bar. Remove one with its `×`
or by selecting its chip again. **clear** removes all pills and the search text;
it does not clear the table's [status filter](#table-view). Pills and search text
are not kept when you reload the page.

Selections within one group match any of them. Selections across groups, and the
search text, must all match.

The number on a chip counts the tasks that match the search text and the
selections in the other groups. A chip with no such tasks is dimmed. Each row
shows its eight highest-ranked chips, plus any that are selected or that match
what you are typing. When only one chip would be hidden, the row shows all of
them instead of **+1 more**. **+N more** shows the rest of that row, and
**show less** folds it again.

### Add a filter by typing

Type two or more letters of a value to have MK suggest it, or start with
`project:`, `epic:`, or `tag:` to search one group. Matching chips get a dashed
outline and one gets a solid ring: press Enter or Tab to add that one, or Up and
Down to move the ring. To keep the word as a text search instead, click outside
the search bar. When the panel is collapsed or scrolled out of view, suggestions
appear in a list under the search bar instead. Nothing in the list is highlighted
until you press Up or Down, except after a qualifier.

A qualifier runs to the end of the box, so values with spaces work, such as
`epic:release auto`. Typing a full value followed by a space also adds it. Adding
a suggestion replaces the word or qualifier you typed with a pill.

### Keys

| Key | Where | What it does |
| --- | --- | --- |
| `/` | Anywhere except a text field or an open card | Scroll up and focus the search bar. |
| Up, Down | Search bar | Move through suggestions. In an empty box, offer `project:`, `epic:`, and `tag:`. |
| Tab | Search bar with text and a suggestion | Add the suggested filter. |
| Enter | Search bar | Add the highlighted suggestion: the ringed chip, or the entry selected in the list. With none highlighted, keep the text and leave the box. |
| Backspace | Empty search bar | Remove the newest pill. |
| Escape | Search bar | Clear the text, then close the key list that an arrow key opened in an empty box, then clear the pills, then leave the box. |
| Escape | Elsewhere on the board | Clear the pills and text. An open card or status menu closes first. |

## Table view

Choose **Table** in the header's Board/Table switch to replace the board with a
flat table of the visible tasks. The search bar and filters apply to it, and it
lists every match without paging. Click any column heading to sort ascending, click it again to
sort descending, and click a third time to restore the default. The default
follows the configured column order, then each task's `order` within its column.
Status sorts by column order, not alphabetically. CONFLICT comes first and OTHER
comes last.

**Latest commit** shows how long ago Git last committed a change to the task
file. Hover over the value for the full date and time in your local time zone.
A dash (—) appears when the file has no commit history or Git history is
unavailable. Missing dates sort last in both directions. A commit by itself
doesn't refresh the board. MK reads Git again in the background during a board
refresh, so the new date can need one more refresh, such as after a task file
changes or you reload the page.

Open **Filter** in the **Status** heading to select one or more statuses.
Choose **All** to clear the selection. This filter applies only to the table
and combines with the search text and the selected filters. The browser
saves your table sort and status selection in local storage and retains them
when the board refreshes.

The sun/moon button in the header switches between light and dark. MK starts in
your system's color scheme and remembers your choice in the browser.

## Special cards

Some cards are not in a configured column. The card says why.

### CONFLICT

A task is a CONFLICT card when its file contains unresolved Git conflict
markers: the start, separator, and end lines that Git writes into a file after a
failed merge or rebase. CONFLICT always renders first.

Conflict cards are read-only and cannot be dragged. To fix one:

1. Open the file in your editor.
2. Resolve the conflict the way you normally would, and remove the markers.
3. Check that `status:` holds the value you want.
4. Save.

The card moves to its column once the markers are gone. See
[Using MK with Git](git-workflow.md) for a longer walkthrough.

### OTHER

A task is an OTHER card for one of two reasons. The card shows which one.

- **Wrong or missing status.** The card looks normal and sits in OTHER. Change
  `status:` to a column name in `.kanban.yml`, or add the status as a new column.
  The card moves on the next save.
- **Unparseable frontmatter.** The card's epic line reads `!!! PARSE ERROR`, and
  the card opens with a red banner that explains the problem. An example is
  `order: soon`, which should be a number. The body is kept on disk, but the
  editor and tag controls are read-only until the frontmatter is fixed, so MK
  cannot overwrite it with a bad save. Fix the YAML block at the top of the file
  in your editor, then reopen the card.

OTHER cards cannot be dropped into either. Fix the file, as above.

For the frontmatter fields, see [Task files](task-files.md).
