// Run with: pnpm exec tsx --test tests/computer-controller-web-scraping-extract.test.ts
// The comparison helpers of the row 300 web-scraping acceptance
// (scripts/acceptance/computer-controller-web-scraping.mjs; specs/computer-use.md, Acceptance 14):
// the fixture page, the domSnapshot() parser, the WebFetch extraction-prompt parser and the
// independent HTML reading, checked against WebFetch's real HTML-to-markdown converter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractReadableContent } from "../apps/orvlet-cli/packages/core/src/tool/handlers/webfetch-content.ts";
import {
  FIXTURE_INVENTORY,
  FIXTURE_INVENTORY_HEADER,
  FIXTURE_SUPPLIERS,
  SCRIPT_RENDERED_SKU,
  chunkCells,
  compare,
  extractFromHtml,
  extractFromMarkdown,
  fixturePageHtml,
  jsonAfterMarker,
  jsonObjectStartingWith,
  listItemsFromSnapshot,
  parseAriaSnapshot,
  parseWebFetchProcessingPrompt,
  tableRowsFromSnapshot,
  textBetween,
} from "../scripts/acceptance/web-scraping-extract.mjs";

/** A snapshot in the shape Playwright's AI/ARIA tree takes (names quoted, refs, inline text). */
function sampleSnapshot(rows: string[][]): string {
  const lines = [
    "- generic [ref=e1]:",
    '  - heading "Parts inventory" [level=1] [ref=e2]',
    '  - table "Parts inventory" [ref=e3]:',
    "    - rowgroup [ref=e4]:",
    `      - row ${JSON.stringify(FIXTURE_INVENTORY_HEADER.join(" "))} [ref=e5]:`,
    ...FIXTURE_INVENTORY_HEADER.map((cell, index) => `        - columnheader ${JSON.stringify(cell)} [ref=e${6 + index}]`),
    "    - rowgroup [ref=e10]:",
  ];
  let ref = 11;
  for (const row of rows) {
    lines.push(`      - row ${JSON.stringify(row.join(" "))} [ref=e${ref++}]:`);
    for (const cell of row) lines.push(`        - cell ${JSON.stringify(cell)} [ref=e${ref++}]`);
  }
  lines.push(`  - heading "Suppliers" [level=2] [ref=e${ref++}]`, `  - list "Suppliers" [ref=e${ref++}]:`);
  for (const supplier of FIXTURE_SUPPLIERS) lines.push(`    - listitem [ref=e${ref++}]: ${supplier}`);
  return lines.join("\n");
}

test("the fixture page renders its last inventory row only by script", () => {
  const html = fixturePageHtml();
  assert.match(html, /<table id="inventory" aria-label="Parts inventory">/u);
  assert.match(html, /<ul id="suppliers" aria-label="Suppliers">/u);
  assert.equal(html.includes(`<td>${SCRIPT_RENDERED_SKU}</td>`), false, "the scripted row is not in the static markup");
  for (const [sku] of FIXTURE_INVENTORY.filter(([sku]) => sku !== SCRIPT_RENDERED_SKU)) assert.ok(html.includes(`<td>${sku}</td>`));
  assert.ok(html.includes(JSON.stringify(FIXTURE_INVENTORY.find(([sku]) => sku === SCRIPT_RENDERED_SKU))));
});

test("domSnapshot() parsing returns the table's data rows and the list's items", () => {
  const tree = parseAriaSnapshot(sampleSnapshot(FIXTURE_INVENTORY));
  assert.deepEqual(tableRowsFromSnapshot(tree, "Parts inventory"), FIXTURE_INVENTORY);
  assert.deepEqual(listItemsFromSnapshot(tree, "Suppliers"), FIXTURE_SUPPLIERS);
  assert.equal(tableRowsFromSnapshot(tree, "Missing table"), undefined);
  assert.equal(listItemsFromSnapshot(tree, "Missing list"), undefined);
});

test("a snapshot without the script-rendered row fails the comparison", () => {
  const staticOnly = FIXTURE_INVENTORY.filter(([sku]) => sku !== SCRIPT_RENDERED_SKU);
  const rows = tableRowsFromSnapshot(parseAriaSnapshot(sampleSnapshot(staticOnly)), "Parts inventory");
  assert.equal(compare("rows", FIXTURE_INVENTORY, rows).match, false);
  assert.equal(compare("rows", FIXTURE_INVENTORY, FIXTURE_INVENTORY.map((row) => [...row])).match, true);
});

