// Pure helpers for the computer-controller web-scraping acceptance (row 300,
// scripts/acceptance/computer-controller-web-scraping.mjs; specs/computer-use.md, Acceptance 14):
// the deterministic fixture page and its known values, a parser for the in-app browser's
// domSnapshot() (Playwright's AI/ARIA tree), the WebFetch extraction-prompt parser, an independent
// HTML reading of the public page, and the comparisons the receipt records. No I/O here.

/** The known values the fixture page shows. The last inventory row is added by a page script. */
export const FIXTURE_INVENTORY = [
  ["A-100", "Hex bolt M6", "240", "$0.18"],
  ["B-205", "Flat washer 6 mm", "1,150", "$0.04"],
  ["C-310", "Lock nut M6", "385", "$0.11"],
  ["D-415", "Threaded rod M6 x 1 m", "12", "$2.75"],
];
export const FIXTURE_INVENTORY_HEADER = ["SKU", "Part", "Quantity", "Unit price"];
export const FIXTURE_SUPPLIERS = ["Northwind Fasteners", "Contoso Metals", "Fabrikam Tools"];
/** The inventory row the page script renders after load (absent from the HTML source). */
export const SCRIPT_RENDERED_SKU = "D-415";

const escapeHtml = (value) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const tableRow = (cells) => `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`;

