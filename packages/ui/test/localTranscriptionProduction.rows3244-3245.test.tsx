import "./domGlobals.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  createSettingService,
  updateSettingsWithAdmission,
} from "../../services/src/setting/settingService.js";
import {
  createFsFaultInjector,
  setFsFaultInjectorForTests,
} from "../../services/src/fs/fsFaultInjection.js";
import { LocalTranscriptionSetup } from "../../services/src/localTranscriptionSetup.js";
import { nativeSpeechAssetId } from "../../shared/src/local-transcription.js";
import { createVoiceStatusQueries } from "../../desktop/src/main/voice/voiceStatusQueries.js";
import type { VoiceControllerOptions } from "../../desktop/src/main/voice/voiceControllerTypes.js";
import { registerLocalTranscriptionIpc } from "../../desktop/src/main/voice/localTranscriptionIpc.js";
import { createLocalTranscriptionBridge } from "../../desktop/src/preload/localTranscriptionBridge.js";
let createDesktopPlatform: typeof import("../../desktop/src/renderer/src/desktopPlatform.js").createDesktopPlatform;
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { LocalTranscriptionModels } from "../src/settings/LocalTranscriptionModels.js";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-speech-production-"));
  const priorHome = process.env.ORVLET_DESKTOP_HOME_DIR,
    priorPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  process.env.ORVLET_MANAGED_POLICY_FILE = join(home, "no-policy.json");
  const path = join(home, ".orvlet", "v2", "setting.json");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      voiceLanguage: "de-DE",
      voiceDictationEngine: "senseVoice",
      voiceWhisperModelPath: "/fixture/checkpoint",
      untouchedFixture: { retained: true },
    }),
  );
  const settings = createSettingService();
  const counts = { capture: 0, permission: 0, network: 0, install: 0, status: 0, languages: 0 };
  const installed = new Set(["de-DE"]);
  const unsupported = new Set<string>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    counts.network++;
    throw new Error("Unexpected network request");
  };
  let beforeInstall: (() => Promise<void>) | undefined;
  let beforeStatus: ((language: string) => Promise<void>) | undefined;
  const queries = createVoiceStatusQueries({
    options: {
      readPreferences: async () => ({ language: "system" }),
      logger: { warn() {} },
    } as unknown as VoiceControllerOptions,
    unsupportedReason: () => undefined,
    scheduleIdleShutdown() {},
    getHelper: () => ({
      async request(method, params) {
        if (method === "status") {
          counts.status++;
          const language = params.language === "system" ? "en-US" : String(params.language);
          await beforeStatus?.(language);
          return {
            engine: "speechAnalyzer",
            microphone: "notDetermined",
            speechRecognition: "notRequired",
            punctuationSupported: true,
            language: {
              requested: params.language,
              resolved: language,
              availability: unsupported.has(language) ? "unsupported" : installed.has(language) ? "installed" : "downloadable",
            },
          };
        }
        if (method === "languages") {
          counts.languages++;
          return {
            languages: [
              { id: "de-DE", installed: installed.has("de-DE") },
              { id: "fr-FR", installed: installed.has("fr-FR") },
            ],
          };
        }
        if (method === "installLanguage") {
          counts.install++;
          await beforeInstall?.();
          installed.add(String(params.language));
          return { availability: "installed" };
        }
        if (method === "requestPermission") counts.permission++;
        else counts.capture++;
        throw new Error(`Unexpected native method: ${method}`);
      },
      engine: () => "speechAnalyzer",
      isRunning: () => true,
      terminate: async () => {},
    }),
  });
  class Sender extends EventEmitter {
    id = 3244;
    destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
  }
  const sender = new Sender();
  let handler!: (event: { sender: Sender }, payload: unknown) => Promise<unknown>;
  registerLocalTranscriptionIpc(
    {
      handle(_channel, callback) {
        handler = callback;
      },
    },
    Promise.resolve({
      ...queries,
      recentDictations: () => [
        { id: "retained", timestamp: 1, text: "Retained native transcript" },
      ],
    }),
    {
      get: () => settings.get(),
      update: (patch, admission) => updateSettingsWithAdmission(settings, patch, admission),
    },
  );
  const pending = new Set<Promise<unknown>>();
  const bridge = createLocalTranscriptionBridge(async (_channel, payload) => {
    const work = handler({ sender }, payload);
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => undefined);
    return work;
  });
  const originalBridge = window.orvlet;
  window.orvlet = {
    ...bridge,
    startVoiceDictation: async () => {
      counts.capture++;
      throw new Error("Unexpected capture");
    },
    requestVoicePermission: async () => {
      counts.permission++;
      throw new Error("Unexpected permission");
    },
  } as unknown as typeof window.orvlet;
  ({ createDesktopPlatform } = await import("../../desktop/src/renderer/src/desktopPlatform.js"));
  const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: true });
  assert.ok(platform.localTranscription, "The shipped desktop factory must supply the adapter");
  return {
    platform,
    settings,
    counts,
    installed,
    unsupported,
    sender,
    path,
    blockInstall(callback?: () => Promise<void>) {
      beforeInstall = callback;
    },
    blockStatus(callback?: (language: string) => Promise<void>) {
      beforeStatus = callback;
    },
    reload: () => createSettingService().get(),
    async drain() {
      for (let round = 0; round < 32; round++) {
        await new Promise<void>((done) => setImmediate(done));
        await Promise.allSettled([...pending]);
        await new Promise<void>((done) => setImmediate(done));
        if (pending.size === 0) return;
      }
      throw new Error("Synthetic IPC did not settle.");
    },
    async cleanup() {
      setFsFaultInjectorForTests(null);
      sender.destroyed = true;
      sender.emit("destroyed");
      window.orvlet = originalBridge;
      globalThis.fetch = originalFetch;
      if (priorHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
      else process.env.ORVLET_DESKTOP_HOME_DIR = priorHome;
      if (priorPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
      else process.env.ORVLET_MANAGED_POLICY_FILE = priorPolicy;
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("production factory/preload/IPC/native/settings composition selects installed asset and reloads durable selection", async () => {
  const f = await fixture();
  try {
    assert.equal(f.counts.status + f.counts.languages, 0, "Factory construction is inert");
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    await setup.open("de-DE");
    assert.equal(setup.getSnapshot().language, "de-DE");
    assert.equal(setup.getSnapshot().models.length, 2);
    assert.equal(setup.getSnapshot().selectedModelId, "Configured engine: senseVoice");
    for (const entry of setup.getSnapshot().models) {
      assert.equal(entry.backend, "speechAnalyzer");
      assert.equal(entry.downloadBytes, undefined);
      assert.equal(entry.recommendation, undefined);
      assert.equal(entry.speed, undefined);
      assert.deepEqual(entry.accuracy, []);
    }
    await setup.select();
    assert.equal(setup.getSnapshot().phase, "ready");
    const reloaded = await f.reload();
    assert.equal(reloaded.voiceLanguage, "de-DE");
    assert.equal(reloaded.voiceDictationEngine, "onDevice");
    const disk = JSON.parse(await readFile(f.path, "utf8"));
    assert.deepEqual(disk.untouchedFixture, { retained: true });
    assert.equal(disk.voiceWhisperModelPath, "/fixture/checkpoint");
    assert.equal(f.counts.install, 0);
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
    setup.dispose();
  } finally {
    await f.cleanup();
  }
});

test("production hook and UI explicitly download/select an OS-reported asset, preserve transcript, and reopen from disk", async () => {
  const f = await fixture();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => {
      button.click();
      await f.drain();
    });
  };
  try {
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform: f.platform,
          children: createElement(LocalTranscriptionModels, { language: "fr-FR" }),
        }),
      );
    });
    await click("Set up local transcription");
    assert.equal(f.counts.install, 0);
    assert.match(host.textContent!, /Spoken language: fr-FR/);
    assert.match(host.textContent!, /Retained native transcript/);
    const nativeReads = f.counts.status + f.counts.languages;
    const changeInput = async (label: string, value: string) => {
      const input = host.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
    };
    await changeInput("Search transcription models", "missing");
    assert.match(host.textContent!, /No verified compatible models match/);
    assert.match(host.textContent!, /Configured engine: senseVoice/);
    assert.match(host.textContent!, /Retained native transcript/);
    await changeInput("Search transcription models", "");
    await changeInput("Required speech languages", "de-DE, fr-FR");
    assert.match(host.textContent!, /No verified compatible models match/);
    await changeInput("Required speech languages", "fr-FR");
    assert.equal(f.counts.status + f.counts.languages, nativeReads);
    await click("Download approved model");
    assert.equal(f.counts.install, 1);
    // A real settings-writer rename failure must retain the successfully installed OS asset.
    setFsFaultInjectorForTests(
      createFsFaultInjector([
        {
          id: "speech-selection-fixture",
          code: "EACCES",
          operations: ["rename"],
          pathIncludes: f.path,
          maxMatches: 1,
        },
      ]),
    );
    await click("Verify and select");
    assert.match(host.textContent!, /selection failed/);
    assert.equal((await f.reload()).voiceDictationEngine, "senseVoice");
    assert.ok(f.installed.has("fr-FR"));
    setFsFaultInjectorForTests(null);
    await click("Retry selection");
    assert.equal(f.counts.install, 1);
    assert.equal((await f.reload()).voiceLanguage, "fr-FR");
    assert.equal((await f.reload()).voiceDictationEngine, "onDevice");
    assert.match(host.textContent!, /Retained native transcript/);
    await click("Cancel");
    await click("Set up local transcription");
    assert.ok(host.textContent!.includes(nativeSpeechAssetId("speechAnalyzer", "fr-FR")));
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    await f.cleanup();
  }
});

