import { testDom } from "./domGlobals.js";
import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { buildAssistantWorkRenderItems } from "../src/v4/conversationAssistantWorkItems.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import { buildConversationFindIndex, findConversationMatchIndexByKey, toolCallFindText } from "../src/v4/conversationFindIndex.js";
import { applyConversationFindHighlights } from "../src/v4/conversationFindHighlightDom.js";
import { useConversationTimelineFind } from "../src/v4/useConversationTimelineFind.js";

const document = testDom.window.document;
const secret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
function read(rowId: number, file: string, text: string) {
  const input = { file_path: "/work/" + file };
  return {
    kind: "toolCall", rowId, turnId: "turn", createdAt: 100 + rowId, createdAtSeq: rowId,
    toolCallId: "read-" + rowId, toolName: "Read", status: "success",
    inputText: JSON.stringify(input), input, output: { kind: "text", text },
  } as ToolCallRow;
}

test("Repeated hits rebase inside their own row only", () => {
  const units = buildConversationTurnRenderUnits([
    { kind: "turnHeader", rowId: 1, turnId: "turn", createdAt: 100, createdAtSeq: 1,
      origin: "userInput", state: "completedSuccess", startedAt: 100, endedAt: 110 },
    read(2, "foo.ts", "kiwi kiwi kiwi"), read(3, "bar.ts", "kiwi"),
  ]);
  const index = buildConversationFindIndex(units, "kiwi");
  assert.equal(index.matchCount, 4);
  for (const [i, match] of index.matches.entries()) assert.equal(findConversationMatchIndexByKey(index, match), i);
  assert.equal(findConversationMatchIndexByKey(index, { rowId: 2, rowKind: "toolCall", rowMatchIndex: 3 }), -1);
});

