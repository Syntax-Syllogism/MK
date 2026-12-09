const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "board.js"), "utf8");

function harness(storage = new Map()) {
  const elements = new Map();
  const timers = new Map();
  const posts = [];
  let nextTimer = 1;
  let respond = () => ({ ok: true, headers: { get: () => '"new-hash"' } });
  const element = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      const attributes = new Map();
      const listeners = new Map();
      elements.set(id, {
        value: "",
        classList: {
          add: (value) => classes.add(value),
          remove: (value) => classes.delete(value),
          toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
          contains: (value) => classes.has(value),
        },
        style: {},
        hidden: id === "status-filter-menu",
        querySelectorAll: () => [],
        setAttribute: (name, value) => attributes.set(name, value),
        getAttribute: (name) => attributes.get(name) ?? null,
        removeAttribute: (name) => attributes.delete(name),
        addEventListener: (name, fn) => listeners.set(name, fn),
        fire: (name, event) => listeners.get(name)(event),
      });
    }
    return elements.get(id);
  };
  const ctx = vm.createContext({
    document: { getElementById: element, addEventListener() {} },
    window: { addEventListener() {} },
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
  run(source);
  run(`
    state.tasks = [
      { file: "a.md", content: "\\nbody\\n", tags: ["existing"], hash: "a-hash" },
      { file: "b.md", content: "unchanged", hash: "b-hash" },
    ];
  `);
  return {
    run, element, posts,
    respondWith: (response) => { respond = response; },
    async fireTimer() {
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      await fn();
    },
  };
}

test("Markdown escapes source markup and restricts link schemes", () => {
  const { run } = harness();
  const result = run(`renderMarkdown("# <example> & text\\n> a quote\\n[doc](guide.md) [blocked](data:text/plain,example)")`);
  assert.match(result, /<h1>&lt;example&gt; &amp; text<\/h1>/);
  assert.match(result, /<blockquote>a quote<\/blockquote>/);
  assert.match(result, /href="guide\.md"[^>]+rel="noopener noreferrer"/);
  assert.doesNotMatch(result, /href="data:/);
});

function tableFixture(storage) {
  const { run, element } = harness(storage);
  run(`
    state.columns = ["TODO", "IN PROGRESS", "DONE", "WAITING"];
    state.tasks = [
      { file: "error.md", status: "CONFLICT" },
      { file: "item10.md", project: "Project 2", epic: "Setup", status: "TODO", tags: ["red"], lastCommit: "2026-01-01T00:00:00Z" },
      { file: "item2.md", project: "project 2", epic: "Art", status: "TODO", tags: ["blue"], lastCommit: "2025-01-01T00:00:00Z" },
      { file: "progress.md", project: "Alpha", status: "IN PROGRESS" },
      { file: "done.md", status: "DONE" },
      { file: "broken.md", status: "TODO", parseError: "invalid" },
      { file: "unknown.md", status: "CUSTOM" },
    ];
  `);
  const table = () => element("table-body").innerHTML;
  const files = () => Array.from(table().matchAll(/<tr data-file="([^"]+)"/g), (match) => match[1]);
  const keys = ["file", "project", "epic", "status", "tags", "lastCommit"];
  const buttons = keys.map((key) => ({
    dataset: { sortKey: key },
    closest: (selector) => selector === "th" ? element(`th-${key}`) : buttons[keys.indexOf(key)],
    querySelector: () => element(`arrow-${key}`),
  }));
  element("table-head").querySelectorAll = () => buttons;
  const sort = (key) => element("table-head").fire("click", { target: buttons[keys.indexOf(key)] });
  const filter = (value, checked) => element("status-filter-menu").fire("change", { target: { value, checked } });
  run("renderTable()");
  return { run, files, table, sort, filter, element };
}

test("each table header cycles ascending, descending and server order", () => {
  const { files, sort, element } = tableFixture();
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
    const th = element(`th-${key}`);
    const indicator = element(`arrow-${key}`);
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
  const { run, files, table, filter, element } = tableFixture();
  assert.equal(files().length, 7);
  assert.match(element("status-filter-options").innerHTML, /value="CONFLICT".*value="OTHER"/);
  filter("TODO", true);
  filter("DONE", true);
  assert.deepEqual(files(), ["item10.md", "item2.md", "done.md"]);
  run("renderKanban()");
  assert.match(element("kanban-view").innerHTML, /data-file="progress.md"/);
  filter("CONFLICT", true);
  filter("OTHER", true);
  assert.deepEqual(files(), ["error.md", "item10.md", "item2.md", "done.md", "broken.md", "unknown.md"]);
  element("table-head").fire("click", { target: { id: "status-filter-all", closest: () => null } });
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
  const { run, table } = tableFixture();
  assert.equal(run('formatAgo("2026-01-01T00:00:00Z", Date.parse("2026-01-04T00:00:00Z"))'), "3d ago");
  const localDate = run('escapeHtml(new Date("2026-01-01T00:00:00Z").toLocaleString())');
  assert.ok(table().includes(`<td title="${localDate}">`));
  assert.match(table(), /<td>—<\/td>/);
});

test("filter labels escape text and attributes and use a click listener", () => {
  const { run, element } = harness();
  const container = element("chips");
  let click;
  container.querySelectorAll = () => [{
    dataset: { value: "owner's <draft>" },
    addEventListener(event, fn) {
      assert.equal(event, "click");
      click = fn;
    },
  }];
  run(`renderFilterGroup(document.getElementById("chips"), "TAGS", new Set(["owner's <draft>"]), state.activeTags)`);
  assert.match(container.innerHTML, /data-value="owner&#39;s &lt;draft&gt;"/);
  assert.doesNotMatch(container.innerHTML, /onclick/);
  click();
  assert.equal(run(`state.activeTags.has("owner's <draft>")`), true);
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

test("drop sends the visible neighbour and the moving card hash", async () => {
  const { run, posts } = harness();
  run(`
    draggedFile = "a.md";
    handleDrop({
      preventDefault() {},
      clientY: 3,
      currentTarget: {
        classList: { remove() {} },
        querySelectorAll() {
          return [{ dataset: { file: "b.md" }, getBoundingClientRect: () => ({ top: 5, height: 1 }) }];
        },
      },
    }, "DONE");
  `);
  assert.deepEqual(posts, [{ url: "/api/drop", body: { file: "a.md", status: "DONE", expectedHash: "a-hash", beforeFile: "b.md" } }]);
});