for (const race of ["cancel", "reconnect", "readiness", "navigation", "destroyed"] as const) {
  test(`production ${race} during final settings-commit verification prevents persistence`, async () => {
    const f = await fixture();
    try {
      const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
      await setup.open("de-DE");
      const entered = deferred<void>(),
        release = deferred<void>();
      let checks = 0;
      f.blockStatus(async () => {
        if (++checks === 3) {
          entered.resolve();
          await release.promise;
        }
      });
      const work = setup.select();
      await entered.promise;
      if (race === "cancel") setup.cancel();
      if (race === "readiness") f.installed.delete("de-DE");
      if (race === "navigation")
        f.sender.emit("did-start-navigation", {}, "file:///synthetic", false, true);
      if (race === "destroyed") {
        f.sender.destroyed = true;
        f.sender.emit("destroyed");
      }
      if (race === "reconnect") {
        const replacement = createDesktopPlatform({ isLocalDevelopmentRuntime: true });
        await replacement.localTranscription!.speechPreferences(new AbortController().signal);
      }
      release.resolve();
      await work;
      assert.equal((await f.reload()).voiceDictationEngine, "senseVoice");
      assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
      setup.dispose();
    } finally {
      await f.cleanup();
    }
  });
}

test("production cancellation while verifying download admission dispatches no native install", async () => {
  const f = await fixture();
  try {
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    await setup.open("fr-FR");
    const entered = deferred<void>(),
      release = deferred<void>();
    f.blockStatus(async () => {
      entered.resolve();
      await release.promise;
    });
    const work = setup.download();
    await entered.promise;
    setup.cancel();
    release.resolve();
    await work;
    assert.equal(f.counts.install, 0);
    assert.equal(setup.getSnapshot().phase, "closed");
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
  } finally {
    await f.cleanup();
  }
});

