const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { parseHTML } = require("linkedom");

const { renderMarkdown } = require("./markdown.js");
const { collectFacets, failedKinds, matchesText, queryTerms, suggestionOptions } = require("./search.js");
const { compareBy, formatAgo } = require("./table.js");

const page = readFileSync(join(__dirname, "index.html"), "utf8");
// The page's scripts, in the order it loads them. They share one global scope.
const scripts = Array.from(parseHTML(page).document.querySelectorAll("script[src]"), (script) => {
  const filename = join(__dirname, script.getAttribute("src"));
  return { filename, source: readFileSync(filename, "utf8") };
});

// The smallest page with the elements the scripts touch, nested as index.html nests them.
const sortButton = (key) => `<th><button class="th-sort" data-sort-key="${key}"><span class="sort-ind"></span></button></th>`;
const div = (...ids) => ids.map((id) => `<div id="${id}"></div>`).join("");
const button = (...ids) => ids.map((id) => `<button id="${id}"></button>`).join("");
const shell = `<!doctype html><html><head></head><body>
  ${button("view-kanban", "view-table", "theme")}${div("sync-status")}
  <div id="page-top">
    <div id="search-bar"><span id="pills"></span><input type="text" id="search">${div("search-hint", "search-tally")}${button("search-clear")}</div>
    <div id="suggest-menu" class="hidden">${div("suggestions", "suggest-note")}</div>
  </div>
  <div id="filter-header">${div("filter-summary")}</div>
  <div id="filter-region">${div("project-filters", "epic-filters", "tag-filters")}</div>
  <div id="kanban-view"></div>
  <div id="table-view" class="hidden"><table>
    <thead id="table-head"><tr>
      ${["file", "project", "epic", "status", "tags", "lastCommit"].map(sortButton).join("")}
      <th>${button("status-filter-btn")}<div id="status-filter-menu" hidden>${button("status-filter-all")}${div("status-filter-options")}</div></th>
    </tr></thead>
    <tbody id="table-body"></tbody>
  </table></div>
  <div id="modal-container" class="hidden"><div id="modal-overlay"><div id="modal-dialog">
    ${div("modal-project", "modal-epic", "save-indicator", "modal-parse-error", "modal-tags-list")}
    ${button("copy-path-btn", "discard-draft", "close-btn", "tab-preview", "tab-edit")}
    <div id="modal-body"></div><div id="editor-pane"><textarea id="markdown-editor"></textarea></div>
    <input id="tag-add-input">
  </div></div></div>
</body></html>`;

