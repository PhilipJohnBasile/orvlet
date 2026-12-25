// Settings → Voice → Speaker identification (specs/speakerkit-voiceprint-diarization-v153-row-1190.md,
// "Desktop entry point"): nothing reaches the engine until the user opens the panel, the model
// downloads only on Download, a transcript with speakers shows every suggestion with its distance and
// unknown speakers unnamed, a voiceprint is saved only after the user typed a name and confirmed that
// person's consent, and deleting one goes through IPlatformService.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/speakerIdentificationSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  AppSettings,
  IPlatformService,
  SavedVoiceprints,
  SpeakerDiarizationStatus,
  SpeakerIdentification,
  VoiceStatus,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { VoiceSection } from "../src/settings/VoiceSection.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  assert.equal(button.disabled, false, `${testId} is enabled`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

async function type(container: HTMLElement, testId: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(input, `missing ${testId}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

const VOICEPRINT_ID = "0b9b1b8e-6a4e-4a4f-9f53-8d1c2f2b7a11";
const DIARIZATION_ID = "diar_5f0c6a52-31a8-4e0e-9a51-3d2ad0f3b7c4";

function model(state: SpeakerDiarizationStatus["state"], extra: Partial<SpeakerDiarizationStatus> = {}): SpeakerDiarizationStatus {
  return {
    name: "SpeakerKit speaker diarization (pyannote)",
    repository: "argmaxinc/speakerkit-coreml",
    revision: "556fc52a13327837688f02289457cded017802e9",
    expectedBytes: 12_000_000,
    state,
    ...extra,
  };
}

const identification: SpeakerIdentification = {
  diarizationId: DIARIZATION_ID,
  fileName: "Weekly sync.wav",
  durationSeconds: 449,
  overlapSeconds: 12.5,
  suggestionsAvailable: true,
  speakers: [
    { id: "speaker_0", speakingSeconds: 120, suggestion: { voiceprintId: VOICEPRINT_ID, name: "Ada", distance: 0.12, maximumDistance: 0.5 } },
    { id: "speaker_1", speakingSeconds: 80, suggestion: null },
  ],
  turns: [
    { start: 0, end: 4, speaker: "speaker_0" },
    { start: 4, end: 9, speaker: "speaker_1" },
  ],
  transcript: {
    text: "Good morning. Morning, all.",
    language: "en",
    assignment: "speaker_runs",
    segments: [
      { start: 0, end: 4, speaker: "speaker_0", text: "Good morning." },
      { start: 4, end: 9, speaker: "speaker_1", text: "Morning, all." },
    ],
  },
};

test("Settings → Voice identifies speakers with a user-started download and saves a voiceprint only with consent", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const settings = { shortcutBindings: [], voiceLanguage: "en-US" } as unknown as AppSettings;
  const settingService = { get: async () => ({ ...settings }), update: async () => undefined };
  const calls: Array<[string, unknown?]> = [];
  let current = model("not_installed");
  let saved: SavedVoiceprints = { voiceprints: [], readable: true };
  const copied: string[] = [];
  const platformPort = {
    writeClipboardText: async (text: string) => {
      copied.push(text);
    },
    getVoiceStatus: async () => ({ supported: false, microphone: "unknown", speechRecognition: "unknown" }) as unknown as VoiceStatus,
    getSpeakerDiarizationStatus: async () => {
      calls.push(["status"]);
      return { ok: true as const, status: current };
    },
    installSpeakerDiarization: async () => {
      calls.push(["install"]);
      current = model("installed", { installedBytes: 11_243_231, license: "cc-by-4.0" });
      return { ok: true as const, status: current };
    },
    cancelSpeakerDiarizationInstall: async () => ({ ok: true as const, status: current }),
    removeSpeakerDiarization: async () => ({ ok: true as const, status: current }),
    identifySpeakers: async (request: unknown) => {
      calls.push(["identify", request]);
      return { ok: true as const, identification };
    },
    cancelSpeakerIdentification: async () => undefined,
    listVoiceprints: async () => {
      calls.push(["list"]);
      return { ok: true as const, saved };
    },
    saveVoiceprint: async (request: unknown) => {
      calls.push(["save", request]);
      saved = {
        readable: true,
        voiceprints: [{ id: VOICEPRINT_ID, name: "Grace", consentPerson: "Grace", consentConfirmedAt: Date.UTC(2026, 9, 11) }],
      };
      return { ok: true as const, saved };
    },
    renameVoiceprint: async () => ({ ok: true as const, saved }),
    deleteVoiceprint: async (request: unknown) => {
      calls.push(["delete", request]);
      saved = { voiceprints: [], readable: true };
      return { ok: true as const, saved };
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
    assert.ok(container.querySelector('[data-testid="speaker-identification-open"]'));
    assert.deepEqual(calls, [], "opening Settings → Voice asks the engine nothing");

    await click(container, "speaker-identification-open");
    assert.deepEqual(calls.map(([name]) => name).sort(), ["list", "status"]);
    assert.equal(container.querySelector<HTMLElement>('[data-testid="speaker-identification-model"]')?.dataset.state, "not_installed");
    assert.match(container.textContent ?? "", /Nothing is downloaded until you press Download/u);
    assert.equal(
      container.querySelector<HTMLButtonElement>('[data-testid="speaker-identification-transcribe"]')?.disabled,
      true,
      "nothing can be identified before the model is installed",
    );

    await click(container, "speaker-identification-download");
    assert.equal(calls.filter(([name]) => name === "install").length, 1);
    assert.match(container.textContent ?? "", /is installed \(11\.2 MB, licence cc-by-4\.0\)/u);

    await click(container, "speaker-identification-transcribe");
    assert.deepEqual(calls.find(([name]) => name === "identify")?.[1], { transcribe: true });
    const result = container.querySelector('[data-testid="speaker-identification-result"]');
    assert.ok(result, "the result is shown");
    assert.match(container.textContent ?? "", /2 speakers in 7 min 29 s; people talked over each other for 12\.5 s/u);
    const known = container.querySelector('[data-testid="speaker-identification-suggestion-speaker_0"]')?.textContent ?? "";
    assert.match(known, /Possibly Ada \(voice distance 0\.12, suggestions need 0\.50 or less\)/u);
    assert.equal(container.querySelector('[data-testid="speaker-identification-suggestion-speaker_1"]')?.textContent, "Unknown speaker");
    const transcript = container.querySelector('[data-testid="speaker-identification-transcript"]')?.textContent ?? "";
    assert.match(transcript, /Whisper transcribed each speaker's turn/u);
    assert.match(transcript, /00:00 Speaker 1 \(possibly Ada\): Good morning\./u);
    assert.match(transcript, /00:04 Speaker 2: Morning, all\./u);

    // Copy transcript puts timestamped, speaker-labelled lines on the clipboard (row 1043).
    await click(container, "speaker-identification-copy-transcript");
    assert.deepEqual(copied, ["[00:00-00:04] Speaker 1 (possibly Ada): Good morning.\n[00:04-00:09] Speaker 2: Morning, all."]);

    // Saving needs a name and the consent confirmation.
    await click(container, "speaker-identification-save-speaker_1");
    assert.match(container.textContent ?? "", /This saves a voiceprint of this person's voice on this Mac/u);
    const confirm = () => container.querySelector<HTMLButtonElement>('[data-testid="speaker-identification-confirm-speaker_1"]');
    assert.equal(confirm()?.disabled, true);
    await type(container, "speaker-identification-name-speaker_1", "  Grace ");
    assert.equal(confirm()?.disabled, true, "a name alone is not consent");
    assert.match(container.textContent ?? "", /Grace agreed to have a voiceprint of their voice saved\./u);
    await click(container, "speaker-identification-agreed-speaker_1");
    assert.equal(calls.filter(([name]) => name === "save").length, 0);
    await click(container, "speaker-identification-confirm-speaker_1");
    assert.deepEqual(calls.find(([name]) => name === "save")?.[1], {
      diarizationId: DIARIZATION_ID,
      speaker: "speaker_1",
      name: "Grace",
      consent: true,
      consentPerson: "Grace",
    });
    const list = container.querySelector('[data-testid="speaker-identification-voiceprints"]')?.textContent ?? "";
    assert.match(list, /Grace/u);
    assert.match(list, /You confirmed that Grace agreed on/u);

    await click(container, `speaker-identification-delete-${VOICEPRINT_ID}`);
    assert.deepEqual(calls.find(([name]) => name === "delete")?.[1], { id: VOICEPRINT_ID });
    assert.match(container.textContent ?? "", /No voiceprints are saved\./u);
    assert.equal(calls.filter(([name]) => name === "install").length, 1, "nothing downloaded again");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an unreadable voiceprint file disables saving and offers Delete all", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const settingService = { get: async () => ({ shortcutBindings: [] }), update: async () => undefined };
  const deletes: unknown[] = [];
  const platformPort = {
    getVoiceStatus: async () => ({ supported: false, microphone: "unknown", speechRecognition: "unknown" }) as unknown as VoiceStatus,
    getSpeakerDiarizationStatus: async () => ({ ok: true as const, status: model("installed", { installedBytes: 11_243_231 }) }),
    identifySpeakers: async () => ({ ok: true as const, identification: { ...identification, suggestionsAvailable: false, transcript: undefined } }),
    listVoiceprints: async () => ({
      ok: true as const,
      saved: { voiceprints: [], readable: false, error: "The voiceprint file is unreadable (bad version)." },
    }),
    deleteVoiceprint: async (request: unknown) => {
      deletes.push(request);
      return { ok: true as const, saved: { voiceprints: [], readable: true } };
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
    await click(container, "speaker-identification-open");
    await click(container, "speaker-identification-identify");
    assert.match(container.textContent ?? "", /The voiceprint file is unreadable, so no names are suggested\./u);
    assert.equal(container.querySelector('[data-testid="speaker-identification-save-speaker_0"]'), null, "saving is off");
    assert.equal(container.querySelector<HTMLElement>('[data-testid="speaker-identification-voiceprints"]')?.dataset.readable, "false");
    await click(container, "speaker-identification-delete-all");
    assert.deepEqual(deletes, [{ all: true }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2633: streamed speakers and segments appear while the recording is analysed", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const settingService = { get: async () => ({ shortcutBindings: [] }), update: async () => undefined };
  let progress: ((event: unknown) => void) | undefined;
  const platformPort = {
    getVoiceStatus: async () => ({ supported: false, microphone: "unknown", speechRecognition: "unknown" }) as unknown as VoiceStatus,
    getSpeakerDiarizationStatus: async () => ({ ok: true as const, status: model("installed", { installedBytes: 11_243_231 }) }),
    onSpeakerIdentificationProgress: (callback: (event: unknown) => void) => {
      progress = callback;
      return () => { progress = undefined; };
    },
    identifySpeakers: async () => {
      progress?.({ type: "speakers", speakers: [{ id: "speaker_0", speakingSeconds: 5.9, turnCount: 2, suggestion: null }] });
      progress?.({ type: "segment", segment: { start: 0, end: 2, speaker: "speaker_0", text: "Good morning everyone." } });
      return { ok: true as const, identification };
    },
    listVoiceprints: async () => ({ ok: true as const, saved }),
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
    await click(container, "speaker-identification-open");
    await click(container, "speaker-identification-transcribe");
    const live = container.querySelector('[data-testid="speaker-identification-live"]')?.textContent ?? "";
    assert.match(live, /Speaker 1: 5\.9 s in 2 turns/u);
    assert.match(live, /Speaker 1: Good morning everyone\./u);
  } finally {
    await act(async () => root.unmount());
  }
});
