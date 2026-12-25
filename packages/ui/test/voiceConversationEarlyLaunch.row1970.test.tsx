// Row 1970: a production early launch. A reversible task command heard in a quiet partial
// transcript runs through voiceCallGate and the same command is not repeated when the final
// transcript confirms it; a changed final is reported, not acted on twice. No microphone or
// recognizer is involved.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceConversationEvent, VoiceStatus } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { useVoiceConversation } from "../src/v4/voice/useVoiceConversation.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const ready: VoiceStatus = {
  supported: true, microphone: "granted", speechRecognition: "notRequired", inputSource: "microphone",
  language: { requested: "en-US", resolved: "en-US", availability: "installed" },
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a quiet partial launches a reversible task command once; the final does not repeat it", async () => {
  const commands: string[] = [];
  let emit: ((event: VoiceConversationEvent) => void) | undefined;
  const platform = {
    getVoiceStatus: async () => ready,
    startVoiceConversation: async () => ({ ok: true, sessionId: SESSION, liveTranscripts: true, resolvedLanguage: "en-US" }),
    stopVoiceConversation: async () => undefined,
    onVoiceConversationEvent: (callback: (event: VoiceConversationEvent) => void) => { emit = callback; return () => undefined; },
  } as unknown as IPlatformService;
  function Harness() {
    const api = useVoiceConversation({
      sessionId: "task-1970", focused: true, snapshot: null,
      send: async () => true, resolveInteraction: async () => true, stopTurn: () => undefined,
      runTaskCommand: async (command) => {
        commands.push(command.kind === "start" ? `start:${command.prompt}` : command.kind === "steer" ? `steer:${command.target}:${command.message}` : command.kind);
        return { spoken: "Started a new task.", ok: true };
      },
    });
    return <>
      <button data-action="start" onClick={api.start}>Start</button>
      <output data-testid="phase">{api.state.phase}</output>
      <output data-testid="notice">{api.state.notice ?? ""}</output>
    </>;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PlatformProvider platform={platform}><OrvletIntlProvider><Harness /></OrvletIntlProvider></PlatformProvider>));
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-action="start"]')!.click(); });
    await act(async () => { await wait(20); });
    assert.equal(container.querySelector('[data-testid="phase"]')!.textContent, "listening");
    await act(async () => emit?.({ type: "transcript", sessionId: SESSION, text: "start a task to fix the login bug" }));
    await act(async () => { await wait(820); });
    assert.deepEqual(commands, ["start:fix the login bug"]);
    await act(async () => emit?.({ type: "utterance", sessionId: SESSION, text: "Start a task to fix the login bug.",
      startedAt: 0, endedAt: 1_000 }));
    await act(async () => { await wait(40); });
    assert.deepEqual(commands, ["start:fix the login bug"], "the matching final must not launch the task again");
    assert.equal(container.querySelector('[data-testid="notice"]')!.textContent, "");
    // A later partial that changes before the final is not launched early again, and the changed
    // final is reported instead of acting twice.
    await act(async () => emit?.({ type: "transcript", sessionId: SESSION, text: "tell the docs task to update" }));
    await act(async () => { await wait(820); });
    assert.deepEqual(commands, ["start:fix the login bug", "steer:docs:update"]);
    await act(async () => emit?.({ type: "utterance", sessionId: SESSION, text: "Tell the docs task to update the readme.",
      startedAt: 2_000, endedAt: 3_000 }));
    await act(async () => { await wait(40); });
    assert.deepEqual(commands, ["start:fix the login bug", "steer:docs:update"], "the changed final must not repeat the steer");
    assert.match(container.querySelector('[data-testid="notice"]')!.textContent ?? "", /transcript changed/u);
  } finally {
    await act(async () => root.unmount());
  }
});