function harness(storage = new Map(), markup = shell) {
  const { window, document, Event } = parseHTML(markup);
  const element = (id) => document.getElementById(id);
  const timers = new Map();
  const posts = [];
  const copied = [];
  let nextTimer = 1;
  let respond = () => ({ ok: true, headers: { get: () => '"new-hash"' } });
  const ctx = vm.createContext({
    document,
    window,
    console,
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    EventSource: class {},
    fetch(url, options) {
      // Board refreshes are driven explicitly through refreshActiveCard.
      if (!options) return new Promise(() => {});
      posts.push({ url, body: JSON.parse(options.body) });
      return Promise.resolve(respond());
    },
    setTimeout(fn) {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  const run = (script) => vm.runInContext(script, ctx);
  for (const { filename, source } of scripts) vm.runInContext(source, ctx, { filename });
  run(`
    state.tasks = [
      { file: "a.md", content: "\\nbody\\n", tags: ["existing"], hash: "a-hash" },
      { file: "b.md", content: "unchanged", hash: "b-hash" },
    ];
  `);
  // Dispatches a real DOM event, with any extra fields the handler reads.
  const fire = (target, type, fields = {}) => {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), fields);
    (typeof target === "string" ? element(target) : target).dispatchEvent(event);
    return event;
  };
  return {
    run, element, document, fire, posts, copied, timers,
    respondWith: (response) => { respond = response; },
    async fireTimer() {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      await fn();
    },
  };
}

test("index.html has every element the test shell has", () => {
  const { document } = parseHTML(page);
  for (const { id } of parseHTML(shell).document.querySelectorAll("[id]")) assert.ok(document.getElementById(id), id);
  // Loading the scripts wires their listeners, and throws if an element is missing.
  harness(new Map(), page);
});

test("Markdown escapes source markup and restricts link schemes", () => {
  const result = renderMarkdown("# <example> & text\n> a quote\n[doc](guide.md) [blocked](data:text/plain,example)");
  assert.match(result, /<h1>&lt;example&gt; &amp; text<\/h1>/);
  assert.match(result, /<blockquote>a quote<\/blockquote>/);
  assert.match(result, /href="guide\.md"[^>]+rel="noopener noreferrer"/);
  assert.doesNotMatch(result, /href="data:/);
});

test("Markdown shows fenced blocks literally", () => {
  const body = "# comment\n- item\n* star\n*glob* and **bold**\n__init__ _under_ ~~gone~~\n[doc](guide.md)\n| a |\n|---|\n| <b> |\n`tick`";
  const literal = body.replace("<b>", "&lt;b&gt;");
  for (const [open, close] of [["```", "```"], ["```sh", "```"], ["```c++ title", "````"], ["  ```", "  ```"]]) {
    assert.equal(renderMarkdown(`${open}\n${body}\n${close}`), `<pre><code>${literal}</code></pre>`, open);
  }
  // A longer fence may hold a shorter one.
  assert.equal(renderMarkdown("````\n```\n# x\n```\n````"), "<pre><code>```\n# x\n```</code></pre>");
  assert.equal(renderMarkdown("```\n```"), "<pre><code></code></pre>");
  // Text around and between fences is still Markdown.
  assert.equal(
    renderMarkdown("# Title\n```\n# one\n```\n*em*\n```\n- two\n```\n## End"),
    "<h1>Title</h1>\n<pre><code># one</code></pre>\n<em>em</em>\n<pre><code>- two</code></pre>\n<h2>End</h2>",
  );
});

test("Markdown shows inline code spans literally", () => {
  assert.equal(
    renderMarkdown("run `ls *.md *` or `__init__` with *care*"),
    "run <code>ls *.md *</code> or <code>__init__</code> with <em>care</em>",
  );
  assert.equal(renderMarkdown("``a ` b`` and `<x> **y**`"), "<code>a ` b</code> and <code>&lt;x&gt; **y**</code>");
  assert.equal(renderMarkdown("# Use `#`"), "<h1>Use <code>#</code></h1>");
  assert.equal(renderMarkdown("[`a_b`](guide.md)"), '<a href="guide.md" target="_blank" rel="noopener noreferrer"><code>a_b</code></a>');
  // Code is not a link target, and a pipe inside it does not split a cell.
  assert.equal(renderMarkdown("[x](`guide.md`)"), "[x](<code>guide.md</code>)");
  assert.match(renderMarkdown("| h |\n|---|\n| `a|b` |"), /<td><code>a\|b<\/code><\/td>/);
  assert.equal(renderMarkdown("a ` lone tick"), "a ` lone tick");
});

test("card text cannot forge a code placeholder", () => {
  assert.equal(renderMarkdown("\u00000\u0000 `real` \u00001\u0000"), "\ufffd0\ufffd <code>real</code> \ufffd1\ufffd");
});

test("search logic needs no page", () => {
  const tasks = [
    { title: "kite", project: "B", tags: ["web"] },
    { title: "moss", project: "A", tags: ["web", "api"] },
  ];
  const selected = { project: new Set(), epic: new Set(), tag: new Set(["api"]) };
  assert.deepEqual(failedKinds(tasks[0], selected), ["tag"]);
  assert.deepEqual(failedKinds(tasks[1], selected), []);
  assert.deepEqual(queryTerms("kite web tag:a b"), ["kite", "web"]);
  const facets = collectFacets(tasks, selected, queryTerms("moss"), (a, b) => a.localeCompare(b));
  assert.deepEqual(facets.project.map(({ value, count }) => [value, count]), [["A", 1], ["B", 0]]);
  assert.deepEqual(suggestionOptions("tag:we", facets, selected), [{ kind: "tag", value: "web", count: 1 }]);
});

test("table sorting needs no page", () => {
  const rows = [{ section: "DONE" }, { section: "OTHER" }, { section: "TODO" }, { section: "CONFLICT" }]
    .map((task, index) => [task, index]);
  const order = (dir) => [...rows].sort(compareBy({ key: "status", dir }, ["TODO", "DONE"])).map(([task]) => task.section);
  assert.deepEqual(order("asc"), ["CONFLICT", "TODO", "DONE", "OTHER"]);
  assert.deepEqual(order("desc"), ["OTHER", "DONE", "TODO", "CONFLICT"]);
  assert.equal(formatAgo("2026-01-01T00:00:00Z", Date.parse("2026-01-04T00:00:00Z")), "3d ago");
});

function tableFixture(storage) {
  const { run, element, fire } = harness(storage);
  run(`
    state.columns = ["TODO", "IN PROGRESS", "DONE", "WAITING"];
    state.tasks = [
      { file: "error.md", status: "CONFLICT", section: "CONFLICT" },
      { file: "item10.md", project: "Project 2", epic: "Setup", status: "TODO", section: "TODO", tags: ["red"], lastCommit: "2026-01-01T00:00:00Z" },
      { file: "item2.md", project: "project 2", epic: "Art", status: "TODO", section: "TODO", tags: ["blue"], lastCommit: "2025-01-01T00:00:00Z" },
      { file: "progress.md", project: "Alpha", status: "IN PROGRESS", section: "IN PROGRESS" },
      { file: "done.md", status: "DONE", section: "DONE" },
      { file: "broken.md", status: "TODO", section: "OTHER", parseError: "invalid" },
      { file: "unknown.md", status: "CUSTOM", section: "OTHER" },
    ];
  `);
  const table = () => element("table-body").innerHTML;
  const files = () => Array.from(element("table-body").querySelectorAll("tr[data-file]"), (row) => row.dataset.file);
  const button = (key) => element("table-head").querySelector(`[data-sort-key="${key}"]`);
  const sort = (key) => fire(button(key), "click");
  const filter = (value, checked) => {
    const input = element("status-filter-options").querySelector(`input[value="${value}"]`);
    input.checked = checked;
    fire(input, "change");
  };
  run("renderTable()");
  return { run, files, table, sort, button, filter, element, fire };
}

test("each table header cycles ascending, descending and server order", () => {
  const { files, sort, button } = tableFixture();
  const defaultOrder = ["error.md", "item10.md", "item2.md", "progress.md", "done.md", "broken.md", "unknown.md"];
  assert.deepEqual(files(), defaultOrder);
  const orders = {
    file: [
      ["broken.md", "done.md", "error.md", "item2.md", "item10.md", "progress.md", "unknown.md"],
      ["unknown.md", "progress.md", "item10.md", "item2.md", "error.md", "done.md", "broken.md"],
    ],
    project: [
      ["progress.md", "item10.md", "item2.md", "error.md", "done.md", "broken.md", "unknown.md"],
      ["item10.md", "item2.md", "progress.md", "error.md", "done.md", "broken.md", "unknown.md"],
    ],
    status: [
      defaultOrder,
      ["broken.md", "unknown.md", "done.md", "progress.md", "item10.md", "item2.md", "error.md"],
    ],
  };
  for (const key of ["epic", "tags", "lastCommit"]) {
    const empty = ["error.md", "progress.md", "done.md", "broken.md", "unknown.md"];
    orders[key] = [["item2.md", "item10.md", ...empty], ["item10.md", "item2.md", ...empty]];
  }
  for (const [key, [ascending, descending]] of Object.entries(orders)) {
    const th = button(key).closest("th");
    const indicator = button(key).querySelector(".sort-ind");
    sort(key);
    assert.deepEqual(files(), ascending, key);
    assert.equal(th.getAttribute("aria-sort"), "ascending");
    assert.equal(indicator.textContent, "▲");
    sort(key);
    assert.deepEqual(files(), descending, key);
    assert.equal(th.getAttribute("aria-sort"), "descending");
    assert.equal(indicator.textContent, "▼");
    sort(key);
    assert.deepEqual(files(), defaultOrder, key);
    assert.equal(th.getAttribute("aria-sort"), null);
    assert.equal(indicator.textContent, "");
  }
});

test("status filtering uses table sections and leaves Kanban and shared filters alone", () => {
  const { run, files, table, filter, element, fire } = tableFixture();
  assert.equal(files().length, 7);
  assert.deepEqual(
    Array.from(element("status-filter-options").querySelectorAll("input"), (input) => input.value),
    ["TODO", "IN PROGRESS", "DONE", "WAITING", "CONFLICT", "OTHER"],
  );
  filter("TODO", true);
  filter("DONE", true);
  assert.deepEqual(files(), ["item10.md", "item2.md", "done.md"]);
  run("renderKanban()");
  assert.match(element("kanban-view").innerHTML, /data-file="progress.md"/);
  filter("CONFLICT", true);
  filter("OTHER", true);
  assert.deepEqual(files(), ["error.md", "item10.md", "item2.md", "done.md", "broken.md", "unknown.md"]);
  fire("status-filter-all", "click");
  assert.equal(files().length, 7);
  filter("WAITING", true);
  assert.match(table(), /colspan="6">No tasks match the status filter\./);
  run('state.activeProjects.add("missing"); renderTable()');
  assert.equal(table(), "");
});

test("table preferences round-trip and ignore malformed or obsolete entries", () => {
  const storage = new Map();
  const initial = tableFixture(storage);
  initial.sort("file");
  initial.filter("TODO", true);
  const reloaded = tableFixture(storage);
  assert.deepEqual(reloaded.files(), ["item2.md", "item10.md"]);
  reloaded.run('state.view = "table"; render()');
  assert.deepEqual(reloaded.files(), ["item2.md", "item10.md"]);
  reloaded.run('state.columns = ["NEXT", "DONE"]; render()');
  assert.equal(storage.get("mk.table.statuses"), "[]");
  assert.equal(reloaded.files().length, 7);

  storage.set("mk.table.sort", '{"key":"unknown","dir":"asc"}');
  storage.set("mk.table.statuses", "[malformed]");
  assert.equal(tableFixture(storage).run("state.tableSort"), null);
  assert.equal(tableFixture(storage).run("state.activeStatuses.size"), 0);
  storage.set("mk.table.sort", "[malformed]");
  assert.equal(tableFixture(storage).run("state.tableSort"), null);
});

test("latest commit cells show a relative label, local tooltip and missing placeholder", () => {
  const { run, table, element } = tableFixture();
  const localDate = run('new Date("2026-01-01T00:00:00Z").toLocaleString()');
  assert.equal(element("table-body").querySelector("td[title]").getAttribute("title"), localDate);
  assert.match(table(), /<td>—<\/td>/);
});

test("filter labels escape text and attributes and use a click listener", () => {
  const { run, element, fire } = harness();
  run(`renderFilterGroup(document.getElementById("tag-filters"), "tag", "TAGS", [{ value: "owner's <draft>", count: 1 }])`);
  const chip = element("tag-filters").querySelector("[data-value]");
  assert.equal(chip.dataset.value, "owner's <draft>");
  assert.equal(element("tag-filters").querySelector("draft"), null);
  assert.equal(chip.getAttribute("onclick"), null);
  fire(chip, "click");
  assert.equal(run(`state.activeTags.has("owner's <draft>")`), true);
  const pill = element("pills").querySelector(".pill");
  assert.equal(pill.dataset.value, "owner's <draft>");
  assert.equal(element("pills").querySelector("draft"), null);
});

test("a fired debounce never saves a later card and clean closes send no request", async () => {
  const { run, posts, fireTimer } = harness();
  run(`openCard("a.md"); editor().value = "edited"; handleEdit()`);
  await fireTimer();
  assert.equal(run("state.activeEditor.timer"), null);
  await run("closeModal()");
  await run(`openCard("b.md"); closeModal()`);
  assert.deepEqual(posts, [{ url: "/api/update", body: { file: "a.md", expectedHash: "a-hash", content: "edited" } }]);
});

test("close flushes an edit before hiding the modal", async () => {
  const { run, posts } = harness();
  run(`openCard("a.md"); editor().value = "pending"; handleEdit()`);
  await run("closeModal()");
  assert.equal(run("state.activeEditor"), null);
  assert.equal(posts[0].body.content, "pending");
});

test("close waits for the current save and guards the next edit with its new hash", async () => {
  const { run, posts, respondWith } = harness();
  let resolveSave;
  respondWith(() => posts.length === 1
    ? new Promise((resolve) => { resolveSave = resolve; })
    : { ok: true, headers: { get: () => '"latest-hash"' } });
  run(`openCard("a.md"); editor().value = "first"; saveChanges(state.activeEditor)`);
  run(`editor().value = "second"; handleEdit()`);
  const closed = run("closeModal()");
  assert.equal(posts.length, 1);
  resolveSave({ ok: true, headers: { get: () => '"next-hash"' } });
  await closed;
  assert.equal(run("state.activeEditor"), null);
  assert.deepEqual(posts.map(({body}) => [body.expectedHash, body.content]), [
    ["a-hash", "first"], ["next-hash", "second"],
  ]);
});

test("tag-only saves preserve the body and stale drafts remain available", async () => {
  const { run, posts } = harness();
  run(`openCard("a.md"); addTag("new")`);
  await run("closeModal()");
  assert.deepEqual(posts[0].body, { file: "a.md", expectedHash: "a-hash", tags: ["existing", "new"] });

  run(`openCard("b.md"); editor().value = "draft"; handleEdit();
       state.tasks[1] = { ...state.tasks[1], content: "external edit", hash: "external" };
       refreshActiveCard()`);
  await run("closeModal()");
  assert.equal(run("state.activeEditor.stale"), true);
  assert.equal(run("editor().value"), "draft");
  assert.equal(posts.length, 1);
});

test("refresh reloads a clean modal and makes conflict cards read-only", () => {
  const { run, element } = harness();
  run(`openCard("a.md"); switchTab("edit");
       state.tasks[0] = { ...state.tasks[0], content: "updated", hash: "external", status: "CONFLICT" };
       refreshActiveCard()`);
  assert.equal(run("editor().value"), "updated");
  assert.equal(run("editor().readOnly"), true);
  assert.equal(run("state.activeTab"), "edit");
  assert.equal(element("tag-add-input").disabled, true);
});

function boardFixture(storage) {
  const app = harness(storage);
  app.run(`
    state.columns = ["TODO", "DONE"];
    state.docsDir = "/tasks";
    state.tasks = [
      { file: "a.md", title: "A", status: "TODO", section: "TODO", content: "body", hash: "a-hash", dependsOn: ["b"], dependencies: { b: "active" } },
      { file: "b.md", title: "B", status: "DONE", section: "DONE", content: "unchanged", hash: "b-hash" },
      { file: "c.md", title: "C", status: "CONFLICT", section: "CONFLICT", content: "both sides", hash: "c-hash" },
    ];
    render();
  `);
  const card = (file) => app.element("kanban-view").querySelector(`.card[data-file="${file}"]`);
  const list = (status) => app.element("kanban-view").querySelector(`.column[data-status="${status}"] .card-list`);
  const columnOf = (file) => card(file).closest(".column").dataset.status;
  // linkedom has no layout, so give each card a position.
  const place = () => app.element("kanban-view").querySelectorAll(".card").forEach((el) => {
    el.getBoundingClientRect = () => ({ top: 5, left: 0, height: 1 });
  });
  place();
  const drag = (file) => app.fire(card(file), "dragstart", { dataTransfer: {} });
  return { ...app, card, list, columnOf, drag };
}

test("sections fixture places cards as board.Section does", () => {
  const { columns, cases } = JSON.parse(readFileSync(join(__dirname, "testdata", "sections.json"), "utf8"));
  assert.ok(cases.length);
  const { run, element } = harness();
  // The server sends the section; the fixture's Go test proves what it sends.
  const tasks = cases.map(({ task, section }, index) => ({ ...task, section, file: `${index}.md` }));
  run(`state.columns = ${JSON.stringify(columns)}; state.tasks = ${JSON.stringify(tasks)}; renderKanban()`);
  cases.forEach(({ name, section }, index) => {
    const card = element("kanban-view").querySelector(`.card[data-file="${index}.md"]`);
    assert.equal(card.closest(".column").dataset.status, section, name);
    assert.equal(run(`taskSection(state.tasks[${index}])`), section, name);
  });
});

test("the browser does not classify sections itself", () => {
  const { run, element } = harness();
  run(`
    state.columns = ["TODO"];
    state.tasks = [{ file: "a.md", status: "TODO", section: "OTHER" }];
    renderKanban();
  `);
  assert.equal(element("kanban-view").querySelector(".card").closest(".column").dataset.status, "OTHER");
});

test("clicking a card or its dependency opens that card", async () => {
  const { run, element, fire, card } = boardFixture();
  fire(card("a.md").querySelector(".card-title"), "click");
  assert.equal(run("state.activeEditor.task.file"), "a.md");
  assert.equal(element("modal-container").classList.contains("hidden"), false);
  assert.equal(element("markdown-editor").value, "body");
  await run("closeModal()");

  fire(card("a.md").querySelector(".dep"), "click");
  assert.equal(run("state.activeEditor.task.file"), "b.md");
});

test("conflict cards cannot be dragged or dropped on, and open read-only", () => {
  const { run, element, posts, fire, card, list, drag } = boardFixture();
  assert.equal(card("c.md").getAttribute("draggable"), "false");
  assert.equal(drag("c.md").defaultPrevented, true);
  assert.equal(card("c.md").classList.contains("dragging"), false);
  assert.equal(fire(list("CONFLICT"), "dragover").defaultPrevented, false);
  fire(list("CONFLICT"), "drop");
  assert.equal(posts.length, 0);

  fire(card("c.md"), "click");
  assert.equal(run("editor().readOnly"), true);
  assert.equal(element("tag-add-input").disabled, true);
  assert.match(element("modal-parse-error").textContent, /Git conflict/);
});

test("dragging a card onto a column posts the drop", () => {
  const { posts, fire, card, list, columnOf, drag } = boardFixture();
  drag("a.md");
  const dragged = card("a.md");
  assert.equal(dragged.classList.contains("dragging"), true);

  assert.equal(fire(list("DONE"), "dragover", { clientY: 3 }).defaultPrevented, true);
  assert.equal(list("DONE").classList.contains("drag-over"), true);
  assert.equal(columnOf("a.md"), "DONE");
  fire(list("DONE"), "dragleave");
  assert.equal(list("DONE").classList.contains("drag-over"), false);

  fire(list("DONE"), "drop", { clientY: 3 });
  fire(dragged, "dragend");
  assert.equal(dragged.classList.contains("dragging"), false);
  // A completed drop keeps the previewed position until the board reloads.
  assert.equal(columnOf("a.md"), "DONE");
  assert.deepEqual(posts, [{ url: "/api/drop", body: { file: "a.md", status: "DONE", expectedHash: "a-hash", beforeFile: "b.md" } }]);
});

test("a cancelled drag puts the card back and writes nothing", () => {
  const { posts, fire, card, list, columnOf, drag } = boardFixture();
  drag("a.md");
  const dragged = card("a.md");
  fire(list("DONE"), "dragover", { clientY: 9 });
  assert.equal(columnOf("a.md"), "DONE");
  fire(dragged, "dragend");
  assert.equal(dragged.classList.contains("dragging"), false);
  assert.equal(columnOf("a.md"), "TODO");
  assert.equal(posts.length, 0);
});

test("header buttons switch views, theme and filters", () => {
  const storage = new Map();
  const { run, element, document, fire } = boardFixture(storage);

  fire("view-table", "click");
  assert.equal(run("state.view"), "table");
  assert.equal(element("table-view").classList.contains("hidden"), false);
  assert.equal(element("view-table").getAttribute("aria-pressed"), "true");
  fire("view-kanban", "click");
  assert.equal(element("table-view").classList.contains("hidden"), true);

  const dark = document.documentElement.classList.contains("dark");
  fire("theme", "click");
  assert.equal(document.documentElement.classList.contains("dark"), !dark);
  assert.equal(storage.get("theme"), dark ? "light" : "dark");

  fire("filter-header", "click");
  assert.equal(element("filter-region").classList.contains("collapsed"), true);
  run('addFilter("tag", "x"); state.activeStatuses.add("DONE")');
  fire("search-clear", "click");
  assert.equal(run("state.activeTags.size + state.pills.length"), 0);
  // Clearing leaves the panel and the Table status filter alone.
  assert.equal(element("filter-region").classList.contains("collapsed"), true);
  assert.equal(run("state.activeStatuses.size"), 1);
});

test("copy path works where the clipboard API is missing", async () => {
  const { run, document, element, timers, fire, card } = boardFixture();
  run("navigator.clipboard = undefined");
  const copied = [];
  let allowed = true;
  let area;
  const createElement = document.createElement.bind(document);
  document.createElement = (name) => {
    const node = createElement(name);
    Object.assign(node, { focus() {}, select() {}, setSelectionRange() {} });
    if (name === "textarea") area = node;
    return node;
  };
  element("copy-path-btn").focus = () => {};
  document.execCommand = () => {
    copied.push(area.value);
    return allowed;
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  fire(card("b.md"), "click");
  for (const [result, label] of [[true, "copied!"], [false, "copy failed"]]) {
    allowed = result;
    fire("copy-path-btn", "click");
    await settled();
    assert.equal(element("copy-path-btn").textContent, label);
  }
  assert.deepEqual(copied, ["/tasks/b.md", "/tasks/b.md"]);
  assert.equal(document.querySelectorAll("textarea").length, 1);
  timers.clear();
});

test("modal controls work through their listeners", async () => {
  const { run, element, posts, copied, timers, fire, card } = boardFixture();
  const open = () => fire(card("b.md"), "click");
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const isOpen = () => !element("modal-container").classList.contains("hidden");

  open();
  fire("tab-edit", "click");
  assert.equal(run("state.activeTab"), "edit");
  fire("tab-preview", "click");
  assert.equal(run("state.activeTab"), "preview");

  fire("copy-path-btn", "click");
  await settled();
  assert.deepEqual(copied, ["/tasks/b.md"]);
  timers.clear();

  element("markdown-editor").value = "typed";
  fire("markdown-editor", "input");
  assert.equal(element("save-indicator").textContent, "typing...");
  assert.equal(timers.size, 1);
  fire("discard-draft", "click");
  assert.equal(isOpen(), false);
  assert.equal(timers.size, 0);

  open();
  element("tag-add-input").value = "New";
  fire("tag-add-input", "keydown", { key: "a" });
  assert.equal(posts.length, 0);
  fire("tag-add-input", "keydown", { key: "Enter" });
  await settled();
  assert.deepEqual(posts[0].body, { file: "b.md", expectedHash: "b-hash", tags: ["new"] });

  fire("modal-dialog", "click");
  await settled();
  assert.equal(isOpen(), true);
  fire("modal-overlay", "click");
  await settled();
  assert.equal(isOpen(), false);

  open();
  fire("close-btn", "click");
  await settled();
  assert.equal(isOpen(), false);
});

// A board of invented tasks, plus the helpers the search tests share.
function searchFixture(tasks, { columns = ["TODO", "DONE"], markup } = {}) {
  const app = harness(new Map(), markup);
  app.run(`
    state.columns = ${JSON.stringify(columns)};
    state.tasks = ${JSON.stringify(tasks.map((t) => ({ status: "TODO", section: t.status || "TODO", title: t.file.replace(/\.md$/, ""), hash: "h", ...t })))};
    render();
  `);
  const { element, fire, document } = app;
  // linkedom has no layout: put the chip panel below the sticky header.
  element("page-top").getBoundingClientRect = () => ({ bottom: 100 });
  element("filter-region").getBoundingClientRect = () => ({ bottom: 400 });
  const input = element("search");
  let focused = 0;
  let blurred = 0;
  input.focus = () => { focused++; };
  input.blur = () => { blurred++; };
  const type = (text) => {
    input.value = text;
    fire(input, "input");
  };
  const key = (name, fields = {}, target = input) => fire(target, "keydown", { key: name, ...fields });
  const cards = (column) => Array.from(
    element("kanban-view").querySelectorAll(column ? `.column[data-status="${column}"] .card` : ".card"),
    (card) => card.dataset.file,
  );
  const pills = () => Array.from(element("pills").querySelectorAll(".pill"), (p) => `${p.dataset.kind}:${p.dataset.value}`);
  const chips = (kind) => Array.from(element(`${kind}-filters`).querySelectorAll(".filter-chip"), (c) => c.dataset.value);
  const chip = (kind, value) => Array.from(element(`${kind}-filters`).querySelectorAll(".filter-chip"))
    .find((c) => c.dataset.value === value);
  return {
    ...app, input, type, key, cards, pills, chips, chip, body: document.body,
    focused: () => focused, blurred: () => blurred,
  };
}

const sample = [
  { file: "kite-login.md", project: "Lanternfish", epic: "Release Automation", tags: ["cli"], content: "Only the body mentions needle." },
  { file: "kite-export.md", project: "Lanternfish", epic: "Release Notes", tags: ["web"] },
  { file: "moss-sync.md", project: "Marrowgate", tags: ["web", "api"], status: "DONE" },
];

test("search text matches the same fields, the same way, as the TUI", () => {
  const { run } = harness();
  run(`state.tasks = [{
    title: "kite-ui-1-core-store-extraction", project: "Lanternfish", epic: "Terminal UI",
    tags: ["bubbletea"], dependsOn: ["core-store"], content: "Only the body mentions needle.",
  }]`);
  const visible = (query) => run(`state.searchText = ${JSON.stringify(query)}; isTaskVisible(state.tasks[0])`);
  for (const query of ["tuicore", "TUICORE", "lantern", "terminal", "bubble", "core-store", "needle", "tuicore needle", "  "]) {
    assert.equal(visible(query), true, query);
  }
  // "nede" is a subsequence of "needle", but the body only matches substrings.
  for (const query of ["absent", "tuicore absent", "nede"]) assert.equal(visible(query), false, query);
  run('state.activeProjects.add("Lanternfish")');
  assert.equal(visible("needle"), true);
  run('state.activeProjects.clear(); state.activeProjects.add("Marrowgate")');
  assert.equal(visible("needle"), false);

  run('state.activeProjects.clear(); state.tasks = [{ title: "setup-backend", heading: "Initialize Project" }]');
  assert.equal(visible("initproj"), true);
  assert.equal(visible("initproj absent"), false);
});

test("search fixture folds and lowers Unicode as the TUI does", () => {
  const { cases } = JSON.parse(readFileSync(join(__dirname, "testdata", "search.json"), "utf8"));
  assert.ok(cases.length);
  // The fixture's Go test proves the TUI gives these same answers.
  for (const { name, query, task, match } of cases) {
    assert.equal(matchesText(task, queryTerms(query)), match, name);
  }
});

test("title highlights and chip suggestions fold Unicode like the text search", () => {
  const { element, type, chip } = searchFixture([
    { file: "a.md", title: "λόγος", project: "ΟΔΟΣ" },
    { file: "b.md", title: "İstanbul-istanbul" },
  ]);
  const title = (file) => element("kanban-view").querySelector(`.card[data-file="${file}"] .card-title`).innerHTML;
  type("Σ");
  assert.equal(title("a.md"), "λόγο<mark>ς</mark>");
  type("ΛΓΣ");
  assert.equal(title("a.md"), "<mark>λ</mark>ό<mark>γ</mark>ο<mark>ς</mark>");
  type("istanbul");
  assert.equal(title("b.md"), "İstanbul-<mark>istanbul</mark>");
  type("ΟΣ");
  assert.equal(chip("project", "ΟΔΟΣ").classList.contains("hit"), true);
});

test("typing filters the Board and Table, marks titles and counts the matches", () => {
  const { run, element, type, cards, fire } = searchFixture(sample);
  assert.equal(element("search-tally").textContent, "3 tasks");
  type("needle");
  assert.deepEqual(cards(), ["kite-login.md"]);
  assert.equal(element("search-tally").textContent, "1 of 3");
  fire("view-table", "click");
  assert.equal(element("table-body").querySelectorAll("tr[data-file]").length, 1);
  fire("view-kanban", "click");

  const titles = () => element("kanban-view").querySelector(".card-title").innerHTML;
  type("export");
  assert.equal(titles(), "kite-<mark>export</mark>");
  type("kxp");
  assert.equal(titles(), "<mark>k</mark>ite-e<mark>xp</mark>ort");

  run('state.tasks = [{ file: "x.md", title: "<img>&", status: "TODO", section: "TODO" }]');
  type("img");
  assert.equal(titles(), "&lt;<mark>img</mark>&gt;&amp;");
});

test("qualifiers offer values, keep spaces and become pills", () => {
  const { run, element, type, key, cards, pills, chip } = searchFixture(sample);
  type("kite epic:release auto");
  // Only the text before the qualifier filters while it is being typed.
  assert.deepEqual(cards(), ["kite-login.md", "kite-export.md"]);
  assert.equal(chip("epic", "Release Automation").classList.contains("next"), true);
  assert.equal(chip("epic", "Release Notes").classList.contains("hit"), false);
  assert.match(element("search-hint").textContent, /enter adds epic: Release Automation/);
  assert.equal(element("project-filters").classList.contains("aside"), true);
  assert.equal(element("epic-filters").classList.contains("aside"), false);
  assert.equal(element("suggest-menu").classList.contains("hidden"), true);
  key("Enter");
  assert.deepEqual(pills(), ["epic:Release Automation"]);
  assert.equal(element("search").value, "kite ");
  assert.deepEqual(cards(), ["kite-login.md"]);

  run("clearAll()");
  type("epic:release notes ");
  assert.deepEqual(pills(), ["epic:Release Notes"]);
  assert.equal(element("search").value, "");

  run("clearAll()");
  type("tag:nothing");
  assert.equal(element("search-hint").textContent, "no tag matches “nothing”");
  assert.equal(cards().length, 3);
});

test("a space after a value does not cut off a longer one", () => {
  const { type, pills, element } = searchFixture([
    { file: "a.md", epic: "Release" },
    { file: "b.md", epic: "Release Notes" },
  ]);
  type("epic:release ");
  assert.deepEqual(pills(), []);
  assert.equal(element("search").value, "epic:release ");
});

test("a typed word suggests values from every group; Tab accepts the ringed chip", () => {
  const { element, type, key, cards, pills, chip, fire } = searchFixture(sample);
  type("kite ma");
  assert.equal(chip("project", "Marrowgate").classList.contains("next"), true);
  assert.match(element("search-hint").textContent, /enter adds project: Marrowgate/);
  assert.equal(key("Tab").defaultPrevented, true);
  assert.deepEqual(pills(), ["project:Marrowgate"]);
  assert.equal(element("search").value, "kite ");

  // Clicking an outlined chip takes the typed word with it too.
  type("web");
  assert.equal(chip("tag", "web").classList.contains("hit"), true);
  fire(chip("tag", "web"), "click");
  assert.deepEqual(pills(), ["project:Marrowgate", "tag:web"]);
  assert.equal(element("search").value, "");
  assert.deepEqual(cards(), ["moss-sync.md"]);
  // With nothing to accept, Tab moves focus as usual.
  assert.equal(key("Tab").defaultPrevented, false);
});

test("Enter accepts the chip that is ringed before any arrow key", () => {
  const { element, type, key, pills, chip, blurred } = searchFixture(sample);
  type("kite ma");
  assert.equal(chip("project", "Marrowgate").classList.contains("next"), true);
  assert.equal(key("Enter").defaultPrevented, true);
  assert.deepEqual(pills(), ["project:Marrowgate"]);
  assert.equal(element("search").value, "kite ");
  assert.equal(blurred(), 0);
  // With no chip ringed, Enter keeps the text and leaves the box.
  key("Enter");
  assert.equal(element("search").value, "kite ");
  assert.equal(blurred(), 1);
});

test("the suggestion list serves a collapsed panel and an empty box", () => {
  const { element, type, key, pills, input, fire, blurred } = searchFixture(sample);
  const options = () => Array.from(element("suggestions").querySelectorAll('[role="option"]'), (o) => o.textContent);
  const open = () => !element("suggest-menu").classList.contains("hidden");

  key("ArrowDown");
  assert.equal(open(), true);
  assert.equal(input.getAttribute("aria-expanded"), "true");
  assert.equal(input.getAttribute("aria-activedescendant"), "suggestion-0");
  assert.deepEqual(options(), ["project:2 values", "epic:3 values", "tag:3 values"]);
  key("Enter");
  assert.equal(input.value, "project:");
  key("Escape");
  assert.equal(input.value, "");

  fire("filter-header", "click");
  type("kite");
  assert.equal(open(), false);
  type("web");
  assert.equal(open(), true);
  assert.deepEqual(options(), ["tag: web2"]);
  // Enter keeps the text search unless a suggestion is highlighted.
  key("Enter");
  assert.deepEqual(pills(), []);
  assert.equal(blurred(), 1);
  type("web");
  key("ArrowDown");
  key("Enter");
  assert.deepEqual(pills(), ["tag:web"]);
  assert.equal(input.value, "");

  type("lantern");
  fire(element("suggestions").querySelector("[data-option]"), "click");
  assert.deepEqual(pills(), ["tag:web", "project:Lanternfish"]);

  // An open panel scrolled out from under the header counts as hidden too.
  fire("filter-header", "click");
  type("marrow");
  assert.equal(open(), false);
  element("filter-region").getBoundingClientRect = () => ({ bottom: 90 });
  type("marrow");
  assert.equal(open(), true);
});

test("Backspace removes the newest pill and Esc clears text, then pills, then blurs", () => {
  const { run, type, key, pills, input, blurred, element, fire } = searchFixture(sample);
  run('addFilter("tag", "web"); addFilter("project", "Lanternfish")');
  type("kite");
  key("Backspace");
  assert.deepEqual(pills(), ["tag:web", "project:Lanternfish"]);
  type("");
  key("Backspace");
  assert.deepEqual(pills(), ["tag:web"]);

  type("kite");
  key("Escape");
  assert.equal(input.value, "");
  assert.deepEqual(pills(), ["tag:web"]);
  key("Escape");
  assert.deepEqual(pills(), []);
  assert.equal(blurred(), 0);
  key("Escape");
  assert.equal(blurred(), 1);

  run('addFilter("project", "Gone")');
  assert.deepEqual(pills(), ["project:Gone"]);
  assert.equal(element("search-tally").textContent, "0 of 3");
  fire(element("pills").querySelector("[data-remove]"), "click");
  assert.deepEqual(pills(), []);
});

test("page keys focus search and clear it, after the dialog and status menu", async () => {
  const { run, element, key, body, focused, pills, input, type } = searchFixture(sample);
  assert.equal(key("/", {}, body).defaultPrevented, true);
  assert.equal(focused(), 1);
  for (const modifier of ["ctrlKey", "metaKey", "altKey"]) key("/", { [modifier]: true }, body);
  assert.equal(key("/", {}, element("markdown-editor")).defaultPrevented, false);
  assert.equal(key("/").defaultPrevented, false);
  assert.equal(focused(), 1);

  run('addFilter("tag", "web")');
  type("kite");
  run('openCard("kite-export.md")');
  key("/", {}, body);
  assert.equal(focused(), 1);
  key("Escape", {}, body);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(element("modal-container").classList.contains("hidden"), true);
  assert.deepEqual(pills(), ["tag:web"]);
  assert.equal(input.value, "kite");

  element("status-filter-btn").focus = () => {};
  element("status-filter-menu").hidden = false;
  key("Escape");
  assert.equal(element("status-filter-menu").hidden, true);
  assert.equal(input.value, "kite");

  key("Escape", {}, body);
  assert.equal(input.value, "");
  assert.deepEqual(pills(), []);
});

test("chip rows show the top eight, what is selected or typed, and +N more", () => {
  const tags = Array.from({ length: 12 }, (_, i) => `t${String(i + 1).padStart(2, "0")}`);
  // t01 is on twelve tasks, t02 on eleven, and so on down to t12 on one.
  const tasks = tags.map((_, i) => ({ file: `${i}.md`, tags: tags.slice(0, 12 - i) }));
  tasks[0].project = "Lanternfish";
  const { run, element, chips, chip, type, fire } = searchFixture(tasks);
  const more = () => element("tag-filters").querySelector(".filter-more");

  assert.deepEqual(chips("tag"), tags.slice(0, 8));
  assert.equal(more().textContent, "+4 more");
  fire(more(), "click");
  assert.deepEqual(chips("tag"), tags);
  assert.equal(more().textContent, "show less");
  run("render()");
  assert.equal(chips("tag").length, 12);
  fire(more(), "click");
  assert.equal(chips("tag").length, 8);

  type("t12");
  assert.deepEqual(chips("tag"), [...tags.slice(0, 8), "t12"]);
  assert.equal(more().textContent, "+3 more");
  type("");
  run('addFilter("tag", "t11")');
  assert.deepEqual(chips("tag"), [...tags.slice(0, 8), "t11"]);
  assert.equal(chip("tag", "t11").getAttribute("aria-pressed"), "true");
  // Its own group does not narrow a chip's count; other groups and text do.
  assert.equal(chip("tag", "t01").querySelector("small").textContent, "12");
  run('addFilter("project", "Lanternfish")');
  assert.equal(chip("tag", "t01").querySelector("small").textContent, "1");
  type("absent");
  assert.equal(chip("tag", "t01").querySelector("small").textContent, "0");
  assert.equal(chip("tag", "t01").classList.contains("zero"), true);
});

test("a row never hides a single chip, and ranks by count, total, then name", () => {
  const { chips, element } = searchFixture([
    { file: "a.md", tags: ["b", "a", "z"] },
    { file: "b.md", tags: ["z", "c", "d", "e", "f", "g", "h"] },
  ]);
  assert.deepEqual(chips("tag"), ["z", "a", "b", "c", "d", "e", "f", "g", "h"]);
  assert.equal(element("tag-filters").querySelector(".filter-more"), null);

  const ranked = searchFixture([
    { file: "a.md", project: "Lanternfish", tags: ["local"] },
    { file: "b.md", project: "Marrowgate", tags: ["wide"] },
    { file: "c.md", project: "Marrowgate", tags: ["wide", "other"] },
    { file: "d.md", project: "Marrowgate", tags: ["other"] },
  ]);
  assert.deepEqual(ranked.chips("tag"), ["other", "wide", "local"]);
  ranked.run('addFilter("project", "Lanternfish")');
  assert.deepEqual(ranked.chips("tag"), ["local", "other", "wide"]);
});

test("toggling a chip from the keyboard keeps focus on it", () => {
  const { run, document, chip } = searchFixture(sample);
  let focused = null;
  const proto = Object.getPrototypeOf(chip("tag", "web"));
  proto.focus = function () { focused = this; };
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => chip("tag", "web") });
  run('addFilter("tag", "web")');
  assert.equal(focused.dataset.value, "web");
  assert.equal(focused.getAttribute("aria-pressed"), "true");
  delete proto.focus;
});

test("removing a selected chip from the keyboard keeps focus through the flight", async () => {
  const { run, document, chip, fire } = searchFixture(sample);
  run('addFilter("tag", "web")');
  const span = Object.getPrototypeOf(document.createElement("span"));
  const base = Object.getPrototypeOf(span);
  const proto = Object.getPrototypeOf(chip("tag", "web"));
  // As a browser does: a removed or visibility:hidden element cannot hold focus.
  let focused = null;
  const canFocus = (el) => Boolean(el) && el.isConnected && el.style?.visibility !== "hidden";
  proto.focus = function () { if (canFocus(this)) focused = this; };
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => {
      if (!canFocus(focused)) focused = null;
      return focused ?? document.body;
    },
  });
  let land;
  let flights = 0;
  base.getBoundingClientRect = () => ({ left: 1, top: 2, bottom: 500 });
  base.animate = () => {
    flights++;
    return { cancel() {}, finished: new Promise((resolve) => { land = resolve; }) };
  };
  run("window.matchMedia = () => ({ matches: false })");
  try {
    chip("tag", "web").focus();
    // Enter or Space on a focused button arrives as a click.
    fire(chip("tag", "web"), "click");
    assert.equal(flights, 1);
    assert.ok(document.activeElement === chip("tag", "web"), "the chip keeps focus");
    assert.equal(chip("tag", "web").style.opacity, "0");
    land();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(chip("tag", "web").style.opacity, "");
    assert.ok(document.activeElement === chip("tag", "web"), "the chip keeps focus");
    assert.equal(chip("tag", "web").getAttribute("aria-pressed"), "false");
  } finally {
    delete base.getBoundingClientRect;
    delete base.animate;
    delete proto.focus;
  }
});

