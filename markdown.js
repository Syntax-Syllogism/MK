// HTML escaping and the card preview's Markdown renderer. No DOM.

const escapeHtml = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const safeLink = (url) => {
  // The input is already HTML-escaped. Reject controls, markup introduced by
  // earlier Markdown transforms and held code before placing it into an
  // attribute.
  if (/[\s<>"\\\u0000-\u001f\u007f]/.test(url) || url.startsWith("//")) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
  return !scheme || ["http", "https", "mailto"].includes(scheme.toLowerCase());
};

const renderMarkdown = (md) => {
  if (!md) return "";
  // Code is held aside while the other passes run, so they cannot read it as
  // Markdown. Its placeholder is a number between NULs, which card text cannot
  // forge: the card's own NULs are replaced first.
  const code = [];
  const hold = (html) => `\u0000${code.push(html) - 1}\u0000`;
  md = escapeHtml(md.replaceAll("\u0000", "\ufffd"))
    // Fenced blocks open and close on their own lines; the closing fence is at
    // least as long as the opening one.
    .replace(
      /^[ \t]*(`{3,})[^`\n]*\n(?:([\s\S]*?)\n)??[ \t]*\1`*[ \t]*$/gm,
      (_, fence, body = "") => hold(`<pre><code>${body}</code></pre>`),
    )
    // An inline span closes with as many backticks as opened it.
    .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, ticks, body) => hold(`<code>${body}</code>`));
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
      .replace(/~~(.*?)~~/g, "<del>$1</del>") // Strikethrough

      // 5. Links [text](url)
      .replace(
        /\[([^\]]+)\]\(([^\)]+)\)/g,
        (match, label, url) => safeLink(url)
        ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : match,
      )
      .trim()
      // 6. Put the code back, last.
      .replace(/\u0000(\d+)\u0000/g, (_, index) => code[index])
  );
};

// The tests import this file; in the page it is a plain script.
if (typeof module !== "undefined") {
  module.exports = { escapeHtml, renderMarkdown };
}
