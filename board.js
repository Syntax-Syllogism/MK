let state = {
  tasks: [],
  columns: [],
  docsDir: "",
  view: "kanban",
  activeEditor: null,
  activeTab: "preview",
  activeTags: new Set(),
  activeProjects: new Set(),
  activeEpics: new Set(),
  tableSort: null,
  activeStatuses: new Set(),
  searchText: "",
  // Selected filters in the order added. Change them, and the active* sets,
  // only through addFilter, removeFilter and clearAll.
  pills: [],
  limits: new Map(),
  expandedRows: new Set(),
  // Search suggestions: whether they are showing, which one is highlighted,
  // and whether an arrow key opened the list on an empty box.
  suggesting: false,
  selected: -1,
  keyMenu: false,
  options: [],
  // What Enter accepts: the ringed chip, or the entry selected in the list.
  highlighted: undefined,
};

const pageSize = 20;
const chipsPerRow = 8;
const filterKinds = ["project", "epic", "tag"];
let facets = { project: [], epic: [], tag: [] };

const filterSet = (kind) =>
  ({ project: state.activeProjects, epic: state.activeEpics, tag: state.activeTags })[kind];

const taskValues = (t, kind) => {
  if (kind === "tag") return t.tags || [];
  if (kind === "epic") return [t.epic || "NO EPIC"];
  return t.project ? [t.project] : [];
};

// A project:, epic: or tag: qualifier runs to the end of the input, so values
// may contain spaces. Only the text before it filters cards.
const parseSearch = (text) => {
  const match = /(^|\s)(project|epic|tag):/i.exec(text);
  if (!match) return { query: text, qualifier: null };
  return {
    query: text.slice(0, match.index),
    qualifier: {
      kind: match[2].toLowerCase(),
      partial: text.slice(match.index + match[0].length).trim(),
      start: match.index + match[1].length,
    },
  };
};

// Terms keep their case: fuzzy matching folds it, substring matching lowers it.
const searchTerms = () => parseSearch(state.searchText).query.split(/\s+/).filter(Boolean);

const isFiltering = () => state.pills.length > 0 || searchTerms().length > 0;

// Go's strings.ToLower lowers each rune on its own. toLowerCase differs for two:
// it turns İ into two characters and a word-final Σ into ς.
const goLower = (value) => String(value ?? "").replaceAll("İ", "i").replaceAll("Σ", "σ").toLowerCase();

// The TUI's fuzzy matcher compares runes by Unicode simple case folding, as a
// regular expression with the i and u flags does: σ, ς and Σ are all equal.
const foldPatterns = new Map();
const foldPattern = (char) => {
  let pattern = foldPatterns.get(char);
  if (!pattern) {
    pattern = new RegExp(`^\\u{${char.codePointAt(0).toString(16)}}$`, "iu");
    foldPatterns.set(char, pattern);
  }
  return pattern;
};

// Positions of the patterns' characters in hay, in order, or null. hay is an
// array of code points.
const subsequence = (patterns, hay) => {
  const hits = [];
  for (let i = 0; i < hay.length && hits.length < patterns.length; i++) {
    if (patterns[hits.length].test(hay[i])) hits.push(i);
  }
  return hits.length === patterns.length ? hits : null;
};

// Tasks are replaced on every board fetch, so their lowered text can be cached.
const searchCache = new WeakMap();
const searchFields = (t) => {
  let fields = searchCache.get(t);
  if (!fields) {
    fields = {
      fuzzy: [t.title, t.heading].map((value) => [...String(value ?? "")]),
      substring: [t.content, t.project, t.epic, ...(t.tags || []), ...(t.dependsOn || [])].map(goLower),
    };
    searchCache.set(t, fields);
  }
  return fields;
};

// The browser's copy of Filter.MatchesQuery in internal/board/filter.go.
const matchesText = (t, terms) => {
  if (!terms.length) return true;
  const { fuzzy, substring } = searchFields(t);
  return terms.every((term) => {
    const patterns = [...term].map(foldPattern);
    const needle = goLower(term);
    return fuzzy.some((hay) => subsequence(patterns, hay)) || substring.some((value) => value.includes(needle));
  });
};

// Marks each term's contiguous occurrence in text, else its subsequence.
const highlight = (text, terms) => {
  const chars = [...String(text ?? "")];
  const marked = new Set();
  for (const term of terms) {
    const patterns = [...term].map(foldPattern);
    const start = chars.findIndex((_, i) => patterns.every((p, j) => p.test(chars[i + j])));
    const hits = start >= 0 ? patterns.map((_, j) => start + j) : subsequence(patterns, chars) || [];
    hits.forEach((i) => marked.add(i));
  }
  return chars
    .map((c, i) => {
      const open = marked.has(i) && !marked.has(i - 1) ? "<mark>" : "";
      const close = marked.has(i) && !marked.has(i + 1) ? "</mark>" : "";
      return `${open}${escapeHtml(c)}${close}`;
    })
    .join("");
};

// The filter groups this task fails.
const failedKinds = (t) =>
  filterKinds.filter((kind) => {
    const set = filterSet(kind);
    return set.size > 0 && !taskValues(t, kind).some((value) => set.has(value));
  });

// Every value on the board, per group. `count` is what the chip shows: tasks
// matching the text and the other groups' selections. `ranked` ignores the text,
// so rows do not reshuffle on every keystroke.
const collectFacets = () => {
  const groups = { project: new Map(), epic: new Map(), tag: new Map() };
  const terms = searchTerms();
  for (const t of state.tasks) {
    const failed = failedKinds(t);
    const text = matchesText(t, terms);
    for (const kind of filterKinds) {
      const counts = failed.every((other) => other === kind);
      for (const value of new Set(taskValues(t, kind))) {
        let entry = groups[kind].get(value);
        if (!entry) groups[kind].set(value, (entry = { value, count: 0, ranked: 0, total: 0 }));
        entry.total++;
        if (!counts) continue;
        entry.ranked++;
        if (text) entry.count++;
      }
    }
  }
  return Object.fromEntries(
    filterKinds.map((kind) => [
      kind,
      [...groups[kind].values()].sort(
        (a, b) => b.ranked - a.ranked || b.total - a.total || tableCollator.compare(a.value, b.value),
      ),
    ]),
  );
};

// What the typed text is looking for among the filter values: the qualifier's
// partial value, or a last word of two or more characters.
const probe = () => {
  const { query, qualifier } = parseSearch(state.searchText);
  if (qualifier) return { kinds: [qualifier.kind], needle: goLower(qualifier.partial) };
  const word = goLower(query.trim().split(/\s+/).pop());
  return [...word].length >= 2 ? { kinds: filterKinds, needle: word } : null;
};

const matchesProbe = (wanted, kind, value) =>
  Boolean(wanted) && wanted.kinds.includes(kind) && goLower(value).includes(wanted.needle);