const many = (count, status, prefix = status.toLowerCase()) => Array.from({ length: count }, (_, i) => ({
  file: `${prefix}-${String(i).padStart(2, "0")}.md`,
  status,
  tags: i % 2 ? ["odd"] : ["even"],
}));

test("columns page by twenty and keep their limits across refreshes", () => {
  const { run, element, cards, fire } = searchFixture([...many(50, "TODO"), ...many(21, "DONE")]);
  const column = (name) => element("kanban-view").querySelector(`.column[data-status="${name}"]`);
  const count = (name) => column(name).querySelector(".column-count").textContent;
  const pager = (name) => Array.from(column(name).querySelectorAll("[data-page]"), (b) => b.textContent);
  const press = (name, action) => fire(column(name).querySelector(`[data-page="${action}"]`), "click");

  assert.equal(cards("TODO").length, 20);
  assert.equal(count("TODO"), "50");
  assert.deepEqual(pager("TODO"), ["Show 20 more · 30 hidden", "all"]);
  assert.deepEqual(pager("DONE"), ["Show 1 more · 1 hidden"]);
  assert.equal(column("TODO").querySelector(".card-list [data-page]"), null);

  press("TODO", "more");
  assert.equal(cards("TODO").length, 40);
  assert.equal(cards("DONE").length, 20);
  assert.deepEqual(pager("TODO"), ["Show 10 more · 10 hidden", "Show first 20"]);
  run("render()");
  assert.equal(cards("TODO").length, 40);
  press("TODO", "first");
  assert.equal(cards("TODO").length, 20);
  press("TODO", "all");
  assert.equal(cards("TODO").length, 50);
  assert.deepEqual(pager("TODO"), ["Show first 20"]);

  run('addFilter("tag", "even")');
  assert.equal(cards("TODO").length, 20);
  assert.equal(count("TODO"), "25 / 50");
  run("clearAll()");
  press("TODO", "all");
  run('state.searchText = "todo"; render()');
  assert.equal(count("DONE"), "0 / 21");
  assert.equal(column("DONE").querySelector(".column-empty").textContent, "no matches");
  assert.equal(column("TODO").querySelector(".column-empty"), null);
});

