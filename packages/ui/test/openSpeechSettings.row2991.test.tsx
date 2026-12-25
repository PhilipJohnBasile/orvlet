// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/openSpeechSettings.row2991.test.tsx
// Row 2991: Settings → Voice → Open speech models UI, license attribution, memory fit badges,
// dependency warnings, zero-shot Try voice preview, and Read aloud / voice mode renderer selection.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  OPEN_SPEECH_MODELS,
  estimateOpenSpeechFit,
  type AppSettings,
  type DiscoveredOpenSpeechCheckpoint,
  type IPlatformService,
  type LocalSpeechRequest,
  type VoiceStatus,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { VoiceSection } from "../src/settings/VoiceSection.js";
import { speechRenderer } from "../src/v4/engineSpeechSelection.js";
import { describeVoiceRoute } from "../src/lib/voiceConversationState.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function click(testId: string) {
  const control = testDom.window.document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  assert.ok(control, `missing ${testId}`);
  await act(async () => {
    control.click();
    await pause();
    await pause();
  });
}

async function chooseOption(container: HTMLElement, label: string, matches: (text: string) => boolean) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => {
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const options = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')];
  const option = options.find((item) => matches(item.textContent?.trim() ?? ""));
  assert.ok(option, `missing ${label} option among ${options.map((item) => item.textContent).join(", ")}`);
  await act(async () => {
    option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await pause();
  });
}

