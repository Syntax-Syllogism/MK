// Table view sorting and date labels. No DOM and no page state.

const tableSortKeys = new Set(["file", "project", "epic", "status", "tags", "lastCommit"]);
const tableCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

const tableDate = (value) => {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
};

// A comparator for [task, serverIndex] pairs. Missing values sort last in both
// directions, and ties keep the server's order.
const compareBy = ({ key, dir }, columns) => {
  const ranks = new Map(columns.map((status, index) => [status, index + 1]));
  ranks.set("CONFLICT", 0);
  ranks.set("OTHER", columns.length + 1);
  const value = (task) => {
    if (key === "status") return ranks.get(task.section);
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

// The tests import this file; in the page it is a plain script.
if (typeof module !== "undefined") {
  module.exports = { compareBy, formatAgo, tableDate };
}
