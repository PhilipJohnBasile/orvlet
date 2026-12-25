// Settings → Voice → Read aloud with the neural voice (specs/neural-voice-synthesis.md): choosing the
// voice type, the model's state from IPlatformService, the user's Download action, progress,
// cancellation, removal, and the voice and style choices saved through the real settings path.
// Nothing asks the engine for the model's state until the neural voice is chosen.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/neuralSpeechSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppSettings, IPlatformService, NeuralSpeechResult, NeuralSpeechStatus, VoiceStatus } from "@orvlet/shared";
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

const voices = [
  { id: "ryan" as const, name: "Ryan", language: "English", description: "" },
  { id: "serena" as const, name: "Serena", language: "Chinese", description: "" },
];

function status(state: NeuralSpeechStatus["state"], extra: Partial<NeuralSpeechStatus> = {}): NeuralSpeechResult {
  return {
    ok: true,
    status: {
      model: "qwen3-tts-1.7b",
      name: "Qwen3-TTS 1.7B",
      expectedBytes: 2_200_000_000,
      state,
      voices,
      // The pinned conversion repository states no licence; the upstream Qwen weights are Apache-2.0.
      licenseDetails: {
        id: null,
        name: null,
        link: null,
        category: "unknown",
        requiresAcceptance: true,
        summary: "The model card states no license, so you may not have the right to use this model.",
      },
      upstreamRepository: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
      upstreamLicense: "apache-2.0",
      ...extra,
    },
  };
}