test("typing resets column limits, and CONFLICT and OTHER page too", () => {
  const { run, cards, type } = searchFixture([...many(25, "CONFLICT"), ...many(25, "OTHER")], { columns: ["TODO"] });
  assert.equal(cards("CONFLICT").length, 20);
  assert.equal(cards("OTHER").length, 20);
  run('pageColumn("OTHER", "all")');
  assert.equal(cards("OTHER").length, 25);
  type("o");
  assert.equal(cards("OTHER").length, 20);
});

test("a drop at the end of a truncated column stays visible", () => {
  const { run, element, posts, fire, cards } = searchFixture([...many(1, "TODO"), ...many(25, "DONE")]);
  element("kanban-view").querySelectorAll(".card").forEach((el) => {
    el.getBoundingClientRect = () => ({ top: 5, left: 0, height: 1 });
  });
  const card = element("kanban-view").querySelector('.card[data-file="todo-00.md"]');
  const list = element("kanban-view").querySelector('.column[data-status="DONE"] .card-list');
  fire(card, "dragstart", { dataTransfer: {} });
  fire(list, "dragover", { clientY: 9 });
  fire(list, "drop", { clientY: 9 });
  assert.equal(posts[0].body.lastVisibleFile, "done-19.md");
  assert.equal(posts[0].body.beforeFile, undefined);
  // The server places it after done-19; the refresh must still show it.
  run(`
    const moved = { ...state.tasks[0], status: "DONE", section: "DONE" };
    state.tasks = [...state.tasks.slice(1, 21), moved, ...state.tasks.slice(21)];
    render();
  `);
  assert.equal(cards("DONE").length, 21);
  assert.equal(cards("DONE").at(-1), "todo-00.md");
});