test("canonical settings queue rejects a cancelled queued write and preserves unrelated bytes", async () => {
  const f = await fixture();
  try {
    const entered = deferred<void>(),
      release = deferred<void>();
    const blocker = updateSettingsWithAdmission(
      f.settings,
      { voiceLanguage: "de-DE" },
      {
        current: () => true,
        verify: async () => {
          entered.resolve();
          await release.promise;
          return true;
        },
      },
    );
    await entered.promise;
    let current = true;
    const queued = updateSettingsWithAdmission(
      f.settings,
      { voiceLanguage: "fr-FR", voiceDictationEngine: "onDevice" },
      { current: () => current },
    );
    const rejected = assert.rejects(queued, /cancelled/);
    current = false;
    release.resolve();
    await blocker;
    await rejected;
    assert.equal((await f.reload()).voiceLanguage, "de-DE");
    assert.equal((await f.reload()).voiceDictationEngine, "senseVoice");
    assert.equal(JSON.parse(await readFile(f.path, "utf8")).untouchedFixture.retained, true);
  } finally {
    await f.cleanup();
  }
});

test("production native asset admission refuses unknown identities before native effects", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      f.platform.localTranscription!.download(
        '["invented-backend","speechAnalyzer","de-DE"]',
        new AbortController().signal,
      ),
    );
    assert.equal(f.counts.status, 0);
    assert.equal(f.counts.install, 0);
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
  } finally {
    await f.cleanup();
  }
});

test("production selection respects managed settings instead of reporting a stripped write as success", async () => {
  const f = await fixture();
  try {
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    await setup.open("de-DE");
    await writeFile(
      process.env.ORVLET_MANAGED_POLICY_FILE!,
      JSON.stringify({ voiceDictationEngine: "senseVoice" }),
    );
    await setup.select();
    assert.equal(setup.getSnapshot().failure, "selection");
    assert.equal((await f.reload()).voiceDictationEngine, "senseVoice");
    assert.equal(f.counts.install, 0);
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
    setup.dispose();
  } finally {
    await f.cleanup();
  }
});