test("Settings → Voice offers the neural voice with a user-started download", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = { shortcutBindings: [], voiceLanguage: "en-US", voiceDictationEngine: "onDevice" } as unknown as AppSettings;
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    },
  };
  const voiceStatus: VoiceStatus = {
    supported: true,
    microphone: "granted",
    speechRecognition: "granted",
    language: { requested: "en-US", resolved: "en-US", availability: "installed" },
    punctuationSupported: true,
    inputSource: "microphone",
  };
  const calls: string[] = [];
  const installAcceptances: (string | undefined)[] = [];
  let current = status("not_installed");
  const platformPort = {
    getVoiceStatus: async () => voiceStatus,
    listVoiceLanguages: async () => [{ id: "en-US", installed: true }],
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    synthesizeEngineSpeech: async () => ({ ok: false as const, message: "Not used in this test." }),
    getNeuralSpeechStatus: async () => {
      calls.push("status");
      return current;
    },
    installNeuralSpeech: async (acceptLicense?: string) => {
      calls.push("install");
      installAcceptances.push(acceptLicense);
      current = status("downloading", { receivedBytes: 1_100_000_000, totalBytes: 2_200_000_000, filesDone: 3, filesTotal: 15 });
      return current;
    },
    cancelNeuralSpeechInstall: async () => {
      calls.push("cancel");
      current = status("not_installed");
      return current;
    },
    removeNeuralSpeech: async () => {
      calls.push("remove");
      current = status("not_installed");
      return current;
    },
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
    // The system path is the default and nothing asks the engine about the neural model.
    assert.ok(container.querySelector('[data-testid="settings-voice-read-aloud-source"]'));
    assert.ok(container.querySelector('[data-testid="settings-voice-read-aloud-show-voices"]'));
    assert.equal(container.querySelector('[data-testid="settings-voice-neural-model"]'), null);
    assert.deepEqual(calls, []);

    await chooseOption(container, "Voice type", (text) => text.startsWith("Neural voice"));
    assert.equal(settings.readAloudVoiceSource, "neural");
    assert.equal(container.querySelector('[data-testid="settings-voice-read-aloud-show-voices"]'), null);
    const model = container.querySelector<HTMLElement>('[data-testid="settings-voice-neural-model"]');
    assert.equal(model?.dataset.state, "not_installed");
    assert.match(container.textContent ?? "", /Download about 2\.2 GB from Hugging Face/u);
    // The licence state is shown honestly before Download: none stated for the conversion, the
    // upstream Qwen weights Apache-2.0, and pressing Download is the acceptance.
    assert.match(container.textContent ?? "", /Licence: The model card states no license/u);
    assert.match(container.textContent ?? "", /upstream Qwen\/Qwen3-TTS-12Hz-1\.7B-CustomVoice weights it converts are stated as apache-2\.0/u);
    assert.match(container.textContent ?? "", /Pressing Download accepts the licence as stated/u);
    assert.match(container.textContent ?? "", /Nothing is downloaded until you press Download/u);
    assert.deepEqual(calls, ["status"], "choosing the voice reads the state but downloads nothing");
    assert.deepEqual(installAcceptances, [], "no acceptance is sent before the Download action");
    assert.ok(container.querySelector('[data-testid="settings-voice-read-aloud-pitch"]'), "pitch applies to the neural voice too");

    await click(container, "settings-voice-neural-download");
    assert.ok(calls.includes("install"));
    assert.deepEqual(installAcceptances, ["none"], "Download carries the unstated licence's acceptance key");
    assert.match(container.textContent ?? "", /Downloading Qwen3-TTS 1\.7B: 1\.1 GB of 2\.2 GB \(50%\), file 3 of 15\./u);
    await click(container, "settings-voice-neural-cancel");
    assert.ok(calls.includes("cancel"));
    assert.equal(container.querySelector<HTMLElement>('[data-testid="settings-voice-neural-model"]')?.dataset.state, "not_installed");

    current = status("installed", { installedBytes: 2_150_000_000 });
    await chooseOption(container, "Neural voice", (text) => text === "Serena (Chinese)");
    assert.equal(settings.readAloudNeuralVoice, "serena");
    await chooseOption(container, "Speaking style", (text) => text === "Calm");
    assert.equal(settings.readAloudNeuralEmotion, "calm");

    // Back to system voices: the neural choices stay saved for later.
    await chooseOption(container, "Voice type", (text) => text === "System voices");
    assert.equal(settings.readAloudVoiceSource, "system");
    assert.equal(settings.readAloudNeuralVoice, "serena");
    assert.equal(container.querySelector('[data-testid="settings-voice-neural-model"]'), null);
    assert.equal(calls.filter((call) => call === "install").length, 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the installed model can be removed and failures are shown", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = { shortcutBindings: [], readAloudVoiceSource: "neural" } as unknown as AppSettings;
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    },
  };
  let current = status("installed", { installedBytes: 2_150_000_000 });
  const platformPort = {
    getVoiceStatus: async () => ({ supported: false, microphone: "unknown", speechRecognition: "unknown" }) as unknown as VoiceStatus,
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    synthesizeEngineSpeech: async () => ({ ok: false as const, message: "unused" }),
    getNeuralSpeechStatus: async () => current,
    installNeuralSpeech: async () => ({ ok: false as const, message: "Hugging Face answered 503." }),
    cancelNeuralSpeechInstall: async () => current,
    removeNeuralSpeech: async () => {
      current = status("failed", { error: "Hugging Face answered 503." });
      return status("not_installed");
    },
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
    assert.match(container.textContent ?? "", /Qwen3-TTS 1\.7B is installed \(2\.1 GB\)/u);
    await click(container, "settings-voice-neural-remove");
    assert.equal(container.querySelector<HTMLElement>('[data-testid="settings-voice-neural-model"]')?.dataset.state, "not_installed");
    await click(container, "settings-voice-neural-download");
    // The refused download leaves the state as it was and is reported to the user.
    assert.equal(container.querySelector<HTMLElement>('[data-testid="settings-voice-neural-model"]')?.dataset.state, "not_installed");
    assert.match(container.textContent ?? "", /Hugging Face answered 503\./u);
  } finally {
    await act(async () => root.unmount());
  }
});
