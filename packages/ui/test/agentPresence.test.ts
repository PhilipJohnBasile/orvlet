// Run from packages/ui with: pnpm exec tsx --test test/agentPresence.test.ts
// Agent carets (specs/ghost-caret-indicators.md): which live tool calls put an agent in the open file,
// the running tasks and subagents that are followed, labels and colors, and the CodeMirror extension
// with real CodeMirror in jsdom.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ConversationRow, SessionSummary, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { AgentPresenceChip } from "../src/file-editor/AgentPresenceChip.js";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const presence = await import("../src/file-editor/agentPresence.js");
const { agentCarets, setAgentCarets } = await import("../src/file-editor/codemirror/agentCarets.js");
const { runningActors } = await import("../src/file-editor/useAgentPresence.js");

const ROOT = "/Users/me/project";
const FILE = `${ROOT}/src/api.ts`;
const NOW = 1_000_000;
let rowId = 0;

function tool(toolName: string, input: Record<string, unknown>, status: ToolCallRow["status"] = "running", extra: Partial<ToolCallRow> = {}): ToolCallRow {
  rowId += 1;
  return {
    rowId,
    turnId: "t1",
    createdAt: NOW - 1_000,
    createdAtSeq: rowId,
    kind: "toolCall",
    toolCallId: `call-${rowId}`,
    toolName,
    status,
    inputText: JSON.stringify(input),
    input,
    startedAt: NOW - 1_000,
    ...(status === "running" || status === "pendingApproval" || status === "inputStreaming" ? {} : { endedAt: NOW - 500 }),
    ...extra,
  } as ToolCallRow;
}

const turnHeader = { rowId: 0, turnId: "t0", createdAt: NOW - 60_000, createdAtSeq: 0, kind: "turnHeader" } as unknown as ConversationRow;
const focus = (row: ToolCallRow) => presence.deriveAgentFileFocus([turnHeader, row], FILE, ROOT, NOW);

test("every tool of the table puts the agent in the file with its action and line", () => {
  assert.deepEqual(focus(tool("Read", { file_path: FILE, offset: 40, limit: 20 })), { action: "reading", line: 40, endLine: 59, toolCallId: `call-${rowId}`, active: true });
  assert.equal(focus(tool("Read", { file_path: "src/api.ts" }))?.line, 1, "a path relative to the project folder counts");
  assert.equal(focus(tool("Read", { file_path: `${ROOT}/src/../src/api.ts` }))?.action, "reading");
  assert.equal(focus(tool("Read", { file_path: `${ROOT}/src/other.ts` })), null, "another file does not count");
  assert.deepEqual(
    [focus(tool("lsp_references", { file_path: FILE, line: 12 }))?.action, focus(tool("lsp_references", { file_path: FILE, line: 12 }))?.line],
    ["reading", 12],
  );
  assert.equal(focus(tool("CodeMap", { action: "slice", path: "src/api.ts", line: 7 }))?.line, 7);
  assert.equal(focus(tool("CodeMap", { action: "search", query: "x", path: "src/api.ts" })), null);
  const editing = focus(tool("Edit", { file_path: FILE, old_string: "old()", new_string: "fresh()" }));
  assert.deepEqual([editing?.action, editing?.locate], ["editing", "old()"], "before success: where the old text is");
  assert.equal(focus(tool("Edit", { file_path: FILE, old_string: "old()", new_string: "fresh()" }, "success"))?.locate, "fresh()", "after success: the new text");
  assert.equal(focus(tool("Write", { file_path: FILE, content: "" }))?.line, 1);
  assert.equal(focus(tool("ApplyPatch", { patch_text: "*** Begin Patch\n*** Update File: src/api.ts\n@@\n-a\n+b\n*** End Patch" }))?.action, "editing");
  assert.equal(focus(tool("ApplyPatch", { patch_text: "*** Begin Patch\n*** Update File: src/else.ts\n*** End Patch" })), null);
  assert.equal(focus(tool("lsp_rename", { file_path: FILE, line: 3, new_name: "y" }))?.action, "editing");
  const searching = focus(tool("Grep", { pattern: "x", path: FILE }));
  assert.deepEqual([searching?.action, searching?.line], ["searching", undefined]);
  assert.equal(focus(tool("Grep", { pattern: "x", path: ROOT })), null, "a folder search is not this file");
  assert.equal(focus(tool("lsp_diagnostics", { file_path: FILE }))?.action, "checking");
});

test("active and recent windows, the current turn only and the newest call win", () => {
  const recent = tool("Read", { file_path: FILE, offset: 5 }, "success", { endedAt: NOW - 5_000 });
  const old = tool("Read", { file_path: FILE, offset: 9 }, "success", { endedAt: NOW - 25_000 });
  assert.deepEqual([focus(recent)?.active, focus(recent)?.endedAt], [false, NOW - 5_000]);
  assert.equal(focus(old), null, "ended more than 20 s ago");
  const earlierTurn = presence.deriveAgentFileFocus([tool("Read", { file_path: FILE }), turnHeader], FILE, ROOT, NOW);
  assert.equal(earlierTurn, null, "calls before the current turn header do not count");
  const newest = presence.deriveAgentFileFocus(
    [turnHeader, tool("Read", { file_path: FILE, offset: 1 }), tool("Grep", { pattern: "x", path: ROOT }), tool("Edit", { file_path: FILE, old_string: "a", new_string: "b" })],
    FILE,
    ROOT,
    NOW,
  );
  assert.equal(newest?.action, "editing");
});

