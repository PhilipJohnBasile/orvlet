import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import type { CodeViewerSource } from "../src/lib/codeViewer.js";
import {
  getActiveSidePaneTab,
  openCodeViewerSidePane,
  type WorkspaceSidePaneState,
} from "../src/lib/workspaceSidePane.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { testDom } from "./domGlobals.js";

const observation = {
  toolCallId: "shell-diff-pane-test",
  attribution: "observed_interval",
  startedAt: "2026-09-30T12:00:00.000Z",
  completedAt: "2026-09-30T12:00:01.000Z",
  files: [
    {
      path: "/workspace/selected.ts",
      status: "changed",
      patch: "--- before\n+++ after\n-old value\n+new value",
      truncated: true,
    },
  ],
};

function toolCallNode(fileObservations: unknown): TaskChatToolCallTreeNode {
  return {
    toolCall: {
      toolId: "shell-diff-pane-test",
      toolName: "Bash",
      kind: "Bash",
      title: "Run shell command",
      input: { command: "replace selected.ts", diff_paths: ["selected.ts"] },
      output: { display: { kind: "bash_output", fileObservations, output: "", truncated: false } },
      status: "completed",
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

test("Bash tool result opens its observed patch through the workspace diff pane route", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: CodeViewerSource[] = [];
  let paneState: WorkspaceSidePaneState | null = null;

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ToolCallBlock
            toolCallNode={toolCallNode(observation)}
            workspacePath="/workspace"
            onOpenCodeViewer={(source) => {
              opened.push(source);
              paneState = openCodeViewerSidePane(paneState, source);
            }}
          />
        </OrvletIntlProvider>,
      ),
    );
    const openDiff = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Open diff",
    );
    assert.ok(openDiff, "changed shell observations have an action to open the diff pane");
    await act(async () =>
      openDiff!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })),
    );

    assert.deepEqual(opened, [
      {
        type: "patch",
        title: "Shell command changes: selected.ts (truncated)",
        path: "/workspace/selected.ts",
        patch: "--- before\n+++ after\n-old value\n+new value",
      },
    ]);
    const activeTab = getActiveSidePaneTab(paneState);
    assert.equal(activeTab?.type, "code-viewer");
    if (activeTab?.type === "code-viewer") {
      assert.equal(activeTab.source.type, "patch");
      assert.equal(activeTab.source.path, "/workspace/selected.ts");
      assert.match(activeTab.source.type === "patch" ? activeTab.source.patch : "", /\+new value/u);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("unchanged and unavailable shell observations do not offer a diff-pane action", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: CodeViewerSource[] = [];
  const files = [
    { path: "/workspace/unchanged.ts", status: "unchanged" },
    { path: "/workspace/unavailable.ts", status: "unavailable", reason: "Read was denied." },
  ];
  const noPatchObservation = { ...observation, files };

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ToolCallBlock
            toolCallNode={toolCallNode(noPatchObservation)}
            workspacePath="/workspace"
            onOpenCodeViewer={(source) => opened.push(source)}
          />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(
      Array.from(container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Open diff",
      ),
      false,
    );
    assert.deepEqual(opened, []);
  } finally {
    await act(async () => root.unmount());
  }
});

test("changed shell observations remain inline when the diff-pane callback is unavailable", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ToolCallBlock toolCallNode={toolCallNode(observation)} workspacePath="/workspace" />
        </OrvletIntlProvider>,
      ),
    );
    assert.match(container.textContent ?? "", /old value/u);
    assert.equal(
      Array.from(container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Open diff",
      ),
      false,
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("shell observations for a different tool-call ID are rejected by the renderer", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: CodeViewerSource[] = [];

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ToolCallBlock
            toolCallNode={toolCallNode({ ...observation, toolCallId: "another-tool-call" })}
            workspacePath="/workspace"
            onOpenCodeViewer={(source) => opened.push(source)}
          />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector("[aria-label='Shell file observations']"), null);
    assert.deepEqual(opened, []);
  } finally {
    await act(async () => root.unmount());
  }
});
