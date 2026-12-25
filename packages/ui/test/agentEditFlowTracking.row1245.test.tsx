// specs/editor-edit-flow-agent-edits.md: agent edits to files that are not open are tracked, with the
// prior text rebuilt from the tool call's reported diff. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentEditFlowTracking.row1245.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { V4_WIRE_PROTOCOL_VERSION, type ConversationRow, type ConversationSnapshot, type ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { collectAgentFileDiffs, reverseApplyAgentDiffs } from "../src/file-editor/agentEditBase.js";
import { useAgentEditFlowTracking, type AgentEditFlowTrackingOptions } from "../src/file-editor/useAgentEditFlowTracking.js";
import { useEditFlowStore } from "../src/file-editor/editFlowStore.js";
import { acquireSessionsIndex, releaseSessionsIndex } from "../src/v4/sessionsIndexRegistry.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";

const diffRow = (toolCallId: string, filePath: string, hunks: unknown[], extra: Record<string, unknown> = {}, endedAt = Date.now()) =>
  ({
    rowId: 1, turnId: "turn", createdAt: endedAt, createdAtSeq: 1, kind: "toolCall", toolCallId, toolName: "Edit", status: "success",
    inputText: "{}", endedAt,
    output: { text: "ok", display: { kind: "file_diff", filePath, additions: 1, deletions: 1, structuredPatch: hunks, ...extra } },
  }) as unknown as ConversationRow;

test("prior text is rebuilt from reported hunks, newest call first, and refused when text moved on", () => {
  const first = diffRow("c1", "/p/a.ts", [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-two", "+TWO"] }]);
  const second = diffRow("c2", "src/../a.ts", [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: ["-one", " TWO", "+ONE"] }]);
  const diffs = collectAgentFileDiffs([first, second], "/p/src");
  assert.equal(diffs[0]!.filePath, "/p/a.ts");
  assert.equal(diffs.length, 2);
  // The relative path resolves against the root: "/p/src/src/../a.ts" is not "/p/a.ts", so only absolute ones match.
  const same = collectAgentFileDiffs([first], "/p");
  assert.equal(reverseApplyAgentDiffs("one\nTWO\nthree\n", same), "one\ntwo\nthree\n");
  assert.equal(reverseApplyAgentDiffs("one\nOTHER\nthree\n", same), null);
  assert.equal(reverseApplyAgentDiffs("x", []), null);
  const created = collectAgentFileDiffs([diffRow("c3", "/p/new.ts", [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ["+a", "+b"] }])], "/p");
  assert.equal(reverseApplyAgentDiffs("a\nb", created), "");
  const truncated = collectAgentFileDiffs([diffRow("c4", "/p/t.ts", [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }], { truncated: true })], "/p");
  assert.equal(reverseApplyAgentDiffs("b", truncated), null);
  assert.deepEqual(collectAgentFileDiffs([diffRow("old", "/p/a.ts", [], {}, 10)], "/p", 1000), []);
});

test("a finished agent edit to a file that is not open is recorded with the rebuilt base", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const names = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  names.forEach((name) => Object.defineProperty(globalThis, name, { configurable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] }));
  const root = createRoot(dom.window.document.getElementById("root")!);
  let sub = 0;
  const service = {
    async helloConversationV4() { return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "t", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} }; },
    async initializeConversationV4() {},
    async subscribeSessionsIndexV4() { return { ack: { subscriptionId: `index-${++sub}`, mode: "snapshot", logEpoch: "epoch" } }; },
    async subscribeConversationV4() { return { ack: { subscriptionId: `conversation-${++sub}`, mode: "snapshot", logEpoch: "epoch" } }; },
    async unsubscribeSessionsIndexV4() {}, async unsubscribeConversationV4() {},
    onDynamicSessionsIndexFrame() { return () => ({ dispose() {} }); },
    onDynamicConversationFrame() { return () => ({ dispose() {} }); },
    onAgentRuntimeRestarted() { return { dispose() {} }; },
  } as unknown as NonNullable<AgentEditFlowTrackingOptions["agentService"]>;
  const scope = { workspaceKey: "/p", workspacePath: "/p" };
  const index = acquireSessionsIndex(scope, service);
  const connection = acquireWorkspaceConnection({ workspacePath: "/p" }, service);
  connection.activateRemoteService();
  const lease = connection.layer.acquire("actor:a");
  const disk: Record<string, string> = { "/p/lib.ts": "one\nTWO\nthree\n", "/p/.env": "SECRET=2\n" };
  const checks: string[] = [];
  const options: AgentEditFlowTrackingOptions = {
    agentService: service,
    fileService: { readWorkspaceTextFile: async ({ path }) => (path in disk ? { status: "ok", path, content: disk[path]!, version: { sha256: "x" } as never } : ({ status: "missing", message: "" } as never)) },
    completionService: {
      checkEditFlowPaths: async ({ paths }) => {
        checks.push(...paths);
        return { accepted: paths.map((path) => ({ path, relativePath: path.slice(3) })), refused: [] };
      },
    },
    workspaceKey: "/p",
    workspacePath: "/p",
  };
  function Harness() { useAgentEditFlowTracking(options); return null; }
  try {
    await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
    index.handleFrame({ topic: "sessions-index//p", subscriptionId: "index-1", fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot: { protocolVersion: 1, workspaceId: "/p", logEpoch: "epoch", sessions: [{ sessionId: "actor:a", workspaceId: "/p", title: "A", phase: "running", sessionEnded: false, hasBackgroundWork: false, lastActivityAt: Date.now(), createdAt: 0 }] } } }, { deliveryKind: "initial" });
    const rows = [
      diffRow("e1", "/p/lib.ts", [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-two", "+TWO"] }]),
      diffRow("e2", "/p/.env", [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-SECRET=1", "+SECRET=2"] }]),
    ] as unknown as ToolCallRow[];
    const snapshot = { protocolVersion: 1, sessionId: "actor:a", logEpoch: "epoch", seq: 1, revision: 1, control: {}, availability: {}, inputRouting: {}, config: {}, usage: {}, queue: { items: [] }, pendingInteractions: [], pendingCommands: [], backgroundWorks: [], goal: null, plan: null, rows: { window: rows, firstRowId: 1, totalCount: 2 } } as unknown as ConversationSnapshot;
    await act(async () => root.render(createElement(Harness)));
    lease.store.handleFrame({ topic: "conversation/actor:a", subscriptionId: lease.store.getState().subscriptionId!, fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot } }, { deliveryKind: "initial" });
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 800)); });
    const files = useEditFlowStore.getState().workspaces["/p"]?.files ?? [];
    assert.deepEqual(files.map((file) => [file.relativePath, file.base, file.latest]), [["lib.ts", "one\ntwo\nthree\n", "one\nTWO\nthree\n"]]);
    assert.ok(!checks.includes("/p/.env"), "a secret file is never sent to the Host check");
  } finally {
    await act(async () => root.unmount());
    useEditFlowStore.getState().clear("/p");
    lease.release(); connection.layer.dispose(); connection.release(); releaseSessionsIndex(scope, index);
    names.forEach((name, i) => { const old = prior[i]; if (old) Object.defineProperty(globalThis, name, old); else Reflect.deleteProperty(globalThis, name); });
    dom.window.close();
  }
});
