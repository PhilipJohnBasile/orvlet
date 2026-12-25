// Markdown preview heading outline (specs/markdown-heading-outline.md, row 2079).
// Run with: cd packages/ui && pnpm exec tsx --test test/markdownOutline.row2079.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownOutline } from "../src/MarkdownOutline.js";

void testDom;

test("outline lists headings and scrolls the chosen rendered heading into view", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const preview = document.createElement("div");
  preview.innerHTML = "<h1>A</h1><p>x</p><h2>B</h2><h2>C</h2>";
  document.body.append(preview);
  const scrolled: string[] = [];
  for (const heading of Array.from(preview.querySelectorAll("h1, h2"))) {
    (heading as HTMLElement).scrollIntoView = () => void scrolled.push(heading.textContent ?? "");
  }
  const ref = createRef<HTMLElement>();
  (ref as { current: HTMLElement | null }).current = preview;
  const root = createRoot(host);
  await act(async () => root.render(<MarkdownOutline content={"# A\n\n## B\n\n## C\n"} previewRef={ref} />));
  await act(async () => (host.querySelector("button") as HTMLButtonElement).click());
  const items = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="markdown-outline-item"]'));
  assert.deepEqual(items.map((item) => item.textContent), ["A", "B", "C"]);
  await act(async () => items[2]!.click());
  assert.deepEqual(scrolled, ["C"]);
  await act(async () => root.render(<MarkdownOutline content={"# Only one\n"} previewRef={ref} />));
  assert.equal(host.querySelector("nav"), null);
  await act(async () => root.unmount());
});
