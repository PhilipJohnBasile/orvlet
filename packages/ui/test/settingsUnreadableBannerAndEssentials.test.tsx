// specs/settings-structure.md, "Settings file could not be read" and "Essentials".
// Only the Host services and the platform are fakes.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/settingsUnreadableBannerAndEssentials.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SettingsFileUnreadableBanner } from "../src/settings/SettingsFileUnreadableBanner.js";
import { SettingsEssentials } from "../src/settings/SettingsEssentials.js";
import type { SettingsSectionId } from "../src/lib/settingsNavigation.js";

after(() => testDom.window.close());
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

const FILE = "/Users/someone/.orvlet/v2/setting.json";
const COPY = "/Users/someone/.orvlet/v2/setting.json.corrupt-2026-12-13T08-00-00-000Z";

function fakeSettingService(options: { status?: () => unknown; hasStatus?: boolean }) {
  const calls = { get: 0, update: 0, status: 0 };
  const service: Record<string, unknown> = {
    get: async () => {
      calls.get += 1;
      return {} as AppSettings;
    },
    update: async () => {
      calls.update += 1;
      throw new Error("The banner and Essentials tests never save.");
    },
  };
  if (options.hasStatus !== false) {
    service.getSettingsFileStatus = async () => {
      calls.status += 1;
      return options.status?.();
    };
  }
  return { service, calls };
}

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

test("an unreadable settings file shows the banner with both paths, Show file and Retry, and nothing is saved", async () => {
  let fixed = false;
  const { service, calls } = fakeSettingService({
    status: () => (fixed ? { unreadable: false, filePath: FILE } : { unreadable: true, filePath: FILE, backupPath: COPY }),
  });
  const revealed: string[] = [];
  const platform = {
    openInFileManager: async (path: string) => {
      revealed.push(path);
      return { success: true };
    },
  } as unknown as IPlatformService;
  const view = await mount(<SettingsFileUnreadableBanner />, servicesWith(service), platform);
  try {
    const banner = view.query("settings-file-unreadable-banner");
    assert.ok(banner, "the banner is shown");
    assert.equal(banner.getAttribute("role"), "alert");
    const text = banner.textContent ?? "";
    assert.match(text, /Orvlet could not read your settings file/u);
    assert.match(text, /Default settings are in use for this session/u);
    assert.match(text, /The file was not changed or overwritten/u);
    assert.ok(text.includes(FILE), "names the settings file");
    assert.ok(text.includes(COPY), "names the saved copy");
    assert.doesNotMatch(text, /reset|repair|replace/iu, "never offers to reset or replace the file");

    await flush(() => view.query<HTMLButtonElement>("settings-file-unreadable-show")!.click());
    assert.deepEqual(revealed, [FILE]);

    // Retry while the file is still unreadable: the banner stays and says so; no second read.
    const getsBefore = calls.get;
    await flush(() => view.query<HTMLButtonElement>("settings-file-unreadable-retry")!.click());
    await flush();
    assert.ok(view.query("settings-file-unreadable-banner"));
    assert.match(view.query("settings-file-unreadable-still")?.textContent ?? "", /still could not be read/u);
    assert.equal(calls.get, getsBefore, "no second read of a known corrupt file");

    // The user fixed the file: Retry clears the banner.
    fixed = true;
    await flush(() => view.query<HTMLButtonElement>("settings-file-unreadable-retry")!.click());
    await flush();
    assert.equal(view.query("settings-file-unreadable-banner"), null);
    assert.equal(calls.get, getsBefore + 1, "a healthy status refreshes the snapshot");
    assert.equal(calls.update, 0, "the banner never writes settings");
  } finally {
    await view.unmount();
  }
});

test("no banner for a readable file, a Host without the status call, or a failed status call; no Show file on the web", async () => {
  const platform = {} as unknown as IPlatformService;
  for (const options of [
    { status: () => ({ unreadable: false, filePath: FILE }) },
    { hasStatus: false },
    {
      status: () => {
        throw new Error("Host unavailable");
      },
    },
  ]) {
    const { service } = fakeSettingService(options);
    const view = await mount(<SettingsFileUnreadableBanner />, servicesWith(service), platform);
    try {
      assert.equal(view.query("settings-file-unreadable-banner"), null);
    } finally {
      await view.unmount();
    }
  }
  const { service } = fakeSettingService({ status: () => ({ unreadable: true, filePath: FILE }) });
  const view = await mount(<SettingsFileUnreadableBanner />, servicesWith(service), platform);
  try {
    assert.ok(view.query("settings-file-unreadable-banner"));
    assert.equal(view.query("settings-file-unreadable-show"), null, "no file manager, no Show file");
    assert.equal(view.query("settings-file-unreadable-banner")?.textContent?.includes("A copy was saved"), false);
  } finally {
    await view.unmount();
  }
});

