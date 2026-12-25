// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-transcript-search.test.ts
// specs/tui.md, "Transcript search, copy on select and paste": the real TuiApp in OpenTUI's test
// renderer with a long restored transcript. Ctrl+F searches and scrolls, a mouse selection is
// copied on release, and a right click pastes clipboard text into the prompt editor.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { MouseButtons } from "@mbears/opentui-core/testing";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { createSelectionCopyHandler, hasCopyableSelectionText } from "../src/app-copy.ts";
import { applyTranscriptSearchKey, findTranscriptMatches } from "../src/app-transcript-search.ts";
import type { Message } from "../src/app-model.ts";
import type { TuiOptions } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Markdown rows are highlighted asynchronously: yield between renders while waiting. */
async function waitFrame(
  setup: { renderOnce(): Promise<void>; captureCharFrame(): string },
  predicate: (frame: string) => boolean,
): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 250; attempt += 1) {
    await act(async () => {
      await sleep(20);
    });
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`Timed out waiting for the frame. Last frame:\n${frame}`);
}
const key = (name: string, mods: Partial<{ ctrl: boolean; shift: boolean; sequence: string }> = {}) => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  ...mods,
});

test("matching and the search keys", () => {
  const messages: Message[] = [
    { role: "user", content: "Find the Needle" },
    { role: "agent", content: "", parts: [{ type: "tool", toolName: "Grep", title: "needle in src", toolCallId: "t1", status: "completed", detailLines: [] }] },
    { role: "agent", content: "nothing here" },
  ];
  assert.deepEqual(findTranscriptMatches(messages, "needle"), [0, 1]);
  assert.deepEqual(findTranscriptMatches(messages, "  "), []);
  const typed = applyTranscriptSearchKey({ query: "ne", current: 0 }, key("e", { sequence: "e" }), 2);
  assert.deepEqual(typed, { kind: "update", state: { query: "nee", current: Number.MAX_SAFE_INTEGER } });
  assert.deepEqual(applyTranscriptSearchKey({ query: "x", current: 1 }, key("return"), 2), { kind: "update", state: { query: "x", current: 0 } });
  assert.deepEqual(applyTranscriptSearchKey({ query: "x", current: 0 }, key("return"), 2), { kind: "update", state: { query: "x", current: 1 } });
  assert.deepEqual(applyTranscriptSearchKey({ query: "x", current: 1 }, key("return", { shift: true }), 2), { kind: "update", state: { query: "x", current: 0 } });
  assert.deepEqual(applyTranscriptSearchKey({ query: "x", current: 0 }, key("escape"), 2), { kind: "close" });
  assert.deepEqual(applyTranscriptSearchKey({ query: "xy", current: 0 }, key("u", { ctrl: true }), 2), { kind: "update", state: { query: "", current: 0 } });
});

function transcript(): NonNullable<NonNullable<TuiOptions["initialResult"]>["restoredMessages"]> {
  const rows: Array<{ role: "user" | "agent"; content: string }> = [];
  for (let index = 1; index <= 30; index += 1) {
    rows.push({ role: "user", content: index === 3 ? "question 3 mentions the zebra" : `question ${index}` });
    rows.push({ role: "agent", content: index === 25 ? "answer 25 also has a zebra" : `answer ${index}` });
  }
  return rows;
}

async function renderApp(extra: Partial<TuiOptions> = {}) {
  const copied: string[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  let renderer: { clearSelection(): void; getSelection(): { getSelectedText(): string } | null } | undefined;
  const copySelection = createSelectionCopyHandler({
    clearSelection: () => renderer?.clearSelection(),
    getSelectionText: () => renderer?.getSelection()?.getSelectedText(),
    writeClipboardText: (text) => {
      copied.push(text);
    },
  });
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model",
    initialResult: { response: "", restoredMessages: transcript() },
    submitPrompt: async () => ({ response: "Done." }),
    ...extra,
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection,
      hasCopyableSelection: () => hasCopyableSelectionText(renderer?.getSelection()?.getSelectedText()),
    }),
    { width: 100, height: 30 },
  );
  renderer = setup.renderer as unknown as typeof renderer;
  return { setup, copied };
}

test("Ctrl+F searches the transcript, scrolls to each match and Esc closes", { timeout: 30_000 }, async () => {
  const { setup } = await renderApp();
  try {
    const first = await waitFrame(setup, (text) => text.includes("answer 30"));
    assert.doesNotMatch(first, /question 3 mentions/u, "the old row starts off screen");
    await act(async () => setup.mockInput.pressKey("f", { ctrl: true }));
    await waitFrame(setup, (text) => text.includes("Search transcript") && text.includes("Type to search"));
    await act(async () => setup.mockInput.typeText("ZEBRA"));
    await sleep(100);
    const newest = await waitFrame(setup, (text) => text.includes("1 of 2") && text.includes("answer 25 also has a zebra"));
    assert.match(newest, /\/ ZEBRA/u);
    await act(async () => setup.mockInput.pressEnter());
    await sleep(100);
    await waitFrame(setup, (text) => text.includes("2 of 2") && text.includes("question 3 mentions the zebra"));
    await act(async () => setup.mockInput.pressEnter());
    await sleep(100);
    await waitFrame(setup, (text) => text.includes("1 of 2") && text.includes("answer 25 also has a zebra"));
    await act(async () => setup.mockInput.typeText("q"));
    await waitFrame(setup, (text) => text.includes("No matches"));
    await act(async () => setup.mockInput.pressEscape());
    await sleep(150);
    const closed = await waitFrame(setup, (text) => !text.includes("Search transcript"));
    // Typing went to the search, not to the prompt.
    assert.doesNotMatch(closed, /ZEBRAq/u);
  } finally {
    setup.renderer.destroy();
  }
});

test("a mouse selection is copied on release; a right click pastes clipboard text", { timeout: 30_000 }, async () => {
  const reads: number[] = [];
  const { setup, copied } = await renderApp({
    readClipboardText: async () => {
      reads.push(Date.now());
      return "pasted from clipboard";
    },
  });
  try {
    const frame = await waitFrame(setup, (text) => text.includes("answer 30"));
    const rows = frame.split("\n");
    const row = rows.findIndex((line) => line.includes("answer 30"));
    const column = rows[row]!.indexOf("answer 30");
    await act(async () => setup.mockMouse.drag(column, row, column + 9, row));
    await sleep(150);
    await waitFrame(setup, () => copied.length > 0);
    assert.equal(copied[0], "answer 30");
    // A plain click (no selection) copies nothing more.
    await act(async () => setup.mockMouse.click(column, row));
    await sleep(100);
    assert.equal(copied.length, 1);

    assert.equal(reads.length, 0, "the clipboard is only read on a right click");
    await act(async () => setup.mockMouse.click(column, row, MouseButtons.RIGHT));
    await sleep(150);
    await waitFrame(setup, (text) => text.includes("pasted from clipboard"));
    assert.equal(reads.length, 1);
  } finally {
    setup.renderer.destroy();
  }
});
