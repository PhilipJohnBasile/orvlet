// Row 2174: the line of a Mermaid failure shown in chat is the parser's first line only.
import assert from "node:assert/strict";
import test from "node:test";
import { firstMermaidErrorLine } from "../src/lib/mermaidError.js";

test("a parse dump reduces to its first line", () => {
  const dump = [
    "Parse error on line 2:",
    "... A --> B; C ---",
    "----------------------^",
    "Expecting 'SEMI', 'NEWLINE', 'EOF', got 'LINK'",
  ].join("\n");
  assert.equal(firstMermaidErrorLine(dump), "Parse error on line 2:");
});

test("leading blank lines and an Error: prefix are dropped", () => {
  assert.equal(firstMermaidErrorLine("\n\n  Error: No diagram type detected  \nmore"), "No diagram type detected");
  assert.equal(firstMermaidErrorLine("error: unknown diagram"), "unknown diagram");
});

test("a single short message passes through unchanged", () => {
  assert.equal(firstMermaidErrorLine("Diagram is empty"), "Diagram is empty");
});

test("an overlong first line is capped with an ellipsis", () => {
  const line = firstMermaidErrorLine("x".repeat(400));
  assert.equal(line.length, 160);
  assert.ok(line.endsWith("…"));
});

test("empty or whitespace-only messages give an empty line", () => {
  assert.equal(firstMermaidErrorLine(""), "");
  assert.equal(firstMermaidErrorLine("  \n \n"), "");
});
