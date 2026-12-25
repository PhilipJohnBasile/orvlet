// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentHunkReview.row1686.test.tsx
// Per-change review of agent edits in the file editor (specs/editor-agent-hunk-review.md; ledger row
// 1686): hunks, accept/reject of one hunk, the review store, the open-file path of the agent edit
// observer, the controller's writes through a file-service double, and the inline CodeMirror widgets.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { V4_WIRE_PROTOCOL_VERSION, type ConversationRow, type ConversationSnapshot, type ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { acceptAgentHunk, computeAgentHunks, rejectAgentHunk, useAgentHunkReviewStore } from "../src/file-editor/agentHunkReview.js";
import { agentHunks, setAgentHunks } from "../src/file-editor/codemirror/agentHunks.js";
import { useAgentHunkReview, AGENT_HUNK_EXTERNAL_GRACE_MS, type AgentHunkReviewController } from "../src/file-editor/useAgentHunkReview.js";
import { useAgentHunkDiskWatch } from "../src/file-editor/useAgentHunkDiskWatch.js";
import { useAgentEditFlowTracking, type AgentEditFlowTrackingOptions } from "../src/file-editor/useAgentEditFlowTracking.js";
import { getFileEditorDraftKey, useFileEditorDraftStore } from "../src/lib/fileEditor.js";
import { acquireSessionsIndex, releaseSessionsIndex } from "../src/v4/sessionsIndexRegistry.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";

const BASE = "import a from 'a';\nconst one = 1;\nconst two = 2;\nconst three = 3;\nexport { one, two, three };\n";
const AGENT = "import a from 'a';\nconst one = 1;\nconst TWO = 2;\nconst three = 3;\nconst four = 4;\nexport { one, TWO, three, four };\n";

function withDom<T>(run: (dom: JSDOM) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<div id='root'></div><div id='editor'></div>", { pretendToBeVisual: true });
  const names = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT", "MutationObserver", "requestAnimationFrame", "getComputedStyle", "HTMLElement", "Node"];
  const prior = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  for (const name of names) {
    const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: typeof value === "function" && name !== "HTMLElement" && name !== "Node" && name !== "MutationObserver" ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value });
  }
  return run(dom).finally(() => {
    names.forEach((name, index) => {
      const old = prior[index];
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
    dom.window.close();
  });
}

test("hunks: replacements, insertions and deletions, each accepted or rejected alone", () => {
  const hunks = computeAgentHunks(BASE, AGENT);
  assert.deepEqual(hunks.map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines]), [[2, 1, 2, 1], [4, 1, 4, 2]]);
  assert.deepEqual(hunks[0]!.removed, ["const two = 2;"]);
  assert.deepEqual(hunks[1]!.added, ["const four = 4;", "export { one, TWO, three, four };"]);
  // Reject the second only: the first change stays.
  const rejected = rejectAgentHunk(BASE, AGENT, hunks[1]!);
  assert.equal(rejected, "import a from 'a';\nconst one = 1;\nconst TWO = 2;\nconst three = 3;\nexport { one, two, three };\n");
  assert.deepEqual(computeAgentHunks(BASE, rejected).map((hunk) => hunk.id), [hunks[0]!.id]);
  // Accept the first only: the second is still pending against the new base.
  const base = acceptAgentHunk(BASE, AGENT, hunks[0]!);
  assert.equal(computeAgentHunks(base, AGENT).length, 1);
  assert.deepEqual(computeAgentHunks("a\nb\nc", "a\nc"), [{ id: computeAgentHunks("a\nb\nc", "a\nc")[0]!.id, oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, removed: ["b"], added: [] }]);
  assert.equal(computeAgentHunks("a", "a").length, 0);
  assert.equal(computeAgentHunks("", "x\ny").length, 1);
  assert.equal(computeAgentHunks("end", "end\nmore").length, 1);
});