const suggestionOptions = () => {
  if (!state.searchText.trim()) {
    return filterKinds.map((key) => ({ key, count: facets[key].length }));
  }
  const wanted = probe();
  if (!wanted) return [];
  const exact = parseSearch(state.searchText).qualifier
    ? (option) => goLower(option.value) === wanted.needle
    : () => false;
  const prefix = (option) => goLower(option.value).startsWith(wanted.needle);
  return wanted.kinds
    .flatMap((kind) =>
      facets[kind]
        .filter(({ value }) => !filterSet(kind).has(value) && matchesProbe(wanted, kind, value))
        .map(({ value, count }) => ({ kind, value, count })),
    )
    .sort((a, b) => exact(b) - exact(a) || prefix(b) - prefix(a) || b.count - a.count);
};

const render = () => {
  endFlights();
  facets = collectFacets();
  renderSearch();
  renderFilters();
  const kanbanView = document.getElementById("kanban-view");
  const tableView = document.getElementById("table-view");
  document.getElementById("view-kanban").setAttribute("aria-pressed", String(state.view === "kanban"));
  document.getElementById("view-table").setAttribute("aria-pressed", String(state.view === "table"));

  if (state.view === "kanban") {
    kanbanView.classList.remove("hidden");
    tableView.classList.add("hidden");
    renderStatusFilter();
    renderKanban();
  } else {
    kanbanView.classList.add("hidden");
    tableView.classList.remove("hidden");
    renderTable();
  }
  renderSuggestions();
};

const escapeHtml = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const renderCard = (t, terms = []) => {
  const dependencies = t.dependsOn || [];
  const hasCycle = t.cycle;
  const dependencyBadges = dependencies
    .map((slug) => {
      const status = t.dependencies?.[slug];
      const title = status === "missing" ? "unknown card" : status === "archived" ? "archived card" : `open ${slug}`;
      const classes = status === "missing" ? "dep dep-missing ss-tag-solid ss-warn" : "dep ss-tag-solid";
      const label = status === "archived" ? `${slug} (archived)` : slug;
      return `<button type="button" class="${classes}" data-dep="${escapeHtml(slug)}" title="${escapeHtml(title)}" ${status !== "active" ? "disabled" : ""}>${escapeHtml(label)}</button>`;
    })
    .join("");
  const dependencySection = dependencies.length || hasCycle
    ? `<div class="card-deps">${dependencyBadges}${hasCycle ? '<span class="dep-cycle ss-tag-solid ss-warn" title="dependency cycle detected">cycle</span>' : ""}</div>`
    : "";

  const filterButton = (kind, value, classes) =>
    `<button type="button" class="${classes} card-filter" data-kind="${kind}" data-value="${escapeHtml(value)}" title="Filter by ${kind}">${escapeHtml(value)}</button>`;
  const problem = t.status === "CONFLICT" ? "!!! GIT CONFLICT" : t.parseError ? "!!! PARSE ERROR" : "";

  return `
  <div class="card ss-card ss-interactive${t.status === "CONFLICT" ? " conflict" : ""}"
       data-file="${escapeHtml(t.file)}"
       draggable="${t.status !== "CONFLICT"}">
      ${t.project ? filterButton("project", t.project, "card-project") : ""}
      ${problem ? `<div class="card-epic">${problem}</div>` : filterButton("epic", t.epic || "NO EPIC", "card-epic")}
      <div class="card-title">${highlight(t.title, terms)}</div>
      <div class="card-tags">
          ${(t.tags || []).map((tag) => filterButton("tag", tag, "ss-tag")).join("")}
      </div>
      ${dependencySection}
  </div>
`;
};

const columnLimit = (name) => state.limits.get(name) ?? pageSize;

// The pager sits outside .card-list, so a drag preview cannot land after it.
const renderPager = (matching, limit) => {
  const hidden = matching - Math.min(matching, limit);
  const button = (action, label) => `<button type="button" data-page="${action}">${label}</button>`;
  const buttons = [
    hidden ? button("more", `Show ${Math.min(pageSize, hidden)} more · ${hidden} hidden`) : "",
    hidden > pageSize ? button("all", "all") : "",
    limit > pageSize && matching > pageSize ? button("first", `Show first ${pageSize}`) : "",
  ].join("");
  return buttons && `<div class="column-pager">${buttons}</div>`;
};

const renderColumn = (section, terms, filtering) => {
  const matching = section.tasks.length;
  const limit = columnLimit(section.name);
  return `
    <div class="column" data-status="${escapeHtml(section.name)}">
      <div class="column-header ss-label">
        <span>${escapeHtml(section.name)}</span>
        <span class="column-count">${filtering ? `${matching} / ${section.total}` : section.total}</span>
      </div>
      ${section.total && !matching ? '<div class="column-empty">no matches</div>' : ""}
      <div class="card-list" data-droppable="${section.droppable}">
        ${section.tasks.slice(0, limit).map((t) => renderCard(t, terms)).join("")}
      </div>
      ${renderPager(matching, limit)}
    </div>
  `;
};

const pageColumn = (name, action) => {
  if (action === "first") state.limits.delete(name);
  else state.limits.set(name, action === "all" ? Infinity : columnLimit(name) + pageSize);
  renderKanban();
};

const renderKanban = () => {
  const container = document.getElementById("kanban-view");
  const inSection = (name) => state.tasks.filter((t) => taskSection(t) === name);
  const section = (name, tasks, droppable) =>
    ({ name, total: tasks.length, tasks: tasks.filter(isTaskVisible), droppable });
  const conflicts = inSection("CONFLICT");
  const others = inSection("OTHER");

  const sections = [];
  if (conflicts.length) sections.push(section("CONFLICT", conflicts, false));
  for (const col of state.columns) sections.push(section(col, inSection(col), true));
  if (others.length) sections.push(section("OTHER", others, false));

  const active = document.activeElement;
  const paged = active?.dataset?.page && container.contains(active)
    ? { name: active.closest(".column").dataset.status, action: active.dataset.page }
    : null;
  const terms = searchTerms();
  const filtering = isFiltering();
  container.innerHTML = sections.map((s) => renderColumn(s, terms, filtering)).join("");
  attachCardListeners(container);
  if (paged) {
    const column = [...container.querySelectorAll(".column")].find((c) => c.dataset.status === paged.name);
    (column?.querySelector(`[data-page="${paged.action}"]`) ?? column?.querySelector("[data-page]"))?.focus();
  }
};

const attachCardListeners = (container) => {
  container.querySelectorAll(".card").forEach((card) => {
    card.addEventListener("click", (event) => {
      const filter = event.target.closest(".card-filter");
      if (filter) {
        event.stopPropagation();
        pickFilter(filter.dataset.kind, filter.dataset.value, filter);
        return;
      }
      const dependency = event.target.closest(".dep");
      if (dependency) {
        event.stopPropagation();
        if (!dependency.disabled) {
          openCard(`${dependency.dataset.dep}.md`);
        }
        return;
      }
      openCard(card.dataset.file);
    });
    card.addEventListener("dragstart", (e) =>
      handleDragStart(e, card.dataset.file),
    );
    card.addEventListener("dragend", (e) => {
      e.target.classList.remove("dragging");
      // If the drag was cancelled (dropped outside a valid target, or
      // Escaped) rather than completed with a write, the live preview
      // move from handleDragOver never gets corrected by a real
      // re-render — snap the board back to the last known-good state.
      if (!dragCompleted) renderKanban();
      draggedFile = null;
      dragCompleted = false;
    });
  });
  container.querySelectorAll(".card-list").forEach((list) => {
    if (list.dataset.droppable !== "true") return;
    list.addEventListener("dragover", (e) => handleDragOver(e));
    list.addEventListener("dragleave", (e) => handleDragLeave(e));
    list.addEventListener("drop", (e) =>
      handleDrop(e, list.closest(".column").dataset.status),
    );
  });
};

