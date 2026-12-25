// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { SharedTooltipProvider } from "../src/components/ui/shared-tooltip.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { unified } from "unified";
import { chatStaticProsePlugin, ChatStaticProse } from "../src/components/ai-elements/message-static-prose.js";
import { cachedInnerHtml, type MarkdownHastElement } from "../src/lib/staticMarkdownIslands.js";
import { PreviewPaneLargeFileContent } from "../src/previewPaneLargeFileContent.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { StoreProvider } from "../src/store/StoreProvider.js";

test("chat prose is static while code, table, quote and file controls remain live", async () => {
  const container = testDom.window.document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let opened = "";
  const text = [
    "# Heading", "Pure **strong** and *emphasis*.", "See [reference](https://example.com/).", "- list item", "> quoted **prose**",
    "[file](file:///w/a.ts) [thread](task://session-42)", "- [ ] unfinished", "```txt\nsample code\n```", "| A |\n|---|\n| 1 |",
    '<script>bad()</script><iframe src="about:blank"></iframe>',
    '<strong onclick="bad()">safe</strong> [unsafe](javascript:bad)',
  ].join("\n\n");
  try {
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><PlatformProvider platform={{ getInstalledEditors: async () => [] } as never}><SharedTooltipProvider>
      <MessageResponse workspacePath="/w" onOpenFileLink={file => { opened = file.path; }}>{text}</MessageResponse>
    </SharedTooltipProvider></PlatformProvider></TooltipProvider></OrvletIntlProvider>));
    assert.equal(container.querySelector("p[data-static-prose] strong")?.textContent, "strong");
    assert.ok(container.querySelector("h1[data-static-prose]"));
    assert.ok(container.querySelector("ul[data-static-prose] li[data-streamdown='list-item']"));
    assert.ok(container.querySelector('p[data-static-prose] span[title="https://example.com/"]'));
    const quote = container.querySelector<HTMLElement>("blockquote")!;
    assert.ok(quote.querySelector("[data-static-prose]"));
    await act(async () => quote.click());
    assert.equal(quote.dataset.quotePreview, "expanded");
    assert.ok(container.querySelector('button[data-internal-reference="task"]'));
    assert.ok(container.querySelector('input[type="checkbox"]'));
    const file = container.querySelector<HTMLButtonElement>('button[title="/w/a.ts"]')!;
    await act(async () => file.click());
    assert.equal(opened, "/w/a.ts");
    assert.ok(container.querySelector("[data-markdown-table-toolbar] button"));
    const copy = container.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]');
    assert.ok(copy);
    await act(async () => copy.focus());
    assert.equal(document.querySelectorAll('[role="tooltip"]').length, 1);
    assert.equal(document.querySelector('[data-slot="shared-tooltip-content"]')?.textContent, "Copy code");
    assert.equal(container.querySelector('script, iframe, [onclick], [href^="javascript:" i]'), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the immutable HAST node reuses escaped HTML across renders", async () => {
  let serializations = 0;
  const node: MarkdownHastElement = { type: "element", tagName: "p", children: [
    { type: "text", get value() { serializations++; return "<literal>"; } },
  ] };
  const tree = { type: "root", children: [node] };
  unified().use(chatStaticProsePlugin).runSync(tree);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatStaticProse node={tree.children[0]} />));
    await act(async () => root.render(<ChatStaticProse node={tree.children[0]} />));
    assert.equal(serializations, 1);
    // A fresh parse of the same source compares the new text once. A second read would
    // mean the serializer missed the previous block's WeakMap entry.
    let freshReads = 0;
    const reparsed = { type: "root", children: [{ ...node, children: [
      { type: "text", get value() { freshReads++; return "<literal>"; } },
    ] }] };
    unified().use(chatStaticProsePlugin).runSync(reparsed);
    await act(async () => root.render(<ChatStaticProse node={reparsed.children[0]} />));
    assert.equal(freshReads, 1);
    assert.equal(container.textContent, "<literal>");
    assert.equal(container.querySelector("script, iframe, [onclick], [href]"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the serializer rejects unsafe tags and attributes even without the upstream sanitizer", () => {
  const node: MarkdownHastElement = { type: "element", tagName: "p", children: [
    { type: "element", tagName: "script", children: [{ type: "text", value: "bad()" }] },
    { type: "element", tagName: "iframe", children: [] },
    { type: "element", tagName: "em", properties: { onclick: "bad()", href: "javascript:bad" }, children: [] },
  ] };
  assert.equal(cachedInnerHtml(node, "chat"), "<em></em>");
});