test("store: a review starts from the prior text, keeps its base across agent turns, and undoes decisions", () => {
  const store = useAgentHunkReviewStore.getState();
  const key = "ws\u0000/p/a.ts";
  store.agentEdited(key, null, AGENT);
  assert.equal(useAgentHunkReviewStore.getState().entries[key], undefined, "no exact prior text, no review");
  store.agentEdited(key, BASE, AGENT);
  const [first, second] = computeAgentHunks(BASE, AGENT);
  assert.equal(useAgentHunkReviewStore.getState().accept(key, first!.id), true);
  assert.equal(useAgentHunkReviewStore.getState().accept(key, first!.id), false, "a stale id does nothing");
  // A second agent turn: the base (with the accept) is kept; the new change joins the pending one.
  const later = `${AGENT}// note\n`;
  useAgentHunkReviewStore.getState().agentEdited(key, AGENT, later);
  const pending = computeAgentHunks(useAgentHunkReviewStore.getState().entries[key]!.base, later);
  assert.equal(pending.length, 1, "the unresolved hunk and the new lines next to it are one region");
  assert.ok(pending[0]!.added.includes("// note"));
  assert.ok(pending[0]!.added.includes(second!.added[0]!));
  const decision = useAgentHunkReviewStore.getState().popDecision(key);
  assert.equal(decision?.kind, "accept");
  assert.equal(useAgentHunkReviewStore.getState().entries[key]!.base, BASE, "undo restores the base");
  useAgentHunkReviewStore.getState().markExternal(key, "someone else");
  assert.deepEqual(useAgentHunkReviewStore.getState().entries[key]!.external, { text: "someone else" });
  assert.equal(useAgentHunkReviewStore.getState().accept(key, computeAgentHunks(BASE, later)[0]!.id), false, "stale controls do nothing");
  useAgentHunkReviewStore.getState().adoptDiskText(key, BASE);
  assert.equal(useAgentHunkReviewStore.getState().entries[key], undefined, "nothing pending and nothing to undo: the review ends");
});

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

test("controller: reject writes only that hunk with the version read; undo restores it; an outside change offers the choice", async () => {
  await withDom(async (dom) => {
    const workspaceRoot = "/p";
    const path = "/p/a.ts";
    const draftKey = getFileEditorDraftKey({ workspacePath: workspaceRoot, path });
    let disk = AGENT;
    const writes: Array<{ content: string; expectedSha256: string }> = [];
    const fileService = {
      async writeWorkspaceTextFile({ content, expectedSha256 }: { content: string; expectedSha256: string }) {
        if (expectedSha256 !== sha(disk)) return { status: "conflict" as const, current: { version: { sha256: sha(disk) } as never, content: disk } };
        writes.push({ content, expectedSha256 });
        disk = content;
        return { status: "saved" as const, version: { sha256: sha(disk) } as never };
      },
    };
    const reload = async () => {
      useFileEditorDraftStore.getState().load(draftKey, disk, { sha256: sha(disk) } as never, true);
    };
    const statuses: string[] = [];
    let controller: AgentHunkReviewController | null = null;
    function Harness() {
      const draft = useFileEditorDraftStore((state) => state.drafts[draftKey]);
      controller = useAgentHunkReview({ draftKey, draft, workspaceRoot, path, fileService, reload, onStatus: (text) => statuses.push(text) });
      return null;
    }
    const root = createRoot(dom.window.document.getElementById("root")!);
    try {
      await reload();
      useAgentHunkReviewStore.getState().agentEdited(draftKey, BASE, AGENT);
      await act(async () => root.render(createElement(Harness)));
      assert.equal(controller!.hunks.length, 2);
      assert.ok(controller!.display, "inline hunks are shown for the clean file");
      await act(async () => controller!.display!.onReject(controller!.hunks[1]!.id));
      await act(async () => new Promise((done) => setTimeout(done, 20)));
      assert.equal(writes.length, 1);
      assert.equal(disk, rejectAgentHunk(BASE, AGENT, computeAgentHunks(BASE, AGENT)[1]!), "only the rejected hunk was restored on disk");
      assert.equal(controller!.hunks.length, 1, "the other hunk is still pending");
      await act(async () => controller!.undo());
      assert.equal(disk, AGENT, "undo writes the agent's text back");
      assert.equal(controller!.hunks.length, 2);
      // Someone else edits the file: after the grace period the controls are stale.
      disk = `${AGENT}// outside\n`;
      await act(async () => reload());
      await act(async () => new Promise((done) => setTimeout(done, AGENT_HUNK_EXTERNAL_GRACE_MS + 200)));
      assert.equal(controller!.external, true);
      assert.equal(controller!.display, null, "no inline controls while the file changed outside");
      await act(async () => controller!.keepAgentVersion());
      assert.equal(disk, AGENT, "keep agent version writes the agent's text back");
      assert.equal(controller!.external, false);
      // A conflicting write writes nothing.
      disk = `${AGENT}x`;
      const before = writes.length;
      await act(async () => controller!.display!.onReject(controller!.hunks[0]!.id));
      await act(async () => new Promise((done) => setTimeout(done, 20)));
      assert.equal(writes.length, before);
      assert.ok(statuses.some((text) => text.includes("nothing was written")));
    } finally {
      await act(async () => root.unmount());
      useAgentHunkReviewStore.getState().clear(draftKey);
      useFileEditorDraftStore.getState().discard(draftKey);
    }
  });
});

