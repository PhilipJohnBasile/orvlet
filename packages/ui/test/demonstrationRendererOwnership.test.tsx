import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceEvent, VoiceStatus } from "@orvlet/shared";
import type { DemonstrationDocument, DemonstrationStartResult, DemonstrationStatus } from "@orvlet/shared/demonstration";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { DemonstrationIndicator, DemonstrationSettingsGroup } from "../src/settings/DemonstrationRecorder.js";
import { IMAGE_ADD_TO_CHAT_EVENT } from "../src/lib/imageAddToChat.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}
type Recorder = NonNullable<IPlatformService["demonstration"]>;
const container = () => testDom.window.document.getElementById("root")!;
const recording: DemonstrationStatus = { state: "recording", startedAt: 1, steps: 3, actions: 2, notes: 1 };
const document: DemonstrationDocument = { fileName: "demo.md", markdown: "untrusted demonstration", steps: 3, actions: 2, notes: 1 };
function recorder(overrides: Partial<Recorder> = {}) {
  let publish!: (status: DemonstrationStatus) => void;
  let finished!: (result: DemonstrationDocument) => void;
  const service: Recorder = {
    getStatus: async () => ({ state: "idle" }), start: async () => ({ ok: true }), stop: async () => null,
    takeLast: async () => null, note: async () => true,
    onStatusChanged: (callback) => { publish = callback; return () => {}; },
    onFinished: (callback) => { finished = callback; return () => {}; }, ...overrides,
  };
  return { service, publish: (status: DemonstrationStatus) => publish(status), finished: (result: DemonstrationDocument) => finished(result) };
}
function render(root: ReturnType<typeof createRoot>, service: Recorder, indicator = false, voice: Partial<IPlatformService> = {}) {
  root.render(<PlatformProvider platform={{ ...voice, demonstration: service } as IPlatformService}><OrvletIntlProvider><TooltipProvider>
    {indicator ? <DemonstrationIndicator /> : <DemonstrationSettingsGroup />}
  </TooltipProvider></OrvletIntlProvider></PlatformProvider>);
}
const toggle = () => container().querySelector<HTMLButtonElement>('[data-testid="settings-demonstration-toggle"]')!;

test("demonstration status event wins over a delayed bootstrap read", async () => {
  const initial = deferred<DemonstrationStatus>(), owner = recorder({ getStatus: async () => initial.promise }), root = createRoot(container());
  try {
    await act(async () => render(root, owner.service));
    await act(async () => owner.publish(recording));
    assert.equal(toggle().textContent, "Stop and attach");
    await act(async () => initial.resolve({ state: "idle" }));
    assert.equal(toggle().textContent, "Stop and attach");
  } finally { await act(async () => root.unmount()); }
});

for (const action of ["stop", "takeLast"] as const) test(`a retired demonstration ${action} cannot attach to the replacement composer`, async () => {
  const pending = deferred<DemonstrationDocument | null>(), root = createRoot(container());
  const owner = recorder({ getStatus: async () => recording, [action]: async () => pending.promise }), replacement = recorder();
  let attachments = 0;
  const attach = (event: Event) => { attachments++; event.preventDefault(); };
  testDom.window.addEventListener(IMAGE_ADD_TO_CHAT_EVENT, attach);
  try {
    await act(async () => render(root, owner.service));
    await act(async () => {
      if (action === "stop") toggle().click();
      else container().querySelector<HTMLButtonElement>('[data-testid="settings-demonstration-attach-last"]')!.click();
    });
    await act(async () => render(root, replacement.service));
    await act(async () => pending.resolve(document));
    assert.equal(attachments, 0);
    await act(async () => owner.publish(recording));
    assert.equal(toggle().textContent, "Start recording", "disposed subscription callback cannot restore old status");
  } finally { testDom.window.removeEventListener(IMAGE_ADD_TO_CHAT_EVENT, attach); await act(async () => root.unmount()); }
});

test("a retired demonstration start failure cannot show in the replacement settings", async () => {
  const pending = deferred<DemonstrationStartResult>(), root = createRoot(container());
  const owner = recorder({ start: async () => pending.promise }), replacement = recorder();
  try {
    await act(async () => render(root, owner.service));
    await act(async () => toggle().click());
    await act(async () => render(root, replacement.service));
    await act(async () => pending.resolve({ ok: false, code: "unavailable", message: "retired recorder error" }));
    assert.doesNotMatch(container().textContent ?? "", /retired recorder error/u);
  } finally { await act(async () => root.unmount()); }
});

