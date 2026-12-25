// Mount the production parent turn and child cards in synthetic DOM; no browser or app launch.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { registerHooks } from "node:module";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "../src/lib/codePreviewSettings.js";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { externalAgentChildRecordSchema } from "@orvlet/shared/external-agent-children";

Object.assign(globalThis, { React });
test("production parent turn keeps children collapsible, labelled and read-only across completion and remount", async () => {
  const assets = registerHooks({ load(url, context, next) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url)) return { format: "module", source: `export default ${JSON.stringify(url)}`, shortCircuit: true };
    return next(url, context);
  } });
  const { ConversationTurnGroup } = await import("../src/v4/ConversationTurnGroup.js");
  assets.deregister();
  const container = testDom.window.document.getElementById("root")!;
  let root = createRoot(container);
  let commands = 0;
  const record = externalAgentChildRecordSchema.parse({ externalChild: true, childId: "native-1", rawChildId: "native-1", nativeSessionId: "native-1", sourceKind: "native_child_session", provenance: { agentId: "codex", agentTitle: "Codex" }, role: "Reviewer", prompt: "Inspect synthetic module", status: "running", steps: [{ id: "s1", title: "Read module", status: "completed" }] });
  const child = (done: boolean): ToolCallRow => ({ kind: "toolCall", rowId: 3, createdAt: 3, createdAtSeq: 3, turnId: "turn", toolCallId: "ext_child", toolName: "Subagent", input: { ...record, ...(done ? { status: "completed", result: "Module checked" } : {}) }, inputText: "", status: done ? "success" : "running" });
  const render = async (done: boolean) => {
    const rows: ConversationRow[] = [
      { kind: "turnHeader", rowId: 1, createdAt: 1, createdAtSeq: 1, turnId: "turn", state: done ? "completedSuccess" : "running" } as ConversationRow,
      { kind: "userInput", rowId: 2, createdAt: 2, createdAtSeq: 2, turnId: "turn", text: "Parent request", delivery: "prompt" } as ConversationRow,
      child(done),
      { ...child(done), rowId: 4, toolCallId: "ext_partial", input: { ...record, childId: "partial", rawChildId: "partial", role: undefined, prompt: undefined, steps: [], status: "incomplete", incompleteReason: "Provider omitted final result" }, status: "error" },
    ];
    const unit = buildConversationTurnRenderUnits(rows, { sessionPhase: done ? "completedSuccess" : "running" })[0]!;
    await act(async () => root.render(<OrvletIntlProvider><TabStoreProvider><PlatformProvider platform={{} as never}><TooltipProvider><ServiceProvider services={{ settingService: { get: async () => ({}) } } as never}>
      <ConversationTurnGroup unit={unit} context={{ workspacePath: "/same", workspaceIdentity: "remote:fixture", workspaceRemoteSessionId: "remote1", sessionId: "parent", logEpoch: "e1", theme: "light", codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS, onOpenSubagentSession: () => commands++ } as never} onFork={() => commands++} onEdit={async () => { commands++; }} />
    </ServiceProvider></TooltipProvider></PlatformProvider></TabStoreProvider></OrvletIntlProvider>));
  };
  const expand = async () => {
    for (const button of container.querySelectorAll<HTMLButtonElement>('[data-testid="external-child-item-trigger"]')) if (button.getAttribute("aria-expanded") === "false") await act(async () => button.click());
  };
  try {
    await render(false); await expand();
    assert.match(container.textContent!, /Parent request/);
    assert.match(container.textContent!, /Inspect synthetic module/);
    assert.match(container.textContent!, /Read module/);
    assert.match(container.textContent!, /Role not reported/);
    assert.match(container.textContent!, /Provider omitted final result/);
    await render(true); await expand();
    assert.match(container.textContent!, /Module checked/);
    for (const child of container.querySelectorAll('[data-external-child-id]')) {
      assert.equal(child.querySelector('a,input,textarea,[contenteditable="true"]'), null);
      assert.equal(child.querySelectorAll('button').length, 1, "only collapse is interactive");
    }
    const listButton = container.querySelector<HTMLButtonElement>('[data-testid="external-child-list-trigger"]');
    assert.ok(listButton);
    await act(async () => listButton.click());
    assert.equal(listButton.getAttribute("aria-expanded"), "false");
    await act(async () => root.unmount()); root = createRoot(container);
    await render(true); await expand();
    assert.match(container.textContent!, /Module checked/);
    assert.equal(commands, 0, "read-only expansion never dispatches a command");
  } finally { await act(async () => root.unmount()); }
});
