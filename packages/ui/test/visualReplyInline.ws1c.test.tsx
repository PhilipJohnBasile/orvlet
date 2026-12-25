// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/visualReplyInline.ws1c.test.tsx
// WS-1C (specs/visual-replies.md): inline above-reply flow placement (outside collapsed work
// history, directly above final assistant text) and InlineVisualReplyView sandbox mount, theme
// injection, auto-resize, pop-out to side pane, zoom/expand, and non-desktop fallback.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { IPlatformService, OpenArtifactRequest } from "../src/types/platform.js";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  forgetVisualReplyPagesForTask,
  isInlineVisualReplyToolRow,
  isPreviewHtmlPageToolCall,
  isPublishHtmlPageToolCall,
  parseVisualReplyPage,
  recallVisualReplyMeasuredHeight,
  recallVisualReplyPage,
} from "../src/lib/visualReplies.js";
import {
  buildConversationTurnWorkSegments,
} from "../src/v4/conversationTurnWorkSegments.js";
import { isPinnedOutsideWorkHistory } from "../src/v4/conversationTurnFlowItems.js";
import { InlineVisualReplyView } from "../src/visual-replies/InlineVisualReplyView.js";

function makeToolRow(overrides: Partial<ToolCallRow> & { rowId: number; toolCallId: string; toolName: string }): ToolCallRow {
  return {
    kind: "toolCall",
    turnId: "turn-1",
    createdAt: 1_000,
    updatedAt: 1_000,
    status: "success",
    inputText: "{}",
    ...overrides,
  } as ToolCallRow;
}

test("WS-1C flow placement: inline visual replies stay outside collapsed history and render directly above assistantText", () => {
  const inlineOutput = JSON.stringify({
    status: "published",
    title: "Latency Trend",
    html: "<!doctype html><html><body><div>chart</div></body></html>",
    bytes: 60,
    embeddedImages: 0,
    skippedImages: [],
    missingImages: [],
    height: 320,
    placement: "inline",
  });
  const paneOutput = JSON.stringify({
    status: "published",
    title: "Side Pane Report",
    html: "<!doctype html><html><body><div>pane</div></body></html>",
    bytes: 59,
    embeddedImages: 0,
    skippedImages: [],
    missingImages: [],
    placement: "pane",
  });

  const readBefore = makeToolRow({ rowId: 2, toolCallId: "c1", toolName: "Read" });
  const previewStep = makeToolRow({ rowId: 3, toolCallId: "c2", toolName: "html_preview" });
  const inlineRender = makeToolRow({
    rowId: 4,
    toolCallId: "c3",
    toolName: "html_render",
    output: { text: inlineOutput },
  });
  const readAfter = makeToolRow({ rowId: 5, toolCallId: "c4", toolName: "Read" });
  const paneRender = makeToolRow({
    rowId: 6,
    toolCallId: "c5",
    toolName: "publish_html_page",
    output: { text: paneOutput },
  });
  const failedRender = makeToolRow({
    rowId: 7,
    toolCallId: "c6",
    toolName: "publish_html_page",
    status: "error",
    output: { text: "viewport height rejected" },
  });
  const assistantText: ConversationRow = {
    kind: "assistantText",
    rowId: 8,
    turnId: "turn-1",
    createdAt: 2_000,
    updatedAt: 2_000,
    text: "Latency dropped 42% after caching.",
    streaming: false,
  } as ConversationRow;

  assert.equal(isPublishHtmlPageToolCall({ toolName: "publish_html_page" }), true);
  assert.equal(isPublishHtmlPageToolCall({ toolName: "html_render" }), true);
  assert.equal(isPreviewHtmlPageToolCall({ toolName: "html_preview" }), true);
  assert.equal(isInlineVisualReplyToolRow(inlineRender), true);
  assert.equal(isInlineVisualReplyToolRow(paneRender), false);
  assert.equal(isInlineVisualReplyToolRow(failedRender), false);
  assert.equal(isPinnedOutsideWorkHistory(inlineRender), true);
  assert.equal(isPinnedOutsideWorkHistory(paneRender), false);
  assert.equal(isPinnedOutsideWorkHistory(failedRender), false);

  const segments = buildConversationTurnWorkSegments({
    key: "turn-1",
    orderedRows: [
      { kind: "userInput", rowId: 1, turnId: "turn-1", createdAt: 500, updatedAt: 500, text: "Show latency" } as ConversationRow,
      readBefore,
      previewStep,
      inlineRender,
      readAfter,
      paneRender,
      failedRender,
      assistantText,
    ],
    assistantTailRows: [],
    latestAssistantTextRow: assistantText as Extract<ConversationRow, { kind: "assistantText" }>,
    isRunning: false,
    isLastTurn: true,
    isInterrupted: false,
    forceOpenHistory: false,
    timelineOnly: false,
  });

  assert.equal(segments.length, 1);
  const flow = segments[0]!.flowItems;
  assert.deepEqual(
    flow.map((item) => item.kind),
    ["userInput", "assistantHistory", "assistantWork", "assistantText"],
    "expected a single collapsed history group, then inline visual reply directly above assistantText",
  );
  const historyRows = (flow[1] as { kind: "assistantHistory"; rows: ConversationRow[] }).rows;
  assert.deepEqual(
    historyRows.map((row) => row.rowId),
    [2, 3, 5, 6, 7],
    "preview step, pane-placed publish, failed publish, and surrounding reads remain in work history",
  );
  const inlineWorkRows = (flow[2] as { kind: "assistantWork"; rows: ConversationRow[] }).rows;
  assert.deepEqual(inlineWorkRows.map((row) => row.rowId), [4]);
});

