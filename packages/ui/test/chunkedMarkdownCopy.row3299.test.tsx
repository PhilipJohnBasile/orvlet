// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MarkdownPreviewContent } from "../src/previewPaneMarkdownContent.js";
import { parseMarkdownBlocks } from "../src/lib/orvletMarkdownParser.js";

test("a preview resolves a link from the unmounted tail and preserves later task offsets", async (t) => {
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  t.after(async () => {
    await act(async () => root.unmount());
    node.remove();
  });
  const first = "https://example.com/row3299-ref";
  const replacement = "https://example.com/changed";
  const source = [
    "---", "title: Test", "---", "",
    "Read the [Shared Reference Link][row3299-ref] here.", "",
    "padding ".repeat(550), "", "# Tasks", "", "- [ ] exact marker", "",
    ...Array.from({ length: 14 }, (_, i) => "## Section " + i + "\r\n\r\n" + "words ".repeat(730) + "\r\n"),
    "[row3299-ref]: " + first, "", "Tail marker",
  ].join("\r\n");
  const saves: string[][] = [];
  const onSaveTask = (before: string, after: string) => { saves.push([before, after]); };
  const onOpenBrowserUrl = () => {};
  const render = async (content: string) => {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <MarkdownPreviewContent content={content} sourceKey="ref.md" onOpenBrowserUrl={onOpenBrowserUrl} onSaveTask={onSaveTask} />
      </OrvletIntlProvider>,
    ));
  };
  await render(source);
  const chunks = node.querySelector<HTMLElement>("[data-chunked-markdown]")!;
  assert.ok(Number(chunks.dataset.chunkCount) > chunks.childElementCount);
  assert.ok(!chunks.textContent?.includes("Tail marker"));
  assert.equal(chunks.querySelector(`[title="${first}"]`)?.textContent?.trim(), "Shared Reference Link");
  assert.equal(chunks.querySelectorAll(`[title="${first}"]`).length, 1);
  assert.ok(!chunks.textContent?.includes("row3299-ref"));
  const changed = source.replace(first, replacement);
  await render(changed);
  assert.equal(chunks.querySelector(`[title="${replacement}"]`)?.textContent?.trim(), "Shared Reference Link");
  const checkbox = chunks.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  assert.notEqual(checkbox.closest("[data-index]")?.getAttribute("data-index"), "0");
  await act(async () => checkbox.click());
  assert.deepEqual(saves, [[changed, changed.replace("- [ ] exact marker", "- [x] exact marker")]]);
  const next = changed.replace("Tail marker", "A newer unmounted tail");
  await render(next);
  await act(async () => chunks.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  assert.deepEqual(saves[1], [next, next.replace("- [ ] exact marker", "- [x] exact marker")]);
});

test("a single oversized fence renders as plain source", async (t) => {
  const content = "```txt\n" + "a".repeat(128 * 1024) + "\n```";
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  t.after(async () => {
    await act(async () => root.unmount());
    node.remove();
  });
  await act(async () => root.render(
    <OrvletIntlProvider><MarkdownPreviewContent content={content} /></OrvletIntlProvider>,
  ));
  const plain = node.querySelector("pre[data-oversized-markdown-chunk]");
  assert.ok(plain, "one chunk must still respect the plain-source limit");
  assert.equal(plain.textContent, content);
});

test("references resolve with their real source ranges and keep code and unknown labels literal", () => {
  const source = [
    "See [**guide**][Shared  Link] and [alias][] and [alias].",
    "",
    "```txt", "[shared link]: https://wrong.invalid", "```",
    "",
    "[shared link]: <https://example.com/a> \"Guide\"",
    "[SHARED LINK]: https://ignored.invalid",
    "[alias]: ./local.md",
    "",
    "`[alias]` [unknown][missing] ![picture][alias]",
  ].join("\n");
  const blocks = parseMarkdownBlocks(source, true).children!;
  assert.equal(blocks.length, 3);
  const links = blocks[0]!.children!.filter((child) => child.type === "link");
  assert.deepEqual(links.map((link) => link.url), ["https://example.com/a", "./local.md", "./local.md"]);
  assert.equal(links[0]!.children?.[0]?.type, "strong");
  assert.equal(links[0]!.title, "Guide");
  assert.equal(source.slice(links[0]!.position!.start!.offset, links[0]!.position!.end!.offset), "[**guide**][Shared  Link]");
  assert.equal(blocks[1]!.type, "code");
  assert.equal(blocks[2]!.children![0]!.type, "inlineCode");
  assert.match(blocks[2]!.children![1]!.value!, /\[unknown\]\[missing\]/u);
  assert.equal(blocks[2]!.children!.at(-1)?.url, "./local.md");
});

test("only the complete chunk selection copies Markdown source, including unmounted chunks and frontmatter", async (t) => {
  const text = "---\ntitle: Test\n---\n\n" + Array.from(
    { length: 170 }, (_, i) => `## Section ${i + 1}\n\n${"words ".repeat(130)}\n\n`,
  ).join("") + "Final source line.\n";
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  const selection = window.getSelection()!;
  t.after(async () => {
    selection.removeAllRanges();
    await act(async () => root.unmount());
    node.remove();
  });
  await act(async () => {
    root.render(<OrvletIntlProvider><MarkdownPreviewContent content={text} sourceKey="readme.md" /></OrvletIntlProvider>);
  });
  const chunks = node.querySelector<HTMLElement>("[data-chunked-markdown]")!;
  const container = chunks.parentElement!;
  assert.ok(Number(chunks.dataset.chunkCount) > chunks.childElementCount);
  function copy() {
    const written: string[] = [];
    const event = new window.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { setData: (kind: string, value: string) => { assert.equal(kind, "text/plain"); written.push(value); } },
    });
    chunks.dispatchEvent(event);
    assert.equal(event.defaultPrevented, written.length > 0);
    return written;
  }
  const selectAll = (target: Element, modifier: "metaKey" | "ctrlKey") => {
    const event = new window.KeyboardEvent("keydown", { key: "a", [modifier]: true, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  for (const modifier of ["metaKey", "ctrlKey"] as const) {
    assert.equal(selectAll(chunks, modifier), true);
    assert.equal(selection.getRangeAt(0).startContainer, container);
    assert.equal(selection.getRangeAt(0).endOffset, container.childNodes.length);
    assert.deepEqual(copy(), [text]);
    selection.selectAllChildren(chunks.firstElementChild!);
    assert.deepEqual(copy(), []);
    selection.selectAllChildren(document.body);
    assert.deepEqual(copy(), []);
    selection.removeAllRanges();
    assert.deepEqual(copy(), []);
    const field = document.createElement("input");
    container.appendChild(field);
    assert.equal(selectAll(field, modifier), false);
    field.remove();
  }
});
