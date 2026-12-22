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
};

const render = () => {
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
};

const escapeHtml = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const renderCard = (t) => {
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

  return `
  <div class="card ss-card ss-interactive${t.status === "CONFLICT" ? " conflict" : ""}"
       data-file="${escapeHtml(t.file)}"
       draggable="${t.status !== "CONFLICT"}">
      ${t.project ? `<div class="card-project">${escapeHtml(t.project)}</div>` : ""}
      <div class="card-epic">${t.status === "CONFLICT" ? "!!! GIT CONFLICT" : t.parseError ? "!!! PARSE ERROR" : t.epic ? escapeHtml(t.epic) : "NO EPIC"}</div>
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-tags">
          ${(t.tags || []).map((tag) => `<span class="ss-tag">${escapeHtml(tag)}</span>`).join("")}
      </div>
      ${dependencySection}
  </div>
`;
};

const renderColumn = (section) => {
  return `
    <div class="column" data-status="${escapeHtml(section.name)}">
      <div class="column-header ss-label">${escapeHtml(section.name)}</div>
      <div class="card-list" data-droppable="${section.droppable}">
        ${section.tasks.map(renderCard).join("")}
      </div>
    </div>
  `;
};

const renderKanban = () => {
  const container = document.getElementById("kanban-view");
  const conflicts = state.tasks.filter((t) => t.status === "CONFLICT");
  const known = new Set(state.columns);
  const others = state.tasks.filter(
    (t) => t.status !== "CONFLICT" && (t.parseError || !known.has(t.status)),
  );

  const sections = [];
  if (conflicts.length)
    sections.push({ name: "CONFLICT", tasks: conflicts.filter(isTaskVisible), droppable: false });
  for (const col of state.columns) {
    sections.push({
      name: col,
      tasks: state.tasks.filter((t) => !t.parseError && t.status === col).filter(isTaskVisible),
      droppable: true,
    });
  }
  if (others.length)
    sections.push({ name: "OTHER", tasks: others.filter(isTaskVisible), droppable: false });

  container.innerHTML = sections.map(renderColumn).join("");
  attachCardListeners(container);
};

const attachCardListeners = (container) => {
  container.querySelectorAll(".card").forEach((card) => {
    card.addEventListener("click", (event) => {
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

const isTaskVisible = (t) => {
  const projectMatch =
    state.activeProjects.size === 0 ||
    (t.project && state.activeProjects.has(t.project));
  const epicMatch =
    state.activeEpics.size === 0 ||
    state.activeEpics.has(t.epic || "NO EPIC");
  const tagMatch =
    state.activeTags.size === 0 ||
    (t.tags || []).some((tag) => state.activeTags.has(tag));
  return projectMatch && epicMatch && tagMatch;
};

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
  try {
    await postJSON("/api/drop", dropRequest(task, newStatus, before?.dataset.file, last?.dataset.file));
    await fetchBoard();
  } catch (err) {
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

const copyFilePath = async () => {
  if (!state.activeEditor) return;
  const fullPath = state.docsDir
    ? `${state.docsDir}/${state.activeEditor.task.file}`
    : state.activeEditor.task.file;

  try {
    await navigator.clipboard.writeText(fullPath);
  } catch (err) {
    console.error("Copy failed:", err);
    return;
  }

  const btn = document.getElementById("copy-path-btn");
  const original = btn.textContent;
  btn.textContent = "copied!";
  setTimeout(() => {
    btn.textContent = original;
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

const taskSection = (task) => {
  if (task.status === "CONFLICT") return "CONFLICT";
  if (!task.parseError && state.columns.includes(task.status)) return task.status;
  return "OTHER";
};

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
  const n =
    state.activeProjects.size + state.activeEpics.size + state.activeTags.size;
  document.getElementById("filter-summary").innerText =
    n === 0 ? "filters" : `filters (${n})`;
  document.getElementById("filter-clear").style.display =
    n === 0 ? "none" : "";

  const projectContainer = document.getElementById("project-filters");
  const epicContainer = document.getElementById("epic-filters");
  const tagContainer = document.getElementById("tag-filters");
  const allProjects = new Set();
  const allEpics = new Set();
  const allTags = new Set();

  state.tasks.forEach((t) => {
    if (t.project) allProjects.add(t.project);
    allEpics.add(t.epic || "NO EPIC");
    (t.tags || []).forEach((tag) => allTags.add(tag));
  });

  renderFilterGroup(projectContainer, "PROJECTS", allProjects, state.activeProjects);
  renderFilterGroup(epicContainer, "EPICS", allEpics, state.activeEpics);
  renderFilterGroup(tagContainer, "TAGS", allTags, state.activeTags);
};

const renderFilterGroup = (container, label, values, active) => {
  container.innerHTML = values.size
    ? `<span class="filter-label">${label}:</span>` +
      [...values].sort().map((value) =>
        `<button type="button" class="filter-chip ss-chip" aria-pressed="${active.has(value)}" data-value="${escapeHtml(value)}">${escapeHtml(value)}</button>`
      ).join("")
    : "";
  container.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const value = chip.dataset.value;
      if (active.has(value)) active.delete(value);
      else active.add(value);
      render();
    });
  });
};

const toggleFilters = () => {
  const region = document.getElementById("filter-region");
  const collapsed = region.classList.toggle("collapsed");
  document.getElementById("filter-header").classList.toggle("collapsed", collapsed);
  localStorage.setItem("mk.filters.collapsed", collapsed ? "1" : "0");
};

const clearFilters = () => {
  state.activeProjects.clear();
  state.activeEpics.clear();
  state.activeTags.clear();
  render();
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

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !statusMenu.hidden) {
    setStatusMenuOpen(false);
    statusButton.focus();
    return;
  }
  if (
    e.key === "Escape" &&
    !document
      .getElementById("modal-container")
      .classList.contains("hidden")
  ) {
    closeModal();
  }
});

fetchBoard();