test("card project, epic and tags add filters without opening the card", () => {
  const { run, element, pills, fire } = searchFixture([
    ...sample,
    { file: "clash.md", status: "CONFLICT", epic: "Release Notes" },
    { file: "broken.md", status: "OTHER", parseError: "invalid" },
  ]);
  const card = (file) => element("kanban-view").querySelector(`.card[data-file="${file}"]`);
  fire(card("moss-sync.md").querySelector(".card-epic"), "click");
  assert.deepEqual(pills(), ["epic:NO EPIC"]);
  fire(card("moss-sync.md").querySelector(".card-project"), "click");
  fire(card("moss-sync.md").querySelector('.ss-tag[data-value="api"]'), "click");
  assert.deepEqual(pills(), ["epic:NO EPIC", "project:Marrowgate", "tag:api"]);
  assert.equal(run("state.activeEditor"), null);

  run("clearAll()");
  for (const file of ["clash.md", "broken.md"]) {
    assert.equal(card(file).querySelector("button.card-epic"), null, file);
  }
  assert.equal(card("clash.md").querySelector(".card-epic").textContent, "!!! GIT CONFLICT");
  assert.equal(card("broken.md").querySelector(".card-epic").textContent, "!!! PARSE ERROR");
});

test("flights leave nothing hidden or behind, and reduced motion has none", () => {
  for (const reduced of [false, true]) {
    const { run, document, element, chip, fire } = searchFixture(sample);
    const flights = [];
    const proto = Object.getPrototypeOf(document.createElement("span"));
    const base = Object.getPrototypeOf(proto);
    base.getBoundingClientRect = () => ({ left: 1, top: 2, bottom: 500 });
    base.animate = () => {
      const flight = { cancelled: false, finished: new Promise(() => {}), cancel() { this.cancelled = true; } };
      flights.push(flight);
      return flight;
    };
    run(`window.matchMedia = () => ({ matches: ${reduced} })`);
    const ghosts = () => document.querySelectorAll(".filter-ghost").length;
    const hidden = () => Array.from(document.querySelectorAll(".pill, .filter-chip"))
      .filter((el) => el.style?.opacity === "0").length;
    try {
      fire(chip("tag", "web"), "click");
      assert.equal(ghosts(), reduced ? 0 : 1);
      assert.equal(hidden(), reduced ? 0 : 1);
      // A board refresh mid-flight.
      run("render()");
      assert.equal(ghosts() + hidden(), 0);
      assert.ok(flights.every((f) => f.cancelled));

      run('addFilter("tag", "cli")');
      fire("search-clear", "click");
      assert.equal(ghosts(), reduced ? 0 : 2);
      run("render()");
      assert.equal(ghosts() + hidden(), 0);
      assert.equal(element("pills").innerHTML, "");
    } finally {
      delete base.getBoundingClientRect;
      delete base.animate;
    }
  }
});
