// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CPU DOM/React tests for rows #3293 (extended file previews) and #3299
// (SharedTooltipProvider, static-island Markdown, chunked Markdown, streaming >256 KiB large-file viewer).

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SharedTooltipProvider } from "../src/components/ui/shared-tooltip.js";
import { ControlHintTooltip } from "../src/ControlHintTooltip.js";
import {
  renderStaticMarkdownIslands,
  type MarkdownHastRoot,
} from "../src/lib/staticMarkdownIslands.js";
import { PreviewPaneLargeFileContent } from "../src/previewPaneLargeFileContent.js";
import { PreviewPaneContent } from "../src/previewPaneContent.js";
import { MarkdownPreviewContent } from "../src/previewPaneMarkdownContent.js";

function withDom<T>(fn: (dom: JSDOM) => Promise<T> | T): Promise<T> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
  });
  const globals = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "PointerEvent",
    "MouseEvent",
    "FocusEvent",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  for (const key of keys) saved[key] = globals[key];
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.HTMLElement = dom.window.HTMLElement;
  globals.Element = dom.window.Element;
  globals.Node = dom.window.Node;
  globals.Event = dom.window.Event;
  globals.KeyboardEvent = dom.window.KeyboardEvent;
  globals.PointerEvent = dom.window.MouseEvent;
  globals.MouseEvent = dom.window.MouseEvent;
  globals.FocusEvent = dom.window.FocusEvent;
  globals.MutationObserver = dom.window.MutationObserver;
  globals.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globals.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  return Promise.resolve(fn(dom)).finally(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete globals[key];
      else globals[key] = saved[key];
    }
    dom.window.close();
  });
}

test("SharedTooltipProvider delegates tooltips across multiple ControlHintTooltip triggers with one popup", async () => {
  await withDom(async (dom) => {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <SharedTooltipProvider>
          <ControlHintTooltip title="Copy reply">
            <button type="button" data-testid="btn-copy">Copy</button>
          </ControlHintTooltip>
          <ControlHintTooltip title="Retry turn" shortcut="R">
            <button type="button" data-testid="btn-retry">Retry</button>
          </ControlHintTooltip>
        </SharedTooltipProvider>,
      );
    });

    assert.equal(dom.window.document.querySelectorAll('[role="tooltip"]').length, 0);
    const copyBtn = container.querySelector('[data-testid="btn-copy"]') as HTMLButtonElement;
    const retryBtn = container.querySelector('[data-testid="btn-retry"]') as HTMLButtonElement;

    await act(async () => {
      copyBtn.focus();
    });
    const tooltips = dom.window.document.querySelectorAll('[role="tooltip"]');
    assert.equal(tooltips.length, 1);
    assert.match(tooltips[0]!.textContent ?? "", /Copy reply/u);
    assert.equal(copyBtn.getAttribute("aria-describedby"), tooltips[0]!.id);

    await act(async () => {
      retryBtn.focus();
    });
    const tooltipsAfter = dom.window.document.querySelectorAll('[role="tooltip"]');
    assert.equal(tooltipsAfter.length, 1, "still mounts only one shared popup");
    assert.match(tooltipsAfter[0]!.textContent ?? "", /Retry turn/u);
    assert.equal(copyBtn.getAttribute("aria-describedby"), null);

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
    });
    assert.equal(dom.window.document.querySelectorAll('[role="tooltip"]').length, 0);

    await act(async () => root.unmount());
  });
});

test("renderStaticMarkdownIslands caches pure prose HTML while preserving interactive islands", () => {
  const ast: MarkdownHastRoot = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        children: [
          { type: "text", value: "Pure " },
          { type: "element", tagName: "strong", children: [{ type: "text", value: "prose <safe>" }] },
        ],
      },
      {
        type: "element",
        tagName: "p",
        children: [
          { type: "text", value: "See " },
          { type: "element", tagName: "a", properties: { href: "file:///a.ts" }, children: [{ type: "text", value: "a.ts" }] },
          { type: "element", tagName: "img", properties: { src: "https://remote.example/x.png" }, children: [] },
          { type: "element", tagName: "span", properties: { className: ["katex"] }, children: [{ type: "text", value: "x^2" }] },
        ],
      },
    ],
  };

  const renderedIslands: string[] = [];
  const result = renderStaticMarkdownIslands(ast, {
    variant: "v1",
    renderIsland: (node, key) => {
      renderedIslands.push(node.tagName);
      return React.createElement("span", { key, "data-island": node.tagName }, node.tagName);
    },
  });

  assert.equal(result.staticSubtreeCount, 1, "first paragraph is serialized as one static subtree");
  assert.equal(result.islandCount, 3, "link, remote image, and KaTeX span stay live React islands");
  assert.deepEqual(renderedIslands, ["a", "img", "span"]);
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, result.node));
  assert.match(html, /<strong>prose &lt;safe&gt;<\/strong>/u);
  assert.match(html, /data-island="a"/u);
  assert.match(html, /data-island="img"/u);
  assert.match(html, /data-island="span"/u);
});

