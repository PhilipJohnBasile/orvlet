// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/draftReadAheadComposer.row2142.test.tsx
// Row 2142 (specs/orvlet-engine-draft-read-ahead-row-2142.md): the composer debounces while typing,
// cuts the draft at its last whitespace, cancels on send and never surfaces a failed read-ahead.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineDraftRequest } from "@orvlet/shared/orvlet-engine";
import {
  cutDraftAtLastWhitespace,
  draftConversationMessages,
  useDraftReadAhead,
  type DraftReadAheadService,
} from "../src/v4/composer/useDraftReadAhead.js";
import { testDom } from "./domGlobals.js";

function Harness({
  text,
  service,
  cancelRef,
}: {
  text: string;
  service: DraftReadAheadService;
  cancelRef: { current: (() => void) | null };
}) {
  const readAhead = useDraftReadAhead({
    text,
    messages: [{ role: "user", content: "Earlier question." }],
    conversationKey: "session-1:7",
    model: "Qwen3-1.7B-4bit",
    sessionId: "session-1",
    enabled: true,
    service,
    debounceMs: 15,
  });
  const cancel = readAhead.cancel;
  useEffect(() => {
    cancelRef.current = cancel;
  }, [cancel, cancelRef]);
  return null;
}

function mount(service: DraftReadAheadService) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const cancelRef: { current: (() => void) | null } = { current: null };
  const render = async (text: string) => {
    await act(async () => root.render(<Harness text={text} service={service} cancelRef={cancelRef} />));
  };
  return {
    cancelRef,
    render,
    async close() {
      await act(async () => root.unmount());
      container.replaceChildren();
    },
  };
}

const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

test("the cut is at the last whitespace, matching the engine's rule", () => {
  assert.equal(cutDraftAtLastWhitespace("hello world this is a draft"), "hello world this is a ");
  assert.equal(cutDraftAtLastWhitespace("hello world this is done "), "hello world this is done ");
  assert.equal(cutDraftAtLastWhitespace("short"), undefined);
  assert.equal(cutDraftAtLastWhitespace("a".repeat(20)), undefined);
  assert.equal(cutDraftAtLastWhitespace("tiny wor"), undefined);
  assert.equal(cutDraftAtLastWhitespace("this is a proper prefix word"), "this is a proper prefix ");
  assert.equal(cutDraftAtLastWhitespace("                x"), "                ");
});

test("conversation rows become user and assistant turns only", () => {
  const rows = [
    { kind: "userInput", text: "First question.", origin: "realUser" },
    { kind: "toolCall", toolName: "Read" },
    { kind: "assistantText", text: "First answer.", state: "complete" },
    { kind: "userInput", text: "synthetic nudge", origin: "synthetic" },
  ] as never;
  assert.deepEqual(draftConversationMessages(rows), [
    { role: "user", content: "First question." },
    { role: "assistant", content: "First answer." },
  ]);
});

test("typing debounces and posts the cut draft once with the conversation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: OrvletEngineDraftRequest[] = [];
  const h = mount({ draftOrvletEngineReadAhead: async (request) => { calls.push(request); return {}; } });
  try {
    await h.render("");
    await h.render("hello world this is a d");
    t.mock.timers.tick(5);
    await h.render("hello world this is a draft");
    t.mock.timers.tick(14);
    assert.equal(calls.length, 0, "the last keystroke restarts the debounce");
    t.mock.timers.tick(1);
    assert.equal(calls.length, 1, "only the last keystroke's read-ahead is sent");
    assert.equal(calls[0]!.draft, "hello world this is a ");
    assert.deepEqual(calls[0]!.messages, [{ role: "user", content: "Earlier question." }]);
    assert.equal(calls[0]!.model, "Qwen3-1.7B-4bit");
    assert.equal(calls[0]!.sessionId, "session-1");
  } finally {
    await h.close();
  }
});

test("sending cancels a read-ahead that has not started", async () => {
  const calls: OrvletEngineDraftRequest[] = [];
  const h = mount({ draftOrvletEngineReadAhead: async (request) => { calls.push(request); return {}; } });
  try {
    await h.render("hello world this is a draft");
    h.cancelRef.current!();
    await wait(40);
    assert.deepEqual(calls, []);
  } finally {
    await h.close();
  }
});

test("a failed read-ahead is silent and does not stop the next keystroke", async () => {
  const calls: OrvletEngineDraftRequest[] = [];
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  const h = mount({
    draftOrvletEngineReadAhead: async (request) => {
      calls.push(request);
      throw new Error("engine busy");
    },
  });
  try {
    await h.render("hello world this is a draft");
    await wait(40);
    await h.render("hello world this is a draft and more");
    await wait(40);
    assert.equal(calls.length, 2, "the next read-ahead still runs after a failure");
    assert.equal(unhandled, 0, "the failure is caught, not surfaced");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await h.close();
  }
});