test("cancellation after native install dispatch retains the completed OS asset without selecting it", async () => {
  const f = await fixture();
  try {
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    await setup.open("fr-FR");
    const entered = deferred<void>(),
      release = deferred<void>();
    f.blockInstall(async () => {
      entered.resolve();
      await release.promise;
    });
    const work = setup.download();
    await entered.promise;
    setup.cancel();
    release.resolve();
    await work;
    assert.equal(setup.getSnapshot().phase, "closed");
    assert.ok(f.installed.has("fr-FR"));
    assert.equal((await f.reload()).voiceDictationEngine, "senseVoice");
    const reopened = new LocalTranscriptionSetup(f.platform.localTranscription);
    await reopened.open("fr-FR");
    assert.equal(reopened.getSnapshot().installed, true);
    assert.equal(f.counts.install, 1);
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network, 0);
    reopened.dispose();
  } finally {
    await f.cleanup();
  }
});

test("general current locale is not a verified OS speech preference and explicit language still wins", async () => {
  const f = await fixture();
  try {
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    // The synthetic native current locale is en-US; that is deliberately not speech-preference proof.
    await setup.open("system");
    assert.equal(setup.getSnapshot().phase, "error");
    assert.equal(setup.getSnapshot().models.length, 2, "verified catalog remains browsable");
    assert.equal(setup.getSnapshot().recordedTestTranscript, "Retained native transcript");
    assert.match(setup.getSnapshot().message ?? "", /speech.language preferences.*unavailable/u);
    await setup.open("de-DE");
    assert.equal(setup.getSnapshot().language, "de-DE");
    assert.equal(setup.getSnapshot().phase, "proposed");
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network + f.counts.install, 0);
    setup.dispose();
  } finally { await f.cleanup(); }
});

test("an unsupported saved locale retains verified alternatives and transcript for explicit recovery", async () => {
  const f = await fixture();
  try {
    await f.settings.update({ voiceLanguage: "en-US", voiceDictationEngine: "onDevice" });
    f.unsupported.add("en-US");f.installed.add("fr-FR");
    const setup = new LocalTranscriptionSetup(f.platform.localTranscription);
    await setup.open("en-US");
    assert.equal(setup.getSnapshot().models.length, 2);
    assert.equal(setup.getSnapshot().recordedTestTranscript, "Retained native transcript");
    assert.equal(setup.getSnapshot().selectedModelId, undefined);
    assert.equal(setup.getSnapshot().selectionUnavailable, true);
    await setup.open("fr-FR");await setup.select();
    assert.equal(setup.getSnapshot().phase, "ready");
    assert.equal(setup.getSnapshot().selectionUnavailable, false);
    assert.equal((await f.reload()).voiceLanguage, "fr-FR");
    assert.equal(f.counts.capture + f.counts.permission + f.counts.network + f.counts.install, 0);
    setup.dispose();
  } finally { await f.cleanup(); }
});

for (const reason of ["cancellation", "readiness"] as const) {
  test(`ordinary rename retry rechecks ${reason} before persisting selection`, async () => {
    const f = await fixture();
    try {
      let current = true, ready = true, attempts = 0, verifications = 0;
      setFsFaultInjectorForTests({ isEnabled: () => true, getHits: () => [], reset() {},
        maybeThrow(input) {
          if (input.operation !== "rename" || input.path !== f.path) return;
          attempts++;
          if (attempts === 1) {
            if (reason === "cancellation") current = false;else ready = false;
            // No injected-fault tag: this follows the real ordinary EBUSY retry path.
            throw Object.assign(new Error("Synthetic ordinary busy target"), { code: "EBUSY" });
          }
        },
      });
      await assert.rejects(updateSettingsWithAdmission(f.settings,
        { voiceLanguage: "fr-FR", voiceDictationEngine: "onDevice" },
        { current: () => current, verify: async () => { verifications++;return ready; } }),
      /stale|readiness|cancel/u);
      assert.equal(attempts, 1, "a second actual rename is refused");
      assert.equal(verifications, reason === "cancellation" ? 1 : 2);
      const disk = JSON.parse(await readFile(f.path, "utf8"));
      assert.equal(disk.voiceLanguage, "de-DE");assert.equal(disk.voiceDictationEngine, "senseVoice");
      assert.deepEqual(disk.untouchedFixture, { retained: true });
    } finally { await f.cleanup(); }
  });
}