test("PreviewPaneLargeFileContent streams >256 KiB slices via readFileRange to completion", async () => {
  await withDom(async (dom) => {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    const part1 = "line-1\nline-2\n";
    const part2 = "line-3\nline-4\n";
    const part2Bytes = new TextEncoder().encode(part2);
    const calls: Array<{ offset: number; length: number }> = [];

    await act(async () => {
      root.render(
        <PreviewPaneLargeFileContent
          path="/w/big.log"
          initialSlice={{
            path: "/w/big.log",
            content: part1,
            offset: 0,
            bytesRead: part1.length,
            totalBytes: part1.length + part2Bytes.length,
            truncated: true,
            isBinary: false,
          }}
          readFileRange={async ({ offset, length }) => {
            calls.push({ offset, length });
            return part2Bytes;
          }}
          wrapLongLines={false}
        />,
      );
    });

    // Wait one tick for async range loop to settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.offset, part1.length);
    const el = container.querySelector('[data-testid="large-file-preview"]')!;
    assert.equal(el.getAttribute("data-streaming"), "false");
    assert.match(el.textContent ?? "", /4 lines/u);
    assert.match(el.textContent ?? "", /line-4/u);

    await act(async () => root.unmount());
  });
});

test("MarkdownPreviewContent switches to virtualized chunked rendering above 32 KiB", () => {
  const sections = Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\n${"word ".repeat(220)}\n`).join("\n");
  assert.ok(sections.length > 32 * 1024);
  const html = renderToStaticMarkup(
    <OrvletIntlProvider>
      <MarkdownPreviewContent content={sections} sourceKey="/w/long.md" sourcePath="/w/long.md" />
    </OrvletIntlProvider>,
  );
  assert.match(html, /data-chunked-markdown="true"/u);
  assert.match(html, /Section 1/u);
});

test("PreviewPaneContent routes extended preview kinds and truncated large files", () => {
  const noop = () => {};
  const baseProps = {
    filePreview: null,
    fileTooLarge: false,
    loadingInitial: false,
    loadingImagePreview: false,
    imagePreview: null,
    mediaSource: null,
    loadingMediaPreview: false,
    mediaPreviewUrl: null,
    onMediaError: noop,
    onMediaLoadedMetadata: noop,
    loadingPdfPreview: false,
    pdfViewerSource: null,
    pdfViewerLabels: { loading: "l", loadError: "e", noData: "e", previousPage: "e", nextPage: "e", pageInput: "e", zoomIn: "e", zoomOut: "e" },
    loadingOfficePreview: false,
    officePreview: null,
    officePreviewKind: null,
    loadingSplatPreview: false,
    splatPreview: null,
    loadingPptxPreview: false,
    pptxPreviewData: null,
    pptxViewerLabels: { loading: "l" },
    pptxReferenceSource: null,
    pptxReferenceNavigation: null,
    pptxReferenceNavigationReady: false,
    error: null,
    resolvedTheme: "dark" as const,
    markdownViewMode: "preview" as const,
    svgViewMode: "preview" as const,
    wrapLongLines: false,
    codeComments: [],
  };

  const rtfHtml = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PreviewPaneContent
        {...(baseProps as never)}
        source={{ type: "file", title: "memo.rtf", path: "/w/memo.rtf" }}
        extendedPreviewKind="rtf"
        extendedPreview={{ path: "/w/memo.rtf", dataBase64: Buffer.from("{\\rtf1 Hello}").toString("base64"), totalBytes: 13 }}
      />
    </OrvletIntlProvider>,
  );
  assert.match(rtfHtml, /data-extended-preview-loading="rtf"/u);

  const largeHtml = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PreviewPaneContent
        {...(baseProps as never)}
        source={{ type: "file", title: "huge.log", path: "/w/huge.log" }}
        filePreview={{
          path: "/w/huge.log",
          content: "first-line\n",
          offset: 0,
          bytesRead: 11,
          totalBytes: 512 * 1024,
          truncated: true,
          isBinary: false,
        }}
        readFileRange={async () => new Uint8Array(0)}
      />
    </OrvletIntlProvider>,
  );
  assert.match(largeHtml, /data-testid="large-file-preview"/u);
});
