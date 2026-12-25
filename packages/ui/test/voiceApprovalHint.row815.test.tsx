// Row 815: the voice panel's hint while a request waits (specs/voice-conversation.md, "State machine"
// and "Panel"): "Say "approve" or "deny"" only for a request voice may answer.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceApprovalHint.row815.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  INITIAL_VOICE_CONVERSATION_STATE,
  voiceConversationReducer,
  type VoiceConversationAction,
  type VoiceConversationState,
} from "../src/lib/voiceConversationState.js";
import { VoiceConversationPanel } from "../src/v4/voice/VoiceConversationPanel.js";

const run = (actions: VoiceConversationAction[]): VoiceConversationState =>
  actions.reduce(voiceConversationReducer, INITIAL_VOICE_CONVERSATION_STATE);

const thinking = run([
  { type: "start" },
  { type: "started", sessionId: "11111111-1111-4111-8111-111111111111", liveTranscripts: false, hearing: { engine: "testScript" }, input: "testAudio" },
  { type: "sent" },
]);

async function panelFor(state: VoiceConversationState) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<VoiceConversationPanel state={state} silentReplies={false} onStop={() => undefined} onDismiss={() => undefined} />);
  });
  const panel = container.querySelector<HTMLElement>('[data-testid="voice-conversation-panel"]');
  const read = {
    status: container.querySelector('[data-testid="voice-conversation-status"]')?.textContent ?? null,
    hint: container.querySelector('[data-testid="voice-conversation-hint"]')?.textContent ?? null,
    approval: panel?.dataset.voiceApproval ?? null,
    byVoice: panel?.dataset.voiceApprovalByVoice ?? null,
  };
  await act(async () => root.unmount());
  container.remove();
  return read;
}

test("a request voice may answer: the panel waits for it and says how to answer by voice", async () => {
  const read = await panelFor(voiceConversationReducer(thinking, { type: "approval", pending: true, byVoice: true }));
  assert.deepEqual(read, {
    status: "Waiting for your approval on screen",
    hint: 'Say "approve" or "deny"',
    approval: "pending",
    byVoice: "true",
  });
});

test("a request voice may not answer keeps the ordinary hint; nothing pending shows no approval", async () => {
  const onScreen = await panelFor(voiceConversationReducer(thinking, { type: "approval", pending: true, byVoice: false }));
  assert.deepEqual(onScreen, {
    status: "Waiting for your approval on screen",
    hint: "Speak naturally; pause to send. Talk over the reply to interrupt.",
    approval: "pending",
    byVoice: "false",
  });
  const none = await panelFor(thinking);
  assert.deepEqual(none, {
    status: "Thinking…",
    hint: "Speak naturally; pause to send. Talk over the reply to interrupt.",
    approval: "none",
    byVoice: "false",
  });
});

test("Voice Mode renders a neutral notice for a native hardware fallback", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const render = (fallback: boolean) => {
    const state = run([
      { type: "start" },
      { type: "started", sessionId: "11111111-1111-4111-8111-111111111111", liveTranscripts: true, input: "microphone", voiceProcessingActive: !fallback, voiceProcessingFallback: fallback },
    ]);
    return act(async () => root.render(
      <VoiceConversationPanel state={state} silentReplies={false} onStop={() => undefined} onDismiss={() => undefined} />,
    ));
  };
  try {
    await render(true);
    assert.match(container.textContent ?? "", /Using standard microphone capture/u);
    assert.equal(container.querySelector('[role="alert"]'), null);
    await render(false);
    assert.doesNotMatch(container.textContent ?? "", /Using standard microphone capture/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