test("inline widgets: two hunk headers with Accept and Reject, added lines highlighted, clicks reach the review", async () => {
  await withDom(async (dom) => {
    const accepted: string[] = [];
    const rejected: string[] = [];
    const view = new EditorView({ parent: dom.window.document.getElementById("editor")!, state: EditorState.create({ doc: AGENT, extensions: [agentHunks()] }) });
    try {
      const hunks = computeAgentHunks(BASE, AGENT);
      view.dispatch({ effects: setAgentHunks.of({ hunks, actionable: true, onAccept: (id) => accepted.push(id), onReject: (id) => rejected.push(id) }) });
      const headers = view.dom.querySelectorAll(".cm-agentHunk");
      assert.equal(headers.length, 2);
      assert.match(headers[0]!.textContent ?? "", /Agent change 1 of 2.*const two = 2;/su);
      assert.equal(view.dom.querySelectorAll(".cm-agentHunk-added").length, 3);
      (headers[1]!.querySelector("[data-testid='agent-hunk-reject']") as HTMLButtonElement).click();
      (headers[0]!.querySelector("[data-testid='agent-hunk-accept']") as HTMLButtonElement).click();
      assert.deepEqual(rejected, [hunks[1]!.id]);
      assert.deepEqual(accepted, [hunks[0]!.id]);
      // Typing makes the hunks stale: they are hidden.
      view.dispatch({ changes: { from: 0, insert: "// typed\n" } });
      assert.equal(view.dom.querySelectorAll(".cm-agentHunk").length, 0);
    } finally {
      view.destroy();
    }
  });
});

const diffRow = (toolCallId: string, filePath: string, hunks: unknown[]) =>
  ({
    rowId: 1, turnId: "turn", createdAt: Date.now(), createdAtSeq: 1, kind: "toolCall", toolCallId, toolName: "Edit", status: "success", inputText: "{}", endedAt: Date.now(),
    output: { text: "ok", display: { kind: "file_diff", filePath, additions: 1, deletions: 1, structuredPatch: hunks } },
  }) as unknown as ConversationRow;