test("WS-1C InlineVisualReplyView mounts themed HTML, auto-resizes via size-changed, pops out to side pane, and handles zoom/expand", async () => {
  const mountedPayloads: Array<{ html: string; serverName: string; resourceUri: string }> = [];
  const openedRequests: OpenArtifactRequest[] = [];
  const fakePlatform = {
    artifacts: {
      mountMcpApp: async (input: { html: string; serverName: string; resourceUri: string }) => {
        mountedPayloads.push(input);
        return { url: "orvlet-artifact://visual-reply/inline-test" };
      },
    },
    openExternal: () => {},
  } as unknown as IPlatformService;

  const page = parseVisualReplyPage({
    status: "published",
    title: "Revenue Breakdown",
    html: "<!doctype html><html><body><div>Revenue</div></body></html>",
    bytes: 58,
    embeddedImages: 0,
    skippedImages: [{ src: "https://cdn.example/a.png", reason: "network images are not available to a page" }],
    missingImages: ["https://cdn.example/a.png"],
    height: 420,
    placement: "inline",
  });
  assert.ok(page);

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={fakePlatform}>
          <ArtifactOpenerProvider
            available
            taskId="task-inline-1"
            workspacePath="/tmp/project"
            onOpen={(request) => openedRequests.push(request)}
          >
            <InlineVisualReplyView
              page={page}
              workspaceKey="/tmp/project"
              taskId="task-inline-1"
              toolCallId="call-inline-1"
            />
          </ArtifactOpenerProvider>
        </PlatformProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const container = host.querySelector<HTMLElement>('[data-testid="visual-reply"]');
    assert.ok(container);
    assert.equal(container.getAttribute("data-placement"), "inline");
    assert.equal(container.getAttribute("data-measured-height"), "420");
    assert.equal(host.querySelector('[data-testid="mcp-app-webview"]')?.getAttribute("src"), "orvlet-artifact://visual-reply/inline-test");
    assert.equal(mountedPayloads.length, 1);

    const servedHtml = mountedPayloads[0]!.html;
    assert.ok(servedHtml.includes('id="orvlet-visual-reply-theme"'), "theme CSS style tag injected");
    for (const token of ["--background", "--foreground", "--card", "--border", "--primary", "--chart-1", "--chart-6", "--radius", "--font-sans", "--font-mono"]) {
      assert.ok(servedHtml.includes(`${token}:`), `missing CSS token ${token}`);
    }
    assert.ok(servedHtml.includes("ui/open-link"), "link bridge injected");
    assert.ok(servedHtml.includes("ui/notifications/size-changed"), "auto-size bridge injected");

    // Simulate guest reporting a measured height via MCP Apps bridge channel
    const webview = host.querySelector('[data-testid="mcp-app-webview"]')!;
    const sizeEvent = new testDom.window.Event("ipc-message") as Event & { channel?: string; args?: unknown[] };
    sizeEvent.channel = MCP_APP_BRIDGE_CHANNEL;
    sizeEvent.args = [
      JSON.stringify({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 612 } }),
    ];
    await act(async () => {
      webview.dispatchEvent(sizeEvent);
    });
    assert.equal(container.getAttribute("data-measured-height"), "612");

    // Skipped image diagnostics appear quietly below inline view
    const skipped = host.querySelector('[data-testid="visual-reply-skipped"]');
    assert.ok(skipped?.textContent?.includes("https://cdn.example/a.png"));

    // Pop out to side pane remembers the page and invokes opener
    const popOutButton = host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-open-pane"]');
    assert.ok(popOutButton);
    await act(async () => {
      popOutButton.click();
    });
    assert.equal(openedRequests.length, 1);
    assert.deepEqual(openedRequests[0]?.target, {
      kind: "visual-reply",
      title: "Revenue Breakdown",
      toolCallId: "call-inline-1",
    });
    assert.equal(recallVisualReplyPage("task-inline-1", "call-inline-1")?.title, "Revenue Breakdown");

    // Zoom & expand controls (re-query close button after switching to expanded header; webview stays mounted)
    const zoomIn = host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-zoom-in"]')!;
    const zoomReset = host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-zoom-reset"]')!;
    await act(async () => { zoomIn.click(); });
    assert.equal(container.getAttribute("data-zoom"), "1.25");
    await act(async () => { zoomReset.click(); });
    assert.equal(container.getAttribute("data-zoom"), "1");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-expand"]')!.click(); });
    assert.equal(container.getAttribute("data-expanded"), "true");
    assert.equal(host.querySelector('[data-testid="mcp-app-webview"]'), webview, "expanding must not remount the sandbox webview");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-expand"]')!.click(); });
    assert.equal(container.getAttribute("data-expanded"), "false");
    assert.equal(host.querySelector('[data-testid="mcp-app-webview"]'), webview, "collapsing must not remount the sandbox webview");
  } finally {
    await act(async () => root.unmount());
  }
});

