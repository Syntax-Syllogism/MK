const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "board.js"), "utf8");

function harness() {
  const elements = new Map();
  const timers = new Map();
  const posts = [];
  let nextTimer = 1;
  let respond = () => ({ ok: true, headers: { get: () => '"new-hash"' } });
  const element = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        value: "",
        classList: {
          add: (value) => classes.add(value),
          remove: (value) => classes.delete(value),
          toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
          contains: (value) => classes.has(value),
        },
        style: {},
        querySelectorAll: () => [],
      });
    }
    return elements.get(id);
  };
  const ctx = vm.createContext({
    document: { getElementById: element },
    window: { addEventListener() {} },
    localStorage: { getItem: () => null },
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
