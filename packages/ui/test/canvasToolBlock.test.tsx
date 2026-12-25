// specs/canvases.md, row 2708: the Canvas card opens the doc tab once, names the canvas and shows
// its path. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/canvasToolBlock.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import type { OpenArtifactRequest } from "../src/artifacts/artifactSidePaneTab.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { CanvasToolCallBlock, parseCanvasView } from "../src/ToolCallBlocks/renderers/canvas.js";
import { resolveToolCallRenderer } from "../src/ToolCallBlocks/resolveRenderer.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";
import { canvasRowsFromFiles, parseCanvasDocument } from "../src/lib/canvases.js";

const OUTPUT = { status: "opened", canvases: [{ path: "canvases/plan.orvdoc.json", title: "Plan", tabs: 2 }] };

function context(
  status = "completed",
  output: unknown = OUTPUT,
  workspacePath = "/work/project",
): ToolCallBlockRenderContext {
  return {
    toolCallNode: {
      toolCall: {
        toolId: "tool-canvas",
        kind: "other",
        toolName: "Canvas",
        title: "Canvas",
        status,
        input: { action: "open", path: "canvases/plan.orvdoc.json" },
        output,
      },
    },
    workspacePath,
    isRunning: status === "running",
    forceOpen: true,
    statusLabel: "",
  } as unknown as ToolCallBlockRenderContext;
}

test("the Canvas result is parsed and the card is chosen by name", () => {
  assert.deepEqual(parseCanvasView(OUTPUT), {
    status: "opened",
    path: "canvases/plan.orvdoc.json",
    title: "Plan",
    tabs: 2,
  });
  assert.equal(parseCanvasView({ status: "listed", canvases: [] })?.status, "listed");
  assert.equal(parseCanvasView({ status: "other" }), null);
  assert.equal(parseCanvasView(undefined), null);
  assert.equal(resolveToolCallRenderer(context()), CanvasToolCallBlock);
});

test("the card shows the title and project-relative path as plain text", () => {
  const markup = renderToStaticMarkup(
    <OrvletIntlProvider>
      <CanvasToolCallBlock {...context()} />
    </OrvletIntlProvider>,
  );
  assert.match(markup, /Canvas/);
  assert.match(markup, /Plan/);
  assert.match(markup, /canvases\/plan\.orvdoc\.json/);
  assert.match(markup, /2 tabs/);
  assert.match(markup, /You and the agent edit this canvas together/);
});

test("a completed open asks for the doc tab once and a re-render does not reopen it", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", {
    pretendToBeVisual: true,
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const keys = ["window", "document", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "HTMLElement", "Node"];
  const saved = Object.fromEntries(keys.map((key) => [key, globals[key]]));
  globals.window = dom.window;
  globals.document = dom.window.document;
  globals.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number;
  globals.cancelAnimationFrame = (handle: number) => clearTimeout(handle);
  globals.HTMLElement = dom.window.HTMLElement;
  globals.Node = dom.window.Node;

  const requests: OpenArtifactRequest[] = [];
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const tree = (status = "completed") => (
    <OrvletIntlProvider>
      <ArtifactOpenerProvider
        available
        taskId="task-1"
        workspacePath="/work/project"
        onOpen={(request) => requests.push(request)}
      >
        <CanvasToolCallBlock {...context(status)} />
      </ArtifactOpenerProvider>
    </OrvletIntlProvider>
  );
  try {
    await act(async () => {
      root.render(tree("running"));
    });
    assert.equal(requests.length, 0, "nothing opens while the call runs");
    await act(async () => {
      root.render(tree("completed"));
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.taskId, "task-1");
    assert.equal(requests[0]?.workspacePath, "/work/project");
    assert.deepEqual(requests[0]?.target, {
      kind: "doc",
      path: "/work/project/canvases/plan.orvdoc.json",
      title: "Plan",
    });
    await act(async () => {
      root.render(tree("completed"));
    });
    assert.equal(requests.length, 1, "a re-render does not reopen the same canvas");
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const key of keys) {
      if (saved[key] === undefined) delete globals[key];
      else globals[key] = saved[key];
    }
    dom.window.close();
  }
});

test("settings helpers read titles and tabs, drop non-canvases and sort", () => {
  const document = (title: string, tabs: number) =>
    JSON.stringify({ version: 1, tabs: Array.from({ length: tabs }, (_, index) => ({ id: `t${index}` })), title });
  assert.deepEqual(parseCanvasDocument(document("Plan", 2)), { title: "Plan", tabs: 2 });
  assert.equal(parseCanvasDocument("{"), null);
  assert.equal(parseCanvasDocument(JSON.stringify({ version: 2, tabs: [] })), null);
  assert.equal(parseCanvasDocument(JSON.stringify({ version: 1 })), null);
  const rows = canvasRowsFromFiles([
    { absolutePath: "/p/canvases/z.orvdoc.json", path: "canvases/z.orvdoc.json", content: document("Zeta", 1) },
    { absolutePath: "/p/canvases/a.orvdoc.json", path: "canvases/a.orvdoc.json", content: document("Alpha", 3) },
    { absolutePath: "/p/canvases/readme.md", path: "canvases/readme.md", content: "# no" },
    { absolutePath: "/p/canvases/bad.orvdoc.json", path: "canvases/bad.orvdoc.json", content: null },
  ]);
  assert.deepEqual(rows, [
    { path: "canvases/a.orvdoc.json", title: "Alpha", tabs: 3 },
    { path: "canvases/z.orvdoc.json", title: "Zeta", tabs: 1 },
  ]);
});
