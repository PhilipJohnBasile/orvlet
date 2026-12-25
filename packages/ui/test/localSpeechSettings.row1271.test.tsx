// Settings → Voice for the local speech routes (specs/local-speech-routes.md, "Desktop"): the local
// model folders, the consented voice profile form (consent shown verbatim, import, create, list,
// delete), Kokoro and voice profiles as the Read aloud / voice mode voice with Kokoro's espeak-ng
// state, SenseVoice as a dictation engine, and the shared speech renderer and route line.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/localSpeechSettings.row1271.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  VOICE_PROFILE_CONSENT_STATEMENT,
  type AppSettings,
  type IPlatformService,
  type LocalSpeechRequest,
  type VoiceProfileCreateRequest,
  type VoiceProfileSummary,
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
const CLIP = "44444444-4444-4444-8444-444444444444";
const PROFILE: VoiceProfileSummary = {
  id: "vp-12345678-1234-1234-1234-123456789abc",
  name: "Test speaker",
  createdAt: "2026-10-20T12:00:00.000Z",
  seconds: 4.2,
  transcript: "The weather today is sunny and warm.",
  consent: { source: "file", givenAt: "2026-10-20T12:00:00.000Z", originalName: "clip.wav" },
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

test("Settings → Voice: local models, a consented profile, the Kokoro and profile voices, SenseVoice dictation", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = {
    shortcutBindings: [],
    voiceLanguage: "en-US",
    voiceDictationEngine: "onDevice",
    readAloudVoiceSource: "kokoro",
    localSpeechPython: "/opt/speech/bin/python",
    localSpeechKokoroModelPath: "/models/Kokoro-82M-bf16",
  } as unknown as AppSettings;
  const saved: Array<Partial<AppSettings>> = [];
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      saved.push(patch);
      settings = { ...settings, ...patch };
    },
  };
  let profiles: VoiceProfileSummary[] = [];
  const created: VoiceProfileCreateRequest[] = [];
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
    selectDirectory: async () => "/models/SenseVoiceSmall",
    selectFile: async () => "/opt/other/bin/python",
    synthesizeLocalSpeech: async (request: LocalSpeechRequest) => {
      rendered.push(request);
      return { ok: true as const, audio: new Uint8Array([82, 73, 70, 70]), route: "kokoro" as const, seconds: 3.3, sampleRate: 24_000, espeakFallback: false };
    },
    listKokoroVoices: async () => ({ ok: true as const, voices: ["af_heart", "am_adam"] }),
    listVoiceProfiles: async () => ({ ok: true as const, profiles: [...profiles] }),
    chooseVoiceProfileClip: async () => ({ clipId: CLIP, name: "clip.wav", source: "file" as const }),
    createVoiceProfile: async (request: VoiceProfileCreateRequest) => {
      created.push(request);
      profiles = [PROFILE];
      return { ok: true as const, profile: PROFILE };
    },
    deleteVoiceProfile: async (profileId: string) => {
      deleted.push(profileId);
      profiles = [];
      return { ok: true as const };
    },
    startVoiceProfileRecording: async () => ({ ok: false as const, code: "not_used", message: "Not used." }),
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
    // Local speech models: the saved paths, and choosing a folder only saves it.
    assert.match(text(), /Local speech models/u);
    assert.equal(container.querySelector('[data-testid="settings-local-speech-python-path"]')?.textContent, "/opt/speech/bin/python");
    await click("settings-local-speech-sensevoice");
    assert.equal(settings.localSpeechSenseVoiceModelPath, "/models/SenseVoiceSmall");

    // Kokoro as the voice: the folder's voices, Try voice and the espeak-ng state.
    await chooseOption(container, "Kokoro voice", (option) => option === "am_adam");
    assert.equal(settings.readAloudKokoroVoice, "am_adam");
    await click("settings-voice-local-try");
    assert.deepEqual(rendered.at(-1), { route: "kokoro", text: "This is how Orvlet sounds when it reads aloud.", voice: "am_adam" });
    assert.match(container.querySelector('[data-testid="settings-voice-local-try-result"]')?.textContent ?? "", /Rendered 3\.3 s with Kokoro/u);
    assert.match(container.querySelector('[data-testid="settings-voice-local-espeak-note"]')?.textContent ?? "", /espeak-ng is not usable in this Python, so Kokoro skips words/u);

    // Voice profiles: consent verbatim; Create needs consent, name, words and a clip.
    assert.equal(container.querySelector('[data-testid="settings-voice-profile-consent-statement"]')?.textContent, `“${VOICE_PROFILE_CONSENT_STATEMENT}”`);
    const createButton = () => container.querySelector<HTMLButtonElement>('[data-testid="settings-voice-profile-create"]')!;
    assert.equal(createButton().disabled, true);
    await type("settings-voice-profile-name", "Test speaker");
    await type("settings-voice-profile-transcript", "The weather today is sunny and warm.");
    await click("settings-voice-profile-import");
    assert.match(text(), /Chosen: clip\.wav/u);
    assert.equal(createButton().disabled, true, "no profile without consent");
    await click("settings-voice-profile-consent-check");
    assert.equal(createButton().disabled, false);
    await click("settings-voice-profile-create");
    assert.deepEqual(created, [{ name: "Test speaker", transcript: "The weather today is sunny and warm.", consent: VOICE_PROFILE_CONSENT_STATEMENT, clipId: CLIP }]);
    assert.ok(container.querySelector('[data-testid="settings-voice-profile-row"]'), "the new profile is listed");
    assert.match(text(), /4\.2 s file · consent given/u);

    // The profile as the Read aloud / voice mode voice.
    await chooseOption(container, "Voice type", (option) => option === "Voice profile (local model)");
    assert.equal(settings.readAloudVoiceSource, "voiceProfile");
    await chooseOption(container, "Voice profile", (option) => option === "Test speaker");
    assert.equal(settings.readAloudVoiceProfileId, PROFILE.id);
    await click("settings-voice-local-try");
    assert.deepEqual(rendered.at(-1), { route: "voiceProfile", text: "This is how Orvlet sounds when it reads aloud.", profileId: PROFILE.id });

    // Delete asks first, then removes it; the deleted voice goes back to the system voice.
    await click(`settings-voice-profile-delete-${PROFILE.id}`);
    assert.deepEqual(deleted, []);
    await click("settings-voice-profile-delete-confirm");
    assert.deepEqual(deleted, [PROFILE.id]);
    assert.equal(container.querySelector('[data-testid="settings-voice-profile-row"]'), null);
    assert.equal(settings.readAloudVoiceSource, "system");

    // SenseVoice as the dictation engine.
    await chooseOption(container, "Transcription", (option) => option.includes("SenseVoice (local model)"));
    assert.equal(settings.voiceDictationEngine, "senseVoice");
    assert.match(text(), /SenseVoice, from the local speech models below, transcribes after you stop/u);
    assert.deepEqual(saved.map((patch) => Object.keys(patch).join(",")), [
      "localSpeechSenseVoiceModelPath",
      "readAloudKokoroVoice",
      "readAloudVoiceSource",
      "readAloudVoiceProfileId",
      "readAloudVoiceSource",
      "voiceDictationEngine",
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the speech renderer picks Kokoro, a profile or the engine and reports espeak-ng once", async () => {
  const requests: LocalSpeechRequest[] = [];
  const platform = {
    synthesizeLocalSpeech: async (request: LocalSpeechRequest) => {
      requests.push(request);
      return { ok: true as const, audio: new Uint8Array([1]), route: "kokoro" as const, seconds: 1, sampleRate: 24_000, espeakFallback: false };
    },
    synthesizeEngineSpeech: async () => ({ ok: true as const, audio: new Uint8Array([2]) }),
  } as unknown as IPlatformService;
  let notices = 0;
  const kokoro = speechRenderer(platform, { readAloudVoiceSource: "kokoro", readAloudKokoroVoice: "af_heart" }, { onEspeakFallbackMissing: () => (notices += 1) });
  assert.equal(kokoro?.route, "kokoro");
  assert.deepEqual(await kokoro!.render("One.", 3), { ok: true, audio: new Uint8Array([1]) });
  await kokoro!.render("Two.", 0.1);
  assert.deepEqual(requests, [
    { route: "kokoro", text: "One.", voice: "af_heart", speed: 2 },
    { route: "kokoro", text: "Two.", voice: "af_heart", speed: 0.5 },
  ]);
  assert.equal(notices, 1, "the espeak-ng notice is given once");
  assert.equal(speechRenderer(platform, { readAloudVoiceSource: "voiceProfile" }), null, "no profile chosen: the system voice");
  assert.equal(speechRenderer(platform, { readAloudVoiceSource: "voiceProfile", readAloudVoiceProfileId: PROFILE.id })?.route, "voiceProfile");
  assert.equal(speechRenderer(platform, { readAloudEngineVoice: "com.apple.voice.compact.en-US.Samantha" })?.route, "engineVoice");
  assert.equal(speechRenderer(platform, { readAloudVoiceSource: "neural", readAloudNeuralVoice: "ryan" })?.route, "neuralVoice");
  assert.equal(speechRenderer(platform, {}), null);
  const line = describeVoiceRoute(
    { phase: "listening", input: "microphone", hearing: { engine: "onDevice" } } as unknown as Parameters<typeof describeVoiceRoute>[0],
    { replyModel: "orvlet-test-llama1b", speech: "kokoro" },
  );
  assert.equal(line, "Microphone on · hearing with on-device recognition · replies from orvlet-test-llama1b · replies spoken with Kokoro (local model)");
});
