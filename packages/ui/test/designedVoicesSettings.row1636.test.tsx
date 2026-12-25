// Settings → Voice → Designed voices (row 1636, specs/local-speech-routes.md, "Desktop"): the
// VoiceDesign folder row, describe → design → play → name → keep, rename and delete with a
// confirmation, a designed voice as the Read aloud / voice mode voice (Try voice and the shared speech
// renderer), and a deleted chosen voice going back to the system voice.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designedVoicesSettings.row1636.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  AppSettings,
  DesignedVoiceSummary,
  IPlatformService,
  LocalSpeechRequest,
  VoiceDesignRequest,
  VoicePreviewSummary,
  VoiceStatus,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { VoiceSection } from "../src/settings/VoiceSection.js";
import { speechRenderer } from "../src/v4/engineSpeechSelection.js";
import { describeVoiceRoute } from "../src/lib/voiceConversationState.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const PREVIEW: VoicePreviewSummary = {
  id: "pv-12345678-1234-1234-1234-123456789abc",
  description: "A warm, low, slow voice",
  text: "Hello. This is how I sound when I read a reply to you on this Mac.",
  samples: [
    { index: 1, seconds: 4.1 },
    { index: 2, seconds: 3.9 },
  ],
};
const VOICE: DesignedVoiceSummary = {
  id: "dv-12345678-1234-1234-1234-123456789abc",
  name: "Warm narrator",
  description: "A warm, low, slow voice",
  createdAt: "2026-10-20T12:00:00.000Z",
  seconds: 3.9,
};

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

async function click(testId: string) {
  const control = testDom.window.document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  assert.ok(control, `missing ${testId}`);
  await act(async () => {
    control.click();
    await pause();
    await pause();
  });
}

