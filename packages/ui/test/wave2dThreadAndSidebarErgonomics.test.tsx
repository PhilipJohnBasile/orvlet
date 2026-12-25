// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/ui/test/wave2dThreadAndSidebarErgonomics.test.tsx
// Covers Wave 2D: UnifiedAuxThreadViewer + ask-first @side-chat, Hide tool calls toggle,
// AutomationMoveThreadControl, sidebar folder drag-and-drop, and Archive view delete confirmation.

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { IOrvletAgentService, IOrvletTaskService } from "@orvlet/services";
import { UnifiedAuxThreadViewer } from "../src/app-shell/UnifiedAuxThreadViewer.js";
import {
  onAddSideChatReference,
  resetSideChatReferenceRegistryForTests,
  type SideChatReferenceAttachment,
} from "../src/lib/sideChatReference.js";
import { buildSideChatMentionItems } from "../src/mentions/providers/sideChatMentionProvider.js";
import { normalizeChatReadingSettings } from "../src/v4/chatReadingSettings.js";
import { filterRowsForHideToolCalls } from "../src/v4/transcriptViews.js";
import { AutomationMoveThreadControl } from "../src/settings/AutomationMoveThreadControl.js";
import {
  isExternalFolderDropDragEvent,
  resolveDroppedProjectFolders,
} from "../src/WorkspaceSidebar/sidebarFolderDrop.js";
import { WORKSPACE_FILE_DRAG_MIME } from "../src/lib/workspaceFileDrag.js";
import { deleteSingleArchivedTaskWithConfirmation } from "../src/ArchivedTasksBatchDeleteBar.js";

Object.assign(globalThis, { React });

function mount(node: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("UnifiedAuxThreadViewer switches aux tabs, links back to parent, and enforces ask-first side-chat reference", () => {
  resetSideChatReferenceRegistryForTests();
  const switchedTabs: string[] = [];
  const returnedParents: string[] = [];
  const stagedRefs: SideChatReferenceAttachment[] = [];
  const unsub = onAddSideChatReference((ref) => stagedRefs.push(ref));

  const view = mount(
    <UnifiedAuxThreadViewer
      kind="side-chat"
      activeTabId="tab-side-1"
      title="OAuth security check"
      workspacePath="/repo/demo"
      workspaceIdentity="remote:host-1:/repo/demo"
      parentSessionId="parent-1"
      childSessionId="side-1"
      summaryText="Verified strict https and loopback validation."
      auxTabs={[
        { id: "tab-side-1", kind: "side-chat", title: "OAuth security check", sessionId: "side-1" },
        { id: "tab-sub-1", kind: "subagent", title: "Code reviewer", sessionId: "sub-1" },
        { id: "tab-link-1", kind: "linked-task", title: "PR check workflow", sessionId: "wf-1" },
      ]}
      onSelectAuxTab={(tabId) => switchedTabs.push(tabId)}
      onReturnToParentThread={(parentId) => returnedParents.push(parentId)}
    >
      <div>Aux body</div>
    </UnifiedAuxThreadViewer>,
  );

  try {
    // Active side chat is discoverable under its exact workspaceIdentity, not by path alone.
    const sameIdentity = buildSideChatMentionItems({
      workspacePath: "/repo/demo",
      workspaceIdentity: "remote:host-1:/repo/demo",
      parentSessionId: "parent-1",
      query: "side-chat oauth",
    });
    assert.equal(sameIdentity.length, 1);
    assert.equal(sameIdentity[0]?.data?.sideChatReference?.childSessionId, "side-1");

    const localOnly = buildSideChatMentionItems({
      workspacePath: "/repo/demo",
      parentSessionId: "parent-1",
      query: "side-chat",
    });
    assert.equal(localOnly.length, 0, "never merges remote side chat by filesystem path alone");

    // Clicking Add to chat stages an ask-first reference chip (never auto-sends).
    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="aux-viewer-add-to-chat"]')?.click();
    });
    assert.equal(stagedRefs.length, 1);
    assert.equal(stagedRefs[0]?.childSessionId, "side-1");
    assert.equal(stagedRefs[0]?.workspaceKey, "remote:host-1:/repo/demo");

    // Tab switching & parent back-link work cleanly.
    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="aux-tab-tab-sub-1"]')?.click();
      view.container.querySelector<HTMLButtonElement>('[data-testid="aux-viewer-back-to-parent"]')?.click();
    });
    assert.deepEqual(switchedTabs, ["tab-sub-1"]);
    assert.deepEqual(returnedParents, ["parent-1"]);
  } finally {
    unsub();
    view.unmount();
    resetSideChatReferenceRegistryForTests();
  }
});