const isTaskVisible = (t) => failedKinds(t).length === 0 && matchesText(t, searchTerms());

let draggedFile = null;
let dragCompleted = false;

const handleDragStart = (e, file) => {
  const task = state.tasks.find((t) => t.file === file);
  if (!task || task.status === "CONFLICT") {
    e.preventDefault();
    return;
  }
  draggedFile = file;
  dragCompleted = false;
  e.dataTransfer.effectAllowed = "move";
  e.target.classList.add("dragging");
};

// FLIP-animates every other card in `list` as `mutate` changes DOM
// order, so the cards visibly slide out of the way instead of jumping.
// The dragging card itself is skipped — it's already tracking the
// cursor via the browser's native drag image.
const animateReorder = (list, mutate) => {
  const firstRects = new Map(
    [...list.querySelectorAll(".card")].map((c) => [c, c.getBoundingClientRect()]),
  );

  mutate();

  list.querySelectorAll(".card").forEach((c) => {
    if (c.classList.contains("dragging")) return;
    const first = firstRects.get(c);
    if (!first) return; // just entered this list; nothing to animate from
    const last = c.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    if (!dx && !dy) return;
    c.style.transition = "none";
    c.style.transform = `translate(${dx}px, ${dy}px)`;
    c.getBoundingClientRect(); // force reflow so the transform above applies immediately
    c.style.transition = "";
    c.style.transform = "";
  });
};

const handleDragOver = (e) => {
  e.preventDefault();
  e.currentTarget.classList.add("drag-over");

  const list = e.currentTarget;
  const dragging = document.querySelector(".card.dragging");
  if (!dragging) return;

  const afterEl = getDragAfterElement(list, e.clientY);
  const inPlace =
    dragging.parentElement === list && dragging.nextElementSibling === afterEl;
  if (inPlace) return;

  animateReorder(list, () => {
    if (afterEl) list.insertBefore(dragging, afterEl);
    else list.appendChild(dragging);
  });
};

const handleDragLeave = (e) => {
  e.currentTarget.classList.remove("drag-over");
};

// Returns the card element the cursor is currently above, or null if past the last card.
const getDragAfterElement = (list, y) => {
  const cards = [...list.querySelectorAll(".card:not(.dragging)")];
  return (
    cards.find((card) => {
      const box = card.getBoundingClientRect();
      return y < box.top + box.height / 2;
    }) ?? null
  );
};

const dropRequest = (task, status, beforeFile, lastVisibleFile) => ({
  file: task.file,
  expectedHash: task.hash,
  status,
  ...(beforeFile ? { beforeFile } : { lastVisibleFile }),
});

const handleDrop = async (e, newStatus) => {
  e.preventDefault();
  const list = e.currentTarget;
  list.classList.remove("drag-over");
  const task = state.tasks.find((t) => t.file === draggedFile);
  if (!task) return;
  draggedFile = null;
  dragCompleted = true;

  const before = getDragAfterElement(list, e.clientY);
  const last = [...list.querySelectorAll(".card:not(.dragging)")].at(-1);
  // A card arriving in a full column would be one past the limit; show it.
  const previousLimit = state.limits.get(newStatus);
  const matching = state.tasks.filter((t) => taskSection(t) === newStatus && isTaskVisible(t)).length;
  if (taskSection(task) !== newStatus && matching >= columnLimit(newStatus)) {
    state.limits.set(newStatus, columnLimit(newStatus) + 1);
  }
  try {
    await postJSON("/api/drop", dropRequest(task, newStatus, before?.dataset.file, last?.dataset.file));
    await fetchBoard();
  } catch (err) {
    if (previousLimit === undefined) state.limits.delete(newStatus);
    else state.limits.set(newStatus, previousLimit);
    showStatus(`error: ${err.message}`);
    renderKanban();
  }
};

const readOnlyTask = (task) => task.status === "CONFLICT" || Boolean(task.parseError);
const normalizedBody = (body) => (body || "").replace(/\r\n?/g, "\n");

const editSession = (task) => ({
  task,
  body: normalizedBody(task.content),
  tags: [...(task.tags || [])],
  timer: null,
  saving: null,
  stale: false,
});

const changedFields = (session, body) => {
  const change = {};
  if (body !== session.body) change.content = body;
  const originalTags = session.task.tags || [];
  if (originalTags.length !== session.tags.length ||
      session.tags.some((tag, index) => tag !== originalTags[index])) {
    change.tags = [...session.tags];
  }
  return change;
};

const editor = () => document.getElementById("markdown-editor");
const draftChanges = (session) => changedFields(session, editor().value);
const isDirty = (session) => Object.keys(draftChanges(session)).length > 0;

const openCard = (file) => {
  const task = state.tasks.find((t) => t.file === file);
  if (!task || state.activeEditor) return;
  loadCard(task, "preview");
};

const loadCard = (task, tab) => {
  state.activeEditor = editSession(task);
  const modalProject = document.getElementById("modal-project");
  modalProject.textContent = task.project || "";
  modalProject.style.display = task.project ? "" : "none";
  document.getElementById("modal-epic").textContent = task.epic || "NO EPIC";

  const banner = document.getElementById("modal-parse-error");
  banner.textContent = task.status === "CONFLICT"
    ? "Git conflict. Resolve the file to edit this card."
    : task.parseError ? `Parse error: ${task.parseError}. Fix the YAML to edit this card.` : "";
  banner.classList.toggle("hidden", !banner.textContent);
  editor().readOnly = readOnlyTask(task);
  editor().value = state.activeEditor.body;
  const tagInput = document.getElementById("tag-add-input");
  tagInput.disabled = readOnlyTask(task);
  tagInput.value = "";
  document.getElementById("discard-draft").classList.add("hidden");
  showSaveStatus("");

  renderModalTags();
  switchTab(tab);
  document.getElementById("modal-container").classList.remove("hidden");
};

// navigator.clipboard only exists on HTTPS or localhost, and mk is often served
// over plain HTTP on a LAN or tailnet address.
const copyText = async (text, source) => {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true; // Keeps the on-screen keyboard closed on phones.
  area.style.position = "fixed";
  area.style.opacity = "0";
  // Appended beside the button so it stays inside the dialog.
  source.parentNode.appendChild(area);
  area.focus();
  area.select();
  area.setSelectionRange(0, text.length);
  const copied = document.execCommand("copy");
  area.remove();
  source.focus();
  if (!copied) throw new Error("the browser rejected the copy command");
};

