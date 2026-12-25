import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AsyncQuestionCard, type AsyncQuestionActions } from "../src/v4/AsyncQuestionCard.js";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
const document = testDom.window.document;
const row = {
  kind: "toolCall",
  rowId: 1,
  turnId: "turn",
  createdAt: 1,
  createdAtSeq: 1,
  toolCallId: "call",
  assistantResponseId: "message",
  toolName: "AskUserQuestionAsync",
  status: "success",
  inputText: "",
  input: {
    questions: [
      {
        header: "Format",
        question: "Which format?",
        options: [
          { label: "Short", description: "Summary" },
          { label: "Long", description: "Details" },
        ],
      },
    ],
  },
} as ToolCallRow;
const accepted = { commandId: "answer", status: "accepted" as const, revisionAtDecision: 1 };
function button(text: string) {
  return [...document.querySelectorAll("button")].find((button) => button.textContent === text)!;
}
test("drafting does not submit; explicit Send submits exactly once with exact question identity", async () => {
  const root = createRoot(document.getElementById("root")!);
  const sent: unknown[] = [];
  const actions: AsyncQuestionActions = {
    read: async () => "unknown",
    submit: async (...args) => {
      sent.push(args);
      return accepted;
    },
  };
  try {
    await act(async () =>
      root.render(<AsyncQuestionCard row={row} actions={actions} identity="remote:a:task" />),
    );
    await act(async () => button("Short").click());
    assert.equal(sent.length, 0);
    await act(async () => {
      button("Send answer").click();
      button("Send answer").click();
    });
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent), /message.*call/);
    assert.match(JSON.stringify(sent), /Short/);
    assert.equal(button("Answer submitted").disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});
test("durable readback disables a reloaded question; read-only rows offer no submission", async () => {
  const root = createRoot(document.getElementById("root")!);
  const actions: AsyncQuestionActions = {
    read: async () => accepted,
    submit: async () => {
      throw new Error("must not submit");
    },
  };
  try {
    await act(async () =>
      root.render(<AsyncQuestionCard row={row} actions={actions} identity="task" />),
    );
    assert.equal(button("Answer submitted").disabled, true);
    await act(async () => root.render(<AsyncQuestionCard row={row} identity="readonly" />));
    assert.equal(document.querySelector("input"), null);
    assert.equal(
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent === "Send answer",
      ),
      false,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
test("old-task readback cannot mark a newly bound question answered", async () => {
  const root = createRoot(document.getElementById("root")!);
  let resolve!: (value: typeof accepted) => void;
  const old: AsyncQuestionActions = {
    read: () =>
      new Promise((done) => {
        resolve = done;
      }),
    submit: async () => accepted,
  };
  const current: AsyncQuestionActions = {
    read: async () => "unknown",
    submit: async () => accepted,
  };
  try {
    await act(async () =>
      root.render(<AsyncQuestionCard row={row} actions={old} identity="old" />),
    );
    await act(async () =>
      root.render(<AsyncQuestionCard row={row} actions={current} identity="new" />),
    );
    await act(async () => resolve(accepted));
    assert.ok(button("Send answer"));
    assert.equal(button("Answer submitted"), undefined);
  } finally {
    await act(async () => root.unmount());
  }
});

test("uncertain submission requires explicit readback and never silently resends", async () => {
  const root = createRoot(document.getElementById("root")!);
  let reads = 0;
  let sends = 0;
  const actions: AsyncQuestionActions = {
    read: async () => ++reads === 1 ? "unknown" : accepted,
    submit: async () => { sends++; throw new Error("lost acknowledgement"); },
  };
  try {
    await act(async () => root.render(<AsyncQuestionCard row={row} actions={actions} identity="task" />));
    await act(async () => button("Long").click());
    await act(async () => button("Send answer").click());
    assert.equal(button("Send answer").disabled, true);
    assert.equal(sends, 1);
    await act(async () => button("Check delivery").click());
    assert.equal(button("Answer submitted").disabled, true);
    assert.equal(sends, 1);
  } finally { await act(async () => root.unmount()); }
});