test("Hide tool calls toggle hides intermediate tool calls while preserving replies, visuals, answer cards, mockups, and approvals", () => {
  assert.equal(Boolean(normalizeChatReadingSettings({}).hideToolCalls), false);
  assert.equal(normalizeChatReadingSettings({ hideToolCalls: true }).hideToolCalls, true);
  assert.equal(Boolean(normalizeChatReadingSettings({ hideToolCalls: "yes" }).hideToolCalls), false);

  const base = { turnId: "t1", createdAt: 1, createdAtSeq: 1 };
  const rows: ConversationRow[] = [
    { ...base, rowId: 1, kind: "userInput", text: "Show metrics", origin: "realUser" },
    { ...base, rowId: 2, kind: "toolCall", toolCallId: "tc-read", toolName: "Read", status: "success", inputText: "{}" },
    {
      ...base,
      rowId: 3,
      kind: "toolCall",
      toolCallId: "tc-visual",
      toolName: "publish_html_page",
      status: "success",
      inputText: "{}",
      output: {
        text: JSON.stringify({
          status: "published",
          title: "Chart",
          html: "<div>Chart</div>",
          placement: "inline",
        }),
      },
    },
    { ...base, rowId: 4, kind: "toolCall", toolCallId: "tc-answer", toolName: "AnswerCard", status: "success", inputText: "{}" },
    { ...base, rowId: 5, kind: "toolCall", toolCallId: "tc-mockup", toolName: "PreviewMockup", status: "success", inputText: "{}" },
    { ...base, rowId: 6, kind: "toolCall", toolCallId: "tc-approve", toolName: "Bash", status: "pendingApproval", inputText: "{}" },
    { ...base, rowId: 7, kind: "toolCall", toolCallId: "tc-question", toolName: "AskUserQuestionAsync", status: "running", inputText: "{}" },
    {
      ...base,
      rowId: 8,
      kind: "toolCall",
      toolCallId: "tc-mcp-auth",
      toolName: "mcp__linear__list_issues",
      status: "error",
      inputText: "{}",
      error: { code: "401", message: "MCP auth required: https://auth.linear.app/oauth" },
    },
    { ...base, rowId: 9, kind: "assistantText", text: "Here is the summary.", state: "complete" },
    { ...base, rowId: 10, kind: "timelineMarker", marker: { type: "compact", origin: "manual", status: "success", strategy: "clear" } },
  ];

  const hidden = filterRowsForHideToolCalls(rows, true);
  assert.deepEqual(
    hidden.map((row) => row.rowId),
    [1, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(filterRowsForHideToolCalls(rows, false).length, rows.length);
});

test("AutomationMoveThreadControl moves scheduled task and exposes two-way back-links", async () => {
  const movedTargets: Array<string | null> = [];
  const openedThreads: string[] = [];

  const view = mount(
    <AutomationMoveThreadControl
      automation={{
        automationId: "auto-1",
        targetTaskId: "thread-new",
        previousTargetTaskId: "thread-old",
        targetTaskMovedAt: 1700000000000,
      }}
      candidateTasks={[
        { taskId: "thread-old", title: "Original Thread" },
        { taskId: "thread-new", title: "Current Thread" },
        { taskId: "thread-target", title: "Release Thread" },
      ]}
      onMoveToThread={async (nextTarget) => {
        movedTargets.push(nextTarget);
      }}
      onOpenThread={(taskId) => openedThreads.push(taskId)}
    />,
  );

  try {
    assert.ok(view.container.querySelector('[data-testid="automation-previous-thread-backlink"]'));

    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="automation-open-current-thread"]')?.click();
      view.container.querySelector<HTMLButtonElement>('[data-testid="automation-open-previous-thread"]')?.click();
    });
    assert.deepEqual(openedThreads, ["thread-new", "thread-old"]);

    const select = view.container.querySelector<HTMLButtonElement>('[data-testid="automation-move-thread-select"]');
    assert.ok(select);
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () =>
      select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const targetOption = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.trim() === "Release Thread",
    );
    assert.ok(targetOption, "the thread-target option is offered");
    await act(async () => targetOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    const applyBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="automation-move-thread-apply"]');
    assert.ok(applyBtn && !applyBtn.disabled);
    await act(async () => {
      applyBtn.click();
      await Promise.resolve();
    });
    assert.deepEqual(movedTargets, ["thread-target"]);
  } finally {
    view.unmount();
  }
});

