// specs/artifacts.md: GitHub alert callouts (row 2245) and frontmatter hidden in the rendered
// file view (row 2248). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/markdownAlertsFrontmatter.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownPreviewContent } from "../src/previewPaneMarkdownContent.js";
import { stripMarkdownFrontmatter } from "../src/lib/markdownFrontmatter.js";

async function renderMarkdown(content: string): Promise<HTMLElement> {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MarkdownPreviewContent content={content} />));
  // Streamdown renders blocks after its first effects.
  for (let attempt = 0; attempt < 50 && !container.querySelector("blockquote, p, h1"); attempt += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  return container;
}

test("a [!NOTE] quote renders as a Note callout without the raw marker", async () => {
  const container = await renderMarkdown(["> [!NOTE]", "> Useful information that users should know."].join("\n"));
  const callout = container.querySelector('[data-markdown-alert="note"]');
  assert.ok(callout, container.innerHTML.slice(0, 500));
  assert.match(callout.textContent ?? "", /Note/);
  assert.match(callout.textContent ?? "", /Useful information/);
  assert.doesNotMatch(container.textContent ?? "", /\[!NOTE\]/);
});

test("alert types are case-insensitive and same-line text becomes the body", async () => {
  const container = await renderMarkdown(["> [!warning] Careful with this step.", "", "> [!TIP] Remember this trick."].join("\n"));
  const warning = container.querySelector('[data-markdown-alert="warning"]');
  assert.ok(warning, container.innerHTML.slice(0, 500));
  assert.match(warning.textContent ?? "", /Warning/);
  assert.match(warning.textContent ?? "", /Careful with this step\./);
  const tip = container.querySelector('[data-markdown-alert="tip"]');
  assert.ok(tip, container.innerHTML.slice(0, 500));
  assert.match(tip.textContent ?? "", /Tip/);
  assert.match(tip.textContent ?? "", /Remember this trick\./);
});

test("unknown or misplaced markers stay a plain quote with the marker visible", async () => {
  const container = await renderMarkdown(
    ["> [!FOO]", "> Not a real alert.", "", "> A normal quote mentioning [!NOTE] later."].join("\n"),
  );
  assert.equal(container.querySelector("[data-markdown-alert]"), null, container.innerHTML.slice(0, 500));
  assert.ok(container.querySelector("[data-markdown-blockquote]"));
  assert.match(container.textContent ?? "", /\[!FOO\]/);
  assert.match(container.textContent ?? "", /\[!NOTE\]/);
});

test("frontmatter is hidden from the rendered view and the outline", async () => {
  const container = await renderMarkdown(
    ["---", "title: Secret Frontmatter Title", "# yaml comment", "tags: [a]", "---", "# Real Heading", "", "Visible body."].join("\n"),
  );
  assert.doesNotMatch(container.textContent ?? "", /Secret Frontmatter Title/, container.innerHTML.slice(0, 600));
  assert.match(container.textContent ?? "", /Real Heading/);
  assert.match(container.textContent ?? "", /Visible body\./);
  const outline = container.querySelector("[data-markdown-outline], nav");
  if (outline) assert.doesNotMatch(outline.textContent ?? "", /yaml comment/);
});

test("without a closing frontmatter line nothing is hidden", async () => {
  const container = await renderMarkdown(["---", "", "Still visible after a lone rule."].join("\n"));
  assert.match(container.textContent ?? "", /Still visible/);
});

test("stripMarkdownFrontmatter edge cases", () => {
  assert.equal(stripMarkdownFrontmatter("---\ntitle: x\n---\nBody"), "Body");
  assert.equal(stripMarkdownFrontmatter("---\ntitle: x\n...\nBody"), "Body");
  assert.equal(stripMarkdownFrontmatter("﻿---\ntitle: x\n---\nBody"), "Body");
  assert.equal(stripMarkdownFrontmatter("---\r\ntitle: x\r\n---\r\nBody"), "Body");
  assert.equal(stripMarkdownFrontmatter("---\n---\nBody"), "Body");
  assert.equal(stripMarkdownFrontmatter("---\ntitle: x\nBody without close"), "---\ntitle: x\nBody without close");
  assert.equal(stripMarkdownFrontmatter("# Heading\n---\nnot frontmatter"), "# Heading\n---\nnot frontmatter");
  assert.equal(stripMarkdownFrontmatter(""), "");
  assert.equal(stripMarkdownFrontmatter("Just a paragraph"), "Just a paragraph");
});