const copyFilePath = async () => {
  if (!state.activeEditor) return;
  const fullPath = state.docsDir
    ? `${state.docsDir}/${state.activeEditor.task.file}`
    : state.activeEditor.task.file;

  const btn = document.getElementById("copy-path-btn");
  let label = "copied!";
  try {
    await copyText(fullPath, btn);
  } catch (err) {
    console.error("Copy failed:", err);
    label = "copy failed";
  }

  btn.textContent = label;
  setTimeout(() => {
    btn.textContent = "Copy path";
  }, 1200);
};

const renderModalTags = () => {
  const list = document.getElementById("modal-tags-list");
  const { task, tags } = state.activeEditor;
  list.innerHTML = tags
    .map(
      (tag) => `
          <span class="ss-tag">
              ${escapeHtml(tag)}
              ${readOnlyTask(task) ? "" : `<span class="tag-remove" data-tag="${escapeHtml(tag)}">×</span>`}
          </span>
      `,
    )
    .join("");
  list.querySelectorAll(".tag-remove").forEach((el) => {
    el.addEventListener("click", () => removeTag(el.dataset.tag));
  });
};

const addTag = (tag) => {
  const session = state.activeEditor;
  tag = tag.trim().toLowerCase();
  if (!tag || !session || readOnlyTask(session.task) || session.stale) return;
  if (!session.tags.includes(tag)) {
    session.tags.push(tag);
    renderModalTags();
    saveChanges(session);
  }
  document.getElementById("tag-add-input").value = "";
};

const removeTag = (tag) => {
  const session = state.activeEditor;
  if (!session || readOnlyTask(session.task) || session.stale) return;
  session.tags = session.tags.filter((t) => t !== tag);
  renderModalTags();
  saveChanges(session);
};

const switchTab = (tab) => {
  state.activeTab = tab;
  const editTab = document.getElementById("tab-edit");
  const previewTab = document.getElementById("tab-preview");
  const editorPane = document.getElementById("editor-pane");
  const previewPane = document.getElementById("modal-body");

  editTab.setAttribute("aria-pressed", String(tab === "edit"));
  previewTab.setAttribute("aria-pressed", String(tab !== "edit"));
  if (tab === "edit") {
    editTab.classList.add("active");
    previewTab.classList.remove("active");
    editorPane.style.display = "flex";
    previewPane.classList.remove("active");
  } else {
    editTab.classList.remove("active");
    previewTab.classList.add("active");
    editorPane.style.display = "none";
    previewPane.classList.add("active");
    previewPane.innerHTML = renderMarkdown(
      document.getElementById("markdown-editor").value,
    );
  }
};

const clearSaveTimer = (session) => {
  clearTimeout(session.timer);
  session.timer = null;
};

const handleEdit = () => {
  const session = state.activeEditor;
  if (!session || readOnlyTask(session.task) || session.stale) return;
  clearSaveTimer(session);
  if (!session.saving && !isDirty(session)) {
    showSaveStatus("");
    return;
  }
  showSaveStatus("typing...");
  session.timer = setTimeout(() => saveChanges(session), 1000);
};

const postJSON = async (url, body) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = new Error((await response.text()).trim() || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return response;
};

const showDraftError = (session, message) => {
  if (state.activeEditor !== session) return;
  showSaveStatus(message);
  document.getElementById("discard-draft").classList.remove("hidden");
};

const markStale = (session) => {
  session.stale = true;
  clearSaveTimer(session);
  editor().readOnly = true;
  document.getElementById("tag-add-input").disabled = true;
  showDraftError(session, "File changed on disk. Copy your draft or discard it and reopen the card.");
};

const saveChanges = async (session) => {
  if (state.activeEditor !== session) return false;
  clearSaveTimer(session);
  if (session.saving) return session.saving;
  if (session.stale) return false;
  if (!isDirty(session) || readOnlyTask(session.task)) return true;

  session.saving = saveDraft(session);
  const saved = await session.saving;
  session.saving = null;
  if (!saved) return false;
  if (state.activeEditor !== session) return false;
  if (isDirty(session) && session.timer === null) return saveChanges(session);
  fetchBoard();
  return true;
};

const saveDraft = async (session) => {
  const change = draftChanges(session);
  showSaveStatus("saving...");
  try {
    const response = await postJSON("/api/update", {
      file: session.task.file,
      expectedHash: session.task.hash,
      ...change,
    });
    const hash = response.headers.get("ETag").slice(1, -1);
    session.task = { ...session.task, hash, tags: change.tags ?? session.task.tags };
    session.body = change.content ?? session.body;
    if (state.activeEditor === session) {
      document.getElementById("discard-draft").classList.add("hidden");
      showSaveStatus("saved");
    }
    return true;
  } catch (err) {
    if (err.status === 409 && state.activeEditor === session) markStale(session);
    else showDraftError(session, `Save failed: ${err.message}`);
    return false;
  }
};

const showSaveStatus = (msg) => {
  document.getElementById("save-indicator").textContent = msg;
};

const hideModal = () => {
  if (state.activeEditor) clearSaveTimer(state.activeEditor);
  state.activeEditor = null;
  document.getElementById("modal-container").classList.add("hidden");
};

const closeModal = async () => {
  const session = state.activeEditor;
  if (!session) return;
  do {
    if (!await saveChanges(session) || state.activeEditor !== session) return;
  } while (isDirty(session));
  hideModal();
};