test("current rejected demonstration action has a visible error", async () => {
  const owner = recorder({ start: async () => { throw Error("recording transport unavailable"); } }), root = createRoot(container());
  try {
    await act(async () => render(root, owner.service));
    await act(async () => toggle().click());
    assert.match(container().textContent ?? "", /recording transport unavailable/u);
  } finally { await act(async () => root.unmount()); }
});

test("note acknowledgement preserves newer narration text", async () => {
  const pending = deferred<boolean>(), root = createRoot(container());
  const notes: string[] = [], owner = recorder({ getStatus: async () => recording, note: async text => { notes.push(text); return pending.promise; } });
  try {
    await act(async () => render(root, owner.service, true));
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="demonstration-indicator-button"]')!.click());
    const input = testDom.window.document.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-testid="demonstration-note"]')!;
    const enter = (text: string) => {
      const prototype = input.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    };
    await act(async () => enter("submitted note"));
    await act(async () => input.closest("form")!.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => enter("new unsent narration"));
    await act(async () => pending.resolve(true));
    assert.deepEqual(notes, ["submitted note"]);
    assert.equal(input.value, "new unsent narration");
  } finally { await act(async () => root.unmount()); }
});

const SESSION = "11111111-1111-4111-8111-111111111111";
const READY: VoiceStatus = { supported: true, engine: "speechAnalyzer", microphone: "granted", speechRecognition: "notRequired",
  language: { requested: "system", resolved: "en-US", availability: "installed" }, punctuationSupported: true, inputSource: "microphone" };
function macNavigator() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: "MacIntel", userAgent: "Macintosh" } });
  return () => { if (previous) Object.defineProperty(globalThis, "navigator", previous); else Reflect.deleteProperty(globalThis, "navigator"); };
}
function voicePlatform(pending = false) {
  const listeners = new Set<(event: VoiceEvent) => void>(), starts: string[] = [], cancelled: string[] = [], stopped: string[] = [];
  const start = deferred<Awaited<ReturnType<NonNullable<IPlatformService["startVoiceDictation"]>>>>();
  let permissions = 0;
  const platform: Partial<IPlatformService> = {
    getVoiceStatus: async () => READY,
    requestVoicePermission: async () => { permissions++; return READY; },
    startVoiceDictation: async () => { starts.push(SESSION); return pending ? start.promise : { ok: true, sessionId: SESSION, resolvedLanguage: "en-US" }; },
    stopVoiceDictation: async (sessionId) => { stopped.push(sessionId); return { ok: true }; },
    cancelVoiceDictation: async (sessionId) => { cancelled.push(sessionId); return { ok: true }; },
    onVoiceDictationEvent: callback => { listeners.add(callback); return () => listeners.delete(callback); },
  };
  return { platform, starts, cancelled, stopped, permissionCount: () => permissions, start,
    emit: (event: VoiceEvent) => { for (const listener of listeners) listener(event); } };
}
const narrationField = () => testDom.window.document.querySelector<HTMLTextAreaElement>('[data-testid="demonstration-note"]')!;
const narrationMic = () => testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="demonstration-dictation"]')!;
async function openNarration() {
  await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="demonstration-indicator-button"]')!.click());
}

