// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Find in conversation covers tool calls: their name, arguments and result text as the card shows them
// (secrets masked, bounded, nothing loaded), and navigating to a hit that is not visible asks the
// collapsed work section, group card or tool card that holds it to open
// (specs/runtime-and-ui-performance.md, "Long-thread indexing"). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationFindToolCalls.conversationLoop.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useRef } from "react";
import { JSDOM } from "jsdom";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Text", "NodeFilter", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
const { createRoot } = await import("react-dom/client");
const { buildConversationFindIndex, toolCallFindText, TOOL_CALL_FIND_INPUT_MAX_CHARS, TOOL_CALL_FIND_OUTPUT_MAX_CHARS } = await import("../src/v4/conversationFindIndex.js");
const { buildConversationTurnRenderUnits } = await import("../src/v4/conversationTurnRenderUnits.js");
const { subscribeConversationFindReveal } = await import("../src/v4/conversationFindHighlightDom.js");
const { useConversationTimelineFind } = await import("../src/v4/useConversationTimelineFind.js");

function turnRows(): ConversationRow[] {
  return [
    { kind: "turnHeader", rowId: 1, turnId: "t1", createdAt: 1000, createdAtSeq: 1, origin: "userInput", state: "completedSuccess", startedAt: 1000, endedAt: 1010 },
    { kind: "userInput", rowId: 2, turnId: "t1", createdAt: 1001, createdAtSeq: 2, text: "Run the tests please", origin: "realUser" },
    {
      kind: "toolCall",
      rowId: 3,
      turnId: "t1",
      createdAt: 1002,
      createdAtSeq: 3,
      toolCallId: "tc1",
      toolName: "Bash",
      status: "success",
      inputText: '{"command":"pnpm exec vitest run zebrafish"}',
      input: { command: "pnpm exec vitest run zebrafish", description: "Run the unit tests" },
      output: { kind: "text", text: "output-only-word appears here" },
    } as unknown as ConversationRow,
    { kind: "assistantText", rowId: 4, turnId: "t1", createdAt: 1003, createdAtSeq: 4, text: "All green.", state: "complete" },
  ];
}

test("a tool call's name, arguments and result are found; nothing beyond the loaded row is", () => {
  const units = buildConversationTurnRenderUnits(turnRows());
  const index = buildConversationFindIndex(units, "zebrafish");
  assert.equal(index.matchCount, 1);
  assert.equal(index.matches[0]?.rowKind, "toolCall");
  assert.equal(index.matches[0]?.rowId, 3);
  assert.equal(index.matches[0]?.toolCallId, "tc1", "the match names its card");
  // The result text the card shows when expanded is searchable.
  assert.equal(buildConversationFindIndex(units, "output-only-word").matchCount, 1);
  // Matches follow the turn's row order: prompt, tool call, reply.
  const ordered = buildConversationFindIndex(units, "t");
  const rowOrder = ordered.matches.map((match) => match.rowId);
  assert.deepEqual([...rowOrder].sort((a, b) => a - b), rowOrder);

  const text = toolCallFindText({
    toolCallId: "tc2",
    toolName: "Edit",
    status: "error",
    input: { file_path: "src/app.ts", old_string: "const walrus = 1;", options: { replaceAll: true, attempts: 3 } },
    inputText: "",
    output: { text: "head of the output", truncated: { totalBytes: 900_000, ref: "ref-only-in-full-output" } },
    error: { code: "edit_failed", message: "Pattern narwhal was not found" },
    outputPreview: { text: "live-preview-word" },
  } as never);
  assert.match(text, /^Edit\n/u, "the tool name leads");
  assert.match(text, /walrus/u, "a non-title argument");
  assert.match(text, /\b3\b/u, "a number argument");
  assert.match(text, /head of the output/u);
  assert.match(text, /narwhal/u, "the error message of a failed call");
  assert.doesNotMatch(text, /ref-only-in-full-output|live-preview-word/u, "the full output and live preview are never read");
});

