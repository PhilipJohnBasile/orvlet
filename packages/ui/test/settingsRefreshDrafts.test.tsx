// specs/settings-structure.md, "Settings file could not be read" and "Essentials".
// Only the Host services and the platform are fakes.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/settingsRefreshDrafts.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { TerminalShellProfilesSettings } from "../src/settings/TerminalShellProfilesSettings.js";
import { TerminalRuntimeSettingsGroup } from "../src/settings/TerminalRuntimeSettingsGroup.js";
import { AppUsageAttributionSection } from "../src/settings/usage-stats/AppUsageAttributionSection.js";
import type { AppUsageSnapshot, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SettingsFileUnreadableBanner } from "../src/settings/SettingsFileUnreadableBanner.js";
import { DataBaseDirControl } from "../src/settings/DataBaseDirControl.js";
import { useSettingsTextDraft } from "../src/settings/settingsTextDraft.js";
import { TerminalReplaySettingsGroup } from "../src/settings/TerminalReplaySettingsGroup.js";
import { TerminalWorkbenchSettingsGroup } from "../src/settings/TerminalWorkbenchSettingsGroup.js";
import { BackgroundTerminalsGroup } from "../src/settings/BackgroundTerminalsGroup.js";
import { useSettings } from "../src/hooks/useSettingService.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const FILE = "/Users/someone/.orvlet/v2/setting.json";
function servicesWith(settingService: Record<string, unknown>): IServiceAccessor {
  return {
    settingService,
    broadcastService: { send: async () => {} },
    orvletAgentService: { syncAppRuntimePreferences: async () => {} },
  } as unknown as IServiceAccessor;
}

