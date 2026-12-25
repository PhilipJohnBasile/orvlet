import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceConversationEvent, VoiceConversationStartResult, VoiceStatus } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { useVoiceConversation } from "../src/v4/voice/useVoiceConversation.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}
const ready: VoiceStatus = { supported: true, microphone: "granted", speechRecognition: "notRequired", inputSource: "microphone", language: { requested: "en-US", resolved: "en-US", availability: "installed" } };
const firstId = "11111111-1111-4111-8111-111111111111", nextId = "22222222-2222-4222-8222-222222222222";
const started = (sessionId: string): VoiceConversationStartResult => ({ ok: true, sessionId, liveTranscripts: true, resolvedLanguage: "en-US" });
const container = () => testDom.window.document.getElementById("root")!;
const start = () => container().querySelector<HTMLButtonElement>('[data-action="start"]')!.click();
const stop = () => container().querySelector<HTMLButtonElement>('[data-action="stop"]')!.click();
function Harness() {
  const api = useVoiceConversation({ sessionId: "task-1", focused: true, snapshot: null, send: async () => true, resolveInteraction: async () => true, stopTurn: () => {} });
  return <><button data-action="start" onClick={api.start}>Start</button><button data-action="stop" onClick={api.stop}>Stop</button><output>{api.state.phase}:{api.state.sessionId}:{api.state.error}</output></>;
}
function render(root: ReturnType<typeof createRoot>, platform: IPlatformService) {
  root.render(<PlatformProvider platform={platform}><OrvletIntlProvider><Harness /></OrvletIntlProvider></PlatformProvider>);
}

for (const status of [ready, { ...ready, microphone: "notDetermined" as const }]) test(`abandoned ${status.microphone} readiness cannot start or request permission in a new attempt`, async () => {
  const first = deferred<VoiceStatus>(), next = deferred<VoiceStatus>(), root = createRoot(container());
  let reads = 0, starts = 0, permissions = 0;
  const platform = { getVoiceStatus: async () => ++reads === 1 ? first.promise : next.promise,
    requestVoicePermission: async () => { permissions++; return ready; }, startVoiceConversation: async () => { starts++; return started(nextId); }, stopVoiceConversation: async () => {}, onVoiceConversationEvent: () => () => {},
  } as unknown as IPlatformService;
  try {
    await act(async () => render(root, platform));
    await act(async () => start());
    await act(async () => { stop(); start(); });
    await act(async () => first.resolve(status));
    assert.equal(starts, 0);
    assert.equal(permissions, 0);
    assert.match(container().querySelector("output")!.textContent ?? "", /^starting:/u);
    await act(async () => next.resolve(ready));
    assert.equal(starts, 1);
    assert.match(container().querySelector("output")!.textContent ?? "", new RegExp(nextId, "u"));
  } finally { await act(async () => root.unmount()); }
});

for (const result of ["success", "failure", "rejection"] as const) test(`abandoned native start ${result} cannot settle the next voice attempt`, async () => {
  const first = deferred<VoiceConversationStartResult>(), next = deferred<VoiceConversationStartResult>(), root = createRoot(container());
  const stops: string[] = [];
  let calls = 0, event: ((value: VoiceConversationEvent) => void) | undefined;
  const platform = { getVoiceStatus: async () => ready,
    startVoiceConversation: async () => ++calls === 1 ? first.promise : next.promise,
    stopVoiceConversation: async (sessionId: string) => { stops.push(sessionId); },
    onVoiceConversationEvent: (callback: typeof event) => { event = callback; return () => {}; },
  } as unknown as IPlatformService;
  try {
    await act(async () => render(root, platform));
    await act(async () => start());
    await act(async () => { stop(); start(); });
    assert.equal(calls, 2);
    await act(async () => {
      if (result === "rejection") first.reject(Error("retired voice start"));
      else first.resolve(result === "success" ? started(firstId) : { ok: false, code: "unavailable", message: "retired voice start" });
    });
    assert.match(container().querySelector("output")!.textContent ?? "", /^starting:/u);
    assert.doesNotMatch(container().querySelector("output")!.textContent ?? "", /retired voice start/u);
    assert.deepEqual(stops, result === "success" ? [firstId] : []);
    await act(async () => next.resolve(started(nextId)));
    await act(async () => event?.({ type: "ended", sessionId: firstId, reason: "stopped" }));
    assert.match(container().querySelector("output")!.textContent ?? "", new RegExp(`^listening:${nextId}`, "u"));
  } finally { await act(async () => root.unmount()); }
});