test("snapshot names keep quotes and escapes, and text children are joined", () => {
  const tree = parseAriaSnapshot([
    '- table "Parts inventory" [ref=e1]:',
    '  - row "x" [ref=e2]:',
    '    - cell "Bolt \\"heavy\\"" [ref=e3]',
    "    - cell [ref=e4]:",
    "      - text: 12",
    "    - cell [ref=e5]: $1.00",
  ].join("\n"));
  assert.deepEqual(tableRowsFromSnapshot(tree, "Parts inventory"), [['Bolt "heavy"', "12", "$1.00"]]);
});

test("locator cell texts are grouped into rows of four", () => {
  assert.deepEqual(chunkCells(FIXTURE_INVENTORY.flat().map((cell) => ` ${cell}\n`), 4), FIXTURE_INVENTORY);
});

test("tool-result markers are read back exactly", () => {
  const text = 'WS300_URL:"http://127.0.0.1:1/inventory.html"\nWS300_CELLS:["a","b]"]\nWS300_TABS:[{"id":"t1","url":"u"}]\nWS300_SNAPSHOT_BEGIN\n- table\nWS300_SNAPSHOT_END';
  assert.equal(jsonAfterMarker(text, "WS300_URL:"), "http://127.0.0.1:1/inventory.html");
  assert.deepEqual(jsonAfterMarker(text, "WS300_CELLS:"), ["a", "b]"]);
  assert.deepEqual(jsonAfterMarker(text, "WS300_TABS:"), [{ id: "t1", url: "u" }]);
  assert.equal(jsonAfterMarker(text, "WS300_MISSING:"), undefined);
  assert.equal(textBetween(text, "WS300_SNAPSHOT_BEGIN", "WS300_SNAPSHOT_END"), "- table");
  assert.deepEqual(jsonObjectStartingWith('<untrusted-content tool="WebFetch">\n{"heading":"H","links":[]}\n</untrusted-content>', '{"heading"'), { heading: "H", links: [] });
  assert.equal(jsonObjectStartingWith("no answer", '{"heading"'), undefined);
  assert.equal(jsonObjectStartingWith('{"heading": broken', '{"heading"'), undefined);
});

test("the WebFetch extraction prompt yields the page markdown", () => {
  const prompt = "Return the page's main heading, its first paragraph and its links.";
  const request = `\nWeb page content:\n---\n# Example Domain\n\nA paragraph.\n---\n\n${prompt}\n\nProvide a concise response based only on the content above.\n`;
  assert.deepEqual(parseWebFetchProcessingPrompt(request, prompt), { markdown: "# Example Domain\n\nA paragraph." });
  assert.equal(parseWebFetchProcessingPrompt("no content block", prompt), undefined);
  assert.equal(parseWebFetchProcessingPrompt(request, "another prompt"), undefined);
});

test("WebFetch's real converter and the independent HTML reading agree on a page without <h1>", () => {
  const page = '<!doctype html><html lang=en><head><meta charset=utf-8><title>Example Domain</title></head><body><p>This domain is for use in documentation examples; it is not a service.</p><script src=/s.js></script></body></html>';
  const markdown = extractReadableContent(new TextEncoder().encode(page), "text/html; charset=utf-8");
  const fromMarkdown = extractFromMarkdown(markdown);
  const truth = extractFromHtml(page);
  assert.equal(truth.hasH1, false);
  assert.equal(truth.heading, "Example Domain");
  assert.equal(fromMarkdown.heading, truth.heading, markdown);
  assert.equal(fromMarkdown.firstParagraph, truth.firstParagraph, markdown);
  assert.deepEqual(fromMarkdown.links, []);
  assert.deepEqual(truth.links, []);
});

test("WebFetch's real converter and the independent HTML reading agree on a page with <h1> and a link", () => {
  const page = '<!doctype html><html><head><title>Other title</title></head><body><div><h1>Example Domain</h1><p>Use this domain in examples &amp; documents.</p><p><a href="https://www.iana.org/help/example-domains">Learn more</a></p></div></body></html>';
  const markdown = extractReadableContent(new TextEncoder().encode(page), "text/html; charset=utf-8");
  const fromMarkdown = extractFromMarkdown(markdown);
  const truth = extractFromHtml(page);
  assert.equal(truth.heading, "Example Domain");
  assert.equal(fromMarkdown.heading, truth.heading, markdown);
  assert.equal(fromMarkdown.firstParagraph, "Use this domain in examples & documents.", markdown);
  assert.equal(fromMarkdown.firstParagraph, truth.firstParagraph);
  assert.deepEqual(fromMarkdown.links.map((link) => link.href), truth.links.map((link) => link.href));
});
