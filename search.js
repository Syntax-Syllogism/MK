// Text search, filter facets and suggestions. No DOM and no page state: the
// caller passes what each function reads.

const filterKinds = ["project", "epic", "tag"];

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
const queryTerms = (text) => parseSearch(text).query.split(/\s+/).filter(Boolean);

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

// The filter groups this task fails. `selected` maps each kind to a Set.
const failedKinds = (t, selected) =>
  filterKinds.filter((kind) => {
    const set = selected[kind];
    return set.size > 0 && !taskValues(t, kind).some((value) => set.has(value));
  });

// Every value on the board, per group. `count` is what the chip shows: tasks
// matching the text and the other groups' selections. `ranked` ignores the text,
// so rows do not reshuffle on every keystroke. `compare` breaks ties by name.
const collectFacets = (tasks, selected, terms, compare) => {
  const groups = { project: new Map(), epic: new Map(), tag: new Map() };
  for (const t of tasks) {
    const failed = failedKinds(t, selected);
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
        (a, b) => b.ranked - a.ranked || b.total - a.total || compare(a.value, b.value),
      ),
    ]),
  );
};

// What the typed text is looking for among the filter values: the qualifier's
// partial value, or a last word of two or more characters.
const probe = (searchText) => {
  const { query, qualifier } = parseSearch(searchText);
  if (qualifier) return { kinds: [qualifier.kind], needle: goLower(qualifier.partial) };
  const word = goLower(query.trim().split(/\s+/).pop());
  return [...word].length >= 2 ? { kinds: filterKinds, needle: word } : null;
};

const matchesProbe = (wanted, kind, value) =>
  Boolean(wanted) && wanted.kinds.includes(kind) && goLower(value).includes(wanted.needle);

const suggestionOptions = (searchText, facets, selected) => {
  if (!searchText.trim()) {
    return filterKinds.map((key) => ({ key, count: facets[key].length }));
  }
  const wanted = probe(searchText);
  if (!wanted) return [];
  const exact = parseSearch(searchText).qualifier
    ? (option) => goLower(option.value) === wanted.needle
    : () => false;
  const prefix = (option) => goLower(option.value).startsWith(wanted.needle);
  return wanted.kinds
    .flatMap((kind) =>
      facets[kind]
        .filter(({ value }) => !selected[kind].has(value) && matchesProbe(wanted, kind, value))
        .map(({ value, count }) => ({ kind, value, count })),
    )
    .sort((a, b) => exact(b) - exact(a) || prefix(b) - prefix(a) || b.count - a.count);
};

// The tests import this file; in the page it is a plain script.
if (typeof module !== "undefined") {
  module.exports = {
    collectFacets,
    failedKinds,
    goLower,
    matchesText,
    parseSearch,
    probe,
    queryTerms,
    suggestionOptions,
  };
}