async function flush(run?: () => void) {
  await act(async () => {
    run?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(element: React.ReactElement, services: IServiceAccessor, platform: IPlatformService) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <PlatformProvider platform={platform}>{element}</PlatformProvider>
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  for (let round = 0; round < 4; round += 1) await flush();
  return {
    container,
    query: <T extends HTMLElement = HTMLElement>(testId: string) =>
      container.querySelector<T>(`[data-testid="${testId}"]`),
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const platform = {} as IPlatformService;
const status = (fixed: boolean) => ({ unreadable: !fixed, filePath: FILE });

test("Retry refreshes mounted terminal groups without changing an unsaved folder", async () => {
  let fixed = false;
  let repairedDir = "/recovered";
  let read!: () => Promise<void>;
  const services = Object.assign(servicesWith({
    getSettingsFileStatus: async () => status(fixed),
    get: async () => fixed ? {
      terminalReplayAfterRestart: false, terminalShellIntegration: false, terminalSuggestFixes: true,
      terminalKeepRunningAfterQuit: true, herdKeepAgentsRunning: true, dataBaseDir: repairedDir,
    } : {},
  }), { terminalService: { getBackgroundTerminalStatus: async () => ({ supported: true, running: 0 }) } });
  function Panel() {
    const { settings, refresh } = useSettings();
    read = refresh;
    return <>
      <SettingsFileUnreadableBanner/>
      <BackgroundTerminalsGroup/><TerminalReplaySettingsGroup/><TerminalWorkbenchSettingsGroup/>
      <DataBaseDirControl dataBaseDir={settings?.dataBaseDir ?? ""} defaultHomeDir="/original"
        onDataBaseDirChange={async () => { throw new Error("refused"); }}
        onSelectDataBaseDir={async () => "/chosen"}/>
    </>;
  }
  const view = await mount(<Panel/>, services, platform);
  try {
    const toggles = () => ["terminal-keep-running", "herd-keep-agents-running", "terminal-replay",
      "terminal-shell-integration", "terminal-suggest-fixes"].map((id) =>
      view.query("settings-" + id)?.getAttribute("aria-checked"));
    assert.deepEqual(toggles(), ["false", "false", "true", "true", "false"]);
    const dir = () => view.query<HTMLInputElement>("settings-data-base-dir-input")!.value;
    await flush(() => view.query("settings-data-base-dir-browse")!.click());
    assert.equal(dir(), "/chosen");
    fixed = true;
    await flush(() => view.query("settings-file-unreadable-retry")!.click());
    assert.ok(!view.query("settings-file-unreadable-banner"));
    assert.deepEqual(toggles(), ["true", "true", "false", "false", "true"]);
    assert.equal(dir(), "/chosen");
    await flush(() => view.query("settings-data-base-dir-save")!.click());
    assert.equal(dir(), "/chosen", "a failed save must retain the selected directory");
    assert.equal(view.query("settings-data-base-dir-status")?.dataset.state, "error");
    repairedDir = "/chosen";
    await act(async () => { await read(); });
    assert.ok(!view.query("settings-data-base-dir-status"), "repaired path matches the selection");
  } finally {
    await view.unmount();
  }
});

test("A failed draft survives Retry and Escape restores the recovered value", async () => {
  let fixed = false;
  let probe!: ReturnType<typeof useSettingsTextDraft>;
  let saves = 0;
  function Panel() {
    const { settings } = useSettings();
    probe = useSettingsTextDraft({ value: settings?.terminalFontFamily ?? "", onSave: async () => {
      saves++;
      throw new Error("save refused");
    } });
    return <SettingsFileUnreadableBanner/>;
  }
  const view = await mount(<Panel/>, servicesWith({
    getSettingsFileStatus: async () => status(fixed),
    get: async () => fixed ? { terminalFontFamily: "Recovered Mono" } : {},
  }), { openInFileManager: async () => ({ success: true }) } as unknown as IPlatformService);
  try {
    act(() => probe.onChange("My draft"));
    await act(async () => { await probe.save(); });
    assert.equal(probe.saveError, "save refused");
    fixed = true;
    const retry = view.query("settings-file-unreadable-retry")!;
    const blur = probe.onBlur as (event: Pick<React.FocusEvent<HTMLInputElement>, "relatedTarget">) => void;
    const reveal = view.query("settings-file-unreadable-show")!;
    assert.ok(reveal);
    await flush(() => blur({ relatedTarget: reveal }));
    assert.equal(saves, 1, "Show file must not autosave a rejected field");
    await flush(() => blur({ relatedTarget: retry }));
    assert.equal(saves, 1, "Retry must not autosave over the repaired file");
    await flush(() => retry.click());
    assert.equal(probe.draft, "My draft");
    assert.ok(probe.isDirty);
    assert.equal(saves, 1);
    act(() => probe.onKeyDown({
      key: "Escape", nativeEvent: {}, preventDefault() {}, stopPropagation() {},
    } as React.KeyboardEvent<HTMLInputElement>));
    assert.equal(probe.draft, "Recovered Mono");
    assert.equal(probe.isDirty, false);
  } finally {
    await view.unmount();
  }
});

test("Show file transfers focus before the file manager can blur the window", async () => {
  let saves = 0;
  let focusOnReveal: string | null = null;
  function Panel() {
    const field = useSettingsTextDraft({ value: "old", onSave: async () => { saves++; } });
    return <>
      <input data-testid="dirty" value={field.draft} onBlur={field.onBlur}
        onChange={(event) => field.onChange(event.target.value)} />
      <SettingsFileUnreadableBanner/>
    </>;
  }
  const view = await mount(<Panel/>, servicesWith({
    getSettingsFileStatus: async () => status(false), get: async () => ({}),
  }), {
    openInFileManager: async () => {
      const active = testDom.window.document.activeElement as HTMLElement;
      focusOnReveal = active.getAttribute("data-testid");
      active.blur();
      return { success: true };
    },
  } as unknown as IPlatformService);
  try {
    const dirty = view.query<HTMLInputElement>("dirty")!;
    await flush(() => {
      dirty.focus();
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(dirty, "my draft");
      dirty.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await flush(() => view.query("settings-file-unreadable-show")!.click());
    assert.equal(focusOnReveal, "settings-file-unreadable-show");
    assert.equal(saves, 0);
    assert.equal(dirty.value, "my draft");
    await flush(() => { dirty.focus(); dirty.blur(); });
    assert.equal(saves, 1, "ordinary blur still saves a dirty field");
  } finally {
    await view.unmount();
  }
});

test("A completed write takes precedence over an older slow refresh", async () => {
  let probe!: ReturnType<typeof useSettings>;
  let stored = "Earlier";
  let block = false;
  const old = Promise.withResolvers<{ terminalFontFamily: string }>();
  function Panel() {
    probe = useSettings();
    return null;
  }
  const view = await mount(<Panel/>, servicesWith({
    get: async () => block ? old.promise : { terminalFontFamily: stored },
    update: async (patch: { terminalFontFamily: string }) => { stored = patch.terminalFontFamily; },
  }), platform);
  try {
    assert.equal(probe.settings?.terminalFontFamily, "Earlier");
    await act(async () => {
      block = true;
      const pending = probe.refresh();
      block = false;
      const saved = probe.update({ terminalFontFamily: "Newer" });
      await new Promise((done) => setTimeout(done, 10));
      old.resolve({ terminalFontFamily: "Earlier" });
      await Promise.all([saved, pending]);
    });
    assert.equal(probe.settings?.terminalFontFamily, "Newer");
  } finally {
    await view.unmount();
  }
});

test("Retry keeps edited terminal profiles and the custom shell", async () => {
  let fixed = false;
  const services = Object.assign(servicesWith({
    getSettingsFileStatus: async () => status(fixed),
    get: async () => ({
      terminalShellPreference: fixed ? "/repaired/fish" : "/initial/fish",
      terminalShellProfiles: [{ id: "sample", name: fixed ? "Recovered" : "Initial", shell: "/bin/sh", args: [], env: {} }],
    }),
  }), { terminalService: {} });
  const view = await mount(<><SettingsFileUnreadableBanner/><TerminalRuntimeSettingsGroup/>
    <TerminalShellProfilesSettings/></>, services, platform);
  try {
    const shell = () => view.query<HTMLInputElement>("settings-terminal-shell-custom-input")!;
    const name = () => view.container.querySelector<HTMLInputElement>('[aria-label="Profile name"]')!;
    const type = (field: HTMLInputElement, next: string) => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(field, next);
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    };
    await flush(() => { type(shell(), "/unsaved/fish"); type(name(), "Custom profile"); });
    fixed = true;
    await flush(() => view.query("settings-file-unreadable-retry")!.click());
    assert.ok(!view.query("settings-file-unreadable-banner"));
    assert.deepEqual([shell().value, name().value], ["/unsaved/fish", "Custom profile"]);
  } finally {
    await view.unmount();
  }
});

test("A newer write during Retry is allowed to finish before reporting the result", async () => {
  const retryRead = Promise.withResolvers<object>();
  const writeRead = Promise.withResolvers<object>();
  let phase = 0;
  let probe!: ReturnType<typeof useSettings>;
  function Panel() {
    probe = useSettings();
    return <SettingsFileUnreadableBanner/>;
  }
  const view = await mount(<Panel/>, servicesWith({
    getSettingsFileStatus: async () => status(phase > 0),
    get: async () => phase === 1 ? retryRead.promise : phase === 2 ? writeRead.promise : {},
    update: async () => { phase = 2; },
  }), platform);
  try {
    phase = 1;
    await flush(() => view.query("settings-file-unreadable-retry")!.click());
    await flush(() => { void probe.update({ terminalFontFamily: "Newer" }); });
    await flush(() => retryRead.resolve({ terminalFontFamily: "Recovered" }));
    assert.ok(!view.query("settings-file-unreadable-still"));
    await flush(() => writeRead.resolve({ terminalFontFamily: "Newer" }));
    assert.equal(probe.settings?.terminalFontFamily, "Newer");
    assert.ok(!view.query("settings-file-unreadable-banner"));
  } finally {
    writeRead.resolve({});
    await view.unmount();
  }
});

test("Usage handles a rejected workflow change and forgets its confirmation when the file changes", async () => {
  const snapshot = { attribution: { skills: [], subagents: [], plugins: [], mcpServers: [], loops: [],
    costDrivers: [{ kind: "workflows", flagged: true, count: 4, tokens: 250000, detail: [] }] } } as unknown as AppUsageSnapshot;
  let fixed = false;
  let enabled = true;
  const view = await mount(<><SettingsFileUnreadableBanner/><AppUsageAttributionSection snapshot={snapshot}/></>,
    servicesWith({
      getSettingsFileStatus: async () => status(fixed),
      get: async () => ({ dynamicWorkflowsEnabled: enabled }),
      update: async (patch: { dynamicWorkflowsEnabled: boolean }) => {
        if (!fixed) throw new Error("rejected");
        enabled = patch.dynamicWorkflowsEnabled;
      },
    }), platform);
  try {
    await flush(() => view.query("usage-remedy-apply")!.click());
    assert.ok(view.container.querySelector('[data-usage-remedy="workflows"] [role="alert"]'));
    fixed = true;
    await flush(() => view.query("usage-remedy-apply")!.click());
    assert.ok(view.query("usage-remedy-undo"));
    assert.match(view.container.textContent!, /next task starts without them/i);
    enabled = true;
    await flush(() => view.query("settings-file-unreadable-retry")!.click());
    assert.ok(view.query("usage-remedy-apply"));
    assert.doesNotMatch(view.container.textContent!, /next task starts without them/i);
  } finally {
    await view.unmount();
  }
});