test("Find closing cancels a cold projection before it can publish stale results", async () => {
  const rows: ConversationRow[] = [
    { kind: "turnHeader", rowId: 1, turnId: "turn", createdAt: 100, createdAtSeq: 1,
      origin: "userInput", state: "completedSuccess", startedAt: 100, endedAt: 110 },
    ...Array.from({ length: 80 }, (_, i) => read(i + 2, "file" + i, "slow-query")),
  ];
  const renderUnits = buildConversationTurnRenderUnits(rows);
  const reports: { matchCount: number; searching?: boolean }[] = [];
  const report = (state: { matchCount: number; searching?: boolean }) => { reports.push(state); };
  function Probe({ query }: { query: string }) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    useConversationTimelineFind({
      rootRef, rows, renderUnits, mountedRowsKey: "fixed", canLoadOlder: false, loadingOlder: false,
      sessionPhase: "completedSuccess", conversationFindQuery: query, conversationFindActiveIndex: 0,
      conversationFindNavigationRequestId: 1, scrollToUnit: () => {}, onConversationFindMatchStateChange: report,
    });
    return <div ref={rootRef}/>;
  }
  const root = createRoot(document.createElement("div"));
  try {
    act(() => root.render(<Probe query="slow-query"/>));
    assert.equal(reports.at(-1)?.searching, true);
    act(() => root.render(<Probe query=""/>));
    await act(async () => { await new Promise((done) => setTimeout(done, 90)); });
    assert.ok(reports.every((state) => state.matchCount === 0));
    assert.equal(reports.at(-1)?.searching, undefined);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Find targets a real grouped Read, leaves the other pane alone and restores disclosure state", async () => {
  const calls = [read(2, "one.ts", "first"), read(3, "zebrafish.ts", "needle in result. TOKEN=" + secret)];
  const rows: ConversationRow[] = [
    { kind: "turnHeader", rowId: 1, turnId: "turn", createdAt: 100, createdAtSeq: 1,
      origin: "userInput", state: "completedSuccess", startedAt: 100, endedAt: 110 },
    ...calls,
    { kind: "assistantText", rowId: 4, turnId: "turn", createdAt: 109, createdAtSeq: 4,
      text: "Finished", state: "complete" },
  ];
  const units = buildConversationTurnRenderUnits(rows);
  const group = buildAssistantWorkRenderItems(calls, {} as never).find((item) => item.kind === "exploreGroup");
  assert.ok(group && group.kind === "exploreGroup");
  const opened: unknown[] = [];
  const groupCard = <ToolCallBlock toolCallNode={group.node} workspacePath="/work"
    onOpenCodeViewer={(item) => opened.push(item)} />;
  function Pane({ query }: { query: string }) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const excerpt = useConversationTimelineFind({
      rootRef, rows, renderUnits: units, mountedRowsKey: "fixed", canLoadOlder: false,
      loadingOlder: false, sessionPhase: "completedSuccess", conversationFindQuery: query,
      conversationFindActiveIndex: 0, conversationFindNavigationRequestId: 1, scrollToUnit: () => {},
    });
    return <div ref={rootRef} data-pane>{groupCard}{excerpt}</div>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  async function search(query: string) {
    await act(async () => root.render(<OrvletIntlProvider>
      <Pane query={query} /><Pane query="" />
    </OrvletIntlProvider>));
    for (let pass = 0; pass < 6; pass++) {
      await act(async () => { await new Promise((done) => setTimeout(done, 28)); });
    }
  }
  try {
    await search("");
    const [first, second] = container.querySelectorAll<HTMLElement>("[data-pane]");
    assert.ok(first && second);
    const child = '[data-tool-call-id="read-3"]';
    assert.equal(first.querySelector(child), null);
    for (const query of ["zebrafish.ts", "needle in result"]) {
      await search(query);
      assert.ok(first.querySelector(child), "Explore opens for its matching Read");
      assert.equal(second.querySelector(child), null, "another pane with the same call ID stays closed");
      const { matches } = buildConversationFindIndex(units, query);
      assert.equal(matches.length, 1);
      const { activeRange } = applyConversationFindHighlights({ root: first, matches, query, activeMatch: matches[0]! });
      assert.equal(activeRange?.toString(), query, "the result has a highlight range");
      if (query === "zebrafish.ts") assert.ok(activeRange?.startContainer.parentElement?.closest("button"));
      assert.equal(first.textContent?.includes(secret), false);
    }
    assert.equal(buildConversationFindIndex(units, secret).matchCount, 0);
    assert.equal(opened.length, 0);
    await search("");
    assert.equal(first.querySelector('[data-conversation-find-excerpt]'), null);
    assert.equal(first.querySelector('[data-slot="collapsible"]')?.getAttribute("data-state"), "closed");
    await act(async () => first.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click());
    await search("needle in result");
    await search("");
    assert.equal(first.querySelector('[data-slot="collapsible"]')?.getAttribute("data-state"), "open");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Find suppresses echoes when bounded traversal cannot see all contextual keys", () => {
  const echo = "partlyInvisible478";
  for (const input of [
    { content: "x".repeat(32768), password: echo },
    { args: Array.from({ length: 201 }, () => 0), token: echo },
    { payload: [[[[[[{ password: echo }]]]]]] },
  ]) {
    const row = { ...read(3, "bar.ts", echo), input, inputText: JSON.stringify(input) };
    const index = buildConversationFindIndex(buildConversationTurnRenderUnits([
      { kind: "turnHeader", rowId: 1, turnId: "turn", createdAt: 100, createdAtSeq: 1,
        origin: "userInput", state: "completedSuccess", startedAt: 100, endedAt: 110 }, row,
    ]), echo);
    assert.equal(index.matchCount, 0, "no excerpt can disclose an echo from a skipped key");
  }
});

test("Live tool deltas and a cold prepend preserve the second selected tool hit", async () => {
  const stable: ConversationRow[] = [
    { kind: "turnHeader", rowId: 10, turnId: "turn", createdAt: 100, createdAtSeq: 10,
      origin: "userInput", state: "completedSuccess", startedAt: 100, endedAt: 110 },
    read(11, "a.ts", "kiwi"), read(12, "b.ts", "kiwi"),
  ];
  const reports: { matchCount: number; activeIndex?: number; searching?: boolean }[] = [];
  const report = (state: (typeof reports)[number]) => { reports.push(state); };
  const moves: number[] = [];
  const move = (index: number) => { moves.push(index); };
  function Probe({ rows, preferred }: { rows: ConversationRow[]; preferred: number }) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const renderUnits = React.useMemo(() => buildConversationTurnRenderUnits(rows), [rows]);
    useConversationTimelineFind({
      rootRef, rows, renderUnits, mountedRowsKey: "fixed", canLoadOlder: false, loadingOlder: false,
      sessionPhase: "running", conversationFindQuery: "kiwi", conversationFindActiveIndex: preferred,
      conversationFindNavigationRequestId: 1, scrollToUnit: move, onConversationFindMatchStateChange: report,
    });
    return <div ref={rootRef}/>;
  }
  const root = createRoot(document.createElement("div"));
  try {
    act(() => root.render(<Probe rows={stable} preferred={1}/>));
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    assert.equal(reports.at(-1)?.activeIndex, 1);
    reports.length = 0;
    moves.length = 0;
    for (const text of ["k", "more", "updates"]) {
      const rows: ConversationRow[] = [
        ...stable,
        { kind: "turnHeader", rowId: 20, turnId: "live", createdAt: 200, createdAtSeq: 20,
          origin: "userInput", state: "running", startedAt: 200 },
        { ...read(21, "live.ts", text), turnId: "live", status: "running" },
      ];
      act(() => root.render(<Probe rows={rows} preferred={1}/>));
      assert.equal(reports.at(-1)?.matchCount, 2);
      assert.equal(reports.at(-1)?.activeIndex, 1);
    }
    assert.deepEqual(moves, []);
    const earlier: ConversationRow[] = [
      { kind: "turnHeader", rowId: 1, turnId: "past", createdAt: 10, createdAtSeq: 1,
        origin: "userInput", state: "completedSuccess", startedAt: 10, endedAt: 20 },
      { ...read(2, "past.ts", "kiwi kiwi"), turnId: "past" }, ...stable,
    ];
    act(() => root.render(<Probe rows={earlier} preferred={1}/>));
    await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
    assert.ok(reports.every((state) => !state.searching && state.matchCount >= 2));
    assert.equal(reports.at(-1)?.activeIndex, 3);
    assert.equal(reports.at(-1)?.matchCount, 4);
    assert.ok(moves.every((unitIndex) => unitIndex === 1), "the earlier row must never become the active hit");
  } finally {
    await act(async () => root.unmount());
  }
});