const safeLink = (url) => {
  // The input is already HTML-escaped. Reject controls and markup introduced
  // by earlier Markdown transforms before placing it into an attribute.
  if (/[\s<>"\\\u0000-\u001f\u007f]/.test(url) || url.startsWith("//")) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
  return !scheme || ["http", "https", "mailto"].includes(scheme.toLowerCase());
};

const renderMarkdown = (md) => {
  if (!md) return "";
  md = escapeHtml(md);
  // 1. Pre-process: Handle Tables first
  // This regex looks for a header row, a separator row, and subsequent body rows
  md = md.replace(/^\|(.+)\|\n(?:\|[\s\-\|]+\|)\n((?:\|.+\|\n?)*)/gim, (match, header, body) => {
      const parseRow = (row) => row.split('|')
          .filter(cell => cell.trim() !== '')
          .map(cell => `<td>${cell.trim()}</td>`)
          .join('');

      const headerRow = `<tr>${parseRow(header).replace(/td>/g, 'th>')}</tr>`;
      const bodyRows = body.trim().split('\n').map(row => `<tr>${parseRow(row)}</tr>`).join('');

      return `<table><thead>${headerRow}</thead><tbody>${bodyRows}</tbody></table>`;
  });
  return (
    md
      // This looks for triple backticks and wraps the content in <pre><code>
      .replace(/```(?:[a-z]+)?\n([\s\S]*?)\n```/g, '<pre><code>$1</code></pre>')
      // 2. Block Elements
      .replace(/^##### (.*$)/gim, "<h5>$1</h5>")
      .replace(/^#### (.*$)/gim, "<h4>$1</h4>")
      .replace(/^### (.*$)/gim, "<h3>$1</h3>")
      .replace(/^## (.*$)/gim, "<h2>$1</h2>")
      .replace(/^# (.*$)/gim, "<h1>$1</h1>")
      .replace(/^&gt; (.*$)/gim, "<blockquote>$1</blockquote>")

      // 3. Lists (Unordered)
      .replace(/^\s*[\-\*] (.*$)/gim, "<ul><li>$1</li></ul>")
      .replace(/<\/ul>\s*<ul>/gim, "") // Merges consecutive list items

      // 4. Inline Elements
      .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>") // Bold
      .replace(/\b_(\S(.*?)\S)_\b/g, '<u>$1</u>') // Underline
      .replace(/\*(.*?)\*/g, "<em>$1</em>") // Italics
      .replace(/`(.*?)`/g, "<code>$1</code>") // Inline code
      .replace(/~~(.*?)~~/g, "<del>$1</del>") // Strikethrough

      // 5. Links [text](url)
      .replace(
        /\[([^\]]+)\]\(([^\)]+)\)/g,
        (match, label, url) => safeLink(url)
        ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : match,
      )
      .trim()
  );
};

// The server decides each card's section with board.Section, as the TUI does.
const taskSection = (task) => task.section;

const tableSortKeys = new Set(["file", "project", "epic", "status", "tags", "lastCommit"]);
const tableCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

const tableDate = (value) => {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
};

const compareBy = ({ key, dir }) => {
  const ranks = new Map(state.columns.map((status, index) => [status, index + 1]));
  ranks.set("CONFLICT", 0);
  ranks.set("OTHER", state.columns.length + 1);
  const value = (task) => {
    if (key === "status") return ranks.get(taskSection(task));
    if (key === "lastCommit") return tableDate(task.lastCommit);
    if (key === "tags") return (task.tags || []).join(", ") || null;
    return task[key] || null;
  };
  const direction = dir === "asc" ? 1 : -1;
  return ([a, aIndex], [b, bIndex]) => {
    const av = value(a);
    const bv = value(b);
    if (av === null || bv === null) {
      return Number(av === null) - Number(bv === null) || aIndex - bIndex;
    }
    const comparison = typeof av === "number" ? av - bv : tableCollator.compare(av, bv);
    return direction * comparison || aIndex - bIndex;
  };
};

const formatAgo = (iso, now = Date.now()) => {
  const elapsed = now - Date.parse(iso);
  const seconds = Math.floor(Math.abs(elapsed) / 1000);
  if (seconds < 60) return "just now";
  const units = [[31536000, "y"], [2592000, "mo"], [86400, "d"], [3600, "h"], [60, "m"]];
  const [size, unit] = units.find(([size]) => seconds >= size);
  const label = `${Math.floor(seconds / size)}${unit}`;
  return elapsed < 0 ? `in ${label}` : `${label} ago`;
};

const latestCommitCell = (iso) => {
  const timestamp = tableDate(iso);
  if (timestamp === null) return "<td>—</td>";
  return `<td title="${escapeHtml(new Date(timestamp).toLocaleString())}">${formatAgo(iso)}</td>`;
};

const saveTableStatuses = () => {
  localStorage.setItem("mk.table.statuses", JSON.stringify([...state.activeStatuses]));
};

const renderStatusFilter = () => {
  const taskSections = new Set(state.tasks.map(taskSection));
  const statuses = new Set(state.columns);
  if (taskSections.has("CONFLICT")) statuses.add("CONFLICT");
  if (taskSections.has("OTHER")) statuses.add("OTHER");
  const count = state.activeStatuses.size;
  for (const status of state.activeStatuses) {
    if (!statuses.has(status)) state.activeStatuses.delete(status);
  }
  if (count !== state.activeStatuses.size) saveTableStatuses();

  const button = document.getElementById("status-filter-btn");
  const selected = state.activeStatuses.size;
  button.classList.toggle("ss-btn-primary", selected > 0);
  button.textContent = selected ? `Filter ▾ (${selected})` : "Filter ▾";
  button.setAttribute("aria-label", selected ? `Filter by status (${selected} selected)` : "Filter by status");

  const choices = document.getElementById("status-filter-options");
  let inputs = [...choices.querySelectorAll("input")];
  if (inputs.length !== statuses.size || [...statuses].some((status, index) => inputs[index].value !== status)) {
    const focused = inputs.includes(document.activeElement) ? document.activeElement.value : null;
    choices.innerHTML = [...statuses].map((status) =>
      `<label><input type="checkbox" value="${escapeHtml(status)}"> ${escapeHtml(status)}</label>`,
    ).join("");
    inputs = [...choices.querySelectorAll("input")];
    if (focused !== null) {
      const next = inputs.find((input) => input.value === focused) || document.getElementById("status-filter-all");
      next.focus();
    }
  }
  for (const input of inputs) input.checked = state.activeStatuses.has(input.value);
};

const renderSortHeaders = () => {
  for (const button of tableHead.querySelectorAll(".th-sort")) {
    const dir = state.tableSort?.key === button.dataset.sortKey ? state.tableSort.dir : null;
    const th = button.closest("th");
    if (dir) th.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
    else th.removeAttribute("aria-sort");
    button.querySelector(".sort-ind").textContent = dir === "asc" ? "▲" : dir === "desc" ? "▼" : "";
  }
};

const renderTable = () => {
  renderStatusFilter();
  renderSortHeaders();
  const body = document.getElementById("table-body");
  const visible = state.tasks.map((task, index) => [task, index]).filter(([task]) => isTaskVisible(task));
  const tasks = state.activeStatuses.size
    ? visible.filter(([task]) => state.activeStatuses.has(taskSection(task)))
    : visible;
  if (state.tableSort) tasks.sort(compareBy(state.tableSort));
  if (visible.length && !tasks.length) {
    body.innerHTML = '<tr><td colspan="6">No tasks match the status filter.</td></tr>';
    return;
  }
  body.innerHTML = tasks
    .map(
      ([t]) => `
          <tr data-file="${escapeHtml(t.file)}">
              <td>${escapeHtml(t.file)}</td>
              <td>${t.project ? escapeHtml(t.project) : "-"}</td>
              <td>${t.epic ? escapeHtml(t.epic) : "-"}</td>
              <td>${escapeHtml(t.status)}</td>
              <td>${escapeHtml((t.tags || []).join(", "))}</td>
              ${latestCommitCell(t.lastCommit)}
          </tr>
      `,
    )
    .join("");
  body.querySelectorAll("tr[data-file]").forEach((row) => {
    row.addEventListener("click", () => openCard(row.dataset.file));
  });
};

const renderFilters = () => {
  const n = state.pills.length;
  document.getElementById("filter-summary").innerText =
    n === 0 ? "filters" : `filters (${n})`;

  const wanted = probe();
  const qualifier = parseSearch(state.searchText).qualifier;
  for (const [kind, label] of [["project", "PROJECTS"], ["epic", "EPICS"], ["tag", "TAGS"]]) {
    const container = document.getElementById(`${kind}-filters`);
    container.classList.toggle("aside", Boolean(qualifier) && qualifier.kind !== kind);
    renderFilterGroup(container, kind, label, facets[kind], wanted);
  }
};

// `entries` are this group's facets, already ranked. A collapsed row keeps the
// first few, every selected chip and every chip matching the typed text.
const renderFilterGroup = (container, kind, label, entries, wanted = null) => {
  const active = filterSet(kind);
  const expanded = state.expandedRows.has(kind);
  let shown = entries;
  if (!expanded) {
    const kept = entries.filter(({ value }, index) =>
      index < chipsPerRow || active.has(value) || matchesProbe(wanted, kind, value));
    if (entries.length - kept.length > 1) shown = kept;
  }
  const hidden = entries.length - shown.length;
  const chips = shown.map(({ value, count }) => {
    const classes = [
      "filter-chip ss-chip",
      count === 0 ? "zero" : "",
      !active.has(value) && matchesProbe(wanted, kind, value) ? "hit" : "",
    ].filter(Boolean).join(" ");
    return `<button type="button" class="${classes}" aria-pressed="${active.has(value)}" data-kind="${kind}" data-value="${escapeHtml(value)}">${escapeHtml(value)} <small class="chip-count">${count}</small></button>`;
  });
  const toggle = hidden || expanded
    ? `<button type="button" class="filter-more ss-link-btn" data-row="${kind}" aria-expanded="${expanded}">${expanded ? "show less" : `+${hidden} more`}</button>`
    : "";

  const focused = document.activeElement;
  const held = focused && container.contains(focused) ? focused.dataset : null;
  container.innerHTML = entries.length
    ? `<span class="filter-label">${label}:</span>${chips.join("")}${toggle}`
    : "";
  if (held) {
    const chip = [...container.querySelectorAll(".filter-chip")].find((c) => c.dataset.value === held.value);
    (chip ?? container.querySelector(".filter-more"))?.focus();
  }
};

const toggleFilters = () => {
  const region = document.getElementById("filter-region");
  const collapsed = region.classList.toggle("collapsed");
  document.getElementById("filter-header").classList.toggle("collapsed", collapsed);
  localStorage.setItem("mk.filters.collapsed", collapsed ? "1" : "0");
  renderSuggestions();
};

const filtersChanged = () => {
  state.limits.clear();
  render();
};

const addFilter = (kind, value) => {
  const set = filterSet(kind);
  if (set.has(value)) return false;
  set.add(value);
  state.pills.push({ kind, value });
  filtersChanged();
  return true;
};

const removeFilter = (kind, value) => {
  if (!filterSet(kind).delete(value)) return;
  state.pills = state.pills.filter((p) => p.kind !== kind || p.value !== value);
  filtersChanged();
};

const setSearchText = (text) => {
  state.searchText = text;
  searchInput.value = text;
  state.selected = -1;
  state.keyMenu = false;
};

// Clears pills and search text. The Table status filter stays.
const clearAll = () => {
  for (const kind of filterKinds) filterSet(kind).clear();
  state.pills = [];
  setSearchText("");
  state.suggesting = false;
  filtersChanged();
};

// A short flight shows where a filter went. State never waits for it.
const flights = new Set();
const endFlights = () => {
  for (const end of [...flights]) end();
};
const rectOf = (element) => element?.getBoundingClientRect?.() ?? null;

const fly = (from, target, label, { hide = false, delay = 0 } = {}) => {
  if (!from || !target || !window.matchMedia) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const to = rectOf(target);
  const ghost = document.createElement("span");
  if (!to || !ghost.animate) return;
  ghost.className = "filter-ghost";
  ghost.textContent = label;
  ghost.setAttribute("aria-hidden", "true");
  document.body.appendChild(ghost);
  // Not visibility: hidden, which would blur a chip the keyboard is on.
  if (hide) target.style.opacity = "0";

  let animation;
  const end = () => {
    if (!flights.delete(end)) return;
    animation?.cancel();
    ghost.remove();
    if (hide) target.style.opacity = "";
  };
  flights.add(end);
  const at = ({ left, top }) => ({ left: `${left}px`, top: `${top}px`, transform: "scale(1)" });
  const middle = { left: (from.left + to.left) / 2, top: (from.top + to.top) / 2 };
  animation = ghost.animate(
    [at(from), { ...at(middle), transform: "scale(1.18)", offset: 0.5 }, at(to)],
    { duration: 460, delay, easing: "cubic-bezier(.45,.05,.25,1)", fill: "both" },
  );
  animation.finished.then(end, end);
};

const chipFor = (kind, value) =>
  [...document.querySelectorAll(".filter-chip")].find((c) => c.dataset.kind === kind && c.dataset.value === value);
const pillFor = (kind, value) =>
  [...document.querySelectorAll(".pill")].find((p) => p.dataset.kind === kind && p.dataset.value === value);
const filtersCollapsed = () => document.getElementById("filter-region").classList.contains("collapsed");

// Where a filter lives in the panel: its chip, or the header when it is not on show.
const flyToPanel = (from, kind, value, delay = 0) => {
  const chip = filtersCollapsed() ? null : chipFor(kind, value);
  fly(from, chip ?? document.getElementById("filter-header"), value, { hide: Boolean(chip), delay });
};

// Adds a filter, flying it from `source` (a chip or card label) to its new pill.
// Without a source it was typed, so it flies from the pill to the panel.
const pickFilter = (kind, value, source) => {
  const from = rectOf(source);
  if (!addFilter(kind, value)) return false;
  const pill = pillFor(kind, value);
  if (source) fly(from, pill, value, { hide: true });
  else flyToPanel(rectOf(pill), kind, value);
  return true;
};

const dropFilter = (kind, value) => {
  const from = rectOf(pillFor(kind, value));
  removeFilter(kind, value);
  flyToPanel(from, kind, value);
};

const resetSearch = () => {
  const leaving = state.pills.map((pill) => ({ ...pill, from: rectOf(pillFor(pill.kind, pill.value)) }));
  clearAll();
  leaving.forEach(({ kind, value, from }, index) => flyToPanel(from, kind, value, index * 60));
};

let pillsMarkup = "";
const setText = (id, text) => {
  const element = document.getElementById(id);
  // Rewriting a live region with the same text can announce it again.
  if (element.textContent !== text) element.textContent = text;
};

const renderSearch = () => {
  const markup = state.pills
    .map(({ kind, value }, index) =>
      `<span class="pill" data-kind="${kind}" data-value="${escapeHtml(value)}"><span><span class="pill-kind">${kind}:</span>${escapeHtml(value)}</span><button type="button" data-remove="${index}" aria-label="Remove ${kind} ${escapeHtml(value)}">×</button></span>`)
    .join("");
  if (markup !== pillsMarkup) {
    document.getElementById("pills").innerHTML = markup;
    pillsMarkup = markup;
  }
  searchInput.setAttribute("placeholder", state.pills.length ? "add more…" : "search, or type project: epic: tag:");
  const total = state.tasks.length;
  setText("search-tally", isFiltering() ? `${state.tasks.filter(isTaskVisible).length} of ${total}` : `${total} ${total === 1 ? "task" : "tasks"}`);
  document.getElementById("search-clear").classList.toggle("hidden", !state.pills.length && !state.searchText);
};

// Whether the chips can be seen below the sticky header.
const panelInView = () => {
  if (filtersCollapsed()) return false;
  const panel = rectOf(document.getElementById("filter-region"));
  const top = rectOf(document.getElementById("page-top"));
  return !panel || !top || panel.bottom > Math.max(top.bottom, 0) + 40;
};

// While the chips are on screen they are the suggestions; the list is for when
// they are not, and for the qualifier names on an empty box.
const renderSuggestions = () => {
  const { qualifier } = parseSearch(state.searchText);
  const typed = Boolean(state.searchText.trim());
  const inPanel = panelInView();
  let options = suggestionOptions();
  if (!inPanel) options = options.slice(0, 7);
  state.options = options;
  state.selected = Math.min(state.selected, options.length - 1);

  const open = state.suggesting &&
    (typed ? !inPanel && (options.length > 0 || Boolean(qualifier)) : state.keyMenu);
  // With the list closed the chips are the suggestions, and the ringed one is
  // the first unless an arrow key moved the ring.
  const target = state.suggesting && typed && !open ? options[Math.max(state.selected, 0)] : undefined;
  state.highlighted = open ? options[state.selected] : target;
  for (const chip of document.querySelectorAll(".filter-chip")) {
    chip.classList.toggle("next", chip.dataset.kind === target?.kind && chip.dataset.value === target?.value);
  }

  const noMatch = qualifier && !options.length
    ? `no ${qualifier.kind} matches “${qualifier.partial}”`
    : "";
  let hint = "";
  if (target) {
    hint = `enter adds <b>${target.kind}: ${escapeHtml(target.value)}</b>${options.length > 1 ? " · ↑↓" : ""}`;
  } else if (state.suggesting && !open) {
    hint = escapeHtml(noMatch);
  }
  const hintElement = document.getElementById("search-hint");
  if (hintElement.innerHTML !== hint) hintElement.innerHTML = hint;

  document.getElementById("suggest-menu").classList.toggle("hidden", !open);
  searchInput.setAttribute("aria-expanded", String(open));
  if (open && state.selected >= 0) searchInput.setAttribute("aria-activedescendant", `suggestion-${state.selected}`);
  else searchInput.removeAttribute("aria-activedescendant");

  document.getElementById("suggestions").innerHTML = open
    ? options.map((option, index) => {
        const label = option.key
          ? `<span>${option.key}:</span><span>${option.count} values</span>`
          : `<span><span class="suggestion-kind">${option.kind}:</span> ${escapeHtml(option.value)}</span><span>${option.count}</span>`;
        return `<div role="option" id="suggestion-${index}" class="suggestion" aria-selected="${index === state.selected}" data-option="${index}">${label}</div>`;
      }).join("")
    : "";
  setText("suggest-note", !open ? ""
    : noMatch || (qualifier ? "↑↓ choose · tab or enter adds the filter"
      : typed ? "tab adds a filter · enter keeps the text search"
      : "or just type to search"));
};

// Turns a suggestion into a pill, taking the typed word or qualifier with it.
const acceptSuggestion = (option) => {
  if (option.key) {
    setSearchText(`${option.key}:`);
    state.selected = 0;
    state.suggesting = true;
    filtersChanged();
  } else {
    const source = panelInView() ? chipFor(option.kind, option.value) : null;
    const { qualifier } = parseSearch(state.searchText);
    const rest = (qualifier
      ? state.searchText.slice(0, qualifier.start)
      : state.searchText.replace(/\S+\s*$/, "")).trim();
    setSearchText(rest && `${rest} `);
    state.suggesting = false;
    if (!pickFilter(option.kind, option.value, source)) filtersChanged();
  }
  searchInput.focus?.();
};

// The qualifier's value when it has been typed out in full and then spaced.
const typedQualifierValue = () => {
  const { qualifier } = parseSearch(state.searchText);
  if (!qualifier || !/\s$/.test(state.searchText)) return null;
  const typed = goLower(qualifier.partial);
  const values = facets[qualifier.kind].map((entry) => entry.value);
  // A space may still be leading to a longer value.
  if (values.some((value) => goLower(value).startsWith(`${typed} `))) return null;
  const value = values.find((v) => v === qualifier.partial) ?? values.find((v) => goLower(v) === typed);
  return value === undefined ? null : { kind: qualifier.kind, value };
};

const startSuggesting = () => {
  state.suggesting = true;
  state.selected = parseSearch(state.searchText).qualifier ? 0 : -1;
};

const handleSearchInput = () => {
  state.searchText = searchInput.value;
  state.keyMenu = false;
  startSuggesting();
  const option = typedQualifierValue();
  if (option) acceptSuggestion(option);
  else filtersChanged();
};

const moveSelection = (step) => {
  if (!state.searchText.trim()) state.keyMenu = true;
  if (!state.suggesting) {
    startSuggesting();
    renderSuggestions();
  }
  const count = state.options.length || (state.keyMenu ? filterKinds.length : 0);
  if (!count) state.selected = -1;
  else if (state.selected < 0) state.selected = step > 0 ? 0 : count - 1;
  else state.selected = (state.selected + step + count) % count;
  renderSuggestions();
};

const dialogOpen = () => !document.getElementById("modal-container").classList.contains("hidden");

const handleSearchKey = (event) => {
  if (event.isComposing) return;
  const option = state.highlighted;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveSelection(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Tab" && !event.shiftKey) {
    if (!state.suggesting || !state.searchText.trim() || !state.options.length) return;
    event.preventDefault();
    acceptSuggestion(option ?? state.options[0]);
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (option) acceptSuggestion(option);
    else searchInput.blur?.();
  } else if (event.key === "Backspace" && !searchInput.value && state.pills.length) {
    event.preventDefault();
    state.suggesting = false;
    const newest = state.pills.at(-1);
    dropFilter(newest.kind, newest.value);
  } else if (event.key === "Escape") {
    // The status menu and the card dialog have first claim; let it bubble.
    if (dialogOpen() || !statusMenu.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    if (searchInput.value) {
      setSearchText("");
      state.suggesting = false;
      filtersChanged();
    } else if (state.keyMenu) {
      state.keyMenu = false;
      state.suggesting = false;
      renderSuggestions();
    } else if (state.pills.length) {
      resetSearch();
    } else {
      searchInput.blur?.();
    }
  }
};

if (localStorage.getItem("mk.filters.collapsed") === "1") {
  document.getElementById("filter-region").classList.add("collapsed");
  document.getElementById("filter-header").classList.add("collapsed");
}

const readTablePreference = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
};

const savedSort = readTablePreference("mk.table.sort");
if (tableSortKeys.has(savedSort?.key) && ["asc", "desc"].includes(savedSort.dir)) {
  state.tableSort = { key: savedSort.key, dir: savedSort.dir };
}
const savedStatuses = readTablePreference("mk.table.statuses");
if (Array.isArray(savedStatuses)) {
  state.activeStatuses = new Set(savedStatuses.filter((status) => typeof status === "string"));
}

// The page's Content-Security-Policy blocks inline handlers, so wire controls here.
const listen = (id, type, handler) => document.getElementById(id).addEventListener(type, handler);
listen("view-kanban", "click", () => setView("kanban"));
listen("view-table", "click", () => setView("table"));
listen("theme", "click", () => toggleTheme());
listen("filter-header", "click", () => toggleFilters());

const searchInput = document.getElementById("search");
listen("search", "input", () => handleSearchInput());
listen("search", "keydown", (event) => handleSearchKey(event));
listen("search", "focus", () => {
  if (!state.searchText) return;
  startSuggesting();
  renderSuggestions();
});
listen("search", "blur", () => {
  state.suggesting = false;
  state.keyMenu = false;
  renderSuggestions();
});
// Presses on the bar, the list and the chips must not take focus from the input.
for (const id of ["search-bar", "suggest-menu", "filter-region"]) {
  listen(id, "mousedown", (event) => {
    if (event.target === searchInput) return;
    event.preventDefault();
    if (id === "search-bar" && !event.target.closest("button")) searchInput.focus?.();
  });
}
listen("pills", "click", (event) => {
  const button = event.target.closest("[data-remove]");
  if (!button) return;
  const held = document.activeElement === button;
  const { kind, value } = state.pills[Number(button.dataset.remove)];
  dropFilter(kind, value);
  if (held) searchInput.focus?.();
});
listen("search-clear", "click", (event) => {
  const held = document.activeElement === event.target;
  resetSearch();
  if (held) searchInput.focus?.();
});
listen("suggestions", "click", (event) => {
  const option = event.target.closest("[data-option]");
  if (option) acceptSuggestion(state.options[Number(option.dataset.option)]);
});
listen("filter-region", "click", (event) => {
  const more = event.target.closest(".filter-more");
  if (more) {
    const { row } = more.dataset;
    if (!state.expandedRows.delete(row)) state.expandedRows.add(row);
    render();
    return;
  }
  const chip = event.target.closest(".filter-chip");
  if (!chip) return;
  const { kind, value } = chip.dataset;
  if (filterSet(kind).has(value)) dropFilter(kind, value);
  else if (chip.classList.contains("hit")) acceptSuggestion({ kind, value });
  else pickFilter(kind, value, chip);
});
listen("kanban-view", "click", (event) => {
  const button = event.target.closest("[data-page]");
  if (button) pageColumn(button.closest(".column").dataset.status, button.dataset.page);
});
window.addEventListener("scroll", () => {
  if (state.suggesting) renderSuggestions();
});
listen("modal-overlay", "click", () => closeModal());
listen("modal-dialog", "click", (event) => event.stopPropagation());
listen("copy-path-btn", "click", () => copyFilePath());
listen("discard-draft", "click", () => hideModal());
listen("close-btn", "click", () => closeModal());
listen("tab-preview", "click", () => switchTab("preview"));
listen("tab-edit", "click", () => switchTab("edit"));
listen("markdown-editor", "input", () => handleEdit());
listen("tag-add-input", "keydown", (event) => {
  if (event.key === "Enter") addTag(event.target.value);
});

const tableHead = document.getElementById("table-head");
const statusButton = document.getElementById("status-filter-btn");
const statusMenu = document.getElementById("status-filter-menu");
const setStatusMenuOpen = (open) => {
  statusMenu.hidden = !open;
  statusButton.setAttribute("aria-expanded", String(open));
};

tableHead.addEventListener("click", (event) => {
  const sortButton = event.target.closest(".th-sort");
  if (sortButton) {
    const key = sortButton.dataset.sortKey;
    const current = state.tableSort;
    if (current?.key !== key) state.tableSort = { key, dir: "asc" };
    else state.tableSort = current.dir === "asc" ? { key, dir: "desc" } : null;
    localStorage.setItem("mk.table.sort", JSON.stringify(state.tableSort));
    renderTable();
  } else if (event.target === statusButton) {
    setStatusMenuOpen(statusMenu.hidden);
    if (!statusMenu.hidden) document.getElementById("status-filter-all").focus();
  } else if (event.target.id === "status-filter-all") {
    state.activeStatuses.clear();
    saveTableStatuses();
    renderTable();
  }
});

statusMenu.addEventListener("change", (event) => {
  const { checked, value } = event.target;
  if (checked) state.activeStatuses.add(value);
  else state.activeStatuses.delete(value);
  saveTableStatuses();
  renderTable();
});

document.addEventListener("click", (event) => {
  if (event.target !== statusButton && !statusMenu.contains(event.target)) setStatusMenuOpen(false);
});

const setView = (view) => {
  if (view === state.view) return;
  if (state.view === "table") setStatusMenuOpen(false);
  state.view = view;
  render();
};

const toggleView = () => setView(state.view === "kanban" ? "table" : "kanban");

// Same storage key as syntax-syllogism.com; the head script applies it on load.
const toggleTheme = () => {
  const dark = document.documentElement.classList.toggle("dark");
  try {
    localStorage.setItem("theme", dark ? "dark" : "light");
  } catch {}
};

let boardRequest = 0;
const fetchBoard = async () => {
  const request = ++boardRequest;
  try {
    const res = await fetch("/api/board");
    if (!res.ok) throw new Error(`Board request failed (${res.status})`);
    const data = await res.json();
    if (request !== boardRequest) return;
    state.tasks = data.tasks || [];
    state.columns = data.columns || [];
    state.docsDir = data.docsDir || "";
    refreshActiveCard();
    render();
    showStatus("synced");
  } catch (err) {
    if (request !== boardRequest) return;
    console.error(err);
    showStatus("error");
  }
};

const refreshActiveCard = () => {
  const session = state.activeEditor;
  if (!session || session.saving || session.stale) return;
  const task = state.tasks.find((t) => t.file === session.task.file);
  if (task?.hash === session.task.hash) return;
  if (isDirty(session)) {
    markStale(session);
  } else if (task) {
    clearSaveTimer(session);
    loadCard(task, state.activeTab);
  } else {
    hideModal();
  }
};

const showStatus = (msg) => {
  const status = document.getElementById("sync-status");
  status.classList.remove("ss-busy", "ss-error");

  if (msg === "error") {
    status.innerText = "SERVER DISCONNECTED";
    status.classList.add("ss-error");
  } else if (msg.startsWith("error:")) {
    status.innerText = msg.slice("error:".length).trim();
    status.classList.add("ss-error");
  } else {
    status.innerText = msg;
    if (msg === "syncing") status.classList.add("ss-busy");
  }
};

const evtSource = new EventSource("/api/events");
evtSource.onmessage = (event) => {
  if (event.data === "update") {
    showStatus("syncing");
    fetchBoard();
  }
};
evtSource.onopen = fetchBoard;
evtSource.onerror = () => {
  showStatus("error");
};

const isTextField = (element) =>
  Boolean(element?.isContentEditable) ||
  ["TEXTAREA", "SELECT"].includes(element?.tagName) ||
  (element?.tagName === "INPUT" && !["checkbox", "radio", "button"].includes(element.getAttribute("type")));

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !statusMenu.hidden) {
    setStatusMenuOpen(false);
    statusButton.focus();
    return;
  }
  if (dialogOpen()) {
    if (e.key === "Escape") closeModal();
    return;
  }
  if (e.key === "Escape") {
    if (state.pills.length || state.searchText) resetSearch();
  } else if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !isTextField(e.target)) {
    e.preventDefault();
    window.scrollTo?.({ top: 0 });
    searchInput.focus?.();
  }
});

fetchBoard();