test("a large TypeScript preview reads bounded text ranges and loads the editor only after Edit", async () => {
  const chunkSize = 256 * 1024;
  const path = "/w/big.ts";
  const ranges: number[][] = [];
  const initial = "x".repeat(chunkSize - 1) + "\n";
  const services = { fileService: {
    async readTextFile({ length }: { length: number }) {
      assert.equal(length, chunkSize);
      return { path, content: initial, offset: 0, bytesRead: length, totalBytes: length * 2 + 1,
        truncated: true, isBinary: false };
    },
    async readFileRange({ offset, length }: { offset: number; length: number }) {
      ranges.push([offset, length]);
      return new Uint8Array(length).fill(97);
    },
  } };
  const warm = await import("../src/editorWarm.js");
  const load = mock.fn(async () => ({ default: () => <div data-editor-loaded="" /> }));
  const editor = mock.module(new URL("../src/editorWarm.ts", import.meta.url), {
    namedExports: { ...warm, loadFileEditorModule: load },
  });
  const { PreviewPane } = await import("../src/PreviewPane.js");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider>
      <PlatformProvider platform={{ getInstalledEditors: async () => [] } as never}>
        <ServiceProvider services={services as never}><TabStoreProvider>
          <StoreProvider broadcastService={{ onMessage: () => () => {} } as never}>
            <PreviewPane source={{ type: "file", path, title: "big.ts" }} workspacePath="/w" onClose={() => {}} />
          </StoreProvider>
        </TabStoreProvider></ServiceProvider>
      </PlatformProvider>
    </TooltipProvider></OrvletIntlProvider>));
    assert.deepEqual(ranges, [[chunkSize, chunkSize], [chunkSize * 2, 1]]);
    assert.ok(container.querySelector('[data-testid="large-file-preview"][data-streaming="false"]'));
    assert.equal(container.querySelector(".cm-editor, pre code, .shiki"), null);
    assert.equal(load.mock.callCount(), 0);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="preview-pane-edit"]')!.click());
    assert.equal(load.mock.callCount(), 1);
    assert.ok(container.querySelector("[data-editor-loaded]"));
  } finally {
    await act(async () => root.unmount());
    editor.restore();
  }
});

test("the large preview stops on premature EOF or an oversized range response", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const path = "/w/changed.ts";
  const bytesRead = 256 * 1024;
  const initialSlice = { path, offset: 0, bytesRead, totalBytes: bytesRead + 1,
    truncated: true, isBinary: false, content: "x".repeat(bytesRead) };
  try {
    for (const length of [0, 2]) {
      const read = mock.fn(async () => new Uint8Array(length));
      await act(async () => root.render(<PreviewPaneLargeFileContent
        path={path} initialSlice={initialSlice} readFileRange={read} wrapLongLines={false} />));
      assert.equal(read.mock.callCount(), 1);
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /unexpected range/u);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("a split UTF-8 character at the initial preview boundary is recovered", async () => {
  const size = 256 * 1024;
  const bytes = new TextEncoder().encode("x".repeat(size - 1) + "🌱");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PreviewPaneLargeFileContent path="/w/utf8"
      initialSlice={{ path: "/w/utf8", offset: 0, bytesRead: size, totalBytes: bytes.length,
        content: new TextDecoder().decode(bytes.subarray(0, size)), isBinary: false, truncated: true }}
      readFileRange={async ({ offset, length }) => bytes.subarray(offset, offset + length)}
      wrapLongLines={false} />));
    assert.equal(container.querySelector('[data-line-number="1"]')?.lastChild?.textContent,
      "x".repeat(size - 1) + "🌱");
  } finally {
    await act(async () => root.unmount());
  }
});
