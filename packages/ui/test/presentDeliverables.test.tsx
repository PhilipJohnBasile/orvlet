// specs/present-deliverables.md "Deliverables card". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/presentDeliverables.test.tsx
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
import { PresentToolCallBlock } from "../src/ToolCallBlocks/renderers/present.js";
import {
  deliverableOpenTarget,
  openableLinkUrl,
  parsePresentView,
} from "../src/ToolCallBlocks/renderers/presentDeliverables.js";
import { resolveToolCallRenderer } from "../src/ToolCallBlocks/resolveRenderer.js";
import type { ToolCallBlockRenderContext } from "../src/ToolCallBlocks/shared.js";

const INPUT = {
  summary: "Built the **report** page. ![x](https://evil.example/pixel.png)",
  deliverables: [
    { title: "Report page", path: "/work/site/report.html", kind: "artifact", action: "created" },
    { title: "Parser", path: "src/parse.ts", kind: "file", action: "modified", description: "Handles CSV" },
    { title: "Old notes", path: "notes.md", kind: "file", action: "deleted" },
    { title: "Pull request", url: "https://github.com/o/r/pull/1", kind: "link" },
    { title: "Local script", url: "javascript:alert(1)", kind: "link" },
    { title: "Coverage", kind: "report", description: "92 %" },
  ],
};
const OUTPUT = {
  status: "presented",
  count: 6,
  summary: INPUT.summary,
  deliverables: INPUT.deliverables.map((item) =>
    item.path?.startsWith("/work/site/") ? { ...item, path: item.path.slice("/work/site/".length) } : item,
  ),
};

function context(
  overrides: Partial<ToolCallBlockRenderContext> = {},
  status = "completed",
  output: unknown = OUTPUT,
): ToolCallBlockRenderContext {
  return {
    toolCallNode: {
      toolCall: {
        toolId: "tool-present",
        kind: "other",
        toolName: "present",
        title: "present",
        status,
        input: INPUT,
        output,
      },
    },
    workspacePath: "/work/site",
    isRunning: status === "running",
    forceOpen: true,
    statusLabel: "",
    ...overrides,
  } as unknown as ToolCallBlockRenderContext;
}

test("the output is parsed (JSON string or object) with the input as fallback", () => {
  const fromObject = parsePresentView(INPUT, OUTPUT);
  const fromString = parsePresentView(INPUT, JSON.stringify(OUTPUT));
  const fromInput = parsePresentView(INPUT, undefined);
  assert.deepEqual(fromObject, fromString);
  assert.equal(fromObject?.deliverables.length, 6);
  assert.equal(fromObject?.deliverables[0]?.path, "report.html");
  assert.equal(fromInput?.deliverables[0]?.path, "/work/site/report.html");
  assert.equal(parsePresentView("not json", "nope"), null);
  assert.equal(parsePresentView({ deliverables: [{ kind: "file" }] }, undefined)?.deliverables.length, 0);
});

test("rows open artifacts, files and only http(s) links; deleted and plain rows do not open", () => {
  const view = parsePresentView(INPUT, OUTPUT)!;
  const targets = view.deliverables.map((item) => deliverableOpenTarget(item, "/work/site"));
  assert.deepEqual(targets[0], { type: "artifact", path: "/work/site/report.html", title: "report.html", outsideWorkspace: false });
  assert.deepEqual(targets[1], { type: "file", path: "/work/site/src/parse.ts", title: "parse.ts", outsideWorkspace: false });
  assert.equal(targets[2], null);
  assert.deepEqual(targets[3], { type: "link", url: "https://github.com/o/r/pull/1" });
  assert.equal(targets[4], null);
  assert.equal(targets[5], null);
  assert.equal(openableLinkUrl("file:///etc/passwd"), null);
  // Paths outside the project are marked and ask before opening (review finding F6).
  assert.equal(deliverableOpenTarget({ title: "k", kind: "file", path: "/Users/me/.ssh/id_rsa" }, "/work/site")?.type, "file");
  assert.equal((deliverableOpenTarget({ title: "k", kind: "file", path: "/Users/me/.ssh/id_rsa" }, "/work/site") as { outsideWorkspace: boolean }).outsideWorkspace, true);
  assert.equal((deliverableOpenTarget({ title: "k", kind: "file", path: "../other/x.md" }, "/work/site") as { outsideWorkspace: boolean }).outsideWorkspace, true);
  assert.equal((deliverableOpenTarget({ title: "k", kind: "file", path: "/work/site-2/x.md" }, "/work/site") as { outsideWorkspace: boolean }).outsideWorkspace, true);
});

test("the renderer is chosen by name and the summary is plain text, never Markdown", () => {
  assert.equal(resolveToolCallRenderer(context()), PresentToolCallBlock);
  const markup = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PresentToolCallBlock {...context()} />
    </OrvletIntlProvider>,
  );
  assert.match(markup, /Deliverables/);
  assert.match(markup, /6 items/);
  assert.match(markup, /Built the \*\*report\*\* page\./);
  assert.doesNotMatch(markup, /<img|<strong/);
  assert.match(markup, /Created/);
  assert.match(markup, /Modified/);
  assert.match(markup, /Deleted/);
  assert.match(markup, /Handles CSV/);
  assert.match(markup, /github\.com/);
});

test("clicking rows calls the artifact opener, the file preview and the browser", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", {
    pretendToBeVisual: true,
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const keys = ["window", "document", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "HTMLElement"];
  const saved = Object.fromEntries(keys.map((key) => [key, globals[key]]));
  const savedNavigator = globals.navigator;
  Object.assign(globals, {
    window: dom.window,
    document: dom.window.document,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  const opened: OpenArtifactRequest[] = [];
  const files: unknown[] = [];
  const urls: string[] = [];
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <ArtifactOpenerProvider
            available
            taskId="task-1"
            workspacePath="/work/site"
            onOpen={(request) => opened.push(request)}
          >
            <PresentToolCallBlock
              {...context({
                onOpenCodeViewer: (source) => files.push(source),
                onOpenBrowserUrl: (url) => urls.push(url),
              })}
            />
          </ArtifactOpenerProvider>
        </OrvletIntlProvider>,
      );
    });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=deliverable-open]")];
    assert.deepEqual(
      buttons.map((button) => button.dataset.openType),
      ["artifact", "file", "link"],
    );
    await act(async () => {
      for (const button of buttons) button.click();
    });
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.taskId, "task-1");
    assert.deepEqual(opened[0]!.target, { kind: "file", path: "/work/site/report.html", title: "report.html" });
    assert.deepEqual(files, [{ type: "file", title: "parse.ts", path: "/work/site/src/parse.ts" }]);
    assert.deepEqual(urls, ["https://github.com/o/r/pull/1"]);
    assert.equal(container.querySelectorAll("[data-testid=deliverable-static]").length, 3);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globals, saved);
    Object.defineProperty(globalThis, "navigator", { value: savedNavigator, configurable: true });
    dom.window.close();
  }
});

test("a running call shows no open buttons", () => {
  const markup = renderToStaticMarkup(
    <OrvletIntlProvider>
      <PresentToolCallBlock {...context({ onOpenBrowserUrl: () => {} }, "running", undefined)} />
    </OrvletIntlProvider>,
  );
  assert.doesNotMatch(markup, /deliverable-open/);
});
