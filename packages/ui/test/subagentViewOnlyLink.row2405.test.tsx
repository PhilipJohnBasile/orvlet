// Row 2405 (specs/subagent-view-only-sessions.md): the parent transcript's Agent row links to the
// subagent's own session, which opens in a read-only side pane.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/subagentViewOnlyLink.row2405.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ConversationAgentToolCallRow } from "../src/v4/ConversationAgentToolCallRow.js";
import { openSubagentSessionSidePane } from "../src/lib/workspaceSidePane.js";

Object.assign(globalThis, { React });

const row = {
  kind: "toolCall", rowId: 7, createdAt: 1, createdAtSeq: 1, turnId: "t1", toolCallId: "call-1",
  toolName: "Agent", status: "completed",
  inputText: JSON.stringify({ description: "survey the repo", prompt: "p", subagent_type: "general-purpose" }),
} as ToolCallRow;

async function mount(childSessionId: string | undefined, opened: unknown[]) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const context = {
    sessionId: "parent-1", rootSessionId: "root-1", workspacePath: "/w",
    onOpenSubagentSession: (request: unknown) => opened.push(request),
  };
  const item = { kind: "agentToolCall", row, subagentRow: { childSessionId, subagentType: "general-purpose" } };
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ConversationAgentToolCallRow {...({ item, context } as never)} />
      </OrvletIntlProvider>,
    ),
  );
  return { container, unmount: () => act(async () => root.unmount()) };
}

test("the parent transcript row has an open link that opens the child session", async () => {
  const opened: unknown[] = [];
  const { container, unmount } = await mount("child-9", opened);
  try {
    const link = container.querySelector('[data-testid*="child-9"]') as HTMLElement | null;
    assert.ok(link, container.innerHTML.slice(0, 600));
    await act(async () => link.click());
    assert.deepEqual(opened, [
      { rootSessionId: "root-1", parentSessionId: "parent-1", childSessionId: "child-9", subagentType: "general-purpose", title: "survey the repo" },
    ]);
  } finally {
    await unmount();
  }
});

test("no link without a child session id", async () => {
  const { container, unmount } = await mount(undefined, []);
  try {
    assert.equal(container.querySelector('[data-testid*="subagent-open"]'), null);
    assert.equal(container.querySelector('[aria-label="Open on the right"]'), null);
  } finally {
    await unmount();
  }
});

test("the opened tab is the child's own session under the parent, one tab per child", () => {
  const base = { workspaceKey: "k", workspacePath: "/w", rootSessionId: "root-1", parentSessionId: "parent-1", subagentType: "general-purpose" };
  const a = openSubagentSessionSidePane(null, { ...base, childSessionId: "child-9", title: "survey" });
  const b = openSubagentSessionSidePane(a, { ...base, childSessionId: "child-9", title: "survey" });
  const c = openSubagentSessionSidePane(b, { ...base, childSessionId: "child-10", title: "other" });
  const subs = (s: typeof c) => s.tabs.filter((t) => t.type === "subagent-session");
  assert.equal(subs(a).length, 1);
  assert.equal(subs(b).length, 1);
  assert.equal(subs(c).length, 2);
  const tab = subs(a)[0] as { childSessionId: string; parentSessionId: string };
  assert.equal(tab.childSessionId, "child-9");
  assert.equal(tab.parentSessionId, "parent-1");
});

test("the subagent side pane mounts its session read-only", () => {
  const src = readFileSync(new URL("../src/app-shell/SubagentSessionSidePane.tsx", import.meta.url), "utf8");
  assert.match(src, /sessionId=\{tab\.childSessionId\}[\s\S]*?\n\s+readOnly\n/u);
});