test("Essentials shows the basic rows and links only to pages this platform has", async () => {
  const { service } = fakeSettingService({ status: () => ({ unreadable: false, filePath: FILE }) });
  const opened: SettingsSectionId[] = [];
  let indexOpened = 0;
  const notifications: boolean[] = [];
  const themes: string[] = [];
  const available = new Set<SettingsSectionId>(["general", "appearance", "modelProvider", "privacy", "shortcuts"]);
  const view = await mount(
    <SettingsEssentials
      theme="system"
      onThemeChange={(theme) => themes.push(theme)}
      uiFontSizePx={14}
      onUiFontSizeChange={() => {}}
      notificationEnabled={false}
      onNotificationEnabledChange={(enabled) => notifications.push(enabled)}
      availableSections={available}
      onOpenSection={(id) => opened.push(id)}
      onOpenIndex={() => {
        indexOpened += 1;
      }}
    />,
    servicesWith(service),
    {} as unknown as IPlatformService,
  );
  try {
    const page = view.query("settings-essentials");
    assert.ok(page);
    const text = page.textContent ?? "";
    for (const label of ["App appearance", "Send messages with", "More settings"]) {
      assert.match(text, new RegExp(label, "iu"), `shows ${label}`);
    }
    assert.ok(view.query("settings-essentials-notifications"), "the notifications switch is there");
    assert.ok(view.query("settings-essentials-link-modelProvider"));
    assert.ok(view.query("settings-essentials-link-privacy"));
    assert.ok(view.query("settings-essentials-link-shortcuts"));
    assert.equal(view.query("settings-essentials-link-dataStorage"), null, "a page this platform lacks is not linked");

    await flush(() => view.query<HTMLButtonElement>("settings-essentials-link-modelProvider")!.click());
    await flush(() => view.query<HTMLButtonElement>("settings-essentials-link-privacy")!.click());
    await flush(() => view.query<HTMLButtonElement>("settings-essentials-link-index")!.click());
    assert.deepEqual(opened, ["modelProvider", "privacy"]);
    assert.equal(indexOpened, 1);

    await flush(() => view.query<HTMLButtonElement>("settings-essentials-notifications")!.click());
    assert.deepEqual(notifications, [true]);
  } finally {
    await view.unmount();
  }
});

test("SettingsPage puts Essentials first, keeps every page and shows the banner on every page", async () => {
  const source = await readFile(new URL("../src/SettingsPage.tsx", import.meta.url), "utf8");
  const essentialsNav = source.indexOf('data-testid="settings-essentials-open"');
  const pagesNav = source.indexOf("{NEW_SETTINGS_PAGES.map((page) => {");
  assert.ok(essentialsNav > 0 && pagesNav > essentialsNav, "Essentials comes before the full pages");
  // The banner sits above the page body, outside the Essentials / index / page switch.
  const banner = source.indexOf("<SettingsFileUnreadableBanner />");
  const firstView = source.indexOf("{settingsEssentialsOpen ? (");
  assert.ok(banner > 0 && firstView > banner);
  // Essentials is a view: opening it never writes the last-section preference.
  const openEssentials = source.slice(source.indexOf("const openSettingsEssentials"), source.indexOf("const settingsViewOpen"));
  assert.doesNotMatch(openEssentials, /writeLastSettingsSectionPreference/u);
  const redirects = await readFile(new URL("../src/lib/settingsRedirects.ts", import.meta.url), "utf8");
  assert.match(redirects, /NEW_SETTINGS_PAGES = \["general", "appearance", "privacy", "keyboard", "advanced", "about"\]/u);
});

test("Retry keeps the warning and copy path until status and refresh both succeed", async () => {
  let mode = "corrupt";
  const { service, calls } = fakeSettingService({
    status: () => {
      if (mode === "offline") throw new Error("Host unavailable");
      return mode === "corrupt" ? { unreadable: true, filePath: FILE, backupPath: COPY }
        : { unreadable: false, filePath: FILE };
    },
  });
  service.get = async () => {
    calls.get++;
    if (mode === "read error") throw new Error("Settings refresh failed");
    return { terminalFontFamily: "Monaco" };
  };
  const view = await mount(<SettingsFileUnreadableBanner />, servicesWith(service), {} as IPlatformService);
  const retry = () => flush(() => view.query<HTMLButtonElement>("settings-file-unreadable-retry")!.click());
  try {
    for (mode of ["offline", "read error"]) {
      await retry();
      assert.ok(view.query("settings-file-unreadable-banner")?.textContent?.includes(COPY));
      assert.ok(view.query("settings-file-unreadable-still"));
      assert.equal(calls.get, mode === "offline" ? 0 : 1);
    }
    mode = "fixed";
    await retry();
    assert.equal(view.query("settings-file-unreadable-banner"), null);
    assert.equal(calls.get, 2);
    assert.equal(calls.update, 0);
  } finally {
    await view.unmount();
  }
});

test("Essentials text-size buttons keep focus when the value changes", async () => {
  const { service } = fakeSettingService({});
  function InteractiveEssentials() {
    const [size, change] = React.useState(14);
    return <SettingsEssentials
      theme="system" onThemeChange={() => {}} uiFontSizePx={size} onUiFontSizeChange={change}
      notificationEnabled={false} onNotificationEnabledChange={() => {}}
      availableSections={new Set<SettingsSectionId>()} onOpenSection={() => {}} onOpenIndex={() => {}}
    />;
  }
  const view = await mount(<InteractiveEssentials />, servicesWith(service), {} as IPlatformService);
  try {
    const plus = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="stepper-control"] button')[1]!;
    plus.focus();
    await flush(() => plus.click());
    assert.equal(testDom.window.document.activeElement === plus, true);
    assert.equal(view.container.querySelector<HTMLInputElement>('input[role="spinbutton"]')?.value, "15");
  } finally {
    await view.unmount();
  }
});