test("secrets are masked as the card masks them before anything is indexed", () => {
  const text = toolCallFindText({
    toolCallId: "tc3",
    toolName: "Bash",
    status: "success",
    input: { command: "export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD", apiKey: "hunter2-very-secret-value" },
    inputText: "",
    output: { text: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 printed" },
  });
  assert.doesNotMatch(text, /sk-proj-abcdef|hunter2-very-secret-value|ghp_abcdef/u);
  assert.match(text, /OPENAI_API_KEY=/u, "the visible, unmasked text stays searchable");
  assert.match(text, /printed/u);
});

test("Find defers text projection until there is a query and bounds the entire argument walk", () => {
  const units = buildConversationTurnRenderUnits(turnRows());
  const tool = units[0]!.renderRows.find((row) => row.kind === "toolCall")!;
  let reads = 0;
  Object.defineProperty(tool, "input", { get() { reads++; return { item: "leaf" }; } });
  const idle = buildConversationFindIndex(units, "  ");
  assert.equal(idle.loadedRowCount, 3);
  assert.equal(reads, 0);
  assert.equal(buildConversationFindIndex(units, "leaf").matchCount, 1);

  const inputs = Array.from({ length: 20 }, (_, column) =>
    Array.from({ length: 20 }, (_, row) => ({ value: column * 20 + row })));
  let leaves = 0;
  for (const item of inputs.flat()) {
    Object.defineProperty(item, "value", { get() { leaves++; return 1; } });
  }
  toolCallFindText({ toolName: "Bash", input: inputs, inputText: "" });
  assert.ok(leaves > 0 && leaves <= 200, `walk read ${leaves} leaves`);
});

test("tool call find text is bounded per part and falls back to the raw input", () => {
  const withinWindow = toolCallFindText({
    toolName: "Bash", input: { command: "x".repeat(30_000) }, inputText: "",
    output: { text: "y".repeat(32_768) },
  });
  assert.equal(withinWindow.length, "Bash".length + 1 + TOOL_CALL_FIND_INPUT_MAX_CHARS + 1 + TOOL_CALL_FIND_OUTPUT_MAX_CHARS);
  const long = toolCallFindText({
    toolName: "Bash",
    input: { command: "x".repeat(50_000) },
    inputText: "",
    output: { text: "y".repeat(50_000) },
  });
  assert.equal(long, "Bash", "masking must cover complete fields");
  assert.match(toolCallFindText({ toolName: "Read", input: undefined, inputText: '{"path":"src/a.ts"}' }), /src\/a\.ts/u);
  // Inline media is not text the user reads.
  assert.doesNotMatch(
    toolCallFindText({ toolName: "Upload", input: { image: `data:image/png;base64,${"QUJD".repeat(50)}` }, inputText: "" }),
    /base64/u,
  );
});

test("navigating to a tool call whose row is not mounted asks its collapsed section to open", async () => {
  const units = buildConversationTurnRenderUnits(turnRows());
  const requested: number[] = [];
  const unsubscribe = subscribeConversationFindReveal(({ rowId }) => {
    requested.push(rowId);
    return true;
  });
  function Harness() {
    const rootRef = useRef<HTMLDivElement | null>(null);
    useConversationTimelineFind({
      rootRef,
      renderUnits: units,
      rows: turnRows(),
      mountedRowsKey: "k",
      canLoadOlder: false,
      loadingOlder: false,
      sessionPhase: "completedSuccess",
      conversationFindQuery: "zebrafish",
      conversationFindActiveIndex: 0,
      conversationFindNavigationRequestId: 1,
      scrollToUnit: () => undefined,
    });
    return createElement("div", { ref: rootRef });
  }
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(Harness));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  unsubscribe();
  assert.ok(requested.length >= 1 && requested.length <= 3, `bounded reveal requests: ${requested.length}`);
  assert.ok(requested.every((rowId) => rowId === 3), "every request names the tool call row");
  await act(async () => root.unmount());
});

/** Mounts the find hook over a root whose markup the test controls; returns the reveal requests. */
async function runFind(
  query: string,
  markup: string,
  onReveal: (request: { rowId: number; toolCallId?: string }, root: HTMLElement) => boolean,
) {
  const units = buildConversationTurnRenderUnits(turnRows());
  const requests: Array<{ rowId: number; toolCallId?: string }> = [];
  let rootElement: HTMLElement | null = null;
  const unsubscribe = subscribeConversationFindReveal((request) => {
    requests.push(request);
    return rootElement ? onReveal(request, rootElement) : false;
  });
  function Harness() {
    const rootRef = useRef<HTMLDivElement | null>(null);
    useConversationTimelineFind({
      rootRef,
      renderUnits: units,
      rows: turnRows(),
      mountedRowsKey: "k",
      canLoadOlder: false,
      loadingOlder: false,
      sessionPhase: "completedSuccess",
      conversationFindQuery: query,
      conversationFindActiveIndex: 0,
      conversationFindNavigationRequestId: 1,
      scrollToUnit: () => undefined,
    });
    return createElement("div", {
      // The markup is written once, outside React, so a reveal's DOM change survives re-renders.
      ref: (element: HTMLDivElement | null) => {
        rootRef.current = element;
        rootElement = element;
        if (element && !element.dataset.ready) {
          element.innerHTML = markup;
          element.dataset.ready = "true";
        }
      },
    });
  }
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(Harness));
  });
  for (let pass = 0; pass < 6; pass += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  }
  unsubscribe();
  await act(async () => root.unmount());
  return requests;
}

test("a hit inside a mounted card's collapsed details asks that card to open, then stops asking", async () => {
  // The card shows only its summary (the tool name); the result word is in its collapsed details.
  const markup = '<div data-row-id="3"><div data-tool-call-id="tc1"><span>Bash</span><div class="details"></div></div></div>';
  const requests = await runFind("output-only-word", markup, (request, root) => {
    if (request.toolCallId !== "tc1") return false;
    const details = root.querySelector(".details");
    if (!details || details.textContent) return false;
    details.textContent = "output-only-word appears here";
    return true;
  });
  assert.deepEqual(requests[0], { rowId: 3, toolCallId: "tc1" });
  assert.equal(requests.length, 1, "once the hit is visible, no further reveal is requested");
});

test("reveal requests are bounded when nothing becomes visible", async () => {
  const markup = '<div data-row-id="3"><div data-tool-call-id="tc1"><span>Bash</span></div></div>';
  const requests = await runFind("output-only-word", markup, () => true);
  assert.equal(requests.length, 3, "at most three reveal steps per match");
  const refused = await runFind("output-only-word", markup, () => false);
  assert.ok(refused.length >= 1, "an unhandled request is asked again on later passes only, never counted");
});
