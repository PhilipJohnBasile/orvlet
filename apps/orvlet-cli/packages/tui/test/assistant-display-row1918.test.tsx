// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/assistant-display-row1918.test.tsx
// specs/hooks.md, "Display hooks" (row 1918): the terminal UI draws an assistant message the way an
// AssistantDisplay hook made it show, while the message keeps the model's text.
import assert from "node:assert/strict";
import test from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import { act, createElement } from "react";
import { waitForFrameWhere } from "./support/frame-wait.ts";
import { applyAssistantDisplayUpdatedEvent, displayedAssistantParts } from "../src/app-assistant-display.js";
import type { Message } from "../src/app-model.js";
import { applyTurnCompleteFallbackResponse } from "../src/app-turn-complete.js";
import { MessageRow } from "../src/app-transcript-components.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const original = "Your key is api-key-123.";
const message = (extra: Partial<Message> = {}): Message => ({
  id: "msg_1",
  role: "agent",
  content: "",
  streamProjected: true,
  parts: [
    { type: "thought", text: "thinking" } as never,
    { type: "text", text: original, streamProjected: true },
  ],
  ...extra,
});

function apply(messages: Message[], payload: Record<string, unknown>): Message[] {
  let state = messages;
  applyAssistantDisplayUpdatedEvent(payload, (update) => {
    state = typeof update === "function" ? update(state) : update;
  });
  return state;
}

test("the event marks only the named agent message; its stored text is untouched", () => {
  const messages = [message(), message({ id: "msg_2" })];
  const next = apply(messages, { entityId: "msg_1", text: "Your key is [key hidden]." });
  assert.deepEqual(next[0]!.displayOverride, { text: "Your key is [key hidden]." });
  assert.equal(next[1]!.displayOverride, undefined);
  assert.equal((next[0]!.parts![1] as { text: string }).text, original);
  assert.deepEqual(apply(messages, { entityId: "msg_1", hidden: true })[0]!.displayOverride, { hidden: true });
  assert.equal(apply(messages, { entityId: "msg_1" })[0]!.displayOverride, undefined, "an empty event changes nothing");
});

test("a rewrite replaces the text parts in place; hiding removes them; other parts stay", () => {
  const parts = message().parts!;
  const make = (text: string) => ({ type: "text" as const, text });
  assert.deepEqual(displayedAssistantParts({ displayOverride: { text: "new" } }, parts, make).map((part) => part.type === "text" ? part.text : part.type), ["thought", "new"]);
  assert.deepEqual(displayedAssistantParts({ displayOverride: { hidden: true } }, parts, make).map((part) => part.type), ["thought"]);
  assert.equal(displayedAssistantParts({}, parts, make).length, 2);
});

async function frameOf(message: Message, settled: RegExp): Promise<string> {
  const setup = await testRender(createElement(MessageRow, { index: 0, message }), { width: 80, height: 10 });
  try {
    await waitForFrameWhere({
      step: async () => {
        await act(async () => {
          await sleep(20);
        });
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate: (frame) => settled.test(frame),
      deadlineMs: 20_000,
    }).catch(() => undefined);
    await setup.renderOnce();
    return setup.captureCharFrame();
  } finally {
    setup.renderer.destroy();
  }
}

test("the transcript draws the override, not the model's text, and the turn_complete guard still sees the model's text", async () => {
  const overridden = message({ displayOverride: { text: "Your key is [key hidden]." } });
  const shown = await frameOf(overridden, /key hidden/u);
  assert.match(shown, /key hidden/u);
  assert.doesNotMatch(shown, /api-key-123/u);
  const control = await frameOf(message(), /api-key-123/u);
  assert.match(control, /api-key-123/u, "without an override the model's text is drawn");
  // A hidden message draws its thinking line but never its text (waits for the thinking line to settle).
  const hidden = await frameOf(message({ displayOverride: { hidden: true } }), /Thought/u);
  assert.doesNotMatch(hidden, /api-key-123|Your key/u);

  // turn_complete carries the original response: it must not be added again as a second message.
  let state: Message[] = [overridden];
  applyTurnCompleteFallbackResponse({ response: original }, (update) => {
    state = typeof update === "function" ? update(state) : update;
  });
  assert.equal(state.length, 1);
});
