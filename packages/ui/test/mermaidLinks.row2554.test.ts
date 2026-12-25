// Row 2554: links inside a Mermaid diagram surface with their real destination.
import assert from "node:assert/strict";
import test from "node:test";
import { extractMermaidLinks, normalizeMermaidLinkUrl } from "../src/lib/mermaidLinks.js";

const SRC = [
  "graph TD",
  "  A --> B",
  '  click A href "https://example.com/docs" "Docs tip" _blank',
  '  click B "http://xn--e1afmkfd.example/p?q=1"',
  '  click C href "javascript:alert(1)"',
  '  click D call callback() "tip"',
  '  click E href "data:text/html,hi"',
  '  click F href "mailto:a@b.co"',
].join("\n");

test("click directives yield only safe http(s)/mailto destinations", () => {
  const links = extractMermaidLinks(SRC);
  assert.deepEqual(
    links.map((l) => [l.nodeId, l.url, l.tooltip]),
    [
      ["A", "https://example.com/docs", "Docs tip"],
      ["B", "http://xn--e1afmkfd.example/p?q=1", null],
      ["F", "mailto:a@b.co", null],
    ],
  );
});

test("the shown URL is the one that would really open", () => {
  assert.equal(normalizeMermaidLinkUrl("https://EXAMPLE.com:443/a b"), "https://example.com/a%20b");
  assert.equal(normalizeMermaidLinkUrl("https://пример.рф/"), "https://xn--e1afmkfd.xn--p1ai/");
  assert.equal(normalizeMermaidLinkUrl("/relative"), null);
  assert.equal(normalizeMermaidLinkUrl("javascript:alert(1)"), null);
  assert.equal(normalizeMermaidLinkUrl("https://x.com/\u0007"), null);
});

test("diagram security stays strict and links open only through the confirmation dialog", async () => {
  const { readFileSync } = await import("node:fs");
  const block = readFileSync(new URL("../src/components/ai-elements/mermaid-block.tsx", import.meta.url), "utf8");
  assert.match(block, /securityLevel: "strict"/);
  const list = readFileSync(new URL("../src/components/ai-elements/mermaid-link-list.tsx", import.meta.url), "utf8");
  assert.equal((list.match(/openExternal/g) ?? []).length, 1);
  assert.match(list, /AlertDialogAction[\s\S]*openExternal/);
  assert.match(list, /data-mermaid-link-url/);
});
