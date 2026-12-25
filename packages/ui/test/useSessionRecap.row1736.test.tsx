// The recap hook (specs/session-recap.md) in jsdom: a visit reads the stored last-seen time, shows
// the automatic card for rows created after it, keeps the card to its own task, closes it when the
// user sends a message, answers /recap, respects the setting, and stores the time when the visit ends.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/useSessionRecap.row1736.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import type { ConversationRow, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Node", "MouseEvent", "Event", "localStorage", "customElements", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
  });
}
let focused = true;
dom.window.document.hasFocus = () => focused;
const { createRoot } = await import("react-dom/client");
const { useSessionRecapState } = await import("../src/session-recap/useSessionRecap.js");
const { readTaskLastSeen, writeTaskLastSeen, resetTaskLastSeenMemoryForTest, browserLastSeenStorage } = await import("../src/session-recap/sessionLastSeen.js");

let seq = 0;
const row = (kind: string, createdAt: number, extra: Record<string, unknown> = {}) =>
  ({ rowId: (seq += 1), turnId: `t${createdAt}`, createdAt, createdAtSeq: seq, kind, ...extra }) as unknown as ConversationRow;
const snapshotOf = (rows: ConversationRow[]) =>
  ({ rows: { window: rows, totalCount: rows.length, firstRowId: rows[0]?.rowId ?? null }, pendingInteractions: [], control: { phase: "idle" } }) as unknown as ConversationSnapshot;

type Props = { taskId: string | null; snapshot: ConversationSnapshot; automatic?: boolean; onResult?: (result: ReturnType<typeof useSessionRecapState>) => void };
function Harness({ taskId, snapshot, automatic = true, onResult }: Props): ReactNode {
  const result = useSessionRecapState({
    workspaceKey: "/p",
    taskId,
    active: true,
    snapshot,
    cliSlashCommandNames: new Set(),
    automatic,
    turnOffAutomatic: async () => {},
  });
  onResult?.(result);
  return result.card;
}

function mount(props: Props) {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(createElement(Harness, props)));
  return {
    container,
    text: () => container.textContent ?? "",
    rerender: (next: Props) => act(() => root.render(createElement(Harness, next))),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const oldRows = [row("userInput", 500, { text: "Start" }), row("assistantText", 600, { text: "Started.", state: "complete" })];
const awayRows = [...oldRows, row("toolCall", 2_000, { toolName: "Bash", status: "success", toolCallId: "c1", inputText: "{}" }), row("assistantText", 2_100, { text: "All tests pass.", state: "complete" })];

test("returning to a task that worked while away shows the recap, only for that task", () => {
  resetTaskLastSeenMemoryForTest();
  dom.window.localStorage.clear();
  writeTaskLastSeen(browserLastSeenStorage(), "/p", "task-a", 1_000);
  resetTaskLastSeenMemoryForTest();
  const view = mount({ taskId: "task-a", snapshot: snapshotOf(awayRows) });
  try {
    assert.match(view.text(), /While you were away/u);
    assert.match(view.text(), /1 tool call: Bash 1/u);
    assert.match(view.text(), /Latest: All tests pass\./u);
    // Another task in the same pane: the first task's card is not shown there.
    view.rerender({ taskId: "task-b", snapshot: snapshotOf(oldRows) });
    assert.doesNotMatch(view.text(), /While you were away/u);
  } finally {
    view.unmount();
  }
  // The visit ended: the last-seen time was stored.
  resetTaskLastSeenMemoryForTest();
  assert.ok((readTaskLastSeen(browserLastSeenStorage(), "/p", "task-a") ?? 0) > 1_000_000, "the time of leaving is stored");
});

test("a message sent after the card closes it; /recap shows it on demand", async () => {
  resetTaskLastSeenMemoryForTest();
  dom.window.localStorage.clear();
  writeTaskLastSeen(browserLastSeenStorage(), "/p", "task-c", 1_000);
  let latest: ReturnType<typeof useSessionRecapState> | undefined;
  const onResult = (result: ReturnType<typeof useSessionRecapState>) => (latest = result);
  const view = mount({ taskId: "task-c", snapshot: snapshotOf(awayRows), onResult });
  try {
    assert.match(view.text(), /While you were away/u);
    await new Promise((done) => setTimeout(done, 5));
    view.rerender({ taskId: "task-c", snapshot: snapshotOf([...awayRows, row("userInput", Date.now(), { text: "Next" })]), onResult });
    assert.equal(view.text(), "", "the card closes when the user sends a message");
    await new Promise((done) => setTimeout(done, 5));
    const command = latest!.handleCommandText("/recap");
    assert.ok(command && typeof command === "object");
    act(() => command.run());
    assert.match(view.text(), /While you were away/u, "/recap covers the time before this visit");
    assert.equal(latest!.handleCommandText("/recap now"), null);
    assert.deepEqual(latest!.appCommands.map((item) => item.value), ["recap"]);
  } finally {
    view.unmount();
  }
});

test("with automatic recaps off nothing appears by itself; an unfocused window records no visit", () => {
  resetTaskLastSeenMemoryForTest();
  dom.window.localStorage.clear();
  writeTaskLastSeen(browserLastSeenStorage(), "/p", "task-d", 1_000);
  const off = mount({ taskId: "task-d", snapshot: snapshotOf(awayRows), automatic: false });
  try {
    assert.equal(off.text(), "");
  } finally {
    off.unmount();
  }
  resetTaskLastSeenMemoryForTest();
  dom.window.localStorage.clear();
  writeTaskLastSeen(browserLastSeenStorage(), "/p", "task-e", 1_000);
  focused = false;
  const unfocused = mount({ taskId: "task-e", snapshot: snapshotOf(awayRows) });
  try {
    assert.equal(unfocused.text(), "", "no recap while the window is not focused");
  } finally {
    unfocused.unmount();
    focused = true;
  }
  resetTaskLastSeenMemoryForTest();
  assert.equal(readTaskLastSeen(browserLastSeenStorage(), "/p", "task-e"), 1_000, "time in an unfocused window is not counted as seen");
  const draft = mount({ taskId: null, snapshot: snapshotOf(awayRows) });
  try {
    assert.equal(draft.text(), "", "a draft has no recap");
  } finally {
    draft.unmount();
  }
});
