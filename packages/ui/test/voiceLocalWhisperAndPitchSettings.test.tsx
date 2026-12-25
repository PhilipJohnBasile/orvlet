// Settings → Voice for local Whisper with Silero VAD (specs/voice-silero-whisper-v153-row1124.md) and
// the Orvlet Engine voice pitch (specs/neural-voice-synthesis.md): the rows render through
// VoiceSection, folder choices go through IPlatformService.selectDirectory, and every change saves
// through the real settings path.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceLocalWhisperAndPitchSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppSettings, IPlatformService, VoiceStatus } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { VoiceSection } from "../src/settings/VoiceSection.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function chooseOption(container: HTMLElement, label: string, matches: (text: string) => boolean) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => {
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    matches(item.textContent?.trim() ?? ""),
  );
  assert.ok(option, `missing ${label} option`);
  await act(async () => {
    option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await pause();
  });
}

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

test("Settings → Voice offers local Whisper with model folders, and a pitch for engine voices", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = {
    shortcutBindings: [],
    voiceLanguage: "en-US",
    voiceDictationEngine: "onDevice",
    readAloudEngineVoice: "com.apple.voice.compact.en-US.Samantha",
  } as unknown as AppSettings;
  const saved: Array<Partial<AppSettings>> = [];
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      saved.push(patch);
      settings = { ...settings, ...patch };
    },
  };
  const status: VoiceStatus = {
    supported: true,
    microphone: "granted",
    speechRecognition: "granted",
    language: { requested: "en-US", resolved: "en-US", availability: "installed" },
    punctuationSupported: true,
    inputSource: "microphone",
  };
  const folders = ["/models/faster-whisper-base", "/models/silero-vad-unified-256ms-v6.0.0.mlmodelc"];
  const platformPort = {
    getVoiceStatus: async () => status,
    listVoiceLanguages: async () => [{ id: "en-US", installed: true }],
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    synthesizeEngineSpeech: async () => ({ ok: false as const, message: "Not used in this test." }),
    selectDirectory: async () => folders.shift() ?? null,
  };
  const services = {
    settingService,
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <PlatformProvider platform={platformPort as unknown as IPlatformService}>
            <OrvletIntlProvider>
              <VoiceSection />
            </OrvletIntlProvider>
          </PlatformProvider>
        </ServiceProvider>,
      );
      await pause();
      await pause();
    });
    // Model folder rows appear only for the local Whisper engine.
    assert.equal(container.querySelector('[data-testid="settings-voice-whisper-model"]'), null);
    await chooseOption(container, "Transcription", (text) => text.includes("Local Whisper with Silero VAD"));
    assert.equal(settings.voiceDictationEngine, "localWhisper");
    assert.match(container.textContent ?? "", /Silero voice activity detection ends each turn/u);
    assert.equal(container.querySelector('[data-testid="settings-voice-whisper-model-path"]')?.textContent, "Not chosen");
    await click(container, "settings-voice-whisper-model");
    await click(container, "settings-voice-vad-model");
    assert.equal(settings.voiceWhisperModelPath, "/models/faster-whisper-base");
    assert.equal(settings.voiceSileroVadModelPath, "/models/silero-vad-unified-256ms-v6.0.0.mlmodelc");
    assert.equal(
      container.querySelector('[data-testid="settings-voice-whisper-model-path"]')?.textContent,
      "/models/faster-whisper-base",
    );
    // A cancelled folder picker saves nothing.
    const before = saved.length;
    await click(container, "settings-voice-whisper-model");
    assert.equal(saved.length, before);

    // Pitch of the engine voice (shown because an engine voice is chosen).
    assert.ok(container.querySelector('[data-testid="settings-voice-read-aloud-pitch"]'));
    // The labels name the requested setting and the row says Apple voices lower only slightly.
    assert.match(container.textContent ?? "", /lower it only slightly/u);
    assert.doesNotMatch(container.textContent ?? "", /semitones lower/u);
    await chooseOption(container, "Voice pitch", (text) => text === "Pitch setting −3");
    assert.equal(settings.readAloudEnginePitch, -3);
    await chooseOption(container, "Voice pitch", (text) => text === "Voice default");
    assert.equal(settings.readAloudEnginePitch, 0);
  } finally {
    await act(async () => root.unmount());
  }
});
