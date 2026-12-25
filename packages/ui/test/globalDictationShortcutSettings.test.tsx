// Settings → Voice global dictation shortcut: exercise the shared recorder and its platform suspension.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/globalDictationShortcutSettings.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { GlobalShortcutSettingRows } from "../src/settings/GlobalShortcutSettingRows.js";
import { testDom } from "./domGlobals.js";

test("global dictation shortcut records a non-conflicting key and suspends shared shortcuts", async () => {
  const saved: Array<Partial<AppSettings>> = [];
  let setting: AppSettings = { shortcutBindings: undefined } as AppSettings;
  const settingService = {
    get: async () => setting,
    update: async (patch: Partial<AppSettings>) => {
      saved.push(patch);
      setting = { ...setting, ...patch };
    },
  };
  const suspended: boolean[] = [];
  const status = {
    supported: true,
    enabled: true,
    shortcut: "CmdOrCtrl+Alt+'",
    registered: false,
    error: "in-use" as const,
  };
  const platformPort = {
    setShortcutRecordingActive: (active: boolean) => suspended.push(active),
    getGlobalDictationShortcutStatus: async () => status,
  };
  const platform = platformPort as unknown as IPlatformService;
  const services = {
    settingService,
    broadcastService: { send: async () => undefined },
    orvletAgentService: { syncAppRuntimePreferences: async () => undefined },
  };
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const render = () => (
    <ServiceProvider services={services as never}>
      <PlatformProvider platform={platform}>
        <OrvletIntlProvider>
          <GlobalShortcutSettingRows
            enabled
            shortcut="CmdOrCtrl+Alt+'"
            defaultShortcut="CmdOrCtrl+Alt+'"
            save={async (patch) => {
              await settingService.update({
                ...(patch.enabled !== undefined ? { globalDictationShortcutEnabled: patch.enabled } : {}),
                ...(patch.shortcut !== undefined ? { globalDictationShortcut: patch.shortcut } : {}),
              });
            }}
            readStatus={platformPort.getGlobalDictationShortcutStatus.bind(platformPort)}
            otherGlobalShortcuts={[{ accelerator: "CmdOrCtrl+Alt+Y", name: "Quick Entry" }]}
            messages={{
              title: "settings.quickEntry.title",
              description: "settings.quickEntry.description",
              shortcutLabel: "settings.quickEntry.shortcutLabel",
              inUse: "settings.globalShortcut.error.inUse",
              saveFailed: "settings.quickEntry.error.saveFailed",
            }}
            copy={{
              title: "Dictate into any app",
              description: "Press the shortcut anywhere to dictate.",
              shortcutLabel: "Shortcut",
              inUse: "That shortcut is in use.",
              invalid: "The saved shortcut is not valid.",
              unsupported: "Dictate into any app is available on macOS only.",
              saveFailed: "Could not save the voice setting.",
            }}
            testIdPrefix="settings-voice-global-dictation"
            logScope="global dictation"
          />
        </OrvletIntlProvider>
      </PlatformProvider>
    </ServiceProvider>
  );
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  const dispatchKey = async (key: string, code: string, metaKey = true, altKey = true) => {
    await act(async () => {
      testDom.window.dispatchEvent(new testDom.window.KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
        code,
        metaKey,
        altKey,
      }));
      await pause();
    });
  };

  try {
    await act(async () => root.render(render()));
    await act(async () => pause());
    assert.match(container.textContent ?? "", /That shortcut is in use\./u);

    const recorder = doc.querySelector<HTMLButtonElement>("[data-testid='settings-voice-global-dictation-shortcut']");
    assert.ok(recorder, "the enabled setting exposes a shortcut recorder");
    await act(async () => recorder.click());
    assert.deepEqual(suspended, [true], "recording suspends global shortcuts in Main");

    await dispatchKey("y", "KeyY");
    assert.equal(saved.length, 0, "a shortcut owned by Quick Entry is rejected before saving");
    assert.match(container.textContent ?? "", /Quick Entry/u);

    await dispatchKey("Escape", "Escape", false, false);
    assert.deepEqual(suspended, [true, false]);
    await act(async () => recorder.click());
    await dispatchKey("F23", "F23");

    assert.deepEqual(saved.at(-1), { globalDictationShortcut: "CmdOrCtrl+Alt+F23" });
    assert.match(container.textContent ?? "", /Dictate into any app/u);
  } finally {
    await act(async () => root.unmount());
  }
});
