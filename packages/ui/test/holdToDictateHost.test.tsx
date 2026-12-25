// Mounted hold-to-dictate (specs/voice-hold-to-dictate-row2674.md): the real host and the real
// useDictation hook with a fake voice platform. No microphone, no recognizer, no audio.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceEvent, VoiceStatus } from "@orvlet/shared";
import { HoldToDictateHost } from "../src/voice/HoldToDictateHost.js";
import { testDom } from "./domGlobals.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const READY: VoiceStatus = {
  supported: true,
  engine: "speechAnalyzer",
  microphone: "granted",
  speechRecognition: "notRequired",
  language: { requested: "system", resolved: "en-US", availability: "installed" },
  punctuationSupported: true,
  inputSource: "microphone",
};

function fakePlatform() {
  const listeners = new Set<(event: VoiceEvent) => void>();
  const log: string[] = [];
  const platform = {
    getVoiceStatus: async () => READY,
    requestVoicePermission: async () => READY,
    startVoiceDictation: async () => {
      log.push("start");
      return { ok: true as const, sessionId: SESSION, resolvedLanguage: "en-US" };
    },
    stopVoiceDictation: async () => {
      log.push("stop");
      return { ok: true as const };
    },
    cancelVoiceDictation: async () => {
      log.push("cancel");
      return { ok: true as const };
    },
    onVoiceDictationEvent: (cb: (event: VoiceEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    openVoicePrivacySettings: () => undefined,
  } as unknown as IPlatformService;
  return { platform, log, emit: (event: VoiceEvent) => listeners.forEach((l) => l(event)) };
}

const tick = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const pointer = (type: string, target: Element, init: Record<string, unknown> = {}) =>
  target.dispatchEvent(new testDom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }));

async function mount(extra?: (container: HTMLElement) => void) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const voice = fakePlatform();
  await act(async () => {
    root.render(createElement("div", null,
      createElement("textarea", { id: "field", defaultValue: "hello world" }),
      createElement("input", { id: "secret", type: "password" }),
      createElement("textarea", { id: "locked", disabled: true }),
      createElement(HoldToDictateHost, { platform: voice.platform, holdMs: 40 }),
    ));
  });
  extra?.(container);
  return { container, root, voice, field: container.querySelector<HTMLTextAreaElement>("#field")! };
}

test("holding in a text field dictates; release inserts the transcript at the caret and keeps no audio", async () => {
  const { container, root, voice, field } = await mount();
  field.focus();
  field.setSelectionRange(5, 5);
  await act(async () => void pointer("pointerdown", field, { clientX: 5, clientY: 5 }));
  await tick(80);
  assert.deepEqual(voice.log, ["start"]);
  const indicator = () => container.querySelector('[data-testid="hold-dictate-indicator"]');
  assert.equal(indicator()?.getAttribute("data-dictation-phase"), "listening");
  await act(async () => voice.emit({ sessionId: SESSION, type: "transcript", text: "brave new", final: false }));
  assert.equal(field.value, "hello world", "nothing is written until release");
  await act(async () => void pointer("pointerup", field, { clientX: 5, clientY: 5 }));
  assert.deepEqual(voice.log, ["start", "stop"]);
  await act(async () => voice.emit({ sessionId: SESSION, type: "ended", reason: "stopped", text: "brave new world" } as VoiceEvent));
  assert.equal(field.value, "hello brave new world world");
  assert.equal(indicator(), null, "the indicator goes away");
  // Only transcript text ever reaches the page: nothing was written to storage.
  assert.equal(testDom.window.localStorage.length, 0);
  assert.equal(testDom.window.sessionStorage.length, 0);
  await act(async () => root.unmount());
});

test("a quick click, a drag, a password field and a disabled field never start dictation", async () => {
  const { root, voice, field, container } = await mount();
  await act(async () => void pointer("pointerdown", field, { clientX: 5, clientY: 5 }));
  await tick(10);
  await act(async () => void pointer("pointerup", field, { clientX: 5, clientY: 5 }));
  await tick(80);
  await act(async () => void pointer("pointerdown", field, { clientX: 5, clientY: 5 }));
  await act(async () => void pointer("pointermove", field, { clientX: 60, clientY: 5 }));
  await tick(80);
  await act(async () => void pointer("pointerup", field, { clientX: 60, clientY: 5 }));
  for (const id of ["#secret", "#locked"]) {
    const el = container.querySelector(id)!;
    await act(async () => void pointer("pointerdown", el));
    await tick(80);
    await act(async () => void pointer("pointerup", el));
  }
  assert.deepEqual(voice.log, []);
  assert.equal(field.value, "hello world");
  await act(async () => root.unmount());
});

test("a right-button press and Escape during the hold do not insert", async () => {
  const { root, voice, field } = await mount();
  await act(async () => void pointer("pointerdown", field, { button: 2 }));
  await tick(80);
  assert.deepEqual(voice.log, []);
  await act(async () => void pointer("pointerdown", field));
  await tick(80);
  assert.deepEqual(voice.log, ["start"]);
  await act(async () => void testDom.window.document.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await tick(5);
  assert.deepEqual(voice.log, ["start", "cancel"]);
  assert.equal(field.value, "hello world");
  await act(async () => root.unmount());
});

test("without a voice platform the host is inert", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(createElement(HoldToDictateHost, { platform: null })));
  assert.equal(container.innerHTML, "");
  await act(async () => root.unmount());
});
