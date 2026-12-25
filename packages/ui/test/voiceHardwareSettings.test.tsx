// Settings → Voice hardware processing and Apple Personal Voice toggles (specs/voice-input.md,
// specs/neural-voice-synthesis.md): verifies rendering, persistence, and that Personal Voice
// authorization is requested ONLY when explicitly toggled on by the user.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceHardwareSettings.test.tsx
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

async function click(container: HTMLElement, testId: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  assert.ok(button, `missing ${testId}`);
  await act(async () => {
    button.click();
    await pause();
    await pause();
  });
}

test("Settings → Voice toggles hardware echo cancellation and opt-in Personal Voice explicitly", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  let settings = {
    shortcutBindings: [],
    voiceLanguage: "en-US",
    voiceDictationEngine: "onDevice",
    voiceProcessingEnabled: false,
    readAloudAllowPersonalVoice: false,
  } as unknown as AppSettings;
  const saved: Array<Partial<AppSettings>> = [];
  let getAuthCalls = 0;
  let authorizeCalls = 0;
  let failSave = false;
  let authorization: "notDetermined" | "authorized" = "notDetermined";
  settings = { ...settings, voiceModeGlobalShortcutEnabled: true };

  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: Partial<AppSettings>) => {
      if (failSave) throw new Error("disk full");
      saved.push(patch);
      settings = { ...settings, ...patch };
    },
  };
  const status: VoiceStatus = {
    supported: true,
    microphone: "granted",
    speechRecognition: "notRequired",
    language: { requested: "en-US", resolved: "en-US", availability: "installed" },
    punctuationSupported: true,
    inputSource: "microphone",
  };
  const platformPort = {
    getVoiceStatus: async () => status,
    listVoiceLanguages: async () => [{ id: "en-US", installed: true }],
    listEngineVoices: async () => ({ ok: true as const, voices: [] }),
    startVoiceConversation: async () => ({ ok: false as const, code: "fixture", message: "Fixture" }),
    getVoiceModeShortcutStatus: async () => ({
      supported: true, enabled: true, registered: true, error: null,
      shortcut: settings.voiceModeGlobalShortcut ?? "CmdOrCtrl+Alt+;",
    }),
    getPersonalVoiceAuthorization: async () => {
      getAuthCalls += 1;
      return { ok: true as const, authorization };
    },
    authorizePersonalVoice: async () => {
      authorizeCalls += 1;
      authorization = "authorized";
      return { ok: true as const, authorization: "authorized" as const };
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

    assert.equal(getAuthCalls, 1, "read-only authorization on mount");
    await act(async () => { testDom.window.dispatchEvent(new testDom.window.Event("focus")); });
    assert.equal(getAuthCalls, 2, "read authorization when returning");
    await click(container, "settings-voice-mode-global-shortcut-shortcut");
    await act(async () => {
      testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "F23", code: "F23", metaKey: true, altKey: true, bubbles: true, cancelable: true }));
      await pause();
    });
    assert.equal(typeof saved.at(-1)?.voiceModeGlobalShortcut, "string");
    assert.equal(authorizeCalls, 0, "must not request Personal Voice auth on mount");
    assert.ok(container.textContent?.includes("Hardware echo cancellation & voice isolation"));
    assert.ok(container.textContent?.includes("Include Apple Personal Voice"));

    await click(container, "settings-voice-hardware-processing");
    assert.deepEqual(saved.at(-1), { voiceProcessingEnabled: true });

    failSave = true;
    await click(container, "settings-voice-personal-voice");
    assert.equal(authorizeCalls, 0, "a failed persistence write never requests authorization");
    failSave = false;
    await click(container, "settings-voice-personal-voice");
    assert.deepEqual(saved.at(-1), { readAloudAllowPersonalVoice: true });
    assert.equal(getAuthCalls, 3, "successful enable re-reads authorization");
    assert.equal(authorizeCalls, 1, "requests Personal Voice authorization only when toggled on");
    assert.ok(
      container.querySelector('[data-testid="settings-voice-personal-voice-status"]')?.textContent?.includes("authorized"),
    );

    await click(container, "settings-voice-personal-voice");
    assert.deepEqual(saved.at(-1), { readAloudAllowPersonalVoice: false });
    assert.equal(authorizeCalls, 1, "turning off never requests authorization again");
    await click(container, "settings-voice-personal-voice");
    assert.equal(getAuthCalls, 4);
    assert.equal(authorizeCalls, 1, "already authorized access needs no prompt");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
