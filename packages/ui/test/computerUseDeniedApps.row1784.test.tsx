// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/computerUseDeniedApps.row1784.test.tsx
// Row 1784 (specs/computer-use.md): Settings → Computer Use has a Denied apps list, and the approval
// prompt of a broad-reach app (Finder, a terminal, System Settings) carries an extra warning. Only
// the settings, status and platform hooks are fakes.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";
import enUS from "../src/i18n/locales/en-US.js";

let settingsValue: Record<string, unknown> = {};
const updates: Array<Record<string, unknown>> = [];
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
      },
    }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => {},
    useRecentProjects: () => ({ projects: [], setProjects: () => {} }),
  },
});
mock.module(new URL("../src/hooks/useComputerUseStatus.ts", import.meta.url), {
  namedExports: {
    useComputerUseStatus: () => ({
      status: { supported: true, accessibility: true, screenRecording: true, activeApp: null, stopShortcut: "⌃⌥⌘." },
      refresh: async () => {},
    }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: {
    PlatformProvider: ({ children }: { children: React.ReactNode }) => children,
    usePlatform: () => ({}),
    useOptionalPlatform: () => undefined,
    useSelectDirectory: () => async () => null,
    useConnectRemote: () => async () => null,
  },
});
mock.module(new URL("../src/hooks/useModelProviders.ts", import.meta.url), {
  namedExports: { useModelProviders: () => ({ modelProviders: [], loading: false }) },
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { ComputerUseSection } = await import("../src/settings/ComputerUseSection.js");
const { describePermissionRequest } = await import("../src/lib/permissionPresentation.js");

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = (enUS as Record<string, string>)[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

test("Settings lists denied apps, adds one and removes one", async () => {
  updates.length = 0;
  settingsValue = { computerUseEnabled: true, computerUseDeniedApps: ["Photos"] };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><ComputerUseSection isRemoteWorkspace={false} /></OrvletIntlProvider>));
    const rows = [...container.querySelectorAll('[data-testid="settings-computer-use-denied-app"]')];
    assert.deepEqual(rows.map((row) => row.textContent?.trim()), ["Photos"]);
    assert.match(container.textContent ?? "", /rejected without asking/u);
    const input = container.querySelector<HTMLInputElement>('[data-testid="settings-computer-use-denied-app-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "Messages");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(updates.at(-1), { computerUseDeniedApps: ["Photos", "Messages"] });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove Photos from denied apps"]')!.click());
    assert.deepEqual(updates.at(-1), { computerUseDeniedApps: [] });
  } finally {
    await act(async () => root.unmount());
  }
});

test("the approval prompt of Finder, a terminal or System Settings carries an extra warning; other apps do not", () => {
  for (const app of ["Finder", "Terminal", "iTerm2", "System Settings"]) {
    const presentation = describePermissionRequest({ toolName: "computer_use_click", input: { app, x: 1, y: 1 } });
    assert.ok(presentation.warning, app);
    assert.match(format(presentation.warning!, presentation.warning!.values), new RegExp(`^${app} reaches across this Mac`, "u"));
  }
  for (const app of ["TextEdit", "Notes", "Safari"]) {
    assert.equal(describePermissionRequest({ toolName: "computer_use_click", input: { app, x: 1, y: 1 } }).warning, undefined, app);
  }
  assert.equal(describePermissionRequest({ toolName: "computer_use_clipboard_read", input: {} }).warning, undefined);
});
