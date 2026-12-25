import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AsyncQuestionCard, type AsyncQuestionActions } from "../src/v4/AsyncQuestionCard.js";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
const document = testDom.window.document;
const row = {
  kind: "toolCall", rowId: 1, turnId: "t", createdAt: 1, createdAtSeq: 1, toolCallId: "call",
  assistantResponseId: "m", toolName: "AskUserQuestionAsync", status: "success", inputText: "",
  input: {
    questions: [
      { header: "A", question: "First?", options: [
        { label: "Alpha", description: "a", recommended: true, why: "it is simpler" },
        { label: "Beta", description: "b" } ] },
      { header: "B", question: "Second?", options: [{ label: "Gamma", description: "g" }, { label: "Delta", description: "d" }] },
    ],
  },
} as ToolCallRow;
const find = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);

test("multi-question card advances with Next and only the Review page shows Send answer", async () => {
  const root = createRoot(document.getElementById("root")!);
  const sent: unknown[] = [];
  const actions: AsyncQuestionActions = {
    read: async () => "unknown",
    submit: async (...a) => { sent.push(a); return { commandId: "c", status: "accepted" as const, revisionAtDecision: 1 }; },
  };
  try {
    await act(async () => root.render(<AsyncQuestionCard row={row} actions={actions} identity="w" />));
    assert.equal(find("Send answer"), undefined);
    assert.match(document.body.textContent ?? "", /Why: it is simpler/);
    assert.equal(find("Next")!.disabled, true);
    await act(async () => find("Alpha")!.click());
    const note = document.querySelector<HTMLInputElement>("input[aria-label='Note on Alpha']")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(note, "cheapest");
      note.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => find("Next")!.click());
    assert.match(document.body.textContent ?? "", /Second\?/);
    assert.equal(find("Send answer"), undefined);
    await act(async () => find("Gamma")!.click());
    await act(async () => find("Next")!.click());
    assert.match(document.body.textContent ?? "", /Note on Alpha: cheapest/);
    assert.equal(find("Send answer")!.disabled, false);
    await act(async () => find("Send answer")!.click());
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent), /Alpha/);
    assert.match(JSON.stringify(sent), /Gamma/);
    assert.match(JSON.stringify(sent), /notes: Alpha: cheapest/);
  } finally {
    await act(async () => root.unmount());
  }
});