test("An oversized variable reference cannot reveal a secret from its prefix", () => {
  const value = 'x="secret478"\n' + " ".repeat(32_768) + "\npassword=$x";
  const base = read(30, "sample.txt", "ordinary");
  for (const row of [
    { ...base, input: { command: value } },
    { ...base, inputText: value },
    { ...base, output: { ...base.output!, text: value } },
    { ...base, status: "error" as const, error: { code: "error", message: value } },
  ]) assert.equal(toolCallFindText(row), "Read");
});

function earlierTurn(id: number): ConversationRow[] {
  const turnId = "past" + id;
  const rows: ConversationRow[] = [
    { kind: "turnHeader", rowId: id, turnId, createdAt: id, createdAtSeq: id,
      origin: "userInput", state: "completedSuccess", startedAt: id, endedAt: id + 1 },
    { ...read(id + 1, "earlier.ts", "kiwi"), turnId },
  ];
  buildConversationFindIndex(buildConversationTurnRenderUnits(rows), "kiwi");
  return rows;
}

for (const scenario of ["two prepends with a parent echo", "parallel changes", "live tool completion"]) {
  test("Retain the selected tool excerpt across " + scenario, async () => {
    const first = read(11, "a.ts", "kiwi");
    const live = read(12, "b.ts", "loading");
    const selected = read(13, "c.ts", "kiwi kiwi");
    const before = earlierTurn(4);
    const second = earlierTurn(1);
    const reports: number[] = [];
    const move = () => {};
    const header = { kind: "turnHeader" as const, rowId: 10, turnId: "turn", createdAt: 10, createdAtSeq: 10,
      origin: "userInput" as const, state: "running" as const, startedAt: 10 };
    const source: ConversationRow[] = [header, first, live, selected];
    buildConversationFindIndex(buildConversationTurnRenderUnits(source), "kiwi");
    function App({ changed }: { changed: boolean }) {
      const [preferred, setPreferred] = React.useState(2);
      const [another, add] = React.useState(false);
      const report = React.useCallback(({ activeIndex }: { activeIndex?: number }) => {
        if (activeIndex === undefined) return;
        reports.push(activeIndex);
        setPreferred(activeIndex);
        if (activeIndex === 3) add(true);
      }, []);
      const rootRef = useRef<HTMLDivElement | null>(null);
      const rows = React.useMemo((): ConversationRow[] => {
        if (!changed) return source;
        if (scenario.startsWith("two")) return [...(another ? second : []), ...before, ...source];
        if (scenario.startsWith("parallel")) return [header, first, { ...live }, { ...selected }];
        return [{ ...header, state: "completedSuccess", endedAt: 22 }, first, live, { ...selected }];
      }, [changed, another]);
      const renderUnits = React.useMemo(() => buildConversationTurnRenderUnits(rows), [rows]);
      const excerpt = useConversationTimelineFind({
        rootRef, rows, renderUnits, mountedRowsKey: "fixed", canLoadOlder: false, loadingOlder: false,
        sessionPhase: "running", conversationFindQuery: "kiwi", conversationFindActiveIndex: preferred,
        conversationFindNavigationRequestId: 1, scrollToUnit: move, onConversationFindMatchStateChange: report,
      });
      return <div ref={rootRef}><div data-tool-call-id="read-13">Read</div>{excerpt}</div>;
    }
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    try {
      await act(async () => root.render(<App changed={false}/>));
      await act(async () => { await new Promise((done) => setTimeout(done, 60)); });
      const mark = el.querySelector("mark");
      assert.equal(mark?.textContent, "kiwi");
      assert.equal(mark?.dataset.findOccurrence, "1");
      reports.length = 0;
      act(() => root.render(<App changed/>));
      assert.equal(reports.at(-1), scenario.startsWith("two") ? 4 : 2);
      assert.ok(reports.every((index) => index >= 2), "no transient fallback to the first match");
      assert.ok(mark?.isConnected, "the excerpt stays mounted");
    } finally {
      await act(async () => root.unmount());
      el.remove();
    }
  });
}