test("running tasks (newest first) and their running subagents are followed, bounded", () => {
  const session = (id: string, phase: SessionSummary["phase"], lastActivityAt: number, subagents: string[] = []): SessionSummary =>
    ({
      sessionId: id,
      workspaceId: "w",
      title: `Task ${id}`,
      phase,
      sessionEnded: false,
      hasBackgroundWork: false,
      lastActivityAt,
      createdAt: 0,
      activity: {
        inputTokens: 0,
        outputTokens: 0,
        subagents: subagents.map((child) => ({ childSessionId: child, subagentType: "Explore", title: "look", status: "running" })),
        subagentsRunning: subagents.length,
        subagentsEnded: 0,
      },
    }) as SessionSummary;
  const actors = runningActors([
    session("a", "running", 1, ["a-child"]),
    session("b", "completedSuccess", 9),
    session("c", "prewarming", 5),
  ]);
  assert.deepEqual(actors, [
    { sessionId: "c", label: "Task c task" },
    { sessionId: "a", label: "Task a task" },
    { sessionId: "a-child", label: "Explore subagent" },
  ]);
  const many = runningActors(Array.from({ length: 6 }, (_, index) => session(`s${index}`, "running", index, [`x${index}`, `y${index}`, `z${index}`])));
  assert.equal(many.length, 12);
});

test("labels and colors are stable and say what the agent does in words", () => {
  assert.equal(presence.agentActorLabel({ kind: "subagent", subagentType: "Explore" }), "Explore subagent");
  assert.equal(presence.agentActorLabel({ kind: "task", title: "Refactor the user API and its many callers across files" }), "Refactor the user API and its many call… task");
  assert.equal(presence.agentColorIndex("session-1"), presence.agentColorIndex("session-1"));
  assert.ok(presence.agentColorIndex("session-1") < presence.AGENT_CARET_COLOR_COUNT);
  assert.equal(presence.agentPresenceText({ label: "Explore subagent", action: "reading", active: true }, NOW), "Explore subagent · reading");
  assert.equal(presence.agentPresenceText({ label: "Explore subagent", action: "reading", active: false, endedAt: NOW - 12_000 }, NOW), "Explore subagent · reading · 12 s ago");
});

test("the toolbar announces a file-level lint focus", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(AgentPresenceChip, {
          presences: [
            {
              actorId: "lint-session",
              label: "Explore subagent",
              colorIndex: 2,
              toolCallId: "lint-call",
              action: "linting",
              active: true,
            },
          ],
        }),
      );
    });
    const status = container.querySelector('[data-testid="file-editor-agent-presence"]');
    assert.equal(status?.getAttribute("role"), "status");
    assert.equal(status?.textContent, "Agents here: Explore subagent · linting");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("the extension draws a caret, a label and the read range, finds edits by text and removes them", () => {
  const doc = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n").replace("line 7", "fresh()");
  const view = new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc, extensions: [agentCarets()] }) });
  try {
    const reading = { actorId: "s1", label: "Explore subagent", colorIndex: 2, toolCallId: "c1", action: "reading" as const, line: 3, endLine: 5, active: true };
    const editing = { actorId: "s2", label: "Refactor task", colorIndex: 4, toolCallId: "c2", action: "editing" as const, locate: "fresh()", active: false, endedAt: NOW - 3_000 };
    const fileLevel = { actorId: "s3", label: "Main task", colorIndex: 0, toolCallId: "c3", action: "searching" as const, active: true };
    const linting = {
      actorId: "s4",
      label: "Explore subagent",
      colorIndex: 1,
      toolCallId: "c4",
      action: "linting" as const,
      active: true,
    };
    view.dispatch({
      effects: setAgentCarets.of({ presences: [reading, editing, fileLevel, linting], now: NOW }),
    });
    const carets = [...view.dom.querySelectorAll(".cm-agent-caret")];
    assert.equal(carets.length, 2, "the file-level focus has no caret");
    const labels = [...view.dom.querySelectorAll(".cm-agent-label")].map((node) => node.textContent);
    assert.deepEqual(labels, ["Explore subagent · reading", "Refactor task · editing · 3 s ago"]);
    assert.ok(view.dom.querySelector(".cm-agent-label.cm-agent-recent"), "a recent focus is drawn faded");
    const ranged = [...view.dom.querySelectorAll(".cm-line.cm-agent-range.cm-agent-color-2")].map((node) => node.textContent);
    assert.deepEqual(ranged.map((text) => text?.replace(/Explore subagent · reading$/u, "")), ["line 3", "line 4", "line 5"]);
    const editedLine = view.dom.querySelector(".cm-line.cm-agent-range.cm-agent-color-4");
    assert.ok(editedLine?.textContent?.startsWith("fresh()"), "the edit is placed where its text is");
    // A keystroke maps the decorations with the text; it does not rebuild or search.
    const toStringCalls = { count: 0 };
    const prototype = Object.getPrototypeOf(view.state.doc) as { toString(this: unknown): string };
    const original = prototype.toString;
    prototype.toString = function (this: unknown) {
      toStringCalls.count += 1;
      return original.call(this);
    };
    try {
      view.dispatch({ changes: { from: 0, insert: "// added\n" } });
    } finally {
      prototype.toString = original;
    }
    assert.equal(Object.getPrototypeOf(view.state.doc), prototype, "the same text class, so the spy covered the new document");
    assert.equal(toStringCalls.count, 0, "no document search on a keystroke");
    const shifted = [...view.dom.querySelectorAll(".cm-line.cm-agent-range.cm-agent-color-2")].map((node) => node.textContent?.replace(/Explore subagent · reading$/u, ""));
    assert.deepEqual(shifted, ["line 3", "line 4", "line 5"], "the range moved down with its lines");
    view.dispatch({ effects: setAgentCarets.of({ presences: [], now: NOW }) });
    assert.equal(view.dom.querySelectorAll(".cm-agent-caret, .cm-agent-label, .cm-agent-range").length, 0);
  } finally {
    view.destroy();
  }
});