test("sidebar folder drag-and-drop validates directories and rejects files or internal drags", async () => {
  assert.equal(
    isExternalFolderDropDragEvent({ types: [WORKSPACE_FILE_DRAG_MIME, "Files"] }),
    false,
  );
  assert.equal(isExternalFolderDropDragEvent({ types: ["Files"] }), true);

  const statMap = new Map<string, boolean>([
    ["/Users/dev/project-one", true],
    ["/Users/dev/readme.md", false],
  ]);

  const resolved = await resolveDroppedProjectFolders({
    dataTransfer: {
      types: ["text/uri-list"],
      getData: () => "file:///Users/dev/project-one\nfile:///Users/dev/readme.md\nhttps://example.com/nope",
    },
    statPath: async (path) => {
      const isDir = statMap.get(path);
      return isDir === undefined ? null : { isDirectory: isDir };
    },
  });
  assert.deepEqual(resolved.folders, ["/Users/dev/project-one"]);
  assert.equal(resolved.rejectedCount, 1);
});

test("Archive view single-task deletion requires explicit confirmation", async () => {
  let deleteCalls = 0;
  const deletedTargets: string[] = [];
  const taskService = {
    deleteTask: async () => {
      deleteCalls += 1;
    },
  } as unknown as IOrvletTaskService;
  const agentService = {} as unknown as IOrvletAgentService;

  const cancelled = await deleteSingleArchivedTaskWithConfirmation({
    target: {
      taskKey: "/repo:task-9",
      taskId: "task-9",
      title: "Archived refactor",
      workspacePath: "/repo",
      taskService,
      agentService,
    },
    deleteMode: "wipe",
    confirmDialog: async (input) => {
      assert.match(input.title, /Archived refactor/u);
      return false;
    },
    titlePrefix: "Delete archived task",
    description: "Permanently delete?",
    confirmLabel: "Delete",
    platform: null,
    onStart: () => {},
    onFinish: () => {},
    onDeleted: (target) => deletedTargets.push(target.taskId),
  });
  assert.equal(cancelled, false);
  assert.equal(deleteCalls, 0);

  const confirmed = await deleteSingleArchivedTaskWithConfirmation({
    target: {
      taskKey: "/repo:task-9",
      taskId: "task-9",
      title: "Archived refactor",
      workspacePath: "/repo",
      taskService,
      agentService,
    },
    deleteMode: "wipe",
    confirmDialog: async () => true,
    titlePrefix: "Delete archived task",
    description: "Permanently delete?",
    confirmLabel: "Delete",
    platform: null,
    onStart: () => {},
    onFinish: () => {},
    onDeleted: (target) => deletedTargets.push(target.taskId),
  });
  assert.equal(confirmed, true);
  assert.equal(deleteCalls, 1);
  assert.deepEqual(deletedTargets, ["task-9"]);
});