test("spoken narration uses explicit dictation and submits only the bounded finished draft", async () => {
  const restore = macNavigator(), root = createRoot(container()), voice = voicePlatform(), notes: string[] = [];
  const owner = recorder({ getStatus: async () => recording, note: async text => { notes.push(text); return true; } });
  try {
    await act(async () => render(root, owner.service, true, voice.platform));
    await openNarration();
    assert.ok(narrationMic()); assert.deepEqual(voice.starts, []); assert.equal(voice.permissionCount(), 0);
    await act(async () => narrationMic().click());
    assert.deepEqual(voice.starts, [SESSION]);
    await act(async () => voice.emit({ type: "transcript", sessionId: "stale-session", text: "ignored", final: false }));
    assert.equal(narrationField().value, "");
    const text = "n".repeat(2_050);
    await act(async () => voice.emit({ type: "transcript", sessionId: SESSION, text, final: false }));
    assert.equal(narrationField().value.length, 2_000);
    const form = narrationField().closest("form")!, submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    assert.equal(submit.disabled, true);
    await act(async () => form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(notes, []);
    await act(async () => narrationMic().click()); assert.deepEqual(voice.stopped, [SESSION]);
    await act(async () => voice.emit({ type: "ended", sessionId: SESSION, text, reason: "stopped" }));
    assert.equal(submit.disabled, false);
    await act(async () => form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(notes, [text.slice(0, 2_000)]); assert.equal(narrationField().value, "");
  } finally { await act(async () => root.unmount()); restore(); }
});

for (const end of ["stop", "close", "recording-end", "service-retirement", "unmount"]) {
  test(`demonstration ${end} cancels its live narration and discards late transcripts`, async () => {
    const restore = macNavigator(), root = createRoot(container()), voice = voicePlatform(), owner = recorder({ getStatus: async () => recording });
    let mounted = true;
    try {
      await act(async () => render(root, owner.service, true, voice.platform)); await openNarration();
      await act(async () => narrationMic().click());
      await act(async () => voice.emit({ type: "transcript", sessionId: SESSION, text: "unfinished narration", final: false }));
      await act(async () => {
        if (end === "stop") testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="demonstration-stop"]')!.click();
        else if (end === "close") container().querySelector<HTMLButtonElement>('[data-testid="demonstration-indicator-button"]')!.click();
        else if (end === "recording-end") owner.publish({ state: "idle" });
        else if (end === "service-retirement") render(root, recorder({ getStatus: async () => recording }).service, true, voice.platform);
        else { root.unmount(); mounted = false; }
      });
      assert.deepEqual([...new Set(voice.cancelled)], [SESSION]);
      await act(async () => voice.emit({ type: "ended", sessionId: SESSION, text: "late retired narration", reason: "stopped" }));
      assert.doesNotMatch(testDom.window.document.body.textContent ?? "", /late retired narration/u);
      if (end === "close" || end === "service-retirement") { await openNarration(); assert.equal(narrationField().value, ""); }
    } finally { if (mounted) await act(async () => root.unmount()); restore(); }
  });
}

for (const end of ["stop", "unmount"]) {
  test(`pending narration startup after ${end} is cancelled through its original voice owner`, async () => {
    const restore = macNavigator(), root = createRoot(container()), voice = voicePlatform(true), owner = recorder({ getStatus: async () => recording });
    let mounted = true;
    try {
      await act(async () => render(root, owner.service, true, voice.platform)); await openNarration();
      await act(async () => narrationMic().click()); assert.deepEqual(voice.starts, [SESSION]);
      await act(async () => {
        if (end === "stop") testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="demonstration-stop"]')!.click();
        else { root.unmount(); mounted = false; }
      });
      await act(async () => voice.start.resolve({ ok: true, sessionId: SESSION, resolvedLanguage: "en-US" }));
      assert.deepEqual(voice.cancelled, [SESSION]);
    } finally { if (mounted) await act(async () => root.unmount()); restore(); }
  });
}

test("denied narration permission is visible and typed notes remain available", async () => {
  const restore = macNavigator(), root = createRoot(container()), voice = voicePlatform(), notes: string[] = [];
  const owner = recorder({ getStatus: async () => recording, note: async text => { notes.push(text); return true; } });
  voice.platform.getVoiceStatus = async () => ({ ...READY, microphone: "denied" });
  try {
    await act(async () => render(root, owner.service, true, voice.platform)); await openNarration();
    await act(async () => narrationMic().click());
    assert.ok(testDom.window.document.querySelector('[data-dictation-problem="permissionDenied"]'));
    assert.deepEqual(voice.starts, []); assert.equal(voice.permissionCount(), 0);
    const field = narrationField();
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, "typed narration");
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => field.closest("form")!.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(notes, ["typed narration"]);
  } finally { await act(async () => root.unmount()); restore(); }
});

test("retired narration readiness cannot request permission after the recording stops", async () => {
  const restore = macNavigator(), root = createRoot(container()), voice = voicePlatform(), readiness = deferred<VoiceStatus>();
  const owner = recorder({ getStatus: async () => recording });
  voice.platform.getVoiceStatus = async () => readiness.promise;
  try {
    await act(async () => render(root, owner.service, true, voice.platform)); await openNarration();
    await act(async () => narrationMic().click());
    await act(async () => testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="demonstration-stop"]')!.click());
    await act(async () => readiness.resolve({ ...READY, microphone: "notDetermined" }));
    assert.deepEqual(voice.starts, []); assert.equal(voice.permissionCount(), 0);
  } finally { await act(async () => root.unmount()); restore(); }
});