test("observer: an agent edit to an open file starts its review from the exact prior text", async () => {
  await withDom(async (dom) => {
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
    const scope = { workspaceKey: "/q", workspacePath: "/q" };
    const index = acquireSessionsIndex(scope, service);
    const connection = acquireWorkspaceConnection({ workspacePath: "/q" }, service);
    connection.activateRemoteService();
    const lease = connection.layer.acquire("actor:q");
    const draftKey = getFileEditorDraftKey({ workspacePath: "/q", path: "/q/open.ts" });
    useFileEditorDraftStore.getState().load(draftKey, "one\ntwo\nthree\n", { sha256: "old" } as never, true);
    const options: AgentEditFlowTrackingOptions = {
      agentService: service,
      fileService: { readWorkspaceTextFile: async ({ path }) => ({ status: "ok", path, content: "one\nTWO\nthree\n", version: { sha256: "new" } as never }) },
      completionService: { checkEditFlowPaths: async () => ({ accepted: [], refused: [] }) },
      workspaceKey: "/q",
      workspacePath: "/q",
    };
    function Harness() { useAgentEditFlowTracking(options); return null; }
    try {
      await act(async () => { await new Promise<void>((resolve) => setImmediate(resolve)); });
      index.handleFrame({ topic: "sessions-index//q", subscriptionId: "index-1", fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot: { protocolVersion: 1, workspaceId: "/q", logEpoch: "epoch", sessions: [{ sessionId: "actor:q", workspaceId: "/q", title: "Q", phase: "running", sessionEnded: false, hasBackgroundWork: false, lastActivityAt: Date.now(), createdAt: 0 }] } } }, { deliveryKind: "initial" });
      const rows = [diffRow("q1", "/q/open.ts", [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-two", "+TWO"] }])] as unknown as ToolCallRow[];
      const snapshot = { protocolVersion: 1, sessionId: "actor:q", logEpoch: "epoch", seq: 1, revision: 1, control: {}, availability: {}, inputRouting: {}, config: {}, usage: {}, queue: { items: [] }, pendingInteractions: [], pendingCommands: [], backgroundWorks: [], goal: null, plan: null, rows: { window: rows, firstRowId: 1, totalCount: 1 } } as unknown as ConversationSnapshot;
      await act(async () => root.render(createElement(Harness)));
      lease.store.handleFrame({ topic: "conversation/actor:q", subscriptionId: lease.store.getState().subscriptionId!, fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot } }, { deliveryKind: "initial" });
      await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 800)); });
      const entry = useAgentHunkReviewStore.getState().entries[draftKey];
      assert.ok(entry, "the open file's review started");
      assert.equal(entry.base, "one\ntwo\nthree\n");
      assert.equal(entry.agentText, "one\nTWO\nthree\n");
    } finally {
      await act(async () => root.unmount());
      useAgentHunkReviewStore.getState().clear(draftKey);
      useFileEditorDraftStore.getState().discard(draftKey);
      lease.release(); connection.layer.dispose(); connection.release(); releaseSessionsIndex(scope, index);
    }
  });
});

test("disk watch: an outside write to the reviewed file marks the review as changed outside", async () => {
  await withDom(async (dom) => {
    const key = "/w\u0000/w/a.ts";
    useAgentHunkReviewStore.getState().agentEdited(key, BASE, AGENT);
    let disk = AGENT;
    let listener: ((event: { changedPath?: string }) => void) | null = null;
    const watched: string[] = [];
    const watcher = {
      watch: async ({ path }: { path: string }) => {
        watched.push(path);
        return { id: "w1" };
      },
      unwatch: async () => undefined,
      onDynamicChange: () => (callback: (event: { changedPath?: string }) => void) => {
        listener = callback;
        return { dispose() { listener = null; } };
      },
    };
    const fileService = { readWorkspaceTextFile: async ({ path }: { path: string }) => ({ status: "ok" as const, path, content: disk, version: { sha256: "x" } as never }) };
    function Harness() {
      useAgentHunkDiskWatch({ active: true, draftKey: key, workspaceRoot: "/w", path: "/w/a.ts", graceMs: 50, fileService, fileWatcherService: watcher as never });
      return null;
    }
    const fire = async (changedPath: string) =>
      await act(async () => {
        listener?.({ changedPath });
        await new Promise((done) => setTimeout(done, 120));
      });
    const root = createRoot(dom.window.document.getElementById("root")!);
    try {
      await act(async () => root.render(createElement(Harness)));
      await act(async () => new Promise((done) => setTimeout(done, 10)));
      assert.deepEqual(watched, ["/w"]);
      await fire("/w/a.ts");
      assert.equal(useAgentHunkReviewStore.getState().entries[key]!.external, null, "the agent's own text on disk changes nothing");
      disk = `${AGENT}// outside\n`;
      await fire("/w/b.ts");
      assert.equal(useAgentHunkReviewStore.getState().entries[key]!.external, null, "another file in the folder is ignored");
      await fire("/w/a.ts");
      assert.deepEqual(useAgentHunkReviewStore.getState().entries[key]!.external, { text: `${AGENT}// outside\n` });
    } finally {
      await act(async () => root.unmount());
      useAgentHunkReviewStore.getState().clear(key);
    }
  });
});