async function type(testId: string, value: string) {
  const field = testDom.window.document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-testid="${testId}"]`);
  assert.ok(field, `missing ${testId}`);
  const proto = field instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("Settings → Voice → Designed voices: design, play, keep, rename, choose as the voice, delete", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = {
    shortcutBindings: [],
    voiceLanguage: "en-US",
    voiceDictationEngine: "onDevice",
    readAloudVoiceSource: "system",
    localSpeechPython: "/opt/speech/bin/python",
    localSpeechCloneModelPath: "/models/Qwen3-TTS-Base",
  } as unknown as AppSettings;
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      settings = { ...settings, ...patch };
    },
  };
  let previews: VoicePreviewSummary[] = [];
  let voices: DesignedVoiceSummary[] = [];
  const designs: VoiceDesignRequest[] = [];
  const played: unknown[] = [];
  const saves: unknown[] = [];
  const renames: unknown[] = [];
  const deleted: string[] = [];
  const rendered: LocalSpeechRequest[] = [];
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
    selectDirectory: async () => "/models/Qwen3-TTS-VoiceDesign",
    selectFile: async () => null,
    synthesizeLocalSpeech: async (request: LocalSpeechRequest) => {
      rendered.push(request);
      return { ok: true as const, audio: new Uint8Array([82, 73, 70, 70]), route: "qwen3-tts-clone" as const, seconds: 2.4, sampleRate: 24_000 };
    },
    listKokoroVoices: async () => ({ ok: true as const, voices: [] }),
    listVoiceProfiles: async () => ({ ok: true as const, profiles: [] }),
    createVoiceProfile: async () => ({ ok: false as const, message: "Not used." }),
    onVoiceDictationEvent: () => () => undefined,
    designVoice: async (request: VoiceDesignRequest) => {
      designs.push(request);
      previews = [PREVIEW];
      return { ok: true as const, preview: PREVIEW };
    },
    listVoicePreviews: async () => ({ ok: true as const, previews: [...previews] }),
    readVoicePreviewSample: async (request: unknown) => {
      played.push(request);
      return { ok: true as const, audio: new Uint8Array([82, 73, 70, 70]) };
    },
    discardVoicePreview: async () => ({ ok: true as const }),
    saveDesignedVoice: async (request: unknown) => {
      saves.push(request);
      previews = [];
      voices = [VOICE];
      return { ok: true as const, voice: VOICE };
    },
    listDesignedVoices: async () => ({ ok: true as const, voices: [...voices] }),
    renameDesignedVoice: async (request: { voiceId: string; name: string }) => {
      renames.push(request);
      voices = [{ ...VOICE, name: request.name }];
      return { ok: true as const, voice: voices[0]! };
    },
    deleteDesignedVoice: async (voiceId: string) => {
      deleted.push(voiceId);
      voices = [];
      return { ok: true as const };
    },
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
    const testId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

    // The VoiceDesign folder is chosen like the other local model folders (only its path is saved).
    await click("settings-local-speech-voice-design");
    assert.equal(settings.localSpeechVoiceDesignModelPath, "/models/Qwen3-TTS-VoiceDesign");

    // Describe → Design (disabled while empty) → two samples to play.
    assert.match(text(), /Designed voices/u);
    assert.match(text(), /no recording is used, and nothing is sent to a voice service/u);
    assert.equal((testId("settings-designed-voice-design") as HTMLButtonElement).disabled, true);
    await type("settings-designed-voice-description", "A warm, low, slow voice");
    await chooseOption(container, "Samples", (option) => option === "2");
    await click("settings-designed-voice-design");
    assert.deepEqual(designs, [{ description: "A warm, low, slow voice", samples: 2 }]);
    assert.match(testId("settings-designed-voice-status")?.textContent ?? "", /Made 2 samples/u);
    assert.ok(testId("settings-designed-voice-sample-1") && testId("settings-designed-voice-sample-2"));
    await click("settings-designed-voice-play-2");
    assert.deepEqual(played, [{ previewId: PREVIEW.id, sample: 2 }]);

    // Keep needs a name; then the voice is listed and the preview is gone.
    assert.equal((testId("settings-designed-voice-keep-2") as HTMLButtonElement).disabled, true);
    await type("settings-designed-voice-name", "Warm narrator");
    await click("settings-designed-voice-keep-2");
    assert.deepEqual(saves, [{ previewId: PREVIEW.id, sample: 2, name: "Warm narrator" }]);
    assert.equal(testId("settings-designed-voice-preview"), null);
    assert.equal(testId("settings-designed-voice-row")?.textContent, "Warm narrator");
    assert.match(text(), /3\.9 s · “A warm, low, slow voice”/u);

    // Rename in place.
    await click(`settings-designed-voice-rename-${VOICE.id}`);
    await type("settings-designed-voice-rename-input", "Night reader");
    await click("settings-designed-voice-rename-save");
    assert.deepEqual(renames, [{ voiceId: VOICE.id, name: "Night reader" }]);
    assert.equal(testId("settings-designed-voice-row")?.textContent, "Night reader");

    // The designed voice as the Read aloud / voice mode voice; Try voice renders with it.
    await chooseOption(container, "Voice type", (option) => option === "Designed voice (local model)");
    assert.equal(settings.readAloudVoiceSource, "designedVoice");
    await chooseOption(container, "Designed voice", (option) => option === "Night reader");
    assert.equal(settings.readAloudDesignedVoiceId, VOICE.id);
    await click("settings-voice-local-try");
    assert.deepEqual(rendered.at(-1), { route: "designedVoice", text: "This is how Orvlet sounds when it reads aloud.", voiceId: VOICE.id });
    assert.match(testId("settings-voice-local-try-result")?.textContent ?? "", /Rendered 2\.4 s with the designed voice/u);

    // Delete asks first; deleting the chosen voice goes back to the system voice.
    await click(`settings-designed-voice-delete-${VOICE.id}`);
    assert.deepEqual(deleted, []);
    await click("settings-designed-voice-delete-confirm");
    assert.deepEqual(deleted, [VOICE.id]);
    assert.equal(testId("settings-designed-voice-row"), null);
    assert.equal(settings.readAloudVoiceSource, "system");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the shared speech renderer speaks with a designed voice in Read aloud and voice mode", async () => {
  const requests: LocalSpeechRequest[] = [];
  const platform = {
    synthesizeLocalSpeech: async (request: LocalSpeechRequest) => {
      requests.push(request);
      return { ok: true as const, audio: new Uint8Array([7]), route: "qwen3-tts-clone" as const, seconds: 1, sampleRate: 24_000 };
    },
    synthesizeEngineSpeech: async () => ({ ok: true as const, audio: new Uint8Array([2]) }),
  } as unknown as IPlatformService;
  assert.equal(speechRenderer(platform, { readAloudVoiceSource: "designedVoice" }), null, "no designed voice chosen: the system voice");
  const renderer = speechRenderer(platform, { readAloudVoiceSource: "designedVoice", readAloudDesignedVoiceId: VOICE.id, readAloudEngineVoice: "ignored" });
  assert.equal(renderer?.route, "designedVoice");
  assert.deepEqual(await renderer!.render("Your build passed.", 1.5), { ok: true, audio: new Uint8Array([7]) });
  assert.deepEqual(requests, [{ route: "designedVoice", text: "Your build passed.", voiceId: VOICE.id }]);
  const line = describeVoiceRoute(
    { phase: "listening", input: "testAudio", hearing: { engine: "testScript" } } as unknown as Parameters<typeof describeVoiceRoute>[0],
    { replyModel: null, speech: "designedVoice" },
  );
  assert.equal(line, "Test audio file · hearing with scripted test transcripts · replies spoken with a designed voice (local model)");
});
