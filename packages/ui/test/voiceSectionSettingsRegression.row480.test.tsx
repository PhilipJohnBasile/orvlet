// Covers the moved Settings → Voice dictation controls through VoiceSection and its real save path.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceSectionSettingsRegression.row480.test.tsx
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

const initialSettings = {
  shortcutBindings: [],
  voiceLanguage: "en-US",
  voiceInsertPunctuation: true,
  voiceDictationEngine: "onDevice",
  voiceRemoveFillerWords: true,
  selectedMicrophone: "",
  voiceCustomVocabulary: ["Orvlet"],
  globalDictationShortcutEnabled: true,
  globalDictationShortcut: "CmdOrCtrl+Alt+'",
  quickEntryEnabled: true,
  quickEntryShortcut: "CmdOrCtrl+Alt+Q",
  appshotEnabled: false,
  voiceModeGlobalShortcutEnabled: false,
} as AppSettings;

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function chooseOption(
  container: HTMLElement,
  label: string,
  matches: (text: string) => boolean,
) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => {
    trigger.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => matches(item.textContent?.trim() ?? ""),
  );
  assert.ok(option, `missing ${label} option`);
  await act(async () => {
    option.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await pause();
  });
}

async function toggle(container: HTMLElement, testId: string) {
  const control = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(control, `missing ${testId}`);
  await act(async () => {
    control.click();
    await pause();
  });
}

test("VoiceSection renders and saves the extracted controls beside the global dictation shortcut", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = { ...initialSettings };
  const saved: Array<Partial<AppSettings>> = [];
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      saved.push(patch);
      settings = { ...settings, ...patch };
    },
  };
  const installedLanguages = new Set<string>();
  const installedRequests: string[] = [];
  const shortcutRecording: boolean[] = [];
  const statusFor = (language: string): VoiceStatus => ({
    supported: true,
    microphone: "granted",
    speechRecognition: "granted",
    language: {
      requested: language,
      resolved: language,
      availability:
        installedLanguages.has(language) || language === "fr-FR" ? "installed" : "downloadable",
    },
    punctuationSupported: true,
    inputSource: "microphone",
  });
  const platformPort = {
    getVoiceStatus: async (language = "en-US") => statusFor(language),
    listVoiceLanguages: async () => [
      { id: "en-US", installed: false },
      { id: "fr-FR", installed: true },
    ],
    installVoiceLanguage: async (language: string) => {
      installedRequests.push(language);
      installedLanguages.add(language);
      return { ok: true as const };
    },
    listVoiceInputDevices: async () => ({
      ok: true as const,
      devices: [{ id: "usb-mic", name: "Studio microphone", isDefault: true }],
    }),
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    synthesizeEngineSpeech: async () => ({ ok: false as const, message: "Not used in this test." }),
    getGlobalDictationShortcutStatus: async () => ({
      supported: true,
      enabled: true,
      shortcut: settings.globalDictationShortcut ?? "CmdOrCtrl+Alt+'",
      registered: true,
      error: null,
    }),
    setShortcutRecordingActive: (active: boolean) => shortcutRecording.push(active),
  };
  const services = {
    settingService,
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  } as unknown as IServiceAccessor;
  const platform = platformPort as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <PlatformProvider platform={platform}>
            <OrvletIntlProvider>
              <VoiceSection />
            </OrvletIntlProvider>
          </PlatformProvider>
        </ServiceProvider>,
      );
      await pause();
      await pause();
    });

    assert.ok(container.querySelector('[data-testid="settings-voice-language"]'));
    assert.match(container.textContent ?? "", /Available to download/u);
    assert.ok(container.querySelector('[data-testid="settings-voice-install"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-punctuation"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-filler-words"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-dictation-engine"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-microphone-choice"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-custom-vocabulary"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-global-dictation"]'));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="settings-voice-install"]')!.click();
      await pause();
      await pause();
    });
    assert.deepEqual(installedRequests, ["en-US"]);
    assert.match(container.textContent ?? "", /Installed on this Mac/u);

    await chooseOption(container, "Dictation language", (text) => text.includes("fr-FR"));
    assert.equal(settings.voiceLanguage, "fr-FR");
    await toggle(container, "settings-voice-punctuation");
    assert.equal(settings.voiceInsertPunctuation, false);
    await toggle(container, "settings-voice-filler-words");
    assert.equal(settings.voiceRemoveFillerWords, false);

    await chooseOption(container, "Transcription", (text) =>
      text.includes("Orvlet Engine, after you stop"),
    );
    assert.equal(settings.voiceDictationEngine, "orvletEngine");
    await chooseOption(container, "Microphone input device", (text) =>
      text.includes("Studio microphone"),
    );
    assert.equal(settings.selectedMicrophone, "usb-mic");

    const vocabulary = container.querySelector<HTMLInputElement>(
      '[aria-label="Add custom word to dictionary"]',
    );
    assert.ok(vocabulary);
    const setValue = Object.getOwnPropertyDescriptor(
      testDom.window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      setValue.call(vocabulary, "MLX");
      vocabulary.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Add term"]')!.click();
      await pause();
    });
    assert.deepEqual(settings.voiceCustomVocabulary, ["Orvlet", "MLX"]);

    const recorder = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-voice-global-dictation-shortcut"]',
    );
    assert.ok(recorder, "global dictation remains rendered beside the extracted controls");
    await act(async () => recorder.click());
    await act(async () => {
      testDom.window.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "q",
          code: "KeyQ",
          metaKey: true,
          altKey: true,
        }),
      );
      await pause();
    });
    assert.match(container.textContent ?? "", /Quick Entry already uses this shortcut/u);
    assert.equal(
      saved.some((patch) => patch.globalDictationShortcut === "CmdOrCtrl+Alt+Q"),
      false,
    );
    await act(async () => {
      testDom.window.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
          code: "Escape",
        }),
      );
    });

    await act(async () => recorder.click());
    await act(async () => {
      testDom.window.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "F23",
          code: "F23",
          metaKey: true,
          altKey: true,
        }),
      );
      await pause();
    });
    assert.equal(settings.globalDictationShortcut, "CmdOrCtrl+Alt+F23");
    assert.ok(shortcutRecording.includes(true));
    assert.ok(shortcutRecording.includes(false));
    assert.ok(saved.some((patch) => patch.voiceLanguage === "fr-FR"));
    assert.ok(saved.some((patch) => patch.voiceDictationEngine === "orvletEngine"));
    assert.ok(saved.some((patch) => patch.selectedMicrophone === "usb-mic"));
    assert.ok(saved.some((patch) => patch.voiceInsertPunctuation === false));
    assert.ok(saved.some((patch) => patch.voiceRemoveFillerWords === false));
    assert.ok(saved.some((patch) => patch.voiceCustomVocabulary?.includes("MLX")));
    assert.ok(saved.some((patch) => patch.globalDictationShortcut === "CmdOrCtrl+Alt+F23"));
  } finally {
    await act(async () => root.unmount());
  }
});