test("Settings → Voice: Open speech models discovery, honest licenses, missing DAC warning, Try voice and Read aloud source", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = {
    shortcutBindings: [],
    voiceLanguage: "en-US",
    voiceDictationEngine: "onDevice",
    readAloudVoiceSource: "system",
    localSpeechPython: "/opt/speech/bin/python",
  } as unknown as AppSettings;
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    },
  };
  const rendered: LocalSpeechRequest[] = [];
  const discoveredModels: DiscoveredOpenSpeechCheckpoint[] = OPEN_SPEECH_MODELS.map((spec) => ({
    routeId: spec.routeId,
    name: spec.name,
    repository: spec.repository,
    installed: spec.routeId === "voxcpm2" || spec.routeId === "zonos2" || spec.routeId === "fish-s2-pro",
    ...(spec.routeId === "voxcpm2" ? { modelDir: "/models/mlx-community--VoxCPM2-4bit" } : {}),
    ...(spec.routeId === "zonos2" ? { modelDir: "/models/mlx-community--Zyphra-ZONOS2" } : {}),
    ...(spec.routeId === "fish-s2-pro" ? { modelDir: "/models/mlx-community--fish-audio-s2-pro-8bit" } : {}),
    architecture: spec.architecture,
    sampleRate: spec.sampleRate,
    weightsBytes: spec.approxWeightsBytes,
    weightsMeasured: true,
    referenceRequired: spec.referenceRequired,
    supportsZeroShot: spec.supportsZeroShot,
    supportsDeterministic: spec.supportsDeterministic,
    determinismNote: spec.determinismNote,
    license: spec.license,
    memoryFit: estimateOpenSpeechFit(spec, spec.approxWeightsBytes, 64 * 1024 ** 3),
    dependencyReady: spec.routeId !== "zonos2",
    missingDependencies: spec.routeId === "zonos2" ? ["mlx-community/descript-audio-codec-44khz"] : [],
    summary: spec.summary,
  }));
  const status: VoiceStatus = {
    supported: true,
    microphone: "granted",
    speechRecognition: "granted",
    language: { requested: "en-US", resolved: "en-US", availability: "installed" },
    punctuationSupported: true,
    inputSource: "microphone",
  };
  const platform = {
    getVoiceStatus: async () => status,
    listVoiceLanguages: async () => [{ id: "en-US", installed: true }],
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    synthesizeEngineSpeech: async () => ({ ok: false as const, message: "Not used." }),
    getNeuralSpeechStatus: async () => ({ ok: false as const, message: "Not used." }),
    selectDirectory: async () => "/Volumes/Models",
    selectFile: async () => "/opt/speech/bin/python",
    discoverOpenSpeechModels: async () => ({ ok: true as const, models: discoveredModels, searchedDirs: ["/models"] }),
    synthesizeLocalSpeech: async (request: LocalSpeechRequest) => {
      rendered.push(request);
      return {
        ok: true as const,
        audio: new Uint8Array([82, 73, 70, 70]),
        route: "voxcpm2" as const,
        seconds: 2.8,
        sampleRate: 48_000,
        realTimeFactor: 0.42,
        deterministic: true,
      };
    },
    listKokoroVoices: async () => ({ ok: true as const, voices: ["af_heart"] }),
    listVoiceProfiles: async () => ({ ok: true as const, profiles: [] }),
    onVoiceDictationEvent: () => () => undefined,
  } as unknown as IPlatformService;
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
          <PlatformProvider platform={platform}>
            <OrvletIntlProvider>
              <VoiceSection />
            </OrvletIntlProvider>
          </PlatformProvider>
        </ServiceProvider>,
      );
      await pause();
      await pause();
      await pause();
    });

    const text = () => container.textContent ?? "";
    assert.match(text(), /Open speech models/u);
    assert.match(text(), /Fish Audio Research License/u);
    assert.match(text(), /bilibili Model Use License Agreement/u);
    assert.equal(container.querySelector('[data-testid="settings-open-speech-state-voxcpm2"]')?.textContent, "Discovered on disk");
    assert.equal(container.querySelector('[data-testid="settings-open-speech-state-indextts2"]')?.textContent, "Not configured");
    assert.match(container.querySelector('[data-testid="settings-open-speech-deps-zonos2"]')?.textContent ?? "", /descript-audio-codec-44khz/u);

    // Row 2415: pre-download license disclosure is rendered before weights download for TTS and ASR routes.
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-license-disclosure-fish-s2-pro"]')?.textContent ?? "",
      /Pre-download license disclosure.*restrictive/u,
    );
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-license-disclosure-granite-speech5"]')?.textContent ?? "",
      /Pre-download license disclosure.*ibm-granite\/granite-speech-5\.0-470m-turboctc.*Apache-2\.0.*0\.46 s/u,
    );
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-license-disclosure-phonon2"]')?.textContent ?? "",
      /Pre-download license disclosure.*mlx-community\/Phonon-2.*CC-BY-4\.0.*0\.49 s/u,
    );
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-license-disclosure-ming3-asr"]')?.textContent ?? "",
      /Pre-download license disclosure.*mlx-community\/Ming-3\.0-asr-tiny-4bit.*Apache-2\.0/u,
    );

    // Row 2670: Qwen3-TTS, VoxCPM2, Fish Audio S2 Pro, and OmniVoice expose cloning vs instruction-design badges.
    assert.equal(container.querySelector('[data-testid="settings-tts-cap-qwen3-cloning"]')?.textContent, "Voice cloning");
    assert.equal(container.querySelector('[data-testid="settings-tts-cap-qwen3-design"]')?.textContent, "Instruction voice design");
    assert.equal(container.querySelector('[data-testid="settings-open-speech-cap-voxcpm2-voice-cloning"]')?.textContent, "Voice cloning");
    assert.equal(container.querySelector('[data-testid="settings-open-speech-cap-fish-s2-pro-voice-cloning"]')?.textContent, "Voice cloning");
    assert.equal(container.querySelector('[data-testid="settings-open-speech-cap-omnivoice-cloning"]')?.textContent, "Voice cloning");
    assert.equal(container.querySelector('[data-testid="settings-open-speech-cap-omnivoice-design"]')?.textContent, "Instruction voice design");
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-license-disclosure-omnivoice"]')?.textContent ?? "",
      /k2-fsa\/OmniVoice.*Apache-2\.0/u,
    );

    // Choose speech models root folder.
    await click("settings-local-speech-models-dir");
    assert.equal(settings.localSpeechModelsDirectory, "/Volumes/Models");

    // Try VoxCPM2 button runs deterministic synthesis and displays sample rate + RTF.
    await click("settings-open-speech-try-voxcpm2");
    assert.deepEqual(rendered.at(-1), {
      route: "voxcpm2",
      text: "This is how Orvlet speaks locally on this Mac.",
      temperature: 0,
      seed: 0,
    });
    assert.match(
      container.querySelector('[data-testid="settings-open-speech-try-result-voxcpm2"]')?.textContent ?? "",
      /Rendered 2\.8 s with VoxCPM2 \(4-bit\) \(48000 Hz, RTF 0\.42\)/u,
    );

    // Select VoxCPM2 as Read aloud voice source.
    await chooseOption(container, "Voice type", (opt) => opt === "VoxCPM2 (local model)");
    assert.equal(settings.readAloudVoiceSource, "voxcpm2");
    await click("settings-voice-local-try");
    assert.deepEqual(rendered.at(-1), { route: "voxcpm2", text: "This is how Orvlet sounds when it reads aloud." });

    // Row 2415: Select Maya 2 Native in the desktop voice picker and test Try voice.
    await chooseOption(container, "Voice type", (opt) => opt === "Maya 2 Native (local model)");
    assert.equal(settings.readAloudVoiceSource, "maya2");
    await click("settings-voice-local-try");
    assert.deepEqual(rendered.at(-1), {
      route: "maya2",
      text: "This is how Orvlet sounds when it reads aloud.",
      voice: "Ahana",
      language: "hi",
    });

    // Row 2415: Select Granite-Speech 5.0 and Gradium Phonon 2 in Dictation → Transcription.
    await chooseOption(container, "Transcription", (opt) => opt.startsWith("Granite-Speech 5.0 470M TurboCTC"));
    assert.equal(settings.voiceDictationEngine, "granite-speech5");
    await chooseOption(container, "Transcription", (opt) => opt.startsWith("Gradium Phonon 2"));
    assert.equal(settings.voiceDictationEngine, "phonon2");

    // Shared speechRenderer & describeVoiceRoute cover maya2, voxcpm2, zonos2, fish-s2-pro.
    for (const source of ["maya2", "voxcpm2", "zonos2", "fish-s2-pro"] as const) {
      const r = speechRenderer(platform, { readAloudVoiceSource: source });
      assert.equal(r?.route, source);
    }
    const line = describeVoiceRoute(
      { phase: "listening", input: "microphone", hearing: { engine: "onDevice" } } as unknown as Parameters<typeof describeVoiceRoute>[0],
      { replyModel: "qwen3-8b", speech: "maya2" },
    );
    assert.match(line ?? "", /Maya 2 Native \(local model\)/u);
  } finally {
    await act(async () => root.unmount());
  }
});