test("WS-1C InlineVisualReplyView remembers measured height across remounts, opens clicked images in lightbox, and supports Copy/Save HTML", async () => {
  const copied: string[] = [];
  const saved: Array<{ suggestedName: string; byteLength: number }> = [];
  const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const fakePlatform = {
    artifacts: {
      mountMcpApp: async () => ({ url: "orvlet-artifact://visual-reply/inline-enhancements" }),
    },
    writeClipboardText: async (text: string) => {
      copied.push(text);
    },
    saveFile: async (payload: { data?: ArrayBuffer; suggestedName?: string }) => {
      saved.push({
        suggestedName: payload.suggestedName ?? "",
        byteLength: payload.data?.byteLength ?? 0,
      });
      return { success: true, path: `/tmp/${payload.suggestedName ?? "page.html"}` };
    },
    openExternal: () => {},
  } as unknown as IPlatformService;

  const page = parseVisualReplyPage({
    status: "published",
    title: "Q4 Metrics 🚀",
    html: `<!doctype html><html><body><img src="${tinyPng}" alt="Chart 1 📊"></body></html>`,
    height: 360,
    placement: "inline",
  });
  assert.ok(page);

  const host = testDom.window.document.getElementById("root")!;
  let root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <PlatformProvider platform={fakePlatform}>
            <InlineVisualReplyView
              page={page}
              workspaceKey="/tmp/project"
              taskId="task-lru-1"
              toolCallId="call-lru-1"
            />
          </PlatformProvider>
        </OrvletIntlProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const webview = host.querySelector('[data-testid="mcp-app-webview"]')!;
    const sizeEvent = new testDom.window.Event("ipc-message") as Event & { channel?: string; args?: unknown[] };
    sizeEvent.channel = MCP_APP_BRIDGE_CHANNEL;
    sizeEvent.args = [
      JSON.stringify({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 742 } }),
    ];
    await act(async () => {
      webview.dispatchEvent(sizeEvent);
    });
    assert.equal(recallVisualReplyMeasuredHeight("task-lru-1", "call-lru-1"), 742);

    // Click Copy HTML and Save HTML
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-copy-html"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="visual-reply-save-html"]')!.click();
      await Promise.resolve();
    });
    assert.equal(copied.length, 1);
    assert.equal(copied[0], page.html);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.suggestedName, "Q4-Metrics-🚀.html");
    assert.ok(saved[0]!.byteLength > 20);

    // Clicking an in-page image (including fallbackFromHtml for large embedded PNGs) opens ImagePreviewDialog
    const imgEvent = new testDom.window.Event("ipc-message") as Event & { channel?: string; args?: unknown[] };
    imgEvent.channel = MCP_APP_BRIDGE_CHANNEL;
    imgEvent.args = [
      JSON.stringify({
        jsonrpc: "2.0",
        method: "orvlet/notifications/open-image",
        params: { index: 0, fallbackFromHtml: true, name: "Chart 1 📊" },
      }),
    ];
    await act(async () => {
      webview.dispatchEvent(imgEvent);
    });
    assert.ok(testDom.window.document.querySelector('[data-testid="visual-reply-image-preview"]'));

    // Unmount and remount: immediately initializes at remembered measured height (742), not 360
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <PlatformProvider platform={fakePlatform}>
            <InlineVisualReplyView
              page={page}
              workspaceKey="/tmp/project"
              taskId="task-lru-1"
              toolCallId="call-lru-1"
            />
          </PlatformProvider>
        </OrvletIntlProvider>,
      );
      await Promise.resolve();
    });
    assert.equal(
      host.querySelector<HTMLElement>('[data-testid="visual-reply"]')?.getAttribute("data-measured-height"),
      "742",
    );

    // Deleting the task clears remembered heights
    forgetVisualReplyPagesForTask("task-lru-1");
    assert.equal(recallVisualReplyMeasuredHeight("task-lru-1", "call-lru-1"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("WS-1C InlineVisualReplyView renders sandboxed web iframe fallback when platform.artifacts is unavailable", async () => {
  const page = parseVisualReplyPage({
    status: "published",
    title: "Offline Chart",
    html: "<!doctype html><html><body>chart</body></html>",
  });
  assert.ok(page);
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <InlineVisualReplyView
            page={page}
            workspaceKey="/tmp/project"
            taskId="task-web-1"
            toolCallId="call-web-1"
          />
        </PlatformProvider>,
      );
    });
    const iframe = host.querySelector<HTMLIFrameElement>('[data-testid="visual-reply-web-frame"]');
    assert.ok(iframe, "expected sandboxed web iframe fallback");
    assert.equal(iframe.getAttribute("sandbox"), "allow-scripts allow-forms");
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    assert.ok(srcDoc.includes("Content-Security-Policy"), "web sandbox iframe enforces strict no-network CSP");
    assert.ok(srcDoc.includes("default-src 'none'"));
    assert.ok(srcDoc.includes('id="orvlet-visual-reply-theme"'));
    assert.equal(host.querySelector('[data-testid="visual-reply-title"]')?.textContent, "Offline Chart");
    assert.ok(host.querySelector('[data-testid="visual-reply-copy-html"]'));
    assert.ok(host.querySelector('[data-testid="visual-reply-save-html"]'));
  } finally {
    await act(async () => root.unmount());
  }
});