/** The fixture page: static rows in HTML, the last row rendered by script, and a supplier list. */
export function fixturePageHtml() {
  const staticRows = FIXTURE_INVENTORY.filter(([sku]) => sku !== SCRIPT_RENDERED_SKU).map(tableRow).join("");
  const scripted = FIXTURE_INVENTORY.find(([sku]) => sku === SCRIPT_RENDERED_SKU);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Parts inventory fixture</title>
<style>body{font:16px sans-serif;margin:24px}table{border-collapse:collapse}td,th{border:1px solid #999;padding:4px 10px}</style></head>
<body><h1>Parts inventory</h1>
<table id="inventory" aria-label="Parts inventory"><thead><tr>${FIXTURE_INVENTORY_HEADER.map((cell) => `<th>${escapeHtml(cell)}</th>`).join("")}</tr></thead>
<tbody>${staticRows}</tbody></table>
<h2>Suppliers</h2>
<ul id="suppliers" aria-label="Suppliers">${FIXTURE_SUPPLIERS.map((name) => `<li>${escapeHtml(name)}</li>`).join("")}</ul>
<script>{ const row = document.querySelector("#inventory tbody").insertRow(); for (const value of ${JSON.stringify(scripted)}) row.insertCell().textContent = value; }</script>
</body></html>`;
}

// One line of the AI/ARIA snapshot: `- role "name" [attr] [ref=e1]: inline text` (name, attributes
// and inline text optional). Names are JSON-style quoted strings.
const SNAPSHOT_LINE = /^(\s*)- ([A-Za-z]+)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]]*\])*)(?::(?: (.*))?)?$/u;

function unquote(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value.slice(1, -1);
  }
}

/** Parses the snapshot text into a tree of { role, name, text, children }. Unknown lines are kept as text. */
export function parseAriaSnapshot(snapshot) {
  const root = { role: "root", children: [], indent: -1 };
  const stack = [root];
  for (const raw of String(snapshot ?? "").split("\n")) {
    if (!raw.trim()) continue;
    const match = SNAPSHOT_LINE.exec(raw);
    const indent = raw.length - raw.trimStart().length;
    while (stack.length > 1 && stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1);
    if (!match) {
      // `- text: value` or a continuation line: text belongs to the enclosing node.
      const text = raw.trim().replace(/^- (?:text: )?/u, "");
      parent.children.push({ role: "text", text, children: [], indent });
      continue;
    }
    const [, , role, quoted, , inline] = match;
    const node = { role, name: unquote(quoted), text: inline?.trim() || undefined, children: [], indent };
    if (role === "text" && node.text === undefined && node.name !== undefined) node.text = node.name;
    parent.children.push(node);
    stack.push(node);
  }
  return root;
}

function* walk(node) {
  yield node;
  for (const child of node.children) yield* walk(child);
}

/** A node's visible value: its accessible name, else its inline text, else its text children joined. */
export function nodeValue(node) {
  if (node.name !== undefined && node.name !== "") return node.name;
  if (node.text !== undefined) return node.text;
  return node.children.filter((child) => child.role === "text").map((child) => child.text).join(" ").trim();
}

/** The data rows of the table named `tableName`: each row's cell values, header rows skipped. */
export function tableRowsFromSnapshot(tree, tableName) {
  const table = [...walk(tree)].find((node) => node.role === "table" && node.name === tableName);
  if (!table) return undefined;
  const rows = [];
  for (const row of walk(table)) {
    if (row.role !== "row") continue;
    if (row.children.some((child) => child.role === "columnheader")) continue;
    const cells = row.children.filter((child) => child.role === "cell" || child.role === "gridcell").map(nodeValue);
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/** The items of the list named `listName`. */
export function listItemsFromSnapshot(tree, listName) {
  const list = [...walk(tree)].find((node) => node.role === "list" && node.name === listName);
  if (!list) return undefined;
  return list.children.filter((child) => child.role === "listitem").map(nodeValue);
}

/** Groups a flat list of cell texts into rows of `width`. */
export function chunkCells(cells, width) {
  const rows = [];
  for (let index = 0; index < cells.length; index += width) rows.push(cells.slice(index, index + width).map((cell) => cell.trim()));
  return rows;
}

/** One comparison for the receipt: what was expected, what was extracted, and whether they match. */
export function compare(label, expected, actual) {
  return { label, expected, actual, match: JSON.stringify(expected) === JSON.stringify(actual) };
}

const WEBFETCH_CONTENT_START = "Web page content:\n---\n";

/**
 * The page markdown and the prompt from WebFetch's extraction request
 * (apps/orvlet-cli/packages/core/src/tool/handlers/webfetch-processing.ts, buildProcessingPrompt).
 */
export function parseWebFetchProcessingPrompt(text, prompt) {
  const value = String(text ?? "");
  const start = value.indexOf(WEBFETCH_CONTENT_START);
  if (start < 0) return undefined;
  const end = value.lastIndexOf(`\n---\n\n${prompt}`);
  if (end < start) return undefined;
  return { markdown: value.slice(start + WEBFETCH_CONTENT_START.length, end) };
}

const normalize = (value) => String(value ?? "").replace(/\s+/gu, " ").trim();

/**
 * First heading, first prose line and the links of the markdown WebFetch produced. WebFetch's
 * converter writes each block on its own line, not always separated by a blank line.
 */
export function extractFromMarkdown(markdown) {
  const lines = String(markdown ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const headingLine = lines.find((line) => /^#{1,6}\s+\S/u.test(line));
  const heading = headingLine ? normalize(headingLine.replace(/^#{1,6}\s+/u, "")) : undefined;
  const paragraph = lines.find((line) => !/^#{1,6}\s/u.test(line) && !/^\[[^\]]*\]\([^)]*\)$/u.test(line) && !/^([-*+]|\d+\.)\s/u.test(line) && /[a-z]{3,}/iu.test(line));
  const links = [...String(markdown ?? "").matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/gu)].map((match) => ({ text: normalize(match[1]), href: match[2] }));
  return { heading, firstParagraph: paragraph === undefined ? undefined : normalize(paragraph), links };
}

const decodeEntities = (value) =>
  value
    .replace(/&nbsp;/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gu, "&");
const stripTags = (value) => normalize(decodeEntities(value.replace(/<[^>]*>/gu, " ")));

/**
 * Independent ground truth from the raw HTML the harness fetched itself: the heading (the <h1>, or
 * the <title> when the page has no <h1>, which is what WebFetch's distiller puts first), the first
 * <p> and the links.
 */
export function extractFromHtml(html) {
  const source = String(html ?? "");
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(source)?.[1];
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/iu.exec(source)?.[1];
  const paragraph = /<p\b[^>]*>([\s\S]*?)(?:<\/p>|<p\b|<\/body>)/iu.exec(source)?.[1];
  const links = [...source.matchAll(/<a\b[^>]*\bhref="?([^"\s>]*)"?[^>]*>([\s\S]*?)<\/a>/giu)].map((match) => ({ text: stripTags(match[2]), href: decodeEntities(match[1]) }));
  const heading = h1 ?? title;
  return {
    title: title === undefined ? undefined : stripTags(title),
    hasH1: h1 !== undefined,
    heading: heading === undefined ? undefined : stripTags(heading),
    firstParagraph: paragraph === undefined ? undefined : stripTags(paragraph),
    links,
  };
}

/** The JSON value written right after `marker` in a tool result (`MARKER:<json>`), or undefined. */
export function jsonAfterMarker(text, marker) {
  const value = String(text ?? "");
  const offset = value.indexOf(marker);
  if (offset < 0) return undefined;
  const start = offset + marker.length;
  const open = value[start];
  if (open === '"') {
    const match = /^"(?:[^"\\]|\\.)*"/u.exec(value.slice(start));
    return match ? JSON.parse(match[0]) : undefined;
  }
  if (open !== "[" && open !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "[" || character === "{") depth += 1;
    else if (character === "]" || character === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(value.slice(start, index + 1));
    }
  }
  return undefined;
}

/**
 * The first JSON object in `text` that starts with `prefix` (for example `{"heading"`), wherever
 * Orvlet's untrusted-web-content marking put it; undefined when there is none or it is not JSON.
 */
export function jsonObjectStartingWith(text, prefix) {
  const value = String(text ?? "");
  const offset = value.indexOf(prefix);
  if (offset < 0) return undefined;
  try {
    return jsonAfterMarker(value.slice(offset), "");
  } catch {
    return undefined;
  }
}

/** The text between two markers, or undefined when either is missing. */
export function textBetween(text, begin, end) {
  const value = String(text ?? "");
  const start = value.indexOf(begin);
  if (start < 0) return undefined;
  const stop = value.indexOf(end, start + begin.length);
  if (stop < 0) return undefined;
  return value.slice(start + begin.length, stop).replace(/^\n/u, "").replace(/\n$/u, "");
}
